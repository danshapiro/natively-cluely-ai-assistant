import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { isFixtureMode, getLastFixtureCaptures, waitForFixtureChannelCompletion } from './audio/captureFactory';
import { parseWavFile } from './audio/FixtureCapture';
import { isDiscoveryFixtureMode } from './audio/discoveryFixtureProbes';

// Dev-only "fixture playback mode" autorun driver + JSONL logger.
//
// Fully opt-in: every function here is a no-op unless IAGO_FIXTURE_MIC,
// IAGO_FIXTURE_SPEAKER, and IAGO_FIXTURE_AUTORUN=1 are all set (and the app
// is unpackaged — see captureFactory.isFixtureMode()). Normal app operation
// (including fixture mode WITHOUT autorun, i.e. manual "Start Iago" against
// fixture captures) never touches this module's logging or lifecycle logic.
//
// Flow driven by initFixtureRun(appState):
//   1. optionally force the STT provider (IAGO_FIXTURE_STT)
//   2. optionally activate a mode by ModeKind (IAGO_FIXTURE_MODE)
//   3. appState.startMeeting() — real pipeline construction picks up
//      FixtureCapture instances via captureFactory (see main.ts)
//   4. wait for both fixture channels to finish playback ('fixture_complete')
//   5. drain until transcript quiescence AND no final-transcribe work remains,
//      with IAGO_FIXTURE_DRAIN_MS as a minimum floor and
//      IAGO_FIXTURE_DRAIN_MAX_MS as an overall cap (local-whisper can lag
//      real time on short fixtures; see drainUntilTranscriptQuiescence)
//   6. appState.endMeeting() — real teardown + persistence
//   7. await endMeeting's background teardown, then quit

const DEFAULT_DRAIN_MS = 10000;
const DEFAULT_QUIESCENCE_MS = 12000;
const DEFAULT_DRAIN_MAX_MS = 90000;
const DEFAULT_TIMEOUT_PADDING_MS = 120000;
// Cap on waiting for endMeeting()'s background teardown (waitForMeetingTeardown).
// The STT tail-final drain already happened above (drainUntilTranscriptQuiescence
// + endMeeting()'s own bounded waitForDrain), so all that's left here is a short
// settle for those accepted transcripts to flush to the JSONL. Teardown ALSO
// includes stopMeeting()'s post-call summary LLM ladder, which has no bound of
// its own and never completes in a keyless fixture environment -- an unbounded
// await here hung run_end (and the smoke test) forever. run_end must always be
// written, so this is a race against a cap, not an unbounded await.
const DEFAULT_TEARDOWN_WAIT_CAP_MS = 20000;

interface FixtureRunAppState {
    startMeeting(metadata?: unknown): Promise<void>;
    endMeeting(): Promise<void>;
    getPendingSttFinalCount(): number;
    waitForMeetingTeardown(): Promise<void>;
}

let logStream: fs.WriteStream | null = null;
let runStarted = false;

// Per-speaker transcript tallies for the run_end summary.
const transcriptTotals: Record<string, { finals: number; interims: number }> = {};

// Wall-clock of the most recent transcript event (interim OR final, including
// interims that were sampled OUT of the log). Drives quiescence-based draining:
// local-whisper lags real time, so "playback finished" does not mean "STT
// finished" — we drain until this stops advancing.
let lastTranscriptAtMs = 0;

function getLogPath(): string {
    if (process.env.IAGO_FIXTURE_LOG) return process.env.IAGO_FIXTURE_LOG;
    try {
        return path.join(app.getPath('userData'), 'fixture-run.jsonl');
    } catch {
        return path.join(process.cwd(), 'fixture-run.jsonl');
    }
}

function ensureLogStream(): fs.WriteStream {
    if (!logStream) {
        const logPath = getLogPath();
        try {
            fs.mkdirSync(path.dirname(logPath), { recursive: true });
        } catch {
            // best-effort — createWriteStream below will surface a real error if this matters
        }
        logStream = fs.createWriteStream(logPath, { flags: 'a', encoding: 'utf-8' });
        console.log(`[FixtureRun] Logging to ${logPath}`);
    }
    return logStream;
}

/**
 * Append one JSONL line. Safety-netted with its own isFixtureMode() check so
 * that even if a call site's guard is ever missed, this is still a no-op in
 * normal operation.
 */
export function fixtureLog(type: string, fields: Record<string, unknown> = {}): void {
    if (!isFixtureMode()) return;
    try {
        const line = JSON.stringify({ ts: new Date().toISOString(), type, ...fields });
        ensureLogStream().write(line + '\n');
    } catch (e) {
        console.error('[FixtureRun] Failed to write log line:', e);
    }
}

function flushLog(): Promise<void> {
    return new Promise((resolve) => {
        if (!logStream) {
            resolve();
            return;
        }
        logStream.end(() => resolve());
    });
}

export function isFixtureAutorun(): boolean {
    return isFixtureMode() && process.env.IAGO_FIXTURE_AUTORUN === '1';
}

/**
 * Fixture-gated STT provider override (IAGO_FIXTURE_STT). MUST run at the
 * same early point as key seeding — right after CredentialsManager.init(),
 * BEFORE prewarmSttProviders() — because the prewarm pool (AppState.googleSTT /
 * googleSTT_User) is not keyed by provider: setupSystemAudioPipeline() only
 * constructs instances when the fields are null, so a provider change AFTER
 * prewarm leaves the meeting wired to stale instances of the old provider
 * (the exact Bug-1 failure: Deepgram instances prewarmed, local-whisper set
 * later, meeting audio flowed to dead Deepgram sockets). The only other
 * provider-change path (the set-stt-provider IPC) always follows with
 * reconfigureSttProvider(), which nulls + recreates — the early override
 * closes the one remaining mismatch window.
 */
export function applyFixtureSttProviderOverride(): void {
    if (!isFixtureMode()) return;
    const provider = process.env.IAGO_FIXTURE_STT;
    if (!provider) return;
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { CredentialsManager } = require('./services/CredentialsManager');
        CredentialsManager.getInstance().setSttProvider(provider);
        fixtureLog('stt_provider_set', { provider, appliedAt: 'pre-prewarm' });
    } catch (e) {
        fixtureLog('error', { stage: 'stt_provider_set', message: (e as Error)?.message });
    }
}

/**
 * Fixture-gated STT credential seeding. The fixture userData dir is fresh
 * (fixtureUserData.ts isolates it), so CredentialsManager has no stored STT
 * keys — and unlike the LLM side (ProcessingHelper reads OPENAI_API_KEY etc.
 * from process.env directly), the STT key getters are pure stored-credential
 * reads with NO env fallback. Without seeding, createSTTProvider() would fall
 * back to GoogleSTT for every keyed provider.
 *
 * Called from initializeApp() in main.ts right after CredentialsManager.init()
 * (env-guarded there too), BEFORE prewarmSttProviders() constructs providers.
 * Only fills EMPTY stored fields — never overwrites an explicitly configured
 * key in a reused fixture userData dir. Writes persist to the fixture
 * userData's credentials store only (hermetic).
 */
export function seedFixtureSttCredentialsFromEnv(): void {
    if (!isFixtureMode()) return;
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { CredentialsManager } = require('./services/CredentialsManager');
        const cm = CredentialsManager.getInstance();
        const seeds: Array<{ provider: string; envVar: string; get: () => string | undefined; set: (k: string) => void }> = [
            { provider: 'openai', envVar: 'OPENAI_API_KEY', get: () => cm.getOpenAiSttApiKey(), set: (k) => cm.setOpenAiSttApiKey(k) },
            { provider: 'deepgram', envVar: 'DEEPGRAM_API_KEY', get: () => cm.getDeepgramApiKey(), set: (k) => cm.setDeepgramApiKey(k) },
            { provider: 'elevenlabs', envVar: 'ELEVENLABS_API_KEY', get: () => cm.getElevenLabsApiKey(), set: (k) => cm.setElevenLabsApiKey(k) },
            { provider: 'groq', envVar: 'GROQ_API_KEY', get: () => cm.getGroqSttApiKey(), set: (k) => cm.setGroqSttApiKey(k) },
            { provider: 'soniox', envVar: 'SONIOX_API_KEY', get: () => cm.getSonioxApiKey(), set: (k) => cm.setSonioxApiKey(k) },
        ];
        for (const seed of seeds) {
            const envValue = process.env[seed.envVar];
            if (envValue && !seed.get()) {
                seed.set(envValue);
                console.log(`[FixtureRun] Seeded ${seed.provider} STT key from ${seed.envVar} (fixture userData only).`);
            }
        }
        // google STT is path-based, not key-based: main.ts startup already falls
        // back to process.env.GOOGLE_APPLICATION_CREDENTIALS — no seeding needed.
    } catch (e) {
        console.error('[FixtureRun] STT credential seeding from env failed (non-fatal):', e);
    }
}

/**
 * Called from the (env-guarded) stt.on('transcript', ...) handler in main.ts
 * for BOTH channels. Logs every final segment; interim segments are tallied
 * but only sampled into the log (every 25th) to avoid flooding the JSONL
 * file with partial-result churn.
 */
export function recordTranscript(
    speaker: string,
    segment: { text: string; isFinal: boolean; confidence?: number },
): void {
    if (!isFixtureMode()) return;
    lastTranscriptAtMs = Date.now();
    const bucket = transcriptTotals[speaker] ?? (transcriptTotals[speaker] = { finals: 0, interims: 0 });
    if (segment.isFinal) {
        bucket.finals++;
        fixtureLog('transcript', {
            speaker,
            text: segment.text,
            isFinal: true,
            confidence: segment.confidence,
        });
    } else {
        bucket.interims++;
        if (bucket.interims % 25 === 1) {
            fixtureLog('transcript', {
                speaker,
                text: segment.text,
                isFinal: false,
                interim: true,
                interimCount: bucket.interims,
            });
        }
    }
}

/** Called from the (env-guarded) intelligenceManager.on('dynamic_action_emitted', ...) hook in main.ts. */
export function recordDynamicAction(action: {
    id?: string;
    actionType?: string;
    type?: string;
    matchedText?: string;
    evidence?: string;
    modeId?: string;
    sessionId?: string;
}): void {
    if (!isFixtureMode()) return;
    fixtureLog('dynamic_action', {
        id: action?.id,
        actionType: action?.actionType ?? action?.type,
        matchedText: action?.matchedText ?? action?.evidence,
        modeId: action?.modeId,
        sessionId: action?.sessionId,
    });
}

/**
 * Waits for BOTH fixture channels to finish playback. Built on
 * captureFactory's waitForFixtureChannelCompletion, which always tracks the
 * CURRENTLY ACTIVE FixtureCapture per channel -- not just whichever instance
 * exists at the moment this function is called. This matters because the
 * discovery-fixture scenario's HANDOFF continuation (discoveryOpenStt's
 * rebindMicrophoneCapture/rebindSystemAudioCapture, electron/main.ts)
 * destroys the initial per-channel capture built at meeting start and
 * constructs a REPLACEMENT mid-run (carrying the resolved pre-roll
 * startOffsetBytes). The old one-shot "attach a listener to whatever
 * getLastFixtureCaptures() returns, once" approach hung forever in that case:
 * the destroyed original's listener is stripped by destroy() without ever
 * firing 'fixture_complete', while the replacement's own completion had
 * nothing listening to it. The normal (non-discovery) dnd-smoke flow builds
 * exactly one capture per channel for the whole meeting, so this is a
 * strict superset of the old behavior -- no change there.
 */
function waitForFixtureCompletion(): Promise<void> {
    const { mic, system } = getLastFixtureCaptures();

    if (!mic && !system) {
        // Neither channel's capture has been constructed yet (startMeeting's
        // audio init is async — see main.ts). Poll briefly until
        // captureFactory records at least one, then fall through to the real
        // per-channel wait below (itself robust to whichever channel appears
        // first, and to later replacement).
        return new Promise<void>((resolve, reject) => {
            const start = Date.now();
            const poll = () => {
                const latest = getLastFixtureCaptures();
                if (latest.mic || latest.system) {
                    waitForFixtureCompletion().then(resolve, reject);
                    return;
                }
                if (Date.now() - start > 30000) {
                    reject(new Error('FixtureRun: no FixtureCapture instances were constructed within 30s of startMeeting()'));
                    return;
                }
                setTimeout(poll, 200);
            };
            poll();
        });
    }

    return Promise.all([
        waitForFixtureChannelCompletion('mic').then(() => {
            fixtureLog('capture_complete', { channel: 'mic' });
        }),
        waitForFixtureChannelCompletion('system').then(() => {
            fixtureLog('capture_complete', { channel: 'system' });
        }),
    ]).then(() => {});
}

function computeHardTimeoutMs(micPath: string, speakerPath: string): number {
    const override = Number(process.env.IAGO_FIXTURE_TIMEOUT_MS);
    if (override > 0) return override;
    try {
        const micDurationMs = (parseWavFile(micPath).data.length / 2 / 16000) * 1000;
        const speakerDurationMs = (parseWavFile(speakerPath).data.length / 2 / 16000) * 1000;
        return Math.max(micDurationMs, speakerDurationMs) + DEFAULT_TIMEOUT_PADDING_MS;
    } catch {
        // Parsing failure here is non-fatal — startMeeting() will surface the
        // real error via FixtureCapture's constructor throw. Fall back to a
        // conservative cap so the run doesn't hang forever either way.
        return DEFAULT_TIMEOUT_PADDING_MS * 5;
    }
}

/**
 * Fixture self-sufficiency: when the resolved STT provider is local-whisper
 * and the required model isn't cached (fresh fixture userData never has one),
 * download it BEFORE the meeting starts. Reuses the exact mechanism of the
 * 'local-whisper-start-download' IPC handler: a throwaway whisperWorker whose
 * init (env.allowRemoteModels=true) fetches the model into the cache, then
 * posts 'ready'. Pre-downloading also removes the concurrent-download race
 * two live STT workers hit when both cold-fetch the same model at meeting
 * start (the observed "model not found" first error). Bounded by the
 * caller's overall hard timeout. Failure is logged and non-fatal — the live
 * workers would retry the fetch themselves.
 */
async function ensureFixtureWhisperModels(): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { CredentialsManager } = require('./services/CredentialsManager');
    if (CredentialsManager.getInstance().getSttProvider() !== 'local-whisper') return;

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { SettingsManager } = require('./services/SettingsManager');
    const sm = SettingsManager.getInstance();
    // Mirror createSTTProvider's model resolution (global + per-channel overrides).
    const modelIds = new Set<string>([sm.get('localWhisperModel') ?? 'Xenova/whisper-small.en']);
    if (sm.get('localWhisperPerChannelEnabled')) {
        const mic = sm.get('localWhisperModelMic');
        const sys = sm.get('localWhisperModelSystem');
        if (mic) modelIds.add(mic);
        if (sys) modelIds.add(sys);
    }

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { isModelCached } = require('./audio/whisper/modelManager');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { resolveInferenceConfig, buildWorkerInitMessage } = require('./audio/whisper/inferenceConfig');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { resolveWhisperWorkerPath } = require('./audio/whisper/workerPathResolver');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { Worker } = require('worker_threads');
    const { dtype } = resolveInferenceConfig();

    for (const modelId of modelIds) {
        if (isModelCached(modelId, dtype)) continue;
        fixtureLog('whisper_model_download_start', { modelId });
        try {
            await new Promise<void>((resolve, reject) => {
                const w = new Worker(resolveWhisperWorkerPath());
                const done = (err?: Error) => {
                    w.terminate();
                    err ? reject(err) : resolve();
                };
                w.on('message', (msg: { type: string; message?: string; progress?: number }) => {
                    if (msg.type === 'ready') done();
                    else if (msg.type === 'error') done(new Error(msg.message || 'model download failed'));
                });
                w.on('error', (err: Error) => done(err));
                w.postMessage(buildWorkerInitMessage(modelId));
            });
            fixtureLog('whisper_model_download_complete', { modelId });
        } catch (e) {
            fixtureLog('error', {
                stage: 'whisper_model_download',
                modelId,
                message: (e as Error)?.message || String(e),
            });
        }
    }
}

/**
 * Post-playback drain: wait for transcript QUIESCENCE and for every final
 * dispatched to local-whisper to settle. Transcript age alone is not a
 * backlog signal: a serial worker can spend 6-15s+ on each queued final with
 * no transcript event between results. The Windows dnd-smoke trace proved
 * the old 12s quiescence condition fired while four finals were still owed.
 *
 * Semantics: total drain = max(DRAIN_MS floor, time until no transcript
 * event — interim or final — for QUIESCENCE_MS AND pending finals == 0),
 * capped at DRAIN_MAX_MS.
 * Returns the drain_complete fields for logging.
 */
async function drainUntilTranscriptQuiescence(
    drainFloorMs: number,
    getPendingFinalCount: () => number,
): Promise<{
    reason: 'quiescence' | 'cap' | 'floor';
    waitedMs: number;
    lastTranscriptAgeMs: number;
    pendingFinalCount: number;
}> {
    const quiescenceMs = Number(process.env.IAGO_FIXTURE_QUIESCENCE_MS) > 0
        ? Number(process.env.IAGO_FIXTURE_QUIESCENCE_MS) : DEFAULT_QUIESCENCE_MS;
    const capMs = Number(process.env.IAGO_FIXTURE_DRAIN_MAX_MS) > 0
        ? Number(process.env.IAGO_FIXTURE_DRAIN_MAX_MS) : DEFAULT_DRAIN_MAX_MS;
    const POLL_MS = 500;
    const startedAt = Date.now();

    for (;;) {
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        const now = Date.now();
        const waitedMs = now - startedAt;
        // No transcript ever (e.g. silent fixture) counts as quiescent from
        // the start of the drain, so the floor is the only wait.
        const lastTranscriptAgeMs = lastTranscriptAtMs > 0 ? now - lastTranscriptAtMs : waitedMs;
        const pendingFinalCount = Math.max(0, getPendingFinalCount());

        if (waitedMs >= capMs) {
            return { reason: 'cap', waitedMs, lastTranscriptAgeMs, pendingFinalCount };
        }
        if (
            waitedMs >= drainFloorMs
            && lastTranscriptAgeMs >= quiescenceMs
            && pendingFinalCount === 0
        ) {
            // 'floor': quiescence was already satisfied when the floor expired
            // (the floor was the binding constraint). 'quiescence': we waited
            // beyond the floor for transcripts to go quiet.
            const reason = waitedMs < drainFloorMs + POLL_MS ? 'floor' : 'quiescence';
            return { reason, waitedMs, lastTranscriptAgeMs, pendingFinalCount };
        }
    }
}

/**
 * Entry point, called once from app.whenReady() in main.ts. No-op unless
 * fixture autorun mode is fully enabled (see isFixtureAutorun()).
 */
export async function initFixtureRun(appState: FixtureRunAppState): Promise<void> {
    if (!isFixtureAutorun()) return;
    if (runStarted) return;
    runStarted = true;

    const micPath = process.env.IAGO_FIXTURE_MIC || '';
    const speakerPath = process.env.IAGO_FIXTURE_SPEAKER || '';
    const modeKindEnv = process.env.IAGO_FIXTURE_MODE;
    const sttProviderEnv = process.env.IAGO_FIXTURE_STT;
    const drainMs = Number(process.env.IAGO_FIXTURE_DRAIN_MS) > 0 ? Number(process.env.IAGO_FIXTURE_DRAIN_MS) : DEFAULT_DRAIN_MS;

    // Diagnostic snapshot so a failed run is explainable from the JSONL alone.
    // Key PRESENCE booleans only — never key values. resolvedSttProvider is
    // the provider the pipeline will actually use if IAGO_FIXTURE_STT is
    // unset (getSttProvider() self-heals 'none' → deepgram-if-keyed, else
    // local-whisper; the write lands in the fixture userData only).
    let userDataPath: string | null = null;
    try { userDataPath = app.getPath('userData'); } catch { /* pre-ready edge — leave null */ }
    let resolvedSttProvider: string | null = null;
    const keyPresence: Record<string, boolean> = {};
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { CredentialsManager } = require('./services/CredentialsManager');
        const cm = CredentialsManager.getInstance();
        resolvedSttProvider = cm.getSttProvider();
        keyPresence.openAiSttKey = !!cm.getOpenAiSttApiKey();
        keyPresence.deepgramKey = !!cm.getDeepgramApiKey();
        keyPresence.elevenLabsKey = !!cm.getElevenLabsApiKey();
        keyPresence.groqSttKey = !!cm.getGroqSttApiKey();
        keyPresence.sonioxKey = !!cm.getSonioxApiKey();
        keyPresence.googleServiceAccount = !!(cm.getGoogleServiceAccountPath() || process.env.GOOGLE_APPLICATION_CREDENTIALS);
        // LLM side (summaries / titles): ProcessingHelper falls back to env
        // directly, so report stored-or-env presence per provider.
        keyPresence.llmGemini = !!(cm.getGeminiApiKey() || process.env.GEMINI_API_KEY);
        keyPresence.llmOpenai = !!(cm.getOpenaiApiKey() || process.env.OPENAI_API_KEY);
        keyPresence.llmClaude = !!(cm.getClaudeApiKey() || process.env.CLAUDE_API_KEY);
        keyPresence.llmGroq = !!(cm.getGroqApiKey() || process.env.GROQ_API_KEY);
    } catch (e) {
        fixtureLog('error', { stage: 'run_start_diagnostics', message: (e as Error)?.message });
    }

    fixtureLog('run_start', {
        micPath,
        speakerPath,
        mode: modeKindEnv || null,
        sttProvider: sttProviderEnv || null,
        resolvedSttProvider,
        userDataPath,
        keyPresence,
        drainMs,
        quiescenceMs: Number(process.env.IAGO_FIXTURE_QUIESCENCE_MS) > 0
            ? Number(process.env.IAGO_FIXTURE_QUIESCENCE_MS) : DEFAULT_QUIESCENCE_MS,
        drainMaxMs: Number(process.env.IAGO_FIXTURE_DRAIN_MAX_MS) > 0
            ? Number(process.env.IAGO_FIXTURE_DRAIN_MAX_MS) : DEFAULT_DRAIN_MAX_MS,
    });

    let hardTimeout: NodeJS.Timeout | null = null;
    let finished = false;

    const finish = async (exitCode: number): Promise<void> => {
        if (finished) return;
        finished = true;
        if (hardTimeout) clearTimeout(hardTimeout);
        await flushLog();
        process.exitCode = exitCode;
        app.exit(exitCode);
    };

    try {
        // NOTE: the IAGO_FIXTURE_STT provider override is NOT applied here.
        // It must happen before prewarmSttProviders() constructs STT instances,
        // so main.ts calls applyFixtureSttProviderOverride() in the early
        // startup block (right after CredentialsManager.init()) — see Bug 1:
        // a post-prewarm override left the meeting wired to stale provider
        // instances. run_start's resolvedSttProvider (above) reflects it.

        if (modeKindEnv) {
            try {
                // eslint-disable-next-line @typescript-eslint/no-var-requires
                const { ModesManager } = require('./services/ModesManager');
                // eslint-disable-next-line @typescript-eslint/no-var-requires
                const { normalizeModeKind, modeKindToTemplateType } = require('./services/modes/ModeKind');
                // eslint-disable-next-line @typescript-eslint/no-var-requires
                const { FACTORY_MODE_PRESETS } = require('./services/modes/factoryModePresets');
                const kind = normalizeModeKind(modeKindEnv);
                const modesManager = ModesManager.getInstance();
                let match = modesManager.getModes().find(
                    (m: { modeKind?: string; templateType?: string }) => m.modeKind === kind || m.templateType === kind,
                );
                if (!match) {
                    // Fresh dev userData only seeds the General mode (ensureSeeded()).
                    // Self-sufficiency: create the mode from its factory preset via the
                    // same API the modes:create IPC handler uses — createMode() delegates
                    // to createModeFromPreset({ presetId: templateType, ... }), which
                    // seeds prompt/settings/sections from FACTORY_MODE_PRESETS. The
                    // activation label is resolved from the same factory catalog
                    // (the retired MODE_TEMPLATES table was a duplicate of it).
                    const templateType = modeKindToTemplateType(kind);
                    const label = FACTORY_MODE_PRESETS.find(
                        (p: { templateType: string; label: string }) => p.templateType === templateType,
                    )?.label ?? templateType;
                    match = modesManager.createMode({ name: label, templateType });
                    fixtureLog('mode_created', {
                        modeKind: kind,
                        templateType,
                        modeId: match.id,
                        modeName: match.name,
                    });
                }
                modesManager.setActiveMode(match.id);
                fixtureLog('mode_set', { modeKind: kind, modeId: match.id, modeName: match.name });
            } catch (e) {
                // Creation/activation failure is non-fatal — log and proceed without a mode.
                fixtureLog('error', { stage: 'mode_set', message: (e as Error)?.message });
            }
        }

        const hardTimeoutMs = computeHardTimeoutMs(micPath, speakerPath);
        hardTimeout = setTimeout(() => {
            fixtureLog('run_end', { status: 'timeout', totals: transcriptTotals });
            void finish(1);
        }, hardTimeoutMs);

        // local-whisper self-sufficiency: download missing model(s) BEFORE the
        // meeting so the STT workers load from cache instead of cold-fetching
        // (bounded by the hard timeout armed above).
        await ensureFixtureWhisperModels();

        // Task 4.7 (design Section 8, discovery-fixture smoke scenario):
        // FixtureRun's autorun normally calls startMeeting() with no
        // metadata, so reconfigureAudio() never sees the 'auto' sentinel and
        // discovery is never armed at all -- every OTHER fixture scenario
        // wants that (a pinned/default device, no discovery). Only when
        // discovery-fixture mode is active (IAGO_FIXTURE_DISCOVERY_CANDIDATES
        // set alongside the base fixture env vars) do we force both sides to
        // 'auto', so the N-candidate race actually runs.
        const meetingMetadata = isDiscoveryFixtureMode()
          ? { audio: { inputDeviceId: 'auto', outputDeviceId: 'auto' } }
          : undefined;
        await appState.startMeeting(meetingMetadata);
        fixtureLog('meeting_started', {});

        await waitForFixtureCompletion();
        fixtureLog('playback_complete', {});

        // Drain until transcript quiescence AND both local-whisper workers
        // report zero queued/in-flight finals. The cap remains the safety
        // bound for a stuck worker.
        const drain = await drainUntilTranscriptQuiescence(
            drainMs,
            () => appState.getPendingSttFinalCount(),
        );
        fixtureLog('drain_complete', {
            reason: drain.reason,
            waitedMs: drain.waitedMs,
            lastTranscriptAgeMs: drain.lastTranscriptAgeMs,
            pendingFinalCount: drain.pendingFinalCount,
        });

        await appState.endMeeting();
        // endMeeting intentionally returns after starting its background STT
        // drain/persistence IIFE so the live UI remains responsive. The STT
        // tail-final drain already happened above (drainUntilTranscriptQuiescence
        // + endMeeting()'s own bounded waitForDrain), so this is a short settle
        // for those accepted transcripts to flush to the JSONL -- NOT an
        // unbounded wait. Teardown also includes stopMeeting()'s post-call
        // summary LLM ladder, which has no bound of its own and never
        // completes in a keyless fixture environment, so we race the real
        // teardown against a bounded cap rather than awaiting it directly.
        // run_end must ALWAYS be written -- a hung teardown must not prevent it.
        const teardownWaitCapMs = Number(process.env.IAGO_FIXTURE_TEARDOWN_WAIT_MS) > 0
            ? Number(process.env.IAGO_FIXTURE_TEARDOWN_WAIT_MS) : DEFAULT_TEARDOWN_WAIT_CAP_MS;
        const teardownOutcome = await Promise.race([
            appState.waitForMeetingTeardown().then((): 'completed' => 'completed'),
            new Promise<'timed-out'>((resolve) => {
                const teardownCapTimer = setTimeout(() => resolve('timed-out'), teardownWaitCapMs);
                (teardownCapTimer as any).unref?.();
            }),
        ]);
        fixtureLog('meeting_ended', { teardown: teardownOutcome });

        fixtureLog('run_end', { status: 'ok', totals: transcriptTotals });
        await finish(0);
    } catch (e) {
        fixtureLog('error', { stage: 'run', message: (e as Error)?.message || String(e) });
        fixtureLog('run_end', { status: 'error', totals: transcriptTotals });
        await finish(1);
    }
}
