#!/usr/bin/env node
// NON-PRODUCTION. THROWAWAY SPIKE CODE. DO NOT SHIP.
//
// Gate 2 POC harness: for a given STT backend, verify that a stream fed a
// buffered "burst" (simulating pre-roll + backlog) immediately followed by
// live audio produces a transcript with correctly ordered words and no
// duplication or loss at the burst->live seam. See
// docs/designs/audio-device-auto-selection.md, Section 7, POC gate (2), and
// tools/poc/gate2-stt-burst-then-live/README.md for the PASS criteria and
// how to run this per backend.
//
// This harness imports the SAME compiled backend client class the Electron
// app uses (from dist-electron/electron/audio/*.js, produced by
// `npm run build:electron`) -- not a reimplementation. See the README's
// "Import strategy" section for why and the one documented deviation
// (cache directory) that results from running under plain `node` instead
// of a full Electron process.
//
// Usage:
//   npm run build:electron   # once, so dist-electron/ exists
//   node tools/poc/gate2-stt-burst-then-live/run.mjs --backend deepgram \
//     --wav test/fixtures/audio/dnd-smoke.mic.wav
//
// Flags:
//   --backend        deepgram | google | local-whisper (default: deepgram)
//   --wav             path to a fixture WAV (required)
//   --model           local-whisper only: HF model id (default: Xenova/whisper-tiny.en)
//   --dist-electron   override the dist-electron directory (default: <repoRoot>/dist-electron)
//   --drain-ms        ms to wait for trailing finals after stop() (default: 15000)

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { createRequire } from 'module';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

const BURST_SECONDS = 3;
const CHUNK_MS = 50;
// Backward-compatible default chunk size, assuming the historical 16kHz/16-bit
// mono default. main() no longer relies on this -- it computes the real
// chunk size from the WAV header -- but feedFast/feedRealtime keep it as
// their default so existing callers/tests are unaffected.
const SAMPLE_RATE_ASSUMED = 16000;
const BYTES_PER_SAMPLE_ASSUMED = 2;
export const BYTES_PER_SEC = SAMPLE_RATE_ASSUMED * BYTES_PER_SAMPLE_ASSUMED;
const CHUNK_BYTES = BYTES_PER_SEC / 20; // 50ms chunk == BYTES_PER_SEC/20

export function parseArgs(argv) {
    const args = { backend: 'deepgram', wav: null, model: null, distElectron: null, drainMs: null };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--backend') args.backend = argv[++i];
        else if (a === '--wav') args.wav = argv[++i];
        else if (a === '--model') args.model = argv[++i];
        else if (a === '--dist-electron') args.distElectron = argv[++i];
        else if (a === '--drain-ms') args.drainMs = Number(argv[++i]);
    }
    return args;
}

// Parses a RIFF/PCM WAV header for real -- does NOT assume 16-bit/16kHz/mono.
// Walks chunks from byte 12 until it finds 'fmt ' and 'data', so it works
// against any canonical WAV, not just the ones this repo happens to
// generate at 16kHz today.
export function parseWavHeader(buf) {
    if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
        throw new Error('Not a RIFF/WAVE file');
    }
    let offset = 12;
    let fmt = null;
    let dataOffset = null;
    let dataLength = null;
    while (offset + 8 <= buf.length) {
        const chunkId = buf.toString('ascii', offset, offset + 4);
        const chunkSize = buf.readUInt32LE(offset + 4);
        const bodyStart = offset + 8;
        if (chunkId === 'fmt ') {
            fmt = {
                audioFormat: buf.readUInt16LE(bodyStart),
                numChannels: buf.readUInt16LE(bodyStart + 2),
                sampleRate: buf.readUInt32LE(bodyStart + 4),
                byteRate: buf.readUInt32LE(bodyStart + 8),
                blockAlign: buf.readUInt16LE(bodyStart + 12),
                bitsPerSample: buf.readUInt16LE(bodyStart + 14),
            };
        } else if (chunkId === 'data') {
            dataOffset = bodyStart;
            dataLength = chunkSize;
        }
        offset = bodyStart + chunkSize + (chunkSize % 2); // chunks are padded to even size
        if (fmt && dataOffset !== null) break;
    }
    if (!fmt) throw new Error(`WAV missing fmt chunk: ${buf.length} bytes read`);
    if (dataOffset === null) throw new Error(`WAV missing data chunk: ${buf.length} bytes read`);
    return { ...fmt, dataOffset, dataLength };
}

// Reads raw PCM samples from a WAV file using the file's ACTUAL header
// offsets (see parseWavHeader) rather than assuming the canonical 44-byte
// header. For canonical PCM WAVs (fmt then data, no extra chunks) this is
// byte-identical to the old hardcoded-44 behavior.
export function readWavPcm(wavPath) {
    const buf = fs.readFileSync(wavPath);
    const header = parseWavHeader(buf);
    return buf.subarray(header.dataOffset, header.dataOffset + header.dataLength);
}

// Reads PCM plus the format metadata needed to compute bytes/sec correctly.
export function readWav(wavPath) {
    const buf = fs.readFileSync(wavPath);
    const header = parseWavHeader(buf);
    const pcm = buf.subarray(header.dataOffset, header.dataOffset + header.dataLength);
    return { pcm, ...header };
}

export function bytesPerSecFor(header) {
    return header.sampleRate * header.numChannels * (header.bitsPerSample / 8);
}

// Splits PCM into a ~3s leading "burst" (capped at the PCM length for short
// clips) and the remaining "live" continuation. Defaults assume the
// historical 16kHz/16-bit/mono rate for backward compatibility; main()
// passes the real header-derived bytesPerSec explicitly.
export function splitBurstLive(pcm, bytesPerSec = BYTES_PER_SEC, burstSeconds = BURST_SECONDS) {
    const burstBytes = Math.min(pcm.length, Math.round(bytesPerSec * burstSeconds));
    return { burst: pcm.subarray(0, burstBytes), live: pcm.subarray(burstBytes) };
}

export function chunkBuffer(buf, chunkBytes) {
    const chunks = [];
    for (let offset = 0; offset < buf.length; offset += chunkBytes) {
        chunks.push(buf.subarray(offset, offset + chunkBytes));
    }
    return chunks;
}

// Collects transcript events as {text, isFinal, t} and prints partial/FINAL
// lines as they arrive, for manual word-order/dup inspection.
export function createTranscriptCollector() {
    const received = [];
    function onTranscript(text, isFinal) {
        received.push({ text, isFinal, t: Date.now() });
        console.log(`[${isFinal ? 'FINAL' : 'partial'}] ${text}`);
    }
    return { onTranscript, received };
}

// Sends the burst in fixed-size chunks back-to-back with no delay --
// simulating catching a backend up on buffered pre-roll/backlog.
export async function feedFast(buf, sendFn, chunkBytes = CHUNK_BYTES) {
    for (const chunk of chunkBuffer(buf, chunkBytes)) {
        sendFn(chunk);
    }
}

// Sends the live continuation in fixed-size chunks with a delay between
// each -- simulating real-time audio arrival.
export async function feedRealtime(buf, sendFn, chunkBytes = CHUNK_BYTES, chunkMs = CHUNK_MS) {
    for (const chunk of chunkBuffer(buf, chunkBytes)) {
        sendFn(chunk);
        await new Promise((resolve) => setTimeout(resolve, chunkMs));
    }
}

// Given a mic/speaker fixture WAV path, finds the sibling <name>.timeline.json
// (written by tools/audio-fixtures/generate.mjs) and returns the expected
// utterance for the channel this WAV represents, in turn order -- so the
// harness can print "what should this transcript say" next to what the
// backend actually produced.
export function loadExpectedUtterance(wavPath) {
    const dir = path.dirname(wavPath);
    const base = path.basename(wavPath);
    const m = base.match(/^(.*)\.(mic|speaker)\.wav$/);
    if (!m) return null;
    const [, name, channel] = m;
    const timelinePath = path.join(dir, `${name}.timeline.json`);
    if (!fs.existsSync(timelinePath)) return null;
    const timeline = JSON.parse(fs.readFileSync(timelinePath, 'utf8'));
    const turns = (timeline.turns || []).filter((t) => t.channel === channel);
    return turns.map((t) => t.text).join(' ');
}

// Env keys that look like they're still the .env.example placeholder (or
// are simply empty) are treated as "not configured" -- this harness must
// never fabricate a pass by pretending a placeholder is a real credential.
const PLACEHOLDER_PATTERN = /your_.*_here|\/path\/to\/your/i;
export function checkEnv(keys) {
    return keys.filter((k) => {
        const v = process.env[k];
        return !v || PLACEHOLDER_PATTERN.test(v);
    });
}

function resolveRepoRoot() {
    // This file lives at <repoRoot>/tools/poc/gate2-stt-burst-then-live/run.mjs
    return path.resolve(__dirname, '..', '..', '..');
}

function resolveDistElectronDir(explicit) {
    if (explicit) return path.resolve(explicit);
    return path.join(resolveRepoRoot(), 'dist-electron');
}

// Loads the REAL compiled backend client class from dist-electron/ -- the
// same output `npm run build:electron` produces for the actual app -- not
// a reimplementation of the class.
function loadCompiledAudioClass(distElectronDir, fileName, exportName) {
    const full = path.join(distElectronDir, 'electron', 'audio', fileName);
    if (!fs.existsSync(full)) {
        throw new Error(
            `Compiled module not found: ${full}\n` +
                'Gate 2 imports the SAME backend client class the Electron app uses ' +
                '(not a reimplementation) -- run "npm run build:electron" in this ' +
                'checkout first so dist-electron/ exists.'
        );
    }
    const mod = require(full);
    const cls = mod[exportName];
    if (!cls) throw new Error(`${full} does not export ${exportName}`);
    return cls;
}

// LocalWhisperSTT-only: two structural gaps between "run the compiled class
// standalone under plain node" and "run inside the real Electron app",
// both documented here and in the README rather than silently patched away.
//
// (1) modelManager.ts's getModelsDir() does `const { app } = require('electron')`
//     to compute the model cache dir. Under plain node, requiring the
//     `electron` npm package returns a path STRING (the Electron binary
//     location), not the app/BrowserWindow API -- so `app` destructures to
//     undefined and `app.getPath` throws. This call is NOT wrapped in a
//     try/catch on the path spawnWorker() actually uses (only a separate,
//     best-effort config call is). Fix: pre-populate Node's module cache so
//     `require('electron')` resolves to a minimal stub `{ app: { getPath } }`
//     -- the model cache simply lands in an OS temp dir instead of the real
//     app's userData dir. Functionally inert for gate 2's purposes (burst/
//     live seam behavior), since it only changes WHERE models are cached.
//
// (2) workerPathResolver.ts's __dirname-based whisperWorker.js lookup has
//     two candidates, and BOTH assume this module is bundled as part of
//     dist-electron/electron/main.js (the real app's only entry point) --
//     see that file's own header comment. build-electron.js's findTs()
//     also compiles LocalWhisperSTT.ts as ITS OWN separate entry point
//     (dist-electron/electron/audio/LocalWhisperSTT.js), so when the
//     resolver runs bundled into THAT file instead, __dirname is
//     dist-electron/electron/audio/ and neither candidate path resolves
//     to the real dist-electron/electron/audio/whisper/whisperWorker.js.
//     This is a genuine structural mismatch, not something to route around
//     silently: the fix here is to place a sibling copy of the real
//     compiled worker file where candidate 1 expects it. The worker's
//     CODE is still the real compiled output -- this only fixes where the
//     resolver's (main.js-bundle-shaped) path assumption looks for it.
function ensureElectronStub() {
    let electronPath;
    try {
        electronPath = require.resolve('electron');
    } catch {
        return; // 'electron' isn't resolvable at all here -- nothing to stub over.
    }
    if (require.cache[electronPath]?.__gate2Stub) return;
    const userDataDir = path.join(os.tmpdir(), 'iago-gate2-poc-userdata');
    fs.mkdirSync(userDataDir, { recursive: true });
    require.cache[electronPath] = {
        id: electronPath,
        filename: electronPath,
        loaded: true,
        __gate2Stub: true,
        exports: {
            app: {
                getPath: (name) => {
                    const dir = path.join(userDataDir, name || 'default');
                    fs.mkdirSync(dir, { recursive: true });
                    return dir;
                },
                isPackaged: false,
                getName: () => 'iago-gate2-poc',
            },
        },
    };
}

function ensureWhisperWorkerSiblingCopy(distElectronDir) {
    const audioDir = path.join(distElectronDir, 'electron', 'audio');
    const expectedByResolver = path.join(audioDir, 'whisperWorker.js'); // candidate 1 -- see comment above
    const realCompiledOutput = path.join(audioDir, 'whisper', 'whisperWorker.js');
    if (fs.existsSync(expectedByResolver) || !fs.existsSync(realCompiledOutput)) return;
    fs.copyFileSync(realCompiledOutput, expectedByResolver);
    const map = `${realCompiledOutput}.map`;
    if (fs.existsSync(map)) {
        try {
            fs.copyFileSync(map, `${expectedByResolver}.map`);
        } catch {
            /* best-effort only -- sourcemap absence doesn't affect correctness */
        }
    }
}

// Per Task 2.1's findings: the backends actually wired into electron/main.ts
// (grep results + manual read of each client), the exact method each
// exposes to accept a PCM chunk, and the credential each needs. See the
// README's "Active backends" section for the full writeup.
export const BACKEND_REGISTRY = {
    deepgram: {
        requiredEnv: ['DEEPGRAM_API_KEY'],
        create(distDir, opts) {
            const DeepgramStreamingSTT = loadCompiledAudioClass(distDir, 'DeepgramStreamingSTT.js', 'DeepgramStreamingSTT');
            const client = new DeepgramStreamingSTT(process.env.DEEPGRAM_API_KEY, 'gate2-poc');
            client.setSampleRate(opts.sampleRate);
            client.setAudioChannelCount?.(opts.numChannels);
            return client;
        },
    },
    google: {
        requiredEnv: ['GOOGLE_APPLICATION_CREDENTIALS'],
        create(distDir, opts) {
            const GoogleSTT = loadCompiledAudioClass(distDir, 'GoogleSTT.js', 'GoogleSTT');
            const client = new GoogleSTT('gate2-poc');
            client.setSampleRate(opts.sampleRate);
            client.setAudioChannelCount?.(opts.numChannels);
            return client;
        },
    },
    'local-whisper': {
        requiredEnv: [],
        create(distDir, opts) {
            ensureElectronStub();
            ensureWhisperWorkerSiblingCopy(distDir);
            const LocalWhisperSTT = loadCompiledAudioClass(distDir, 'LocalWhisperSTT.js', 'LocalWhisperSTT');
            // Deliberately NOT the app's default (Xenova/whisper-small.en, 244MB) --
            // a smaller model keeps this spike's first-run download quick. This is
            // the real LocalWhisperSTT class and real inference pipeline either way;
            // only the chosen model differs from the app's default. Override with
            // --model to test a different one (e.g. the app's actual default).
            const modelId = opts.model || 'Xenova/whisper-tiny.en';
            const client = new LocalWhisperSTT(modelId);
            client.setSampleRate(opts.sampleRate);
            client.setChannel?.('gate2-poc');
            return client;
        },
    },
};

async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (!args.wav || !fs.existsSync(args.wav)) {
        console.error(`Gate 2 harness: --wav file missing or nonexistent: ${args.wav}`);
        process.exit(2);
    }
    const backendDef = BACKEND_REGISTRY[args.backend];
    if (!backendDef) {
        console.error(`Gate 2 harness: unknown --backend=${args.backend}. Known: ${Object.keys(BACKEND_REGISTRY).join(', ')}`);
        process.exit(2);
    }

    const { pcm, ...header } = readWav(args.wav);
    const bytesPerSec = bytesPerSecFor(header);
    const chunkBytes = Math.round(bytesPerSec * (CHUNK_MS / 1000));
    const { burst, live } = splitBurstLive(pcm, bytesPerSec);

    console.log(`backend=${args.backend}`);
    console.log(`wav=${path.resolve(args.wav)}`);
    console.log(
        `wav format (parsed from header): sampleRate=${header.sampleRate}Hz bitsPerSample=${header.bitsPerSample} channels=${header.numChannels} bytesPerSec=${bytesPerSec}`
    );
    console.log(`burst=${burst.length} bytes (~${(burst.length / bytesPerSec).toFixed(2)}s)`);
    console.log(`live=${live.length} bytes (~${(live.length / bytesPerSec).toFixed(2)}s)`);

    const expected = loadExpectedUtterance(args.wav);
    if (expected) {
        console.log(`\nExpected utterance (from fixture timeline, in order):\n  "${expected}"`);
    } else {
        console.log('\n(no sibling .timeline.json found -- no expected-utterance text to compare against)');
    }

    const missingEnv = checkEnv(backendDef.requiredEnv);
    if (missingEnv.length > 0) {
        console.error(`\nBLOCKED: backend "${args.backend}" requires credentials that are not configured: ${missingEnv.join(', ')}`);
        console.error('This harness never fabricates a transcript/verdict when credentials are missing.');
        console.error('Set the above in the environment (or this checkout\'s .env) and re-run.');
        process.exit(3);
    }

    const distDir = resolveDistElectronDir(args.distElectron);
    let client;
    try {
        client = backendDef.create(distDir, {
            sampleRate: header.sampleRate,
            numChannels: header.numChannels,
            model: args.model,
        });
    } catch (e) {
        console.error(`FATAL: could not construct real backend client: ${e.message}`);
        process.exit(4);
    }

    const { onTranscript, received } = createTranscriptCollector();
    client.on('transcript', ({ text, isFinal }) => onTranscript(text, isFinal));
    client.on('error', (e) => console.error(`[client error] ${e?.message || e}`));

    client.start();

    const burstStart = Date.now();
    await feedFast(burst, (chunk) => client.write(chunk), chunkBytes);
    const burstSendMs = Date.now() - burstStart;
    const burstSeconds = burst.length / bytesPerSec;
    console.log(
        `\nburst send duration: ${burstSendMs}ms for ~${burstSeconds.toFixed(2)}s of buffered audio` +
            (burstSendMs > 0 ? ` (catch-up ratio ${((burstSeconds * 1000) / burstSendMs).toFixed(1)}x realtime)` : ' (effectively instant)')
    );

    await feedRealtime(live, (chunk) => client.write(chunk), chunkBytes, CHUNK_MS);

    client.stop();
    const drainMs = args.drainMs ?? 15000;
    if (typeof client.waitForDrain === 'function') {
        await client.waitForDrain(drainMs);
    } else {
        await new Promise((r) => setTimeout(r, drainMs));
    }

    const finalTranscript = received
        .filter((r) => r.isFinal)
        .map((r) => r.text)
        .join(' ')
        .trim();

    console.log('\n=== FINAL transcript (concatenated, in receipt order) ===');
    console.log(finalTranscript || '(no FINAL transcript events received)');
    console.log('\n=== ALL transcript events (for burst->live seam inspection) ===');
    for (const r of received) console.log(`${r.isFinal ? 'FINAL' : 'part '} ${r.text}`);
    console.log(`\ntotal events: ${received.length} (${received.filter((r) => r.isFinal).length} final, ${received.filter((r) => !r.isFinal).length} partial)`);
    console.log('\nPASS/FAIL is a human judgment call (word order + no dup/loss at the seam vs. the expected utterance above) -- see README.');
}

// On Windows, writes to a redirected/piped stdout are asynchronous at the
// libuv level -- calling process.exit() immediately after the last
// console.log() can truncate output that hasn't been flushed to the pipe
// yet (a well-known Node-on-Windows footgun). So: set exitCode and let the
// process exit NATURALLY once its event loop drains (which also guarantees
// stdout is fully flushed first). A generous, unref'd safety-net timer
// force-exits only if something (stray timer/worker) is still keeping the
// process alive well after the run should have finished.
function scheduleSafetyNetExit(code, delayMs = 20000) {
    const timer = setTimeout(() => process.exit(code), delayMs);
    timer.unref();
}

// NOTE: `import.meta.url === 'file://' + process.argv[1]` (the pattern this
// skeleton started with) is Windows-broken -- process.argv[1] is a native
// path with backslashes and a drive letter (e.g. C:\Users\...\run.mjs),
// which does NOT string-match import.meta.url's proper file:// URI (e.g.
// file:///C:/Users/.../run.mjs). That mismatch made main() silently never
// run on Windows (zero output, exit code 0) -- pathToFileURL() builds the
// URL correctly cross-platform, which is the fix.
const isMainModule = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
    main()
        .then(() => {
            process.exitCode = 0;
            scheduleSafetyNetExit(0);
        })
        .catch((e) => {
            console.error(e);
            process.exitCode = 1;
            scheduleSafetyNetExit(1);
        });
}
