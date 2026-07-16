#!/usr/bin/env node
/**
 * Audio fixture generator.
 *
 * Generates a paired "mic" (local user) and "speaker" (remote person) WAV
 * file that simulate a two-person conversation on a shared timeline, plus a
 * timeline.json sidecar describing turn boundaries. Speech is synthesized
 * via OpenAI TTS (one voice per side) through the local onecli credential
 * gateway (or directly via OPENAI_API_KEY as a fallback).
 *
 * This is a standalone Node tool. It is NOT part of the Electron build and
 * has no npm dependencies beyond Node built-ins + the system `curl` binary.
 *
 * Usage:
 *   node tools/audio-fixtures/generate.mjs <script.json> [--out-dir test/fixtures/audio]
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';

const SOURCE_SAMPLE_RATE = 24000; // OpenAI TTS "pcm" format is always 24kHz mono s16le
const TARGET_SAMPLE_RATE = 16000;
const LEADING_SILENCE_MS = 500;
const TRAILING_SILENCE_MS = 2000;

const GATEWAY_AGENTS_URL = 'http://127.0.0.1:10254/v1/agents';
const GATEWAY_PROXY = 'http://127.0.0.1:10255';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CACHE_DIR = path.join(SCRIPT_DIR, '.cache');

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = argv.slice(2);
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    console.error('Usage: node tools/audio-fixtures/generate.mjs <script.json> [--out-dir test/fixtures/audio]');
    process.exit(args.length === 0 ? 1 : 0);
  }
  const scriptPath = args[0];
  let outDir = 'test/fixtures/audio';
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--out-dir') {
      if (i + 1 >= args.length) {
        console.error('ERROR: --out-dir requires a value');
        process.exit(1);
      }
      outDir = args[i + 1];
      i++;
    }
  }
  return { scriptPath, outDir };
}

// ---------------------------------------------------------------------------
// TTS credential resolution (onecli gateway, with OPENAI_API_KEY fallback)
// ---------------------------------------------------------------------------

function getGatewayAgentToken() {
  const result = spawnSync('curl', ['-sS', '--max-time', '3', GATEWAY_AGENTS_URL], { encoding: 'utf8' });
  if (result.status !== 0 || !result.stdout) {
    return null;
  }
  let agents;
  try {
    agents = JSON.parse(result.stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(agents) || agents.length === 0) {
    return null;
  }
  const agent = agents.find((a) => a && a.isDefault) || agents[0];
  return (agent && agent.accessToken) || null;
}

function resolveTtsConfig() {
  const token = getGatewayAgentToken();
  if (token) {
    return { mode: 'gateway', token };
  }
  if (process.env.OPENAI_API_KEY) {
    return { mode: 'direct', apiKey: process.env.OPENAI_API_KEY };
  }
  console.error(
    [
      'ERROR: No TTS credentials available.',
      `  - onecli gateway not reachable at ${GATEWAY_AGENTS_URL}`,
      '  - OPENAI_API_KEY environment variable is not set',
      '',
      'Start the onecli credential gateway, or export OPENAI_API_KEY, then retry.',
    ].join('\n')
  );
  process.exit(1);
}

// ---------------------------------------------------------------------------
// TTS invocation via curl (never shell-interpolate text; always argv arrays)
// ---------------------------------------------------------------------------

function callTts(ttsConfig, payload) {
  const tmpFile = path.join(os.tmpdir(), `audio-fixture-tts-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.bin`);
  const body = JSON.stringify(payload);

  let args;
  if (ttsConfig.mode === 'gateway') {
    const auth = Buffer.from(`x:${ttsConfig.token}`).toString('base64');
    args = [
      '-sk',
      '--proxy', GATEWAY_PROXY,
      '--proxy-header', `Proxy-Authorization: Basic ${auth}`,
      'https://api.openai.com/v1/audio/speech',
      '-H', 'Content-Type: application/json',
      '-H', 'Authorization: Bearer placeholder',
      '-d', body,
      '-o', tmpFile,
      '-w', '%{http_code}',
    ];
  } else {
    args = [
      '-s',
      'https://api.openai.com/v1/audio/speech',
      '-H', 'Content-Type: application/json',
      '-H', `Authorization: Bearer ${ttsConfig.apiKey}`,
      '-d', body,
      '-o', tmpFile,
      '-w', '%{http_code}',
    ];
  }

  const result = spawnSync('curl', args, { encoding: 'utf8', maxBuffer: 1024 * 1024 * 64 });

  if (result.error) {
    throw new Error(`Failed to invoke curl: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`curl exited with status ${result.status}: ${result.stderr || '(no stderr)'}`);
  }

  const httpCode = (result.stdout || '').trim();
  if (httpCode !== '200') {
    let responseBody = '';
    try {
      responseBody = readFileSync(tmpFile, 'utf8');
    } catch {
      // ignore — tmpFile may not exist
    }
    try {
      unlinkSync(tmpFile);
    } catch {
      // ignore
    }
    throw new Error(`TTS request failed with HTTP ${httpCode || '(none)'}\nResponse body: ${responseBody || '(empty)'}`);
  }

  const buf = readFileSync(tmpFile);
  try {
    unlinkSync(tmpFile);
  } catch {
    // ignore
  }
  return buf;
}

// ---------------------------------------------------------------------------
// Snippet cache
// ---------------------------------------------------------------------------

function cacheKeyFor({ model, voice, instructions, text }) {
  const raw = `${model}|${voice}|${instructions || ''}|${text}`;
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function getSnippetPcm(ttsConfig, { model, voice, instructions, text }) {
  const key = cacheKeyFor({ model, voice, instructions, text });
  const cachePath = path.join(CACHE_DIR, `${key}.pcm`);

  if (existsSync(cachePath)) {
    return { pcm: readFileSync(cachePath), cached: true };
  }

  const payload = { model, voice, input: text, response_format: 'pcm' };
  if (instructions) {
    payload.instructions = instructions;
  }

  const pcm = callTts(ttsConfig, payload);

  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(cachePath, pcm);

  return { pcm, cached: false };
}

// ---------------------------------------------------------------------------
// PCM helpers: buffer -> Int16Array, resampling, WAV encoding
// ---------------------------------------------------------------------------

function bufferToInt16Array(buf) {
  const count = Math.floor(buf.length / 2);
  const out = new Int16Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = buf.readInt16LE(i * 2);
  }
  return out;
}

/** Linear-interpolation resample of a mono Int16Array from one rate to another. */
function resampleInt16(input, fromRate, toRate) {
  if (fromRate === toRate) {
    return input.slice();
  }
  const ratio = fromRate / toRate;
  const outLength = Math.max(0, Math.floor((input.length - 1) / ratio) + 1);
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const srcPos = i * ratio;
    const idx0 = Math.floor(srcPos);
    const idx1 = Math.min(idx0 + 1, input.length - 1);
    const frac = srcPos - idx0;
    const s0 = input[idx0];
    const s1 = input[idx1];
    let sample = s0 + (s1 - s0) * frac;
    sample = Math.round(sample);
    if (sample > 32767) sample = 32767;
    if (sample < -32768) sample = -32768;
    out[i] = sample;
  }
  return out;
}

function msToSamples(ms, sampleRate) {
  return Math.round((ms / 1000) * sampleRate);
}

function samplesToMs(samples, sampleRate) {
  return Math.round((samples / sampleRate) * 1000);
}

function writeWav(filePath, int16Array, sampleRate) {
  const channels = 1;
  const bitsPerSample = 16;
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  const dataLength = int16Array.length * 2;

  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataLength, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // fmt chunk size (PCM)
  header.writeUInt16LE(1, 20); // audio format = PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataLength, 40);

  const dataBuf = Buffer.alloc(dataLength);
  for (let i = 0; i < int16Array.length; i++) {
    dataBuf.writeInt16LE(int16Array[i], i * 2);
  }

  writeFileSync(filePath, Buffer.concat([header, dataBuf]));
}

function formatDuration(ms) {
  const totalSeconds = Math.round(ms / 1000);
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main() {
  const { scriptPath, outDir } = parseArgs(process.argv);

  if (!existsSync(scriptPath)) {
    console.error(`ERROR: script file not found: ${scriptPath}`);
    process.exit(1);
  }

  const script = JSON.parse(readFileSync(scriptPath, 'utf8'));
  const {
    name,
    model = 'gpt-4o-mini-tts',
    voices,
    instructions = {},
    defaultGapSeconds = 0.8,
    turns,
  } = script;

  if (!name || typeof name !== 'string') {
    throw new Error('script must have a string "name" field');
  }
  if (!voices || !voices.me || !voices.them) {
    throw new Error('script must have "voices": { "me": <voice>, "them": <voice> }');
  }
  if (!Array.isArray(turns) || turns.length === 0) {
    throw new Error('script must have a non-empty "turns" array');
  }

  const ttsConfig = resolveTtsConfig();
  console.log(`TTS credentials: ${ttsConfig.mode === 'gateway' ? 'onecli gateway' : 'OPENAI_API_KEY (direct)'}`);
  console.log(`Generating fixture "${name}" — ${turns.length} turns, model=${model}`);
  console.log('');

  let apiCallCount = 0;
  let cacheHitCount = 0;

  // Pass 1: synthesize (or load from cache) + resample every snippet.
  const snippets = [];
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    const speaker = turn.speaker;
    if (speaker !== 'me' && speaker !== 'them') {
      throw new Error(`Turn ${i}: "speaker" must be "me" or "them", got ${JSON.stringify(speaker)}`);
    }
    if (!turn.text || typeof turn.text !== 'string') {
      throw new Error(`Turn ${i}: missing or invalid "text"`);
    }

    const voice = voices[speaker];
    const turnInstructions = turn.instructions || instructions[speaker] || undefined;

    const { pcm: pcm24, cached } = getSnippetPcm(ttsConfig, {
      model,
      voice,
      instructions: turnInstructions,
      text: turn.text,
    });
    if (cached) {
      cacheHitCount++;
    } else {
      apiCallCount++;
    }

    const samples24 = bufferToInt16Array(pcm24);
    const samples16 = resampleInt16(samples24, SOURCE_SAMPLE_RATE, TARGET_SAMPLE_RATE);
    const durationMs = samplesToMs(samples16.length, TARGET_SAMPLE_RATE);

    const gapSeconds = turn.pauseAfter !== undefined ? turn.pauseAfter : defaultGapSeconds;
    const gapMs = Math.round(gapSeconds * 1000);

    snippets.push({
      index: i,
      speaker,
      text: turn.text,
      samples: samples16,
      durationMs,
      gapMs,
    });

    const preview = turn.text.length > 50 ? `${turn.text.slice(0, 50)}…` : turn.text;
    const cacheTag = cached ? ' [cached]' : '';
    console.log(
      `  [${String(i).padStart(2, '0')}] ${speaker.padEnd(4)} ${(durationMs / 1000).toFixed(2).padStart(5)}s${cacheTag}  "${preview}"`
    );
  }

  // Pass 2: assemble the shared timeline in the sample domain (avoids ms/sample rounding drift).
  const leadingSamples = msToSamples(LEADING_SILENCE_MS, TARGET_SAMPLE_RATE);
  const trailingSamples = msToSamples(TRAILING_SILENCE_MS, TARGET_SAMPLE_RATE);

  let cursorSamples = leadingSamples;
  const turnRecords = [];
  for (const snip of snippets) {
    const startSamples = cursorSamples;
    const endSamples = startSamples + snip.samples.length;
    turnRecords.push({
      index: snip.index,
      speaker: snip.speaker,
      channel: snip.speaker === 'me' ? 'mic' : 'speaker',
      text: snip.text,
      startMs: samplesToMs(startSamples, TARGET_SAMPLE_RATE),
      endMs: samplesToMs(endSamples, TARGET_SAMPLE_RATE),
      startSamples,
      endSamples,
    });
    const gapSamples = msToSamples(snip.gapMs, TARGET_SAMPLE_RATE);
    cursorSamples = endSamples + gapSamples;
  }
  const totalSamples = cursorSamples + trailingSamples;

  const micBuf = new Int16Array(totalSamples);
  const speakerBuf = new Int16Array(totalSamples);
  for (let i = 0; i < snippets.length; i++) {
    const snip = snippets[i];
    const record = turnRecords[i];
    const target = snip.speaker === 'me' ? micBuf : speakerBuf;
    target.set(snip.samples, record.startSamples);
  }

  // Write outputs.
  mkdirSync(outDir, { recursive: true });
  const micFileName = `${name}.mic.wav`;
  const speakerFileName = `${name}.speaker.wav`;
  const timelineFileName = `${name}.timeline.json`;
  const micPath = path.join(outDir, micFileName);
  const speakerPath = path.join(outDir, speakerFileName);
  const timelinePath = path.join(outDir, timelineFileName);

  writeWav(micPath, micBuf, TARGET_SAMPLE_RATE);
  writeWav(speakerPath, speakerBuf, TARGET_SAMPLE_RATE);

  const totalDurationMs = samplesToMs(totalSamples, TARGET_SAMPLE_RATE);

  const timeline = {
    name,
    generatedAt: new Date().toISOString(),
    model,
    voices,
    sampleRate: TARGET_SAMPLE_RATE,
    totalDurationMs,
    files: { mic: micFileName, speaker: speakerFileName },
    turns: turnRecords.map((r) => ({
      index: r.index,
      speaker: r.speaker,
      channel: r.channel,
      text: r.text,
      startMs: r.startMs,
      endMs: r.endMs,
    })),
  };
  writeFileSync(timelinePath, `${JSON.stringify(timeline, null, 2)}\n`, 'utf8');

  console.log('');
  console.log('Summary:');
  console.log(`  total duration : ${formatDuration(totalDurationMs)} (${totalDurationMs} ms)`);
  console.log(`  mic file       : ${micPath}`);
  console.log(`  speaker file   : ${speakerPath}`);
  console.log(`  timeline file  : ${timelinePath}`);
  console.log(`  API calls made : ${apiCallCount} (cache hits: ${cacheHitCount})`);
}

try {
  main();
} catch (err) {
  console.error(`ERROR: ${err && err.message ? err.message : err}`);
  process.exit(1);
}
