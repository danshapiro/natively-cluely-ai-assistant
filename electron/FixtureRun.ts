import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { isFixtureMode, getLastFixtureCaptures } from './audio/captureFactory';
import { parseWavFile } from './audio/FixtureCapture';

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
//   5. wait IAGO_FIXTURE_DRAIN_MS for trailing STT/dynamic-action activity
//   6. appState.endMeeting() — real teardown + persistence
//   7. brief grace window for background meeting-save, then quit

const DEFAULT_DRAIN_MS = 10000;
const DEFAULT_TIMEOUT_PADDING_MS = 120000;
const POST_END_MEETING_GRACE_MS = 3000;

interface FixtureRunAppState {
    startMeeting(metadata?: unknown): Promise<void>;
    endMeeting(): Promise<void>;
}

let logStream: fs.WriteStream | null = null;
let runStarted = false;

// Per-speaker transcript tallies for the run_end summary.
const transcriptTotals: Record<string, { finals: number; interims: number }> = {};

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

function waitForFixtureCompletion(): Promise<void> {
    const { mic, system } = getLastFixtureCaptures();
    const pending: Array<Promise<void>> = [];

    if (mic) {
        pending.push(new Promise<void>((resolve) => {
            mic.once('fixture_complete', () => {
                fixtureLog('capture_complete', { channel: 'mic' });
                resolve();
            });
        }));
    }
    if (system) {
        pending.push(new Promise<void>((resolve) => {
            system.once('fixture_complete', () => {
                fixtureLog('capture_complete', { channel: 'system' });
                resolve();
            });
        }));
    }

    if (pending.length === 0) {
        // Captures haven't been constructed yet (startMeeting's audio init is
        // async — see main.ts). Poll briefly until captureFactory records them,
        // then attach the real listeners above.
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

    return Promise.all(pending).then(() => {});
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

    fixtureLog('run_start', {
        micPath,
        speakerPath,
        mode: modeKindEnv || null,
        sttProvider: sttProviderEnv || null,
        drainMs,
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
        if (sttProviderEnv) {
            try {
                // eslint-disable-next-line @typescript-eslint/no-var-requires
                const { CredentialsManager } = require('./services/CredentialsManager');
                CredentialsManager.getInstance().setSttProvider(sttProviderEnv);
                fixtureLog('stt_provider_set', { provider: sttProviderEnv });
            } catch (e) {
                fixtureLog('error', { stage: 'stt_provider_set', message: (e as Error)?.message });
            }
        }

        if (modeKindEnv) {
            try {
                // eslint-disable-next-line @typescript-eslint/no-var-requires
                const { ModesManager, MODE_TEMPLATES } = require('./services/ModesManager');
                // eslint-disable-next-line @typescript-eslint/no-var-requires
                const { normalizeModeKind, modeKindToTemplateType } = require('./services/modes/ModeKind');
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
                    // seeds prompt/settings/sections from FACTORY_MODE_PRESETS.
                    const templateType = modeKindToTemplateType(kind);
                    const label = MODE_TEMPLATES.find(
                        (t: { type: string; label: string }) => t.type === templateType,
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

        await appState.startMeeting();
        fixtureLog('meeting_started', {});

        await waitForFixtureCompletion();
        fixtureLog('playback_complete', {});

        await new Promise((resolve) => setTimeout(resolve, drainMs));

        await appState.endMeeting();
        fixtureLog('meeting_ended', {});

        // Brief grace window for endMeeting()'s background teardown (STT
        // drain + intelligenceManager.stopMeeting() persistence) to land
        // before we quit. There is no public completion signal to await here
        // (see report — this is the one place we settle for a fixed delay).
        await new Promise((resolve) => setTimeout(resolve, POST_END_MEETING_GRACE_MS));

        fixtureLog('run_end', { status: 'ok', totals: transcriptTotals });
        await finish(0);
    } catch (e) {
        fixtureLog('error', { stage: 'run', message: (e as Error)?.message || String(e) });
        fixtureLog('run_end', { status: 'error', totals: transcriptTotals });
        await finish(1);
    }
}
