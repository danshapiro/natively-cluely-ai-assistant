import { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, shell, systemPreferences, screen, desktopCapturer, crashReporter } from "electron"
import "./appIdentity"
// Dev-only fixture playback mode: redirect userData BEFORE anything reads it
// (per-userData single-instance lock, CredentialsManager's module-scope
// credential paths, SettingsManager, DB). Must come AFTER "./appIdentity",
// which unconditionally rebinds userData at module scope. No-op unless
// IAGO_FIXTURE_MIC + IAGO_FIXTURE_SPEAKER are set and the app is unpackaged.
import "./fixtureUserData"
import * as crypto from "crypto"
import path from "path"
import os from "os"
import fs from "fs"
import util from "util"
import dns from "dns"
import { SystemAudioHealthClassifier } from "./audio/systemAudioHealthClassifier.mjs"
import { autoUpdater } from "electron-updater"

if (!app.isPackaged) {
  require('dotenv').config();
}

// Native crash-dump capture for dev/fixture runs ONLY (unpackaged). The
// 2026-07-19 fixture-smoke run died with a NATIVE abort (exit 0xFFFF7003)
// and crashpad logged "not connected" -- no handler was running, so no
// minidump was written and the faulting module (suspected: onnxruntime
// DirectML teardown racing a worker_threads terminate()) could not be
// identified. Starting the crashReporter locally (uploadToServer: false, no
// submitURL) spins up the crashpad handler so any repro leaves a .dmp under
// app.getPath('crashDumps') for triage. Deliberately NOT enabled for
// packaged/production builds -- zero behavior change there.
if (!app.isPackaged) {
  try {
    crashReporter.start({
      uploadToServer: false,
      compress: true,
    });
    console.log(`[Main] crashReporter enabled (local dumps only) -> ${app.getPath('crashDumps')}`);
  } catch (err) {
    console.warn('[Main] crashReporter.start failed (non-fatal):', err);
  }
}


/**
 * Whether THIS build carries a real Developer ID signature.
 *
 * The signed release path (`electron-builder.signed.cjs`) bakes
 * `iagoSigned: true` into the packaged app's package.json via
 * `extraMetadata`. The default/dev build leaves it absent. We read the flag
 * once from the bundled package.json (inside the asar) and cache it.
 *
 * This is the "build flag" half of the auto-install gate — see canAutoInstall().
 */
let _cachedSignedBuild: boolean | null = null
function isSignedBuild(): boolean {
  if (_cachedSignedBuild !== null) return _cachedSignedBuild
  try {
    const pkgPath = path.join(app.getAppPath(), 'package.json')
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
    _cachedSignedBuild = pkg?.iagoSigned === true
  } catch {
    _cachedSignedBuild = false
  }
  return _cachedSignedBuild
}

/**
 * Whether this build can perform a real in-place auto-install + relaunch.
 *
 *  - Dev (not packaged): never — electron-updater no-ops in dev anyway.
 *  - Windows / Linux packaged: yes — NSIS/AppImage updaters relaunch fine
 *    without a macOS-style code signature.
 *  - macOS packaged: only when signed — Squirrel.Mac refuses to swap and
 *    relaunch an app that lacks a valid Developer ID signature, so an unsigned
 *    macOS build must fall back to the manual "open the download" flow.
 */
function canAutoInstall(): boolean {
  if (!app.isPackaged) return false
  if (process.platform === 'darwin') return isSignedBuild()
  return true
}

const AUTO_UPDATES_ENABLED = false

// Handle stdout/stderr errors at the process level to prevent EIO crashes
// This is critical for Electron apps that may have their terminal detached
process.stdout?.on?.('error', () => { });
process.stderr?.on?.('error', () => { });

process.on('uncaughtException', (err) => {
  logToFile('[CRITICAL] Uncaught Exception: ' + redactArgsForLog([err]));
});

process.on('unhandledRejection', (reason, promise) => {
  logToFile('[CRITICAL] Unhandled Rejection: ' + redactArgsForLog([reason]));
});

// CQ-04 fix: do NOT call app.getPath() at module load time.
// app.getPath('documents') is not guaranteed to be available before app.whenReady().
// Use a lazy getter instead — the path is resolved on first logToFile() call.
let _logFile: string | null = null;
const getLogFile = (): string | null => {
  if (_logFile) return _logFile;
  try {
    _logFile = path.join(app.getPath('documents'), 'iago_debug.log');
    return _logFile;
  } catch {
    // app.ready not yet fired — return null, logToFile will skip silently
    return null;
  }
};

const originalLog = console.log;
const originalWarn = console.warn;
const originalError = console.error;

// Lazy redactor import — pulled at first call so this file can boot even if
// the redactor module fails to load (we fall back to a no-op transform).
let _redactForLog: ((args: unknown[]) => string) | null = null;
function redactArgsForLog(args: unknown[]): string {
  if (!_redactForLog) {
    try {
      _redactForLog = require('./utils/redactForLog').redactForLog;
    } catch {
      _redactForLog = (xs: unknown[]) => xs.map(a => (a instanceof Error ? a.stack || a.message : (typeof a === 'object' ? JSON.stringify(a) : String(a)))).join(' ');
    }
  }
  return _redactForLog!(args);
}

/**
 * Wraps a promise with a timeout. If the promise doesn't resolve within `ms`
 * milliseconds, rejects with an error whose message contains `tag`. This
 * prevents desktopCapturer.getSources (which can block indefinitely on TCC
 * dialogs or slow API responses) from hanging the Electron main process.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, tag: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`[withTimeout] ${tag} timed out after ${ms}ms`));
    }, ms);
    promise
      .then((value) => {
        clearTimeout(timer);
        resolve(value);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

/** Maximum log file size before rotation (10 MB). */
const LOG_MAX_BYTES = 10 * 1024 * 1024;

function logToFile(msg: string) {
  try {
    const logFile = getLogFile();
    // If the app isn't ready yet (path not available), skip silently.
    if (!logFile) return;

    // P2-1: rotate the log file when it exceeds LOG_MAX_BYTES so that long-running
    // sessions (or meetings with dense transcripts) don't fill the user's disk.
    // The previous log is kept as .log.1 for one-generation rollover.
    try {
      const stat = fs.statSync(logFile);
      if (stat.size >= LOG_MAX_BYTES) {
        const rotated = logFile + '.1';
        if (fs.existsSync(rotated)) fs.unlinkSync(rotated);
        fs.renameSync(logFile, rotated);
      }
    } catch {
      // statSync throws if the file doesn't exist yet — that's fine
    }
    fs.appendFileSync(logFile, new Date().toISOString() + ' ' + msg + '\n');
  } catch (e) {
    // Ignore logging errors
  }
}

async function ensureMacMicrophoneAccess(context: string): Promise<boolean> {
  if (process.platform !== 'darwin') return true;

  try {
    const currentStatus = systemPreferences.getMediaAccessStatus('microphone');
    console.log(`[Main] macOS microphone permission before ${context}: ${currentStatus}`);

    if (currentStatus === 'granted') {
      return true;
    }

    const granted = await systemPreferences.askForMediaAccess('microphone');
    console.log(
      `[Main] macOS microphone permission request during ${context}: ${granted ? 'granted' : 'denied'}`
    );
    return granted;
  } catch (error) {
    console.error(`[Main] Failed to check macOS microphone permission during ${context}:`, error);
    return false;
  }
}

/**
 * Check macOS Screen Recording (kTCCServiceScreenCapture) permission status.
 *
 * Electron has no askForMediaAccess('screen') API — macOS only shows the TCC
 * dialog when the app actually calls a protected API (SCK / CoreAudio tap).
 * If the permission is 'denied', we cannot re-prompt; the user must re-enable
 * manually in System Settings → Privacy & Security → Screen Recording.
 *
 * Returns false only when the permission is explicitly 'denied'. All other
 * statuses ('granted', 'not-determined', 'restricted') return true because:
 *   - 'granted':         already allowed — nothing to do.
 *   - 'not-determined':  macOS will show the dialog when SCK/CoreAudio tap runs.
 *   - 'restricted':      managed device policy — nothing we can do programmatically.
 */
type MacScreenCaptureStatus = 'granted' | 'denied' | 'not-determined' | 'restricted';

type MacScreenCaptureCapability = {
  status: MacScreenCaptureStatus;
  capturable: boolean;
  effectiveDenied: boolean;
  sourceCount: number;
  message?: string;
  error?: string;
};

let latestSystemAudioPermissionWarning: string | null = null;

function rememberSystemAudioPermissionWarning(message: string): void {
  latestSystemAudioPermissionWarning = message;
}

function clearSystemAudioPermissionWarning(): void {
  latestSystemAudioPermissionWarning = null;
}

/**
 * B5: Whether the dev-mode TCC bypass is enabled.
 *
 * Pre-fix this bypass was unconditional in dev mode: every `npm run app:dev`
 * launch reported screen-capture status as `'granted'` regardless of the
 * actual TCC state. Production bugs (the dominant "permissions granted but
 * no transcription" failure mode) were invisible during local dev.
 *
 * Now opt-in: default OFF in dev so devs see the real TCC status; set
 * `IAGO_DEV_BYPASS_SCREEN_TCC=1` to restore the legacy bypass for
 * smooth daily development.
 */
function isDevTccBypassEnabled(): boolean {
  return !app.isPackaged && process.env.IAGO_DEV_BYPASS_SCREEN_TCC === '1';
}

function getMacScreenCaptureStatus(): MacScreenCaptureStatus {
  if (process.platform !== 'darwin') return 'granted';

  // B5: opt-in dev bypass — see isDevTccBypassEnabled() for rationale.
  if (isDevTccBypassEnabled()) {
    console.log('[Main] Dev TCC bypass enabled (IAGO_DEV_BYPASS_SCREEN_TCC=1) — reporting screen capture as granted');
    return 'granted';
  }

  try {
    return systemPreferences.getMediaAccessStatus('screen') as MacScreenCaptureStatus;
  } catch (error) {
    console.error('[Main] Failed to check screen recording permission:', error);
    return 'not-determined';
  }
}

async function resolveMacScreenCaptureCapability(context: string): Promise<MacScreenCaptureCapability> {
  const status = getMacScreenCaptureStatus();

  const isMac = process.platform === 'darwin';
  // B5: Mirror getMacScreenCaptureStatus's opt-in bypass policy. Default in
  // dev is to run the full capability resolution so devs see the real path.
  if (!isMac || isDevTccBypassEnabled()) {
    clearSystemAudioPermissionWarning();
    return { status, capturable: true, effectiveDenied: false, sourceCount: 0 };
  }

  if (isMac && status === 'restricted') {
    const message = formatPermissionMessage('mac-screen-recording-restricted');
    rememberSystemAudioPermissionWarning(message);
    return { status, capturable: false, effectiveDenied: true, sourceCount: 0, message };
  }

  if (status !== 'denied') {
    clearSystemAudioPermissionWarning();
    return { status, capturable: true, effectiveDenied: false, sourceCount: 0 };
  }

  try {
    const sources = await withTimeout(
      desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: 1, height: 1 },
      }),
      5000,
      `screen-capture-probe-timeout-${context}`,
    );
    const sourceCount = sources.filter((source) => source.id.startsWith('screen:')).length;
    const capturable = sourceCount > 0;

    if (capturable) {
      clearSystemAudioPermissionWarning();
      console.warn(`[Main] Screen Recording status is denied during ${context}, but capture probe succeeded; continuing without permission banner.`);
    } else {
      rememberSystemAudioPermissionWarning(formatPermissionMessage('screen-recording-denied'));
    }

    return { status, capturable, effectiveDenied: !capturable, sourceCount };
  } catch (error: any) {
    // Did the timeout fire?
    if (error?.message?.includes('screen-capture-probe-timeout')) {
      const message = formatPermissionMessage('screen-recording-denied');
      rememberSystemAudioPermissionWarning(message + ' (probe timed out)');
      console.warn(`[Main] Screen Recording capture probe timed out during ${context} — treating as denied.`);
      return { status, capturable: false, effectiveDenied: true, sourceCount: 0, message, error: error.message };
    }
    const errorMessage = error instanceof Error ? error.message : String(error);
    const message = formatPermissionMessage('screen-recording-denied');
    rememberSystemAudioPermissionWarning(message);
    console.warn(`[Main] Screen Recording capture probe failed during ${context}: ${errorMessage}`);
    return { status, capturable: false, effectiveDenied: true, sourceCount: 0, message, error: errorMessage };
  }
}

/**
 * Format a user-facing audio/permission message for the current platform.
 * macOS has TCC (Screen Recording, Microphone) panes under System Settings;
 * Windows has no equivalent for screen-capture (system audio loopback runs
 * via WASAPI without OS-level gating) and gates the microphone via
 * Settings → Privacy → Microphone. Reusing macOS copy on Windows is the
 * cross-contamination class behind issue #252.
 */
// Variants prefixed `mac-` are macOS-only and reference TCC / CoreAudio /
// ScreenCaptureKit concepts that don't exist on Windows. Call sites for those
// must themselves be gated behind `process.platform === 'darwin'` — the
// prefix makes that constraint visible during code review. Cross-platform
// variants have no prefix and branch internally on isMac.
type PermissionReason =
  | 'screen-recording-denied'
  | 'mac-screen-recording-restricted'
  | 'mac-screen-recording-revoked-rebuild'
  | 'mic-denied'
  | 'mic-zero-fill'
  | 'mac-same-device-input-output'
  | 'system-audio-stuck';
function formatPermissionMessage(reason: PermissionReason, extra?: { device?: string }): string {
  const isMac = process.platform === 'darwin';
  switch (reason) {
    case 'screen-recording-denied':
      return isMac
        ? 'Screen Recording permission denied. Interviewer audio will not be captured. Enable in System Settings → Privacy & Security → Screen Recording, then restart the app.'
        : 'System audio capture is unavailable. Interviewer audio will not be captured. Check your audio device routing in Settings and restart the meeting.';
    case 'mac-screen-recording-restricted':
      if (!isMac) return formatPermissionMessage('system-audio-stuck');
      return 'Screen Recording is restricted by device policy. Interviewer audio will not be captured. Contact your administrator to allow screen capture for Iago.';
    case 'mac-screen-recording-revoked-rebuild':
      // Defense-in-depth: even though all call sites must be darwin-gated
      // (the `mac-` prefix marks this constraint), if a future contributor
      // calls this from a cross-platform path we degrade gracefully rather
      // than leak macOS UI strings to Windows users.
      if (!isMac) return formatPermissionMessage('system-audio-stuck');
      return 'System audio is being captured but every sample is silent. This usually means macOS Screen Recording permission needs to be re-granted to this build of Iago. Open System Settings → Privacy & Security → Screen Recording, toggle Iago off and back on, then restart the app. (If you recently rebuilt or updated, the previous grant may not apply.)';
    case 'mic-denied':
      return isMac
        ? 'Microphone access denied. Please allow microphone access in System Settings → Privacy & Security → Microphone, then restart Iago.'
        : 'Microphone access denied. Please allow microphone access in Settings → Privacy → Microphone, then restart Iago.';
    case 'mic-zero-fill':
      return isMac
        ? 'Microphone is producing silent audio. Check that the device is unmuted and that macOS Microphone permission is granted to Iago in System Settings → Privacy & Security → Microphone.'
        : 'Microphone is producing silent audio. Check that the device is unmuted and that Iago has microphone access in Settings → Privacy → Microphone.';
    case 'mac-same-device-input-output':
      // Defense-in-depth: see comment on `mac-screen-recording-revoked-rebuild`.
      // The CoreAudio Process Tap same-device limitation is macOS-specific;
      // on Windows WASAPI loopback works fine on the same device as the mic.
      if (!isMac) return formatPermissionMessage('system-audio-stuck');
      return `Silent capture detected — input and output are the same device (${extra?.device ?? 'unknown'}). macOS cannot tap a device while it is also the active microphone. Switch input to built-in mic or output to built-in speakers.`;
    case 'system-audio-stuck':
      return 'No audio detected on system output for 8s. If your meeting app is using a different output device (Bluetooth headset, virtual cable, second monitor), switch it to your default output, or restart the meeting after switching.';
  }
}

console.log = (...args: any[]) => {
  logToFile('[LOG] ' + redactArgsForLog(args));
  try {
    originalLog.apply(console, args);
  } catch { }
};

console.warn = (...args: any[]) => {
  logToFile('[WARN] ' + redactArgsForLog(args));
  try {
    originalWarn.apply(console, args);
  } catch { }
};

console.error = (...args: any[]) => {
  logToFile('[ERROR] ' + redactArgsForLog(args));
  try {
    originalError.apply(console, args);
  } catch { }
};

import { initializeIpcHandlers } from "./ipcHandlers"
import { initFixtureRun, recordTranscript, recordDynamicAction, fixtureLog } from "./FixtureRun"
import { isFixtureMode } from "./audio/captureFactory"
import { WindowHelper } from "./WindowHelper"
import { SettingsWindowHelper } from "./SettingsWindowHelper"
import { ModelSelectorWindowHelper } from "./ModelSelectorWindowHelper"
import { CropperWindowHelper } from "./CropperWindowHelper"
import { MeetingPromptWindowHelper } from "./MeetingPromptWindowHelper"
import { ScreenshotHelper } from "./ScreenshotHelper"
import { KeybindManager } from "./services/KeybindManager"
import { ProcessingHelper } from "./ProcessingHelper"

import { IntelligenceManager } from "./IntelligenceManager"
import { SystemAudioCapture } from "./audio/SystemAudioCapture"
// Shape of the SystemAudioDeviceTruth 'resolved_device' event payload
// (SystemAudioCapture.ts's pollResolvedDevice) -- named here (rather than an
// inline object-literal return type) so waitForResolvedDeviceTruth's Promise
// generic has no embedded '{' for source-scanning tools to trip over.
type ResolvedDeviceTruth = { id: string; usedFallback: boolean };
import { MicrophoneCapture } from "./audio/MicrophoneCapture"
import { createMicrophoneCapture, createSystemAudioCapture } from "./audio/captureFactory"
import { AudioDevices } from "./audio/AudioDevices"
import { loadNativeModule } from "./audio/nativeModuleLoader"
import { GoogleSTT } from "./audio/GoogleSTT"
import { RestSTT } from "./audio/RestSTT"
import { DeepgramStreamingSTT } from "./audio/DeepgramStreamingSTT"
import { isIntelligenceFlagEnabled } from "./intelligence/intelligenceFlags"
import { SonioxStreamingSTT } from "./audio/SonioxStreamingSTT"
import { ElevenLabsStreamingSTT } from "./audio/ElevenLabsStreamingSTT"
import { OpenAIStreamingSTT, STT_GATEWAY_COVERAGE_WAIT_MS } from "./audio/OpenAIStreamingSTT"
import { ThemeManager } from "./ThemeManager"
import { RAGManager } from "./rag/RAGManager"
import { DatabaseManager } from "./db/DatabaseManager"
import { warmupIntentClassifier } from "./llm"
import { CODEX, EMBEDDINGS } from "./llm/modelRegistry"

/** Unified type for all STT providers with optional extended capabilities */
type STTProvider = (GoogleSTT | RestSTT | DeepgramStreamingSTT | SonioxStreamingSTT | ElevenLabsStreamingSTT | OpenAIStreamingSTT) & {
  finalize?: () => void;
  setAudioChannelCount?: (count: number) => void;
  notifySpeechEnded?: () => void;
  // LocalWhisperSTT-only: await any final-transcribe backlog left outstanding
  // after stop() (queued or in-flight in its per-channel worker). Absent on
  // every cloud provider (Google/Deepgram/Soniox/ElevenLabs/OpenAI all reply
  // to finalize()/stop() within ~100-300ms, well inside the fixed grace
  // window already in endMeeting()) -- callers must use the optional-chained
  // form (`stt?.waitForDrain?.(ms)`) so it's a no-op for them.
  waitForDrain?: (maxWaitMs: number) => Promise<void>;
  getPendingFinalCount?: () => number;
};

// Safety-bound cap for endMeeting()'s post-stop STT drain wait (see the
// waitForDrain() call site below). Not a target latency \u2014 the common case
// resolves in ~0-15s once the last queued whisper final lands. This only
// matters if the backlog is unusually deep or the worker is wedged; each
// individual transcribe already self-times-out via whisperWorker's
// TRANSCRIBE_TIMEOUT_MS (20s), so 30s covers one stuck final plus margin
// without blocking the Stop flow indefinitely.
const STT_DRAIN_MAX_MS = 30000;

type ScreenshotWindowMode = 'launcher' | 'overlay';

/** Payload for stt-status IPC events broadcast from main to renderer */
interface SttStatusPayload {
  // 'awaiting-audio' (B2) is the post-meeting-start / pre-verified-audio state:
  // STT WS may be connected but no isFinal transcript has arrived yet, so we
  // cannot honestly claim 'connected' in the UI. Renderers should display this
  // as a neutral "Listening for audio…" indicator, NOT green/active.
  state: 'connected' | 'reconnecting' | 'failed' | 'awaiting-audio';
  provider: string;
  error?: string;
  channel: 'user' | 'interviewer';
  reconnectAttempts?: number;
}

// Debug meeting-audio recording indicator payload (docs/designs/meeting-audio-recording.md).
// Mirrored structurally in preload.ts and src/types/electron.d.ts -- the
// renderer never imports from electron/*.
interface RecordingStatusPayload {
  recording: boolean;
  directory?: string;
}
type ScreenshotCaptureKind = 'full' | 'selective';

interface ScreenshotCaptureSession {
  captureKind: ScreenshotCaptureKind;
  wasMainWindowVisible: boolean;
  windowMode: ScreenshotWindowMode;
  wasSettingsVisible: boolean;
  wasModelSelectorVisible: boolean;
  overlayBounds: Electron.Rectangle | null;
  overlayDisplayId: number | null;
  restoreWithoutFocus: boolean;
}

// Premium: Knowledge modules loaded conditionally
let KnowledgeOrchestratorClass: any = null;
let KnowledgeDatabaseManagerClass: any = null;
// Phase 1: shared comp-evidence detector for transcript-aware intent routing.
let textHasCompEvidence: ((text: string) => boolean) | null = null;
try {
    KnowledgeOrchestratorClass = require('../premium/electron/knowledge/KnowledgeOrchestrator').KnowledgeOrchestrator;
    KnowledgeDatabaseManagerClass = require('../premium/electron/knowledge/KnowledgeDatabaseManager').KnowledgeDatabaseManager;
    textHasCompEvidence = require('../premium/electron/knowledge/NegotiationConversationTracker').textHasCompEvidence;
} catch {
    console.log('[Main] Knowledge modules not available — profile intelligence disabled.');
}

import { CredentialsManager } from "./services/CredentialsManager"
import { SettingsManager } from "./services/SettingsManager"
import { WindowBoundsStore } from "./services/WindowBoundsStore"
import { OneCLIGatewayService } from "./services/OneCLIGatewayService"
import { normalizeOneCLIMode } from "./services/onecliDetection"
import { PhoneMirrorService } from "./services/PhoneMirrorService"
import { setVerboseLoggingFlag } from "./verboseLog"
import { ReleaseNotesManager } from "./update/ReleaseNotesManager"
import { OllamaManager } from './services/OllamaManager'
import { decideToggle, decideDockTransition } from './services/toggleStateReducer'
import { AudioDiscoveryCoordinator } from './audio/AudioDiscoveryCoordinator'
import type { Side, DiscoveryDeps, DiscoveryEffect } from './audio/AudioDiscoveryCoordinator'
import { DEFAULT_CONFIG as DISCOVERY_DEFAULT_CONFIG } from './audio/audioDiscoveryCore.mjs'
import { convertProbeSamplesToPcm16 } from './audio/probePcm.mjs'
import { MeetingAudioRecorder } from './audio/MeetingAudioRecorder'
import {
  initPollPlannerState,
  resetSide as resetPollPlannerSide,
  dropCandidate as dropPollPlannerCandidate,
  tick as tickPollPlanner,
  confirmTimeoutDelayMs,
  POLL_INTERVAL_MS as DISCOVERY_POLL_INTERVAL_MS,
  ENERGY_WINDOW_SAMPLES as DISCOVERY_ENERGY_WINDOW_SAMPLES,
} from './audio/discoveryPollPlanner.mjs'
import type { PollPlannerState } from './audio/discoveryPollPlanner.mjs'
import {
  isDiscoveryFixtureMode,
  getDiscoveryFixtureCandidateIds,
  openDiscoveryFixtureProbe,
} from './audio/discoveryFixtureProbes'
import {
  setPendingFixtureStartOffsetBytes,
  setPendingFixtureResolvedDeviceId,
  clearPendingFixtureOptions,
} from './audio/captureFactory'

/**
 * Optional flags for armAudioDiscovery (Task 3.10, design Section 5: stale
 * pinned-device revert to Auto). Named type (not an inline object literal on
 * the method signature) deliberately -- several sibling static-source tests
 * (e.g. AutoSentinelReconfigure.test.mjs) locate a method's body via a naive
 * "first '{' after the marker" scan, which would otherwise match an inline
 * `{ ... }` parameter type instead of the real function body.
 */
type ArmAudioDiscoveryOptions = { pinnedMissingId?: string };

export class AppState {
  private static instance: AppState | null = null

  private windowHelper: WindowHelper
  public settingsWindowHelper: SettingsWindowHelper
  public modelSelectorWindowHelper: ModelSelectorWindowHelper
  public cropperWindowHelper: CropperWindowHelper
  public meetingPromptWindowHelper: MeetingPromptWindowHelper
  private screenshotHelper: ScreenshotHelper
  public processingHelper: ProcessingHelper

  private intelligenceManager: IntelligenceManager
  private themeManager: ThemeManager
  private ragManager: RAGManager | null = null
  private knowledgeOrchestrator: any = null
  private tray: Tray | null = null
  private updateAvailable: boolean = false
  private updateDownloadState: 'idle' | 'available' | 'downloading' | 'downloaded' = 'idle'
  private updateDownloadPromise: Promise<unknown> | null = null
  private downloadedUpdateInfo: any = null
  private disguiseMode: 'terminal' | 'settings' | 'activity' | 'none' = 'none'

  // View management
  private view: "queue" | "solutions" = "queue"
  private isUndetectable: boolean = false

  private problemInfo: {
    problem_statement: string
    input_format: Record<string, any>
    output_format: Record<string, any>
    constraints: Array<Record<string, any>>
    test_cases: Array<Record<string, any>>
  } | null = null // Allow null

  private hasDebugged: boolean = false
  private isMeetingActive: boolean = false; // Guard for session state leaks
  private _meetingGeneration = 0;
  private _audioInitPromise: Promise<void> | null = null;
  // AbortController handle for the in-flight startMeeting() audio init, so endMeeting()
  // can cancel it (signal.aborted short-circuits the init's isCurrentMeeting() guards)
  // and await its completion before tearing down captures — preventing a fresh capture
  // from being constructed/started AFTER teardown (dangling native handle / HAL freeze).
  private _audioInitController: AbortController | null = null;
  // Re-entry guard for endMeeting(): set true across the early `await _audioInitPromise`
  // (which yields the event loop before `_pendingTeardown` exists), so a second Stop
  // click during that window can't double-run the teardown and truncate trailing finals.
  private _endMeetingInFlight = false;
  // True between Stop click and the end of STT drain. The transcript handler
  // (and only the transcript handler) treats `isMeetingActive || _isDraining`
  // as "accept trailing finals" — every other call site looks at
  // `isMeetingActive` alone, which flips to false synchronously on Stop so the
  // launcher's "Meeting ongoing" pill switches back to "Start Iago" the
  // instant the user clicks Stop, with no 250 ms green-→-blue stutter.
  private _isDraining: boolean = false;
  // Tracks remembered output device so reconfigureAudio can no-op when nothing changed.
  // Mirrors the existing _lastRequestedInputDeviceId for the input side.
  private _lastRequestedOutputDeviceId: string | undefined = undefined;
  // Per-side proven state (Task 3.9, design docs/designs/audio-device-auto-selection.md
  // Section 5): tracks whether each side has produced real (non-zero) sound --
  // either earlier THIS session, or seeded from the cross-session persisted flag
  // the renderer supplies at meeting start (metadata.audio.inputProven/
  // outputProven, itself round-tripped from localStorage inputProven/
  // outputProven -- see App.tsx's handleStartMeeting and SettingsOverlay.tsx's
  // onDeviceProven subscription). Held here on AppState -- NOT on any one
  // SystemAudioHealthClassifier instance -- so it survives classifier
  // RECREATION within the same meeting: reconfigure/resume/recovery/
  // default-follow all construct a fresh classifier via wireSystemCapture,
  // which would otherwise silently reset proven to false on every rebuild
  // (validation-review gap (B) on Task 3.8). "For a follow-default side,
  // proven tracks the side, not a single device ID" (design Section 5) is
  // exactly what this per-side (not per-device-id) field models.
  private provenState: { mic: boolean; speaker: boolean } = { mic: false, speaker: false };
  // Promise representing in-flight endMeeting background teardown (STT.stop +
  // intelligenceManager.stopMeeting + RAG cleanup). startMeeting() awaits this
  // before booting a new session so the shared STT instances are not torn down
  // mid-meeting by a stale teardown task.
  private _pendingTeardown: Promise<void> | null = null;
  // Tracks meeting IDs currently being processed by processCompletedMeetingForRAG.
  // Without this guard, a rapid stop→start→stop cycle could enqueue the same
  // meeting for RAG twice (e.g. recovery retry + normal completion), duplicating
  // embedding work, slowing the meeting-end perceived latency, and racing the
  // SQLite INSERT OR IGNORE that protects against duplicates.
  private _ragProcessingInFlight: Set<string> = new Set();
  private _isQuitting: boolean = false;
  private _verboseLogging: boolean = false;
  // Tracks whether STT sample-rate has been applied for the current capture
  // session. Reset on every reconfigureAudio / new pipeline build so the next
  // first-chunk handler reads the freshly-detected native rate.
  private _sysSttRateApplied: boolean = false;
  private _micSttRateApplied: boolean = false;
  // Per-speaker throttle for the display-only `native-audio-transcript` IPC.
  // Finals are sent immediately; partials coalesce to latest-wins within
  // PARTIAL_TRANSCRIPT_THROTTLE_MS so a fast STT (e.g. OpenAI per-delta partials)
  // can't flood both windows with near-per-token IPC during a long meeting
  // (audit finding #7). The answer path (intelligenceManager.handleTranscript /
  // RAG feed) runs BEFORE this send and is unaffected — this only paces the
  // renderer's rolling transcript bar, which renders the latest preview anyway.
  private static readonly PARTIAL_TRANSCRIPT_THROTTLE_MS = 100;
  private _transcriptPartialThrottle = new Map<string, {
    timer: ReturnType<typeof setTimeout> | null;
    pending: { speaker: string; text: string; timestamp: number; final: boolean; confidence: number } | null;
  }>();
  private _disguiseTimers: NodeJS.Timeout[] = []; // Track forceUpdate timeouts
  private _dockDebounceTimer: NodeJS.Timeout | null = null; // Debounce dock state changes
  private _dockReassertTimers: NodeJS.Timeout[] = []; // Self-verifying dock-enforcement retry timers
  private _ollamaBootstrapPromise: Promise<void> | null = null;
  private screenshotCaptureInProgress: boolean = false;


  // Processing events
  public readonly PROCESSING_EVENTS = {
    //global states
    UNAUTHORIZED: "procesing-unauthorized",
    NO_SCREENSHOTS: "processing-no-screenshots",

    //states for generating the initial solution
    INITIAL_START: "initial-start",
    PROBLEM_EXTRACTED: "problem-extracted",
    SOLUTION_SUCCESS: "solution-success",
    INITIAL_SOLUTION_ERROR: "solution-error",

    //states for processing the debugging
    DEBUG_START: "debug-start",
    DEBUG_SUCCESS: "debug-success",
    DEBUG_ERROR: "debug-error"
  } as const

  constructor() {
    // 1. Load boot-critical settings first (used by WindowHelpers)
    const settingsManager = SettingsManager.getInstance();
    this.isUndetectable = settingsManager.get('isUndetectable') ?? false;
    this.disguiseMode = settingsManager.get('disguiseMode') ?? 'none';
    this._verboseLogging = settingsManager.get('verboseLogging') ?? false;
    setVerboseLoggingFlag(this._verboseLogging);
    console.log(`[AppState] Initialized with isUndetectable=${this.isUndetectable}, disguiseMode=${this.disguiseMode}, verboseLogging=${this._verboseLogging}`);

    // 2. Initialize Helpers with loaded state
    this.windowHelper = new WindowHelper(this)
    this.settingsWindowHelper = new SettingsWindowHelper()
    this.modelSelectorWindowHelper = new ModelSelectorWindowHelper()
    this.cropperWindowHelper = new CropperWindowHelper()
    this.meetingPromptWindowHelper = new MeetingPromptWindowHelper()

    // 3. Initialize other helpers
    this.screenshotHelper = new ScreenshotHelper(this.view)
    this.processingHelper = new ProcessingHelper(this)

    this.windowHelper.setContentProtection(this.isUndetectable);
    this.settingsWindowHelper.setContentProtection(this.isUndetectable);
    this.modelSelectorWindowHelper.setContentProtection(this.isUndetectable);
    this.cropperWindowHelper.setContentProtection(this.isUndetectable);
    this.meetingPromptWindowHelper.setContentProtection(this.isUndetectable);

    if (process.platform === 'win32' || process.platform === 'darwin') {
      this.cropperWindowHelper.preload();
    }

    // Warm the local Whisper worker in the background so the first recording
    // session starts instantly instead of waiting for model load from disk.
    // Only fires if local-whisper is selected AND a model is already cached.
    setImmediate(() => {
      try {
        const { CredentialsManager } = require('./services/CredentialsManager');
        if (CredentialsManager.getInstance().getSttProvider() === 'local-whisper') {
          const { isModelCached } = require('./audio/whisper/modelManager');
          const { modelPreloader } = require('./audio/whisper/modelPreloader');
          const { resolveInferenceConfig } = require('./audio/whisper/inferenceConfig');
          const modelId = settingsManager.get('localWhisperModel') ?? 'Xenova/whisper-small.en';
          const { dtype } = resolveInferenceConfig();
          if (isModelCached(modelId, dtype)) {
            console.log(`[AppState] Preloading local Whisper model: ${modelId}`);
            modelPreloader.preload(modelId);
          }
        }
      } catch (e) {
        // Non-fatal — recording still works, just with a cold-start delay
        console.warn('[AppState] Local Whisper preload skipped:', e);
      }
    });

    // Initialize KeybindManager
    const keybindManager = KeybindManager.getInstance();
    keybindManager.setWindowHelper(this.windowHelper);
    keybindManager.setupIpcHandlers();
    keybindManager.onUpdate(() => {
      this.updateTrayMenu();
    });

    // Stealth keyboard tap (CGEventTap) IPC. Renderer drives the permission
    // flow + queries availability/state; the tap itself is toggled by the
    // global shortcut handler above. Only registered on macOS — on other
    // platforms these handlers no-op so the renderer can render fallback UI.
    //
    // removeHandler-then-handle on each channel is defensive against a
    // second `app.ready` firing (rare but possible during dev HMR / single-
    // instance second-launch path) — `ipcMain.handle` throws on duplicate
    // registration, which would propagate as a renderer IPC rejection and
    // silently leave isCgEventTapAvailableRef at its safe-false default.
    const registerStealthHandler = (channel: string, fn: (...args: any[]) => any) => {
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, fn);
    };
    registerStealthHandler('get-system-audio-permission-warning', () => latestSystemAudioPermissionWarning);
    if (process.platform === 'darwin') {
      const { StealthKeyboardManager } = require('./services/StealthKeyboardManager');
      const stealth = StealthKeyboardManager.getInstance();
      registerStealthHandler('stealth-tap:available', () => stealth.isAvailable());
      registerStealthHandler('stealth-tap:open-settings', () => { stealth.openSettings(); });
      registerStealthHandler('stealth-tap:stop', () => { stealth.stop(); });
      registerStealthHandler('stealth-tap:start', () => stealth.start());
      // IME users (Pinyin, Hangul, Kanji, …) cannot compose under the tap
      // because CGEventTap fires below TIS. Renderer consults this before
      // click-to-engage so it can fall back to plain DOM focus when an IME
      // is in play. See electron/services/ImeDetector.ts for the rationale.
      registerStealthHandler('stealth-tap:should-auto-engage', () => {
        const { shouldAutoEngageStealthTap } = require('./services/ImeDetector');
        return shouldAutoEngageStealthTap();
      });
      // Force a fresh IME probe and return the refined value. Renderer calls
      // this on window focus so users who add a Pinyin/Hangul source mid-
      // session don't silently break CJK composition the next time the tap
      // would auto-engage (the cached value from mount-time would be stale).
      registerStealthHandler('stealth-tap:refresh-ime', () => {
        const { refreshImeDetection, shouldAutoEngageStealthTap } = require('./services/ImeDetector');
        refreshImeDetection();
        return shouldAutoEngageStealthTap();
      });
    } else {
      registerStealthHandler('stealth-tap:available', () => false);
      registerStealthHandler('stealth-tap:open-settings', () => {});
      registerStealthHandler('stealth-tap:stop', () => {});
      registerStealthHandler('stealth-tap:start', () => false);
      // Non-darwin: returns true so the renderer's stealthAutoEngageOkRef
      // stays true and the explicit isCgEventTapAvailableRef guard (added in
      // PR #250) is what actually gates blockInputFocus. Inverted relative
      // to availability on purpose — see ImeDetector.ts:67.
      registerStealthHandler('stealth-tap:should-auto-engage', () => true);
      registerStealthHandler('stealth-tap:refresh-ime', () => true);
    }

    keybindManager.onShortcutTriggered(async (actionId) => {
      console.log(`[Main] Global shortcut triggered: ${actionId}`);
      try {
        if (actionId === 'general:toggle-visibility') {
          this.toggleMainWindow();
        } else if (actionId === 'general:toggle-mouse-passthrough') {
          // Adapted from public PR #113 — verify premium interaction
          this.toggleOverlayMousePassthrough();
        } else if (actionId === 'general:take-screenshot') {
          // Route to renderer via global-shortcut so the renderer handles the
          // screenshot through the IPC invoke path (request/response guarantee).
          // The old pattern — main takes screenshot → fires screenshot-taken event →
          // renderer listener catches it — was unreliable in overlay mode because the
          // fire-and-forget event could be missed if the listener registration had any
          // timing gap. The invoke path used by generalHandlers.takeScreenshot() is
          // already proven to work for UI-button screenshots; reuse it here.
          const mainWindow = this.getMainWindow();
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('global-shortcut', { action: 'takeScreenshot' });
          }
        } else if (actionId === 'general:selective-screenshot') {
          const mainWindow = this.getMainWindow();
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('global-shortcut', { action: 'selectiveScreenshot' });
          }
        } else if (actionId === 'general:capture-and-process') {
          // Single-trigger: capture current screen then immediately request AI analysis
          await this.captureScreenAndProcess();

        } else if (actionId === 'general:capture-dom') {
          // One hotkey, the right capture: if the companion browser extension is
          // connected, ask it to grab the active tab's page context (delivered to
          // the overlay via /dom). If it isn't reachable — not in a browser, SW
          // asleep, Phone Mirror off — fall back to a screenshot automatically so
          // the gesture always does something. See iago-browser/README.md.
          let captured = false;
          try {
            const svc = PhoneMirrorService.getInstance();
            // MV3 race fix: the extension's service worker may have been idle-killed
            // and is only just reconnecting (its wake-on-interaction handlers fire as
            // the user touches the browser right before capturing). Poll briefly for
            // an extension to connect before deciding — otherwise a just-woken SW
            // would fall straight through to a screenshot. waitForExtension resolves
            // immediately when one is already connected.
            const extReady = svc.isRunning() && (await svc.waitForExtension());
            if (extReady) {
              const result = await svc.requestDomCapture();
              captured = result.ok;
              if (captured) {
                // The extension only acks `done` after /dom returns 200, so by here
                // the overlay has already received the page context (it surfaces a
                // "Page context" pill and uses it on the next answer).
                console.log('[Main] DOM capture delivered to overlay');
              } else {
                console.log('[Main] DOM capture unavailable (', result.reason, ') — falling back to screenshot');
              }
            }
          } catch (e: any) {
            console.warn('[Main] DOM capture error — falling back to screenshot:', e?.message || e);
          }
          if (!captured) {
            await this.captureScreenAndProcess();
          }

        // --- STEALTH SHORTCUTS: no focus, no show, pure IPC dispatch ---

        // Chat actions — fire into the renderer without focusing the window
        } else if (actionId === 'chat:focusInput') {
          // Toggle CGEventTap-backed stealth typing mode. While engaged, every
          // keystroke is captured at the OS event-pipeline layer and routed to
          // the renderer; the foreground app (Zoom/browser/etc.) does NOT
          // receive any key events and never loses key/frontmost status. This
          // is the only path that delivers true overlay-grade undetectability
          // on macOS — NSPanel-nonactivating gets us 90% there, the tap closes
          // the remaining gap (the panel never even has to become key-window).
          //
          // Falls back to plain panel.focus() if the native tap is unavailable
          // (no rebuild yet, no Accessibility permission, or non-macOS).
          this.showMainWindow(true);
          const overlay = this.windowHelper.getOverlayWindow();
          if (overlay && !overlay.isDestroyed()) {
            overlay.webContents.send('ensure-expanded');
          }

          if (process.platform === 'darwin') {
            const { StealthKeyboardManager } = require('./services/StealthKeyboardManager');
            const mgr = StealthKeyboardManager.getInstance();
            if (mgr.isAvailable()) {
              mgr.toggle();
              return; // tap is the input path; no need to focus the panel
            }
          }

          // Fallback: panel-safe focus on macOS without tap, brief focus on Win.
          if (overlay && !overlay.isDestroyed()) {
            overlay.webContents.send('global-shortcut', { action: 'focusInput' });
            overlay.focus();
          }
        } else if (
          actionId === 'chat:whatToAnswer' ||
          actionId === 'chat:clarify' ||
          actionId === 'chat:followUp' ||
          actionId === 'chat:answer' ||
          actionId === 'chat:codeHint' ||
          actionId === 'chat:brainstorm' ||
          actionId === 'chat:dynamicAction4' ||
          actionId === 'chat:scrollUp' ||
          actionId === 'chat:scrollDown' ||
          actionId === 'chat:scrollLeft' ||
          actionId === 'chat:scrollRight'
        ) {
          const actionMap: Record<string, string> = {
            'chat:whatToAnswer': 'whatToAnswer',
            'chat:clarify': 'clarify',
            'chat:followUp': 'followUp',
            'chat:answer': 'answer',
            'chat:codeHint': 'codeHint',
            'chat:brainstorm': 'brainstorm',
            'chat:dynamicAction4': 'dynamicAction4',
            'chat:scrollUp': 'scrollUp',
            'chat:scrollDown': 'scrollDown',
            'chat:scrollLeft': 'scrollLeft',
            'chat:scrollRight': 'scrollRight',
          };
          const action = actionMap[actionId];
          this.sendToMeetingSurfaces('global-shortcut', { action });

        // Window movement — move window position without focus change
        } else if (actionId === 'window:move-up') {
          this.windowHelper.moveWindowUp();
        } else if (actionId === 'window:move-down') {
          this.windowHelper.moveWindowDown();
        } else if (actionId === 'window:move-left') {
          this.windowHelper.moveWindowLeft();
        } else if (actionId === 'window:move-right') {
          this.windowHelper.moveWindowRight();

        // General actions that are now global (stealth)
        } else if (actionId === 'general:process-screenshots') {
          this.sendToMeetingSurfaces('global-shortcut', { action: 'processScreenshots' });
        } else if (actionId === 'general:reset-cancel') {
          this.sendToMeetingSurfaces('global-shortcut', { action: 'resetCancel' });
        }
      } catch (e: any) {
        if (e.message !== "Selection cancelled" && e.message !== "Screenshot capture already in progress") {
          console.error(`[Main] Error handling global shortcut ${actionId}:`, e);
        }
      }
    });

    // Inject WindowHelper into other helpers
    this.settingsWindowHelper.setWindowHelper(this.windowHelper);
    this.modelSelectorWindowHelper.setWindowHelper(this.windowHelper);





    // Initialize IntelligenceManager with LLMHelper
    this.intelligenceManager = new IntelligenceManager(this.processingHelper.getLLMHelper())

    // Initialize ThemeManager
    this.themeManager = ThemeManager.getInstance()

    // Restore toggle states that live in LLMHelper memory.
    // This MUST happen here — not inside initializeRAGManager() — so that
    // it runs unconditionally regardless of whether premium modules are available.
    // Previously, groqFastTextMode restore was inside the KnowledgeOrchestrator
    // block which silently skips when premium modules are absent.
    {
      const llmHelper = this.processingHelper.getLLMHelper();
      if (settingsManager.get('groqFastTextMode')) {
        llmHelper.setGroqFastTextMode(true);
        console.log('[AppState] Fast mode restored from settings');
      }
      // SECURITY (incident 2026-07-16): settings.json may still hold a
      // pre-hardening sandboxMode ('workspace-write' / 'danger-full-access')
      // from before Iago-spawned Codex CLI calls were locked to read-only.
      // CodexCliService.normalizeConfig() (called below via setCodexCliConfig)
      // already clamps this defensively, but we also warn loudly and rewrite
      // settings.json here so the on-disk value self-heals instead of quietly
      // relying on the runtime clamp forever.
      const storedCodexSandboxMode = settingsManager.get('codexCliSandboxMode');
      if (storedCodexSandboxMode && storedCodexSandboxMode !== 'read-only') {
        console.warn(
          `[AppState] SECURITY: settings.json had codexCliSandboxMode="${storedCodexSandboxMode}". ` +
          'This was disabled after the 2026-07-16 Codex CLI incident (danger-full-access sandbox + a stalled ' +
          'shell call led Codex to force-kill every bash/wsl process on the host, tearing down all Freshell ' +
          'terminals). Clamping to "read-only" and rewriting settings.json.'
        );
        settingsManager.set('codexCliSandboxMode', 'read-only');
      }
      llmHelper.setCodexCliConfig({
        enabled: !!settingsManager.get('codexCliEnabled'),
        path: settingsManager.get('codexCliPath') || 'codex',
        model: settingsManager.get('codexCliModel') || CODEX.default,
        fastModel: settingsManager.get('codexCliFastModel') || CODEX.fastSpark,
        timeoutMs: settingsManager.get('codexCliTimeoutMs') || 60_000,
        sandboxMode: settingsManager.get('codexCliSandboxMode') || 'read-only',
        serviceTier: settingsManager.get('codexCliServiceTier') || 'default',
        modelReasoningEffort: settingsManager.get('codexCliModelReasoningEffort'),
      });
      // OneCLI credential gateway: restore config, wire routing callback,
      // kick off non-blocking detection. Routing is (re)applied whenever the
      // gateway activates, resolves coverage, or dies mid-session.
      const oneCliGateway = OneCLIGatewayService.getInstance();
      llmHelper.setOneCLIGateway(oneCliGateway);
      oneCliGateway.onStatusChange(() => {
        llmHelper.applyGatewayRouting();
        // Gateway-first for STT too: coverage resolves seconds after boot,
        // AFTER prewarmSttProviders() constructed the OpenAI STT objects --
        // push the fresh route into live instances (applied on next connect).
        this.applySttGatewayRouting();
        this.evaluateSttOpenAiKeyMissing();
        BrowserWindow.getAllWindows().forEach((win) => {
          win.webContents.send('onecli-gateway-status-changed', oneCliGateway.getStatus());
        });
      });
      oneCliGateway.configure({
        mode: normalizeOneCLIMode(settingsManager.get('onecliMode')),
        dashboardUrl: settingsManager.get('onecliDashboardUrl'),
      });
      oneCliGateway.start(); // fire-and-forget; never blocks startup. If the
      // configure() above already fired a detection pass (stored config
      // differs from defaults), start() just JOINS it — redetect() never
      // queues a duplicate on plain joins, so exactly one pass runs at boot.
      // Keyless boot-race compensation (belt for the amputated construction-time
      // wait): once the boot coverage answer is known — or the bounded wait
      // expires — decide whether transcription is silently dead for lack of a
      // key and tell the user. awaitCoverage never starts a pass and its timer
      // is unref'd, so machines without a gateway pay nothing.
      void oneCliGateway.awaitCoverage(STT_GATEWAY_COVERAGE_WAIT_MS).then(() => {
        this.sttCoverageAnswerDue = true;
        this.evaluateSttOpenAiKeyMissing();
      });
      // Restore custom notes and persona for non-premium path
      try {
        const savedNotes = DatabaseManager.getInstance().getCustomNotes();
        if (savedNotes) {
          llmHelper.setCustomNotes(savedNotes);
        }
        const savedPersona = DatabaseManager.getInstance().getPersona();
        if (savedPersona) {
          llmHelper.setPersonaPrompt(savedPersona);
        }
      } catch (_) {}
    }

    // Initialize RAGManager (requires database to be ready)
    this.initializeRAGManager()

    // Check and prep Ollama embedding model
    this.bootstrapOllamaEmbeddings()

    // Prime the optional Hindsight long-term-memory server health cache (settings/env
    // config; Noop when unconfigured). Fire-and-forget — never blocks startup.
    try {
      const { HindsightManager } = require('./services/HindsightManager');
      HindsightManager.getInstance().start().catch(() => { /* never blocks startup */ });
    } catch { /* optional */ }

    this.setupIntelligenceEvents()

    // Intent-classifier warmup is scheduled after the launcher is visible so
    // transformers/ONNX initialization cannot contend with the first paint.

    // Setup Ollama IPC
    this.setupOllamaIpcHandlers()

    // --- NEW SYSTEM AUDIO PIPELINE (SOX + NODE GOOGLE STT) ---
    // LAZY INIT: Do not setup pipeline here to prevent launch volume surge.
    // this.setupSystemAudioPipeline()

    // Initialize Auto-Updater
    this.setupAutoUpdater()
  }

  private sendToWindow(win: BrowserWindow | null | undefined, channel: string, ...args: any[]): boolean {
    if (!win || win.isDestroyed()) return false;
    try {
      win.webContents.send(channel, ...args);
      return true;
    } catch {
      return false;
    }
  }

  private sendToMeetingSurfaces(channel: string, ...args: any[]): void {
    const sent = new Set<number>();
    const sendOnce = (win: BrowserWindow | null | undefined) => {
      if (!win || sent.has(win.id)) return;
      if (this.sendToWindow(win, channel, ...args)) sent.add(win.id);
    };
    sendOnce(this.windowHelper.getLauncherWindow());
    sendOnce(this.windowHelper.getOverlayWindow());
  }

  private sendToSettingsSurfaces(channel: string, ...args: any[]): void {
    const sent = new Set<number>();
    const sendOnce = (win: BrowserWindow | null | undefined) => {
      if (!win || sent.has(win.id)) return;
      if (this.sendToWindow(win, channel, ...args)) sent.add(win.id);
    };
    sendOnce(this.settingsWindowHelper.getSettingsWindow());
    sendOnce(this.windowHelper.getLauncherWindow());
    // The widget's audio source pills render in the Overlay window
    // (IagoInterface.tsx, via src/App.tsx's `isOverlayWindow` branch) -- NOT
    // the Settings or Launcher window. device-proven / discovery-latched /
    // device-selection-applied all route through this helper, and design
    // Section 5 ("one source of truth, two views") requires all of them to
    // reach the pills too. Pre-fix, this method never reached the Overlay
    // window at all, so no source-change broadcast -- however correct --
    // could ever update the pills; only the full Settings window (a
    // separate BrowserWindow) ever saw them.
    sendOnce(this.windowHelper.getOverlayWindow());
  }

  /** Push a transcript payload to the launcher + overlay rolling-transcript bar. */
  private emitTranscriptToSurfaces(payload: { speaker: string; text: string; timestamp: number; final: boolean; confidence: number }): void {
    const helper = this.getWindowHelper();
    helper.getLauncherWindow()?.webContents.send('native-audio-transcript', payload);
    helper.getOverlayWindow()?.webContents.send('native-audio-transcript', payload);
  }

  /**
   * Display-only transcript IPC with partial throttling (audit finding #7).
   * Finals flush any pending partial then send immediately (preserving order);
   * partials coalesce to latest-wins within PARTIAL_TRANSCRIPT_THROTTLE_MS so a
   * chatty STT doesn't generate near-per-token IPC to two windows. Keyed per
   * speaker so interviewer + user channels throttle independently.
   */
  private sendThrottledTranscript(payload: { speaker: string; text: string; timestamp: number; final: boolean; confidence: number }): void {
    const key = payload.speaker;
    let state = this._transcriptPartialThrottle.get(key);
    if (!state) {
      state = { timer: null, pending: null };
      this._transcriptPartialThrottle.set(key, state);
    }

    if (payload.final) {
      // Cancel any pending partial — the final supersedes it — then send now.
      if (state.timer) { clearTimeout(state.timer); state.timer = null; }
      state.pending = null;
      this.emitTranscriptToSurfaces(payload);
      return;
    }

    // Partial: remember the latest and ensure a flush is scheduled.
    state.pending = payload;
    if (state.timer) return; // a flush is already pending; latest-wins
    state.timer = setTimeout(() => {
      const s = this._transcriptPartialThrottle.get(key);
      if (!s) return;
      s.timer = null;
      const p = s.pending;
      s.pending = null;
      if (p) this.emitTranscriptToSurfaces(p);
    }, AppState.PARTIAL_TRANSCRIPT_THROTTLE_MS);
  }

  /** Drop any pending throttled partials + timers (called on meeting teardown). */
  private clearTranscriptThrottle(): void {
    for (const state of this._transcriptPartialThrottle.values()) {
      if (state.timer) { clearTimeout(state.timer); state.timer = null; }
      state.pending = null;
    }
    this._transcriptPartialThrottle.clear();
  }

  private sendSttStatus(payload: any): void {
    this.sendToMeetingSurfaces('stt-status', payload);
  }

  private sendRecordingStatus(payload: RecordingStatusPayload): void {
    this.sendToMeetingSurfaces('recording-status', payload);
  }

  public getMeetingRecordingDirectory(): string | null {
    return this.meetingAudioRecorder?.directory ?? this._lastRecordingDirectory;
  }

  // Authoritative pull-side counterpart of the 'recording-status' push
  // (ledger A10): a one-shot webContents.send can fire before the overlay's
  // listener exists (boot race, calendar auto-start near boot, window
  // recreation), so the overlay pulls this once on mount -- mirroring the
  // isMeetingActive + safeHandle('get-meeting-active') pairing the Launcher
  // already uses.
  public getMeetingRecordingStatus(): RecordingStatusPayload {
    const recorder = this.meetingAudioRecorder;
    if (recorder?.active && recorder.directory) {
      return { recording: true, directory: recorder.directory };
    }
    return { recording: false };
  }

  // Public so initializeApp's startup permission checks (UX1) can emit the
  // banner symmetrically with sendSystemAudioPermissionDenied. Other in-class
  // call sites are unaffected.
  public sendAudioCaptureFailed(payload: any): void {
    // Task 4.7 (design Section 8, fixture-smoke discovery scenario): log
    // every capture-issue warning to the fixture JSONL (fixtureLog no-ops
    // outside fixture mode) so the discovery scenario can assert NONE fired
    // while a side was ARMED (design Section 1: "No intrusive popups while
    // armed"). This is the single broadcast point every capture-issue
    // warning (discovery's own allCandidatesFailedToOpen warn, and every
    // other production health-classifier warning) funnels through.
    fixtureLog('capture_issue_warning', { channel: payload?.channel, message: payload?.message });
    this.sendToMeetingSurfaces('audio-capture-failed', payload);
  }

  public sendSystemAudioPermissionDenied(message: string): void {
    this.sendToMeetingSurfaces('system-audio-permission-denied', message);
  }

  public broadcast(channel: string, ...args: any[]): void {
    BrowserWindow.getAllWindows().forEach(win => {
      this.sendToWindow(win, channel, ...args);
    });
  }

  public getIsMeetingActive(): boolean {
    return this.isMeetingActive;
  }

  public isQuitting(): boolean {
    return this._isQuitting;
  }

  public setQuitting(value: boolean): void {
    this._isQuitting = value;
  }

  private broadcastMeetingState(): void {
    this.broadcast('meeting-state-changed', { isActive: this.isMeetingActive });
  }

  private async bootstrapOllamaEmbeddings() {
    this._ollamaBootstrapPromise = (async () => {
      try {
        const { OllamaBootstrap } = require('./rag/OllamaBootstrap');
        const bootstrap = new OllamaBootstrap();

        // Fire and forget — don't await this before showing the window
        const result = await bootstrap.bootstrap(EMBEDDINGS.ollama, (status: string, percent: number) => {
          // Send progress to renderer via IPC
          this.broadcast('ollama:pull-progress', { status, percent });
        });

        if (result === 'pulled' || result === 'already_pulled') {
          this.broadcast('ollama:pull-complete');
          // Re-resolve the embedding provider given that Ollama might now be available
          if (this.ragManager) {
             console.log('[AppState] Ollama model ready, re-evaluating RAG pipeline provider');
             const { CredentialsManager } = require('./services/CredentialsManager');
             const cm = CredentialsManager.getInstance();
             const { OneCLIGatewayService } = require('./services/OneCLIGatewayService');
             const { ONECLI_PLACEHOLDER_KEY } = require('./services/onecliTransport');
             this.ragManager.initializeEmbeddings({
                openaiKey: cm.getOpenaiApiKey() || process.env.OPENAI_API_KEY
                  || (OneCLIGatewayService.getInstance().isProviderRouted('openai') ? ONECLI_PLACEHOLDER_KEY : undefined),
                geminiKey: cm.getGeminiApiKey() || process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || undefined,
                ollamaUrl: process.env.OLLAMA_URL || "http://localhost:11434",
                providerDataScopes: (() => { try { const { SettingsManager } = require('./services/SettingsManager'); return SettingsManager.getInstance().get('providerDataScopes'); } catch { return undefined; } })()
             });
          }
        }
      } catch (err) {
         console.error('[AppState] Failed to bootstrap Ollama:', err);
      }
    })();
  }

  private initializeRAGManager(): void {
    try {
      const db = DatabaseManager.getInstance();
      const sqliteDb = db.getDb();

      if (sqliteDb) {
        const { CredentialsManager } = require('./services/CredentialsManager');
        const cm = CredentialsManager.getInstance();
        const { OneCLIGatewayService } = require('./services/OneCLIGatewayService');
        const { ONECLI_PLACEHOLDER_KEY } = require('./services/onecliTransport');
        const openaiKey = cm.getOpenaiApiKey() || process.env.OPENAI_API_KEY
          || (OneCLIGatewayService.getInstance().isProviderRouted('openai') ? ONECLI_PLACEHOLDER_KEY : undefined);
        const geminiKey = cm.getGeminiApiKey() || process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY;

        const providerDataScopes = (() => { try { const { SettingsManager } = require('./services/SettingsManager'); return SettingsManager.getInstance().get('providerDataScopes'); } catch { return undefined; } })();
        this.ragManager = new RAGManager({
            db: sqliteDb,
            dbPath: db.getDbPath(),
            extPath: db.getExtPath(),
            openaiKey,
            geminiKey,
            ollamaUrl: process.env.OLLAMA_URL || 'http://localhost:11434',
            providerDataScopes
        });
        this.ragManager.setLLMHelper(this.processingHelper.getLLMHelper());
        console.log('[AppState] RAGManager initialized');
      }
    } catch (error) {
      console.error('[AppState] Failed to initialize RAGManager:', error);
    }

    // Initialize Knowledge Orchestrator
    try {
      const db = DatabaseManager.getInstance();
      const sqliteDb = db.getDb();

      if (sqliteDb && KnowledgeDatabaseManagerClass && KnowledgeOrchestratorClass) {
        const knowledgeDb = new KnowledgeDatabaseManagerClass(sqliteDb);
        this.knowledgeOrchestrator = new KnowledgeOrchestratorClass(knowledgeDb);

        // Wire up LLM functions
        const llmHelper = this.processingHelper.getLLMHelper();

        // generateContent function for LLM calls
        // Join ALL content parts (some callers — e.g. live negotiation coaching —
        // pass [{text: systemPrefix}, {text: prompt}]; reading only [0] dropped the
        // prompt). Single-item callers (extraction, script) are unaffected.
        const joinContents = (contents: any[]) =>
          (Array.isArray(contents) ? contents : [contents])
            .map((c: any) => (typeof c === 'string' ? c : c?.text || ''))
            .filter(Boolean)
            .join('\n\n');
        this.knowledgeOrchestrator.setGenerateContentFn(async (contents: any[]) => {
          return await llmHelper.generateContentStructured(joinContents(contents));
        });

        // Low-latency generation for LIVE negotiation coaching (spoken in real
        // time): Flash-first chain so the tactical note appears fast. The AOT
        // negotiation script + all extraction keep the quality-first fn above.
        if (typeof this.knowledgeOrchestrator.setLiveCoachingContentFn === 'function') {
          this.knowledgeOrchestrator.setLiveCoachingContentFn(async (contents: any[]) => {
            return await llmHelper.generateContentStructured(joinContents(contents), { preferFast: true });
          });
        }

        // Embedding function — lazily delegate to the cascaded EmbeddingPipeline
        // (OpenAI → Gemini → Ollama → Local bundled model).
        // We await waitForReady() so uploads during boot wait for the pipeline
        // instead of immediately throwing 'not ready'.
        const self = this;
        this.knowledgeOrchestrator.setEmbedFn(async (text: string) => {
          const pipeline = self.ragManager?.getEmbeddingPipeline();
          if (!pipeline) throw new Error('RAG pipeline not available');
          await pipeline.waitForReady();
          return await pipeline.getEmbedding(text);
        });
        // Report the active document-embedder's composite space so the orchestrator
        // can detect knowledge nodes embedded in an OLD space (e.g. after a
        // gemini-embedding-001 → -2 upgrade) and re-embed them, instead of silently
        // comparing v1 node vectors against v2 query vectors (same dims = no dim guard).
        if (typeof this.knowledgeOrchestrator.setActiveSpaceFn === 'function') {
          this.knowledgeOrchestrator.setActiveSpaceFn(() => {
            return self.ragManager?.getEmbeddingPipeline()?.getActiveSpaceKey();
          });
        }
        if (typeof this.knowledgeOrchestrator.setEmbedQueryFn === 'function') {
          this.knowledgeOrchestrator.setEmbedQueryFn(async (text: string) => {
            const pipeline = self.ragManager?.getEmbeddingPipeline();
            if (!pipeline) throw new Error('RAG pipeline not available');
            await pipeline.waitForReady();
            return await pipeline.getEmbeddingForQuery(text);
          });
        }
        // Fast on-device query embedder for the latency-critical knowledge path.
        // The orchestrator dimension-checks `dimensions` against the index and
        // only uses `embed` (bundled MiniLM, ~10ms) when compatible — otherwise
        // it falls back to the cloud embedFn above so retrieval stays correct.
        if (typeof this.knowledgeOrchestrator.setFastQueryEmbedFn === 'function') {
          this.knowledgeOrchestrator.setFastQueryEmbedFn(() => {
            const pipeline = self.ragManager?.getEmbeddingPipeline();
            return {
              dimensions: pipeline?.localDimensions ?? null,
              // Composite space of the local embedder — the orchestrator gates the
              // fast path on space identity (not just dimension), so a same-dim but
              // different-space collision can't silently produce garbage similarity.
              space: pipeline?.localSpaceKey ?? null,
              embed: async (text: string) => {
                if (!pipeline) return null;
                // Await readiness so the FIRST cold-session question still gets the
                // local fast path (the local fallback provider is only assigned
                // once the pipeline finishes init). Without this, the very query
                // prewarm targets would silently fall back to the cloud embedder.
                // Swallow errors — getEmbeddingForQueryLocalOnly returns null on
                // any failure and the orchestrator falls back to embedFn.
                try { await pipeline.waitForReady(); } catch { /* fall through */ }
                return await pipeline.getEmbeddingForQueryLocalOnly(text);
              },
            };
          });
        }

        // Kick a knowledge re-embed once the embedding pipeline is ready. CRITICAL:
        // the orchestrator's constructor fires refreshCache()→ensureEmbeddingSpace()
        // BEFORE setActiveSpaceFn is wired above, so that initial pass no-ops (no active
        // space yet). Without this explicit kick, a v1→v2 model upgrade would leave the
        // resume/JD nodes stranded in the old space — _spaceGatedNodes would exclude them
        // and semantic retrieval would silently return nothing until the user re-uploaded.
        // This is the knowledge-base analogue of RAGManager.scheduleAutoReindex's self-heal.
        if (typeof this.knowledgeOrchestrator.ensureEmbeddingSpace === 'function') {
          const ko = this.knowledgeOrchestrator;
          (async () => {
            try {
              await self.ragManager?.getEmbeddingPipeline()?.waitForReady();
              await ko.ensureEmbeddingSpace();
            } catch (e: any) {
              console.warn('[main] Knowledge ensureEmbeddingSpace kick failed (non-fatal):', e?.message || e);
            }
          })();
        }

        // Phase 1: transcript-aware intent hint. The orchestrator (premium) has
        // no SessionTracker reference (package boundary), so the app layer reads
        // the rolling ~180s transcript here and hands back a lightweight verdict.
        // We inspect only the last 1-2 INTERVIEWER turns for comp evidence — NOT
        // the whole window (that caused topic-bleed) and NOT the candidate's own
        // typed question (classified separately). Cheap + synchronous.
        if (typeof this.knowledgeOrchestrator.setConversationContextProvider === 'function') {
          this.knowledgeOrchestrator.setConversationContextProvider(() => {
            if (!textHasCompEvidence) return null;
            try {
              const items = self.intelligenceManager?.getContext(180) ?? [];
              const interviewerTurns = items.filter((i: any) => i.role === 'interviewer');
              const lastTwo = interviewerTurns.slice(-2);
              const lastInterviewerTurn = lastTwo.length ? lastTwo[lastTwo.length - 1].text : undefined;
              const recentInterviewerComp = lastTwo.some((i: any) => textHasCompEvidence!(i.text));
              return { recentInterviewerComp, lastInterviewerTurn };
            } catch {
              return null;
            }
          });
        }

        // Attach KnowledgeOrchestrator to LLMHelper
        llmHelper.setKnowledgeOrchestrator(this.knowledgeOrchestrator);

        // Restore persisted toggle states so UI reflects what the user left them as.
        // NOTE: groqFastTextMode is now restored unconditionally in the AppState constructor
        // so it is not repeated here.
        const sm = SettingsManager.getInstance();
        if (sm.get('knowledgeMode')) {
          this.knowledgeOrchestrator.setKnowledgeMode(true);
          console.log('[AppState] Knowledge mode restored from settings');
          // Pre-warm the provider prompt cache off the hot path so the first
          // question of the session doesn't pay full cold-prefill TTFT. Gated
          // on knowledge mode being active AND a resume being present (only then
          // is a session likely imminent). Best-effort, non-blocking.
          if (this.knowledgeOrchestrator.isKnowledgeMode()) {
            llmHelper.prewarmPromptCache().catch((_e: any): void => {});
          }
        }

        // Restore custom notes so orchestrator has them from first request
        const savedNotes = DatabaseManager.getInstance().getCustomNotes();
        if (savedNotes) {
          this.knowledgeOrchestrator.setCustomNotes(savedNotes);
          llmHelper.setCustomNotes(savedNotes);
          console.log('[AppState] Custom notes restored');
        }

        // Restore persona prompt so it is active from first request (not just after the UI mounts)
        try {
          const savedPersona = DatabaseManager.getInstance().getPersona();
          if (savedPersona) {
            llmHelper.setPersonaPrompt(savedPersona);
            console.log('[AppState] Persona prompt restored');
          }
        } catch (personaErr: any) {
          console.warn('[AppState] Persona restore failed, continuing without it:', personaErr?.message);
        }

        console.log('[AppState] KnowledgeOrchestrator initialized');
      }
    } catch (error) {
      console.error('[AppState] Failed to initialize KnowledgeOrchestrator:', error);
    }
  }

  private setupAutoUpdater(): void {
    // Keep downloads user-initiated so the renderer's "Update Now" CTA is the
    // single source of truth. Signed/packaged builds can still apply a downloaded
    // update on quit; unsigned macOS builds use the manual GitHub DMG flow.
    const autoInstall = canAutoInstall()
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = autoInstall
    console.log(
      `[AutoUpdater] autoDownload=${autoUpdater.autoDownload} ` +
      `autoInstallOnAppQuit=${autoUpdater.autoInstallOnAppQuit} ` +
      `(canAutoInstall=${autoInstall}, signedBuild=${isSignedBuild()}, platform=${process.platform})`
    )

    // Default to latest (stable) channel - matches latest.yml generated by electron-builder
    autoUpdater.channel = 'latest'
    console.log(`[AutoUpdater] Channel: ${autoUpdater.channel}`)

    autoUpdater.on("checking-for-update", () => {
      console.log("[AutoUpdater] Checking for update...")
      this.broadcast("update-checking")
    })

    autoUpdater.on("update-available", async (info) => {
      console.log("[AutoUpdater] Update available:", info.version)
      this.updateAvailable = true
      this.updateDownloadState = 'available'
      this.downloadedUpdateInfo = null

      // Fetch structured release notes
      const releaseManager = ReleaseNotesManager.getInstance();
      const notes = await releaseManager.fetchReleaseNotes(info.version);

      // Notify renderer that an update is available with parsed notes if available
      this.broadcast("update-available", {
        ...info,
        parsedNotes: notes
      })
    })

    autoUpdater.on("update-not-available", (info) => {
      console.log("[AutoUpdater] Update not available:", info.version)
      this.updateAvailable = false
      this.updateDownloadState = 'idle'
      this.downloadedUpdateInfo = null
      this.broadcast("update-not-available", info)
    })

    autoUpdater.on("error", (err) => {
      console.error("[AutoUpdater] Error:", err)
      this.updateDownloadState = this.updateAvailable ? 'available' : 'idle'
      this.updateDownloadPromise = null
      // Include more details in the error message for debugging
      const errorMessage = err.message || err.toString() || 'Unknown update error'
      this.broadcast("update-error", errorMessage)
    })

    autoUpdater.on("download-progress", (progressObj) => {
      let log_message = "Download speed: " + progressObj.bytesPerSecond
      log_message = log_message + " - Downloaded " + progressObj.percent + "%"
      log_message = log_message + " (" + progressObj.transferred + "/" + progressObj.total + ")"
      console.log("[AutoUpdater] " + log_message)
      this.broadcast("download-progress", progressObj)
    })

    autoUpdater.on("update-downloaded", (info) => {
      console.log("[AutoUpdater] Update downloaded:", info.version)
      this.updateDownloadState = 'downloaded'
      this.updateDownloadPromise = null
      // info.filePath is the public path of the staged update zip from Squirrel.Mac.
      // Use it over the private downloadedUpdateHelper.file API (see quitAndInstallUpdate).
      this.downloadedUpdateInfo = { ...info, updateFile: (info as any).filePath }
      this.broadcast("update-downloaded", this.downloadedUpdateInfo)
    })

    if (!AUTO_UPDATES_ENABLED) {
      console.log("[AutoUpdater] Automatic update checks disabled for local Iago build")
      return
    }

    // Start checking for updates with a 10-second delay
    setTimeout(() => {
      if (process.env.NODE_ENV === "development") {
        console.log("[AutoUpdater] Development mode: Skipping auto check (use manual button)");
      } else {
        autoUpdater.checkForUpdatesAndNotify().catch(err => {
          console.error("[AutoUpdater] Failed to check for updates:", err);
        });
      }
    }, 10000);
  }

  private async checkForUpdatesManual(): Promise<void> {
    try {
      console.log('[AutoUpdater] Checking for updates manually via GitHub API...');
      const releaseManager = ReleaseNotesManager.getInstance();
      // Fetch latest release
      const notes = await releaseManager.fetchReleaseNotes('latest');

      if (notes) {
        const currentVersion = app.getVersion();
        const latestVersionTag = notes.version; // e.g., "v1.2.0" or "1.2.0"
        const latestVersion = latestVersionTag.replace(/^v/, '');

        console.log(`[AutoUpdater] Manual Check: Current=${currentVersion}, Latest=${latestVersion}`);

        if (this.isVersionNewer(currentVersion, latestVersion)) {
          console.log('[AutoUpdater] Manual Check: New version found!');
          this.updateAvailable = true;
          this.updateDownloadState = 'available';
          this.downloadedUpdateInfo = null;

          // Mock an info object compatible with electron-updater
          const info = {
            version: latestVersion,
            files: [] as any[],
            path: '',
            sha512: '',
            releaseName: notes.summary,
            releaseNotes: notes.fullBody
          };

          // Notify renderer
          this.broadcast("update-available", {
            ...info,
            parsedNotes: notes
          });
        } else {
          console.log('[AutoUpdater] Manual Check: App is up to date.');
          this.updateAvailable = false;
          this.updateDownloadState = 'idle';
          this.downloadedUpdateInfo = null;
          this.broadcast("update-not-available", { version: currentVersion });
        }
      }
    } catch (err) {
      console.error('[AutoUpdater] Manual update check failed:', err);
    }
  }

  private isVersionNewer(current: string, latest: string): boolean {
    // EC-01 fix: strip pre-release suffixes (e.g. "2.1.0-beta.1" → "2.1.0")
    // before splitting so Number() never returns NaN on comparison.
    const stripPre = (v: string) => v.replace(/-.*$/, '');
    const c = stripPre(current).split('.').map(Number);
    const l = stripPre(latest).split('.').map(Number);

    for (let i = 0; i < 3; i++) {
      const cv = c[i] || 0;
      const lv = l[i] || 0;
      if (lv > cv) return true;
      if (lv < cv) return false;
    }
    return false;
  }


  public async quitAndInstallUpdate(): Promise<void> {
    console.log('[AutoUpdater] quitAndInstall called - applying update...')

    // Real in-place install + relaunch. Available on signed macOS builds and on
    // all packaged Windows/Linux builds (see canAutoInstall()). Squirrel.Mac will
    // unpack the staged ZIP, swap the .app, and relaunch.
    if (canAutoInstall()) {
      console.log('[AutoUpdater] Performing real quitAndInstall (signed/auto-installable build)')
      setImmediate(() => {
        try {
          // isSilent=false (show installer UI on Windows), forceRunAfter=true (relaunch).
          autoUpdater.quitAndInstall(false, true)
        } catch (err) {
          console.error('[AutoUpdater] quitAndInstall failed:', err)
          app.exit(0)
        }
      })
      return
    }

    // FALLBACK (unsigned macOS / non-installable build): we can't swap+relaunch in
    // place, so open the folder holding the downloaded update and quit so the user
    // can install it by hand.
    if (process.platform === 'darwin') {
      try {
        // Prefer the public info.filePath from the update-downloaded event where
        // available. Fall back to the private API only if for some reason the event
        // path is absent (shouldn't happen for a packaged build).
        const updateFile =
          (autoUpdater as any).downloadedUpdateHelper?.file ??
          (autoUpdater as any).updateInfo?.filePath ??
          undefined
        console.log('[AutoUpdater] Downloaded update file:', updateFile)

        if (updateFile) {
          const updateDir = path.dirname(updateFile)
          // Open the directory containing the update in Finder
          await shell.openPath(updateDir)
          console.log('[AutoUpdater] Opened update directory:', updateDir)

          // Quit the app so user can install new version
          setTimeout(() => app.quit(), 1000)
          return
        }
      } catch (err) {
        console.error('[AutoUpdater] Failed to open update directory:', err)
      }

      // openPath failed or updateFile was absent — just quit so the user can
      // manually find the staged zip in ~/Library/Caches/electron-update/…
      // or redownload from GitHub releases. Never call quitAndInstall on an
      // unsigned macOS build — Squirrel.Mac will fail silently.
      setTimeout(() => app.quit(), 1000)
      return
    }

    // Last-resort fallback: Windows/Linux — quitAndInstall works there without a
    // Developer ID signature because NSIS/Squirrel handles it differently.
    setImmediate(() => {
      try {
        autoUpdater.quitAndInstall(false, true)
      } catch (err) {
        console.error('[AutoUpdater] quitAndInstall failed:', err)
        app.exit(0)
      }
    })
  }

  /** Whether this build can do a real in-place auto-install (see canAutoInstall()). */
  public canAutoUpdate(): boolean {
    return AUTO_UPDATES_ENABLED && canAutoInstall()
  }

  public async checkForUpdates(): Promise<void> {
    if (!AUTO_UPDATES_ENABLED) {
      console.log('[AutoUpdater] Manual update check ignored; automatic updates are disabled for local Iago build')
      this.broadcast("update-error", 'Automatic updates are disabled for this local Iago build.')
      return
    }

    console.log('[AutoUpdater] Manual check for updates requested')
    try {
      // In development mode, use manual GitHub API check (electron-updater skips in dev)
      if (process.env.NODE_ENV === "development") {
        await this.checkForUpdatesManual()
      } else {
        await autoUpdater.checkForUpdatesAndNotify()
      }
    } catch (err: any) {
      console.error('[AutoUpdater] checkForUpdates failed:', err)
      const errorMessage = err.message || err.toString() || 'Update check failed'
      this.broadcast("update-error", errorMessage)
    }
  }

  public async downloadUpdate(): Promise<void> {
    if (!AUTO_UPDATES_ENABLED) {
      console.log('[AutoUpdater] Download update ignored; automatic updates are disabled for local Iago build')
      this.broadcast('update-error', 'Automatic updates are disabled for this local Iago build.')
      return
    }

    if (this.updateDownloadState === 'downloaded' && this.downloadedUpdateInfo) {
      console.log('[AutoUpdater] Download already completed — re-broadcasting downloaded update')
      this.broadcast('update-downloaded', this.downloadedUpdateInfo)
      return
    }

    if (this.updateDownloadState === 'downloading') {
      console.log('[AutoUpdater] Download already in progress — ignoring duplicate request')
      await this.updateDownloadPromise
      return
    }

    if (!this.updateAvailable) {
      const message = 'No update is currently available to download.'
      console.warn(`[AutoUpdater] ${message}`)
      this.broadcast('update-error', message)
      return
    }

    console.log('[AutoUpdater] Starting download...')
    this.updateDownloadState = 'downloading'
    try {
      // Errors during download are surfaced via autoUpdater.on("error") which
      // already broadcasts "update-error". Do not broadcast here to avoid duplicates.
      this.updateDownloadPromise = autoUpdater.downloadUpdate().catch(err => {
        console.error('[AutoUpdater] downloadUpdate failed:', err)
        this.updateDownloadState = this.updateAvailable ? 'available' : 'idle'
        this.updateDownloadPromise = null
        throw err
      })
      await this.updateDownloadPromise
    } catch (err: any) {
      console.error('[AutoUpdater] downloadUpdate exception:', err)
      this.updateDownloadState = this.updateAvailable ? 'available' : 'idle'
      this.updateDownloadPromise = null
    }
  }

  // New Property for System Audio & Microphone
  private systemAudioCapture: SystemAudioCapture | null = null;
  private microphoneCapture: MicrophoneCapture | null = null;
  private audioTestCapture: MicrophoneCapture | null = null; // For audio settings test
  private _audioTestStarting = false;               // P2-12: in-flight guard against concurrent calls
  private googleSTT: STTProvider | null = null; // Interviewer
  private googleSTT_User: STTProvider | null = null; // User
  // Debug meeting-audio recorder (docs/designs/meeting-audio-recording.md).
  // Lives on AppState (not the wire* closures) because wireSystemCapture /
  // wireMicCapture are re-created several times per meeting on
  // reconfigure/recovery/resume. _lastRecordingDirectory keeps the
  // open-folder IPC handler working for the rest of the app session.
  private meetingAudioRecorder: MeetingAudioRecorder | null = null;
  private _lastRecordingDirectory: string | null = null;
  /** Keyless STT boot-race banner state (docs/plans/2026-08-09-stt-boot-race-repair.md):
   *  true while [openai selected + no stored key + no gateway coverage] holds after the
   *  boot coverage answer became due. Renderer pulls this on mount via
   *  get-stt-openai-key-missing (push can fire before the overlay's listener exists). */
  private sttOpenAiKeyMissing = false;
  /** The boot coverage answer is due: the first detection pass completed, or the bounded
   *  wait expired. evaluateSttOpenAiKeyMissing() never fires before this — a
   *  gateway-covered keyless user must not see a false alarm at boot while the answer
   *  is still in flight. */
  private sttCoverageAnswerDue = false;

  /**
   * Audio auto-selection (docs/designs/audio-device-auto-selection.md
   * Section 6). The coordinator owns the pure per-side (mic/speaker)
   * ARMED -> CONFIRMING -> HANDOFF -> LIVE state machines; every side effect
   * it decides on (open/teardown/persist/emit/warn) is executed here via the
   * injected DiscoveryDeps, so the decision core stays free of Electron/
   * native imports. isRecoveryInProgress / isDefaultSwitchInProgress surface
   * the existing teardown mutex flags so loser teardown / winner latch never
   * races setupAudioRecoveryHandler / rebindSystemAudioCapture /
   * rebindMicrophoneCapture (design's "teardown must compose with existing
   * concurrency discipline" requirement).
   */
  private audioDiscoveryCoordinator: AudioDiscoveryCoordinator = new AudioDiscoveryCoordinator({
    openCandidates: (side, deviceIds) => this.discoveryOpenCandidates(side, deviceIds),
    teardownLosers: (side, keep) => this.discoveryTeardownLosers(side, keep),
    openStt: (side, winner) => this.discoveryOpenStt(side, winner),
    persist: (side, value, follow) => this.persistDiscoveryLatch(side, value, follow),
    emitState: (side, payload) => this.emitDiscoveryState(side, payload),
    warn: (side) => this.discoveryWarn(side),
    // Fix iteration 3 (requirement 4): _micRecoveryInProgress was missing
    // from this OR chain, so a confirmTimeout/winnerFailed dispatch was
    // never deferred while mic recovery (setupMicRecoveryHandler) was
    // mid-flight -- only system-audio recovery and the two default-switch
    // flags gated MUTEX_DEFERRED_EVENTS.
    isRecoveryInProgress: () => this._systemAudioRecoveryInProgress || this._micRecoveryInProgress,
    isDefaultSwitchInProgress: () => this._defaultOutputSwitchInProgress || this._defaultInputSwitchInProgress,
  } satisfies DiscoveryDeps);

  /** Open native probes per side, keyed by candidate device id, for teardown. */
  private readonly _discoveryProbes: Record<Side, Map<string, any>> = {
    mic: new Map(),
    speaker: new Map(),
  };

  /**
   * Fix iteration 1 (Issue 2): per-side discovery-cycle generation counter,
   * mirroring the existing _meetingGeneration precedent. discoveryOpenStt's
   * speaker branch awaits waitForResolvedDeviceTruth for up to 10s with NO
   * cycle identity -- unlike the rest of main.ts, which guards every async
   * meeting-lifecycle continuation with _meetingGeneration/isCurrentMeeting().
   * A meeting end or re-arm during that 10s window would otherwise land a
   * stale async dispatch (resolved/winnerFailed) on whatever the CURRENT
   * side state happens to be, because the pure core's reducer only gates on
   * phase, not on WHICH discovery cycle produced the event.
   *
   * Incremented on every event that starts a NEW cycle or definitively ends
   * the current one for a side:
   *   - armAudioDiscovery: the single re-arm entry point (covers both the
   *     'start' and 'pinnedMissing' dispatch paths -- see that method).
   *   - stopDiscoveryProbes: meeting-end / app-quit teardown for the side(s)
   *     being torn down.
   * discoveryOpenStt captures the generation at entry; every async
   * continuation dispatch (mic .then/.catch, speaker .then/.catch/await)
   * routes through dispatchResolved/dispatchWinnerFailed, which bail if the
   * side's generation has since moved on.
   */
  private readonly _discoveryGeneration: Record<Side, number> = { mic: 0, speaker: 0 };

  /**
   * Energy-polling loop (docs/designs/audio-device-auto-selection.md
   * Sections 2/3 -- "energy-polling loop" task). Closes the last main-process
   * gap in Phase 3: nothing previously dispatched 'energy' or
   * 'confirmTimeout' events into the coordinator, so Auto mode's ARMED phase
   * never advanced (no candidate could ever confirm, no confirmTimeout could
   * ever resolve a tie-break) -- discovery hung forever.
   *
   * While a side is ARMED or CONFIRMING, _discoveryPollTimers[side] polls
   * every open native probe's energyRecent(DISCOVERY_ENERGY_WINDOW_SAMPLES)
   * on a DISCOVERY_POLL_INTERVAL_MS cadence (see startDiscoveryPolling) and
   * dispatches one {type:'energy', deviceId, level, frame, nowMs} event per
   * open candidate. Frame counters live in _discoveryPollState (the pure
   * discoveryPollPlanner.mjs helper) -- this class only owns the timers and
   * the native probe I/O, mirroring the audioDiscoveryCore.mjs /
   * AudioDiscoveryCoordinator split.
   *
   * _discoveryConfirmTimers[side] is a one-shot timer scheduled the moment a
   * side's emitState effect reports phase 'CONFIRMING' (see
   * emitDiscoveryState -> handleDiscoveryPhaseTransition), firing
   * {type:'confirmTimeout', nowMs} after confirmTimeoutDelayMs(cfg) -- the
   * design's ~250ms tie-break window (config.tieBreakMs) plus a small
   * epsilon. Cancelled whenever the side leaves CONFIRMING by any other
   * means (reaching HANDOFF, or a re-arm back to ARMED via winnerFailed/
   * pinnedMissing/stopDiscoveryProbes).
   *
   * Both timer maps are `.unref()`'d so a lingering discovery side (e.g. an
   * indefinitely-armed meeting where nobody has spoken yet) never keeps the
   * Node event loop alive / blocks process exit.
   */
  private readonly _discoveryPollTimers: Record<Side, NodeJS.Timeout | null> = { mic: null, speaker: null };
  private readonly _discoveryConfirmTimers: Record<Side, NodeJS.Timeout | null> = { mic: null, speaker: null };
  private _discoveryPollState: PollPlannerState = initPollPlannerState();

  /**
   * Arm discovery for a side (design Section 2/3): reset the coordinator's
   * per-side state machine to the live candidate set and dispatch 'start',
   * which triggers the openCandidates + emitState('ARMED') effects.
   *
   * osDefaultId is resolved HERE, fresh, on every arm (not once at
   * construction) -- device defaults change between meetings (e.g. a
   * Bluetooth headset swap), so a stale snapshot would silently disable the
   * follow-default rule. Mic and speaker have INDEPENDENT OS defaults, each
   * looked up via its own native getter and threaded only into that side's
   * config (resetSide's osDefaultId param -- see AudioDiscoveryCoordinator's
   * per-side `configs`):
   *   - mic:     getDefaultInputDeviceId()  -- cpal name namespace, same as
   *              AudioDevices.getInputDevices() ids (native-module/src/
   *              microphone.rs default_input_device_uid).
   *   - speaker: getDefaultOutputDeviceId() -- platform-native UID namespace,
   *              same as AudioDevices.getOutputDevices() ids
   *              (native-module/src/speaker.rs default_output_device_uid).
   * Both getters return ids in the SAME namespace as their side's candidate
   * list, so the pure core's `resolvedId === osDefaultId` comparison
   * (audioDiscoveryCore.mjs handleConfirmTimeout/handleResolved) is a real
   * comparison, not an accidental type coincidence.
   *
   * Task 3.10 (design Section 5 -- "stale pinned device reverts to Auto"):
   * a pinned-but-missing id is threaded through resetSide's pinnedId param
   * via the optional `opts.pinnedMissingId`. When present, this dispatches
   * 'pinnedMissing' instead of 'start' -- the pure core's handlePinnedMissing
   * (audioDiscoveryCore.mjs) re-arms exactly like 'start' (openCandidates +
   * emitState ARMED, no warn) but also clears state.pinnedId explicitly and
   * names the real cause in the event stream, rather than silently reusing
   * the plain arm path for what is actually a stale-pin recovery.
   */
  private armAudioDiscovery(side: Side, opts?: ArmAudioDiscoveryOptions): void {
    // Task 4.6 (design Section 8, fixture harness -- N racing candidates):
    // in discovery-fixture mode, the candidate set comes from the
    // IAGO_FIXTURE_DISCOVERY_CANDIDATES manifest instead of real device
    // enumeration -- AudioDevices.getInputDevices()/getOutputDevices() query
    // the native module directly and have no notion of scripted fixture
    // candidates.
    const candidateIds = isDiscoveryFixtureMode()
      ? getDiscoveryFixtureCandidateIds(side)
      : (side === 'mic'
        ? AudioDevices.getInputDevices()
        : AudioDevices.getOutputDevices()
      ).map(d => d.id);

    const NativeModule: any = loadNativeModule();
    let osDefaultId: string | undefined;
    if (NativeModule) {
      if (side === 'mic' && typeof NativeModule.getDefaultInputDeviceId === 'function') {
        osDefaultId = NativeModule.getDefaultInputDeviceId() || undefined;
      } else if (side === 'speaker' && typeof NativeModule.getDefaultOutputDeviceId === 'function') {
        osDefaultId = NativeModule.getDefaultOutputDeviceId() || undefined;
      }
    }

    // Fix iteration 2 (Issue 3): a stale pre-roll buffer from a PREVIOUS
    // latch/meeting must not survive into this (re-)arm -- otherwise it gets
    // prepended to this arm's eventual first chunk even though it captured
    // audio from a different device/meeting. armAudioDiscovery is the sole
    // re-arm entry point (meeting start AND winnerFailed re-arm), so clearing
    // it here covers both.
    this.discoveryPendingPreroll[side] = null;
    // Fix iteration 1 (Issue 2): bump this side's discovery generation on
    // every (re-)arm -- armAudioDiscovery is the single re-arm entry point
    // for BOTH the 'start' and 'pinnedMissing' dispatch paths below, so one
    // increment here covers both. Any async continuation captured by a
    // discoveryOpenStt call from the PREVIOUS cycle (still in flight) will
    // see this new generation and bail rather than acting on stale state.
    this._discoveryGeneration[side]++;
    this.audioDiscoveryCoordinator.resetSide(side, candidateIds, opts?.pinnedMissingId, osDefaultId);
    if (opts?.pinnedMissingId) {
      this.audioDiscoveryCoordinator.dispatch(side, { type: 'pinnedMissing', pinnedId: opts.pinnedMissingId });
    } else {
      this.audioDiscoveryCoordinator.dispatch(side, { type: 'start' });
    }
  }

  /**
   * Pre-roll PCM pending injection into the live STT stream, keyed by side.
   * Populated by discoveryOpenStt (the winner's take_buffered() output,
   * converted to the Int16LE PCM format wireMicCapture/wireSystemCapture
   * already write to STT) and consumed by wireMicCapture/wireSystemCapture's
   * first 'data' chunk after the discovery-driven rebind -- see the doc
   * comment on discoveryOpenStt for why this is the minimal seam rather than
   * a deeper pipeline change.
   */
  private discoveryPendingPreroll: Record<Side, Buffer | null> = { mic: null, speaker: null };
  // Debug meeting-audio recording (rate-integrity gate, ledger A3): the rate
  // of the pending pre-roll above -- probe-NATIVE on live hardware (no
  // resampler exists in the probe path), 16000 in discovery-fixture mode,
  // null when unknown. Stamped alongside the buffer in discoveryOpenStt;
  // consumed + cleared together with it by the pre-roll seams in
  // wireSystemCapture/wireMicCapture. (The other sites that null the buffer
  // leave a stale rate behind, which is unreadable: the seams gate on the
  // buffer being non-null.)
  private discoveryPendingPrerollRate: Record<Side, number | null> = { mic: null, speaker: null };

  /**
   * DiscoveryDeps.openCandidates: open one native probe per candidate device
   * id for `side`. Guarded exactly like DefaultInputWatcher's
   * getDefaultInputDeviceId check -- an older native binary without
   * openAudioProbe silently no-ops (with a warn log) instead of throwing, so
   * the rest of the pipeline still works, just without auto-discovery.
   */
  private discoveryOpenCandidates(side: Side, deviceIds: string[]): void {
    // Task 4.6 (design Section 8): in discovery-fixture mode, candidates are
    // FixtureAudioProbe instances scripted from IAGO_FIXTURE_DISCOVERY_CANDIDATES,
    // never real native probes -- so the native-module availability check
    // below is skipped entirely for this path.
    const fixtureMode = isDiscoveryFixtureMode();
    const NativeModule: any = fixtureMode ? null : loadNativeModule();
    if (!fixtureMode && (!NativeModule || typeof NativeModule.openAudioProbe !== 'function')) {
      console.warn(`[AudioDiscovery] Native openAudioProbe unavailable -- skipping ${side} candidate probes (${deviceIds.length} requested).`);
      this.audioDiscoveryCoordinator.dispatch(side, { type: 'allCandidatesFailedToOpen' });
      return;
    }
    // AudioProbe's kind argument is 'mic' | 'speaker' (native-module/src/lib.rs
    // open_audio_probe) -- NOT the 'input'/'output' vocabulary the rest of this
    // file uses for device kind.
    const kind = side === 'mic' ? 'mic' : 'speaker';
    const probes = this._discoveryProbes[side];
    let openedAny = false;
    for (const deviceId of deviceIds) {
      // Fix iteration 1 (Issue 2): a stale/leaked probe entry (e.g. left over
      // from a side that was still ARMED/CONFIRMING when the previous
      // meeting ended, before stopAllDiscoveryProbes existed to clean it up)
      // must NOT be treated as "already open and fine" -- close + replace it
      // with a fresh probe instead of silently skipping the re-open.
      const stale = probes.get(deviceId);
      if (stale) {
        try {
          stale.pause?.();
        } catch (err) {
          console.warn(`[AudioDiscovery] Failed to pause stale ${side} probe ${deviceId} before replacing it:`, err);
        }
        probes.delete(deviceId);
      }
      try {
        // 'default' is the renderer/localStorage sentinel, not a real cpal/
        // CoreAudio device id -- pass undefined so the native side opens the
        // actual OS-default route (mirrors normalizeDeviceId's convention).
        const probe = fixtureMode
          ? openDiscoveryFixtureProbe(side, deviceId)
          : NativeModule.openAudioProbe(kind, deviceId === 'default' ? undefined : deviceId);
        probe.play();
        probes.set(deviceId, probe);
        openedAny = true;
      } catch (err) {
        console.warn(`[AudioDiscovery] Failed to open probe for ${side} candidate ${deviceId}:`, err);
      }
    }
    if (!openedAny && deviceIds.length > 0) {
      this.audioDiscoveryCoordinator.dispatch(side, { type: 'allCandidatesFailedToOpen' });
    }

    // Energy-polling loop (design Sections 2/3): (re-)arm a FRESH poll cycle
    // for exactly the probes that actually opened -- `probes.keys()`, not the
    // originally-requested `deviceIds` (some may have failed to open above).
    // resetPollPlannerSide always replaces the side's frame counters wholesale
    // (see discoveryPollPlanner.mjs's doc comment), so a re-arm never resumes
    // stale per-candidate streaks from a prior arm.
    this._discoveryPollState = resetPollPlannerSide(this._discoveryPollState, side, [...probes.keys()]);
    this.startDiscoveryPolling(side);
  }

  /**
   * Start (or restart, fresh) the energy-polling loop for `side`: every
   * DISCOVERY_POLL_INTERVAL_MS, poll each currently-open native probe's
   * energyRecent(DISCOVERY_ENERGY_WINDOW_SAMPLES) and dispatch one 'energy'
   * event per candidate into the coordinator (see pollDiscoveryEnergy).
   * Always stops any existing timer for `side` first -- a re-arm (winnerFailed
   * / pinnedMissing calling discoveryOpenCandidates again) must get a FRESH
   * loop, never two overlapping intervals ticking the same side.
   */
  private startDiscoveryPolling(side: Side): void {
    this.stopDiscoveryPolling(side);
    const timer = setInterval(() => this.pollDiscoveryEnergy(side), DISCOVERY_POLL_INTERVAL_MS);
    // Never keep the process alive just to poll an indefinitely-armed side
    // (design Section 1: "Armed indefinitely: no timeout... ARMED costs
    // nothing over time"). Node-only API; guarded for non-Node timer shapes.
    (timer as unknown as { unref?: () => void }).unref?.();
    this._discoveryPollTimers[side] = timer;
  }

  /** Stop `side`'s energy-polling timer, if running. Idempotent. */
  private stopDiscoveryPolling(side: Side): void {
    const timer = this._discoveryPollTimers[side];
    if (timer) {
      clearInterval(timer);
      this._discoveryPollTimers[side] = null;
    }
  }

  /**
   * One energy-polling tick for `side` (design Sections 2/3): read every
   * currently-open probe's energyRecent(DISCOVERY_ENERGY_WINDOW_SAMPLES),
   * advance _discoveryPollState's per-candidate frame counters via the pure
   * discoveryPollPlanner.mjs helper, and dispatch the resulting 'energy'
   * events into the coordinator. A probe call that throws (device
   * unplugged / stream error mid-discovery) drops that candidate from BOTH
   * the native probe map and the planner's frame counters -- design Section
   * 3: "a candidate fails -> dropped silently" -- without disturbing the
   * rest of the race or crashing the poll tick.
   */
  private pollDiscoveryEnergy(side: Side): void {
    const probes = this._discoveryProbes[side];
    const levels = new Map<string, number>();
    for (const [deviceId, probe] of probes) {
      try {
        levels.set(deviceId, probe.energyRecent(DISCOVERY_ENERGY_WINDOW_SAMPLES));
      } catch (err) {
        console.warn(`[AudioDiscovery] energyRecent failed for ${side} candidate ${deviceId} -- dropping:`, err);
        probes.delete(deviceId);
        this._discoveryPollState = dropPollPlannerCandidate(this._discoveryPollState, side, deviceId);
        // Fix iteration 1 (Issue 1): removing the failed candidate from the
        // NATIVE probe map / poll planner is not enough -- the pure core
        // (audioDiscoveryCore.mjs) has its own perDevice[deviceId] record
        // (including a recorded firstConfirmMs if it had already confirmed)
        // that survives unless explicitly purged. Without this dispatch, a
        // candidate that confirmed and then died before confirmTimeout fires
        // could still WIN the tie-break, leaving discoveryOpenStt to find no
        // probe for the "winner" and burn a full winnerFailed self-heal
        // cycle -- contrary to design Section 3's "a candidate fails ->
        // dropped silently".
        this.audioDiscoveryCoordinator.dispatch(side, { type: 'candidateDropped', deviceId });
      }
    }
    const nowMs = Date.now();
    const { state, events } = tickPollPlanner(this._discoveryPollState, side, levels, nowMs);
    this._discoveryPollState = state;
    for (const event of events) {
      this.audioDiscoveryCoordinator.dispatch(side, event);
    }
  }

  /**
   * Schedule (if not already scheduled) the one-shot confirmTimeout dispatch
   * for `side`, DISCOVERY_DEFAULT_CONFIG.tieBreakMs (+ epsilon) after it
   * entered CONFIRMING (design Section 2's ~250ms tie-break window). tieBreakMs
   * never varies per side (only osDefaultId does -- see
   * AudioDiscoveryCoordinator's `configs` field doc), so the shared
   * DEFAULT_CONFIG value is authoritative here without needing a per-side
   * getter on the coordinator. Idempotent: a side already CONFIRMING (e.g. a
   * SECOND candidate confirming while the first's timer is still pending)
   * must not reschedule/reset the window.
   */
  private scheduleDiscoveryConfirmTimeout(side: Side): void {
    if (this._discoveryConfirmTimers[side]) return;
    const delayMs = confirmTimeoutDelayMs(DISCOVERY_DEFAULT_CONFIG);
    const timer = setTimeout(() => {
      this._discoveryConfirmTimers[side] = null;
      this.audioDiscoveryCoordinator.dispatch(side, { type: 'confirmTimeout', nowMs: Date.now() });
    }, delayMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    this._discoveryConfirmTimers[side] = timer;
  }

  /**
   * Cancel `side`'s pending confirmTimeout timer, if any. Called whenever the
   * side is observed to leave (or never be in) CONFIRMING -- reaching
   * HANDOFF/LIVE, or re-arming back to ARMED (winnerFailed / pinnedMissing /
   * stopDiscoveryProbes teardown). Idempotent.
   */
  private cancelDiscoveryConfirmTimeout(side: Side): void {
    const timer = this._discoveryConfirmTimers[side];
    if (timer) {
      clearTimeout(timer);
      this._discoveryConfirmTimers[side] = null;
    }
  }

  /**
   * DiscoveryDeps.teardownLosers: pause + release every open probe for
   * `side` except `keep` (design Section 3: losers are torn down immediately
   * at latch). AudioProbe's napi surface (lib.rs) exposes play/pause, not
   * close/stop/destroy -- pausing and dropping the JS reference is the
   * correct teardown here; the Rust struct is freed when napi garbage-
   * collects the wrapper, the same lifecycle every other probe reference
   * (e.g. the winner, released in discoveryOpenStt) already follows.
   */
  private discoveryTeardownLosers(side: Side, keep: string | undefined): void {
    const probes = this._discoveryProbes[side];
    for (const [deviceId, probe] of probes) {
      if (deviceId === keep) continue;
      try {
        probe?.pause?.();
      } catch (err) {
        console.warn(`[AudioDiscovery] Failed to pause losing ${side} probe ${deviceId}:`, err);
      }
      probes.delete(deviceId);
    }
  }

  /**
   * Fix iteration 1 (Issue 2, CRITICAL): close + drop every open discovery
   * probe for `side` (or every side, when omitted). Unlike discoveryTeardownLosers
   * (called mid-discovery, at latch, to drop everything except the winner),
   * this is the meeting-end / app-quit teardown path -- it must handle a side
   * that is STILL ARMED/CONFIRMING (all candidates open, no winner yet) or
   * stuck in HANDOFF (winner's probe already claimed by discoveryOpenStt, but
   * a rebind failure could theoretically leave other bookkeeping around).
   * Without this, a side that never reached LIVE by the time the meeting
   * stops (or the app quits) leaves its native CPAL/WASAPI probe handles
   * open indefinitely -- and discoveryOpenCandidates' re-arm on the NEXT
   * meeting would have silently skipped reopening them (fixed above) were it
   * not for this teardown draining the map first.
   *
   * Also resets the coordinator's own per-side state (no dispatch -- resetSide
   * just reinitializes internal state, it does not broadcast/emit anything)
   * so the coordinator does not keep claiming ARMED/CONFIRMING/HANDOFF for a
   * side whose probes were just forcibly closed out from under it.
   */
  private stopDiscoveryProbes(side?: Side): void {
    const sides: Side[] = side ? [side] : ['mic', 'speaker'];
    for (const s of sides) {
      const probes = this._discoveryProbes[s];
      for (const [deviceId, probe] of probes) {
        try {
          probe?.pause?.();
        } catch (err) {
          console.warn(`[AudioDiscovery] Failed to pause ${s} probe ${deviceId} during teardown:`, err);
        }
      }
      probes.clear();
      // Fix iteration 2 (Issue 3): a side torn down here may still be
      // holding a pre-roll buffer (e.g. HANDOFF claimed a winner's
      // take_buffered() output but the meeting ended / app quit before the
      // rebind ever resolved) -- clear it so it cannot leak forward into a
      // later meeting's first chunk.
      this.discoveryPendingPreroll[s] = null;
      // Part C review fix (asymmetric stale-state cleanup, fixture-mode
      // only): mirror the discoveryPendingPreroll[s] clear above for
      // captureFactory's fixture-only pending offset/deviceId maps -- a side
      // torn down here may have had setPendingFixtureStartOffsetBytes/
      // setPendingFixtureResolvedDeviceId populated (discoveryOpenStt's
      // fixture branch) for a rebind that never got to construct a capture
      // before teardown (meeting end / app quit). Same side->channel
      // mapping as discoveryOpenStt's fixture branch.
      clearPendingFixtureOptions(s === 'mic' ? 'mic' : 'system');
      // Fix iteration 1 (Issue 2): bump this side's discovery generation on
      // teardown too (not just on re-arm) -- a discoveryOpenStt call from
      // the cycle that just got torn down (meeting end / app quit) may still
      // have an async continuation in flight (e.g. the speaker branch's
      // waitForResolvedDeviceTruth, bounded up to 10s); this ensures it is
      // recognized as stale even if armAudioDiscovery is never called again
      // for this side (e.g. app quit, no next meeting).
      this._discoveryGeneration[s]++;
      this.audioDiscoveryCoordinator.resetSide(s, []);
      // Energy-polling loop teardown (same place probes are torn down, per
      // the task's no-timer-leak requirement): stop this side's poll
      // interval and cancel any pending confirmTimeout timer. This path
      // (unlike a normal ARMED->CONFIRMING->HANDOFF->LIVE phase transition,
      // which stops polling via emitDiscoveryState's phase handling) resets
      // the coordinator directly without dispatching, so no emitState effect
      // fires to trigger that cleanup -- it must happen explicitly here too.
      this.stopDiscoveryPolling(s);
      this.cancelDiscoveryConfirmTimeout(s);
      this._discoveryPollState = resetPollPlannerSide(this._discoveryPollState, s, []);
    }
  }

  /** Convenience: stop every discovery probe on both sides. */
  private stopAllDiscoveryProbes(): void {
    this.stopDiscoveryProbes();
  }

  // Public wrapper for the before-quit hook, mirroring
  // stopDefaultOutputWatcherForShutdown/stopDefaultInputWatcherForShutdown --
  // shutdown does not hold a `this` reference inside the AppState class.
  public stopAllDiscoveryProbesForShutdown(): void {
    this.stopAllDiscoveryProbes();
  }

  /**
   * DiscoveryDeps.openStt: the winning candidate hands off to the real
   * capture + STT pipeline (design Section 3 HANDOFF).
   *
   * Claims the winning probe, pulls its retained pre-roll via
   * take_buffered(), converts it to the pipeline's Int16LE PCM format, and
   * queues it in discoveryPendingPreroll so wireMicCapture/wireSystemCapture
   * writes it to STT ahead of the first live chunk (see that field's doc
   * comment) -- then hands the resolved device to the existing live-rebind
   * capture-start path (rebindMicrophoneCapture / rebindSystemAudioCapture),
   * the same production path manual device selection already uses.
   *
   * PRAGMATIC DEVIATION from the design's exact HANDOFF diagram (documented,
   * not hidden): the pure core's `openStt` effect does not carry the exact
   * monotonic sample index at which the winner was confirmed (audioDiscoveryCore.mjs
   * only tracks nowMs/streak per device, not a sample counter). This method
   * therefore takes the probe's CURRENT sample index (getSampleIndex(), the
   * instant openStt actually runs) as the latch point rather than the exact
   * confirmation-time index the design diagram describes. Confirmation and
   * hand-off happen back-to-back on the same tick, so in practice this is a
   * few milliseconds later than ideal -- close enough that the pre-roll still
   * covers the onset, but not the exact atomic cutover Section 3 specifies.
   * Closing that gap precisely is Phase 4 fixture-harness territory (it
   * requires wiring a real sample-indexed latch event through the pure core).
   *
   * Also uses the AudioProbe's own get_resolved_device_id() (non-empty only
   * for the Windows SpeakerProbe backend; the MicProbe backend has no
   * separate resolution step, so `winner` IS already the resolved id there)
   * to dispatch the pure core's 'resolved' event with the TRUTH id, driving
   * Task 3.5's two-branch persist rule off the same ground truth
   * SystemAudioCapture.ts:90 already establishes for manual selection.
   */
  private discoveryOpenStt(side: Side, winner: string | undefined): void {
    // Fix iteration 1 (Issue 2): snapshot this side's discovery generation
    // NOW, before any async work starts. armAudioDiscovery/stopDiscoveryProbes
    // bump this._discoveryGeneration[side] on the next (re-)arm or teardown;
    // every async continuation below (mic .then/.catch, speaker
    // .then/.catch/await) compares against this captured value via
    // dispatchResolved/dispatchWinnerFailed before dispatching into the
    // coordinator, so a stale in-flight continuation from THIS call cannot
    // land on a later, unrelated discovery cycle.
    const generation = this._discoveryGeneration[side];
    const probes = this._discoveryProbes[side];
    const winningProbe = winner ? probes.get(winner) : undefined;
    let resolvedId = winner ?? '';

    if (winningProbe) {
      try {
        const latchIndex = winningProbe.getSampleIndex();
        const probeBuffer = winningProbe.takeBuffered(latchIndex);
        if (probeBuffer?.samples?.length) {
          this.discoveryPendingPreroll[side] = convertProbeSamplesToPcm16(probeBuffer.samples);
          // Debug meeting-audio recording (rate-integrity gate, ledger A3):
          // remember the pre-roll's ACTUAL rate so the tee seams can compare
          // it against the live stream's locked rate. Native probes capture
          // at the device's NATIVE hardware rate (AudioProbe.get_sample_rate;
          // there is no resampler anywhere in the probe path);
          // FixtureAudioProbe exposes no getSampleRate and runs at the
          // canonical 16000 (DISCOVERY_FIXTURE_SAMPLE_RATE,
          // FixtureAudioProbe.ts); anything else is unknown -> null, and the
          // seams then skip the tee rather than guess.
          this.discoveryPendingPrerollRate[side] =
            typeof winningProbe.getSampleRate === 'function'
              ? winningProbe.getSampleRate()
              : isDiscoveryFixtureMode()
                ? 16000
                : null;
        }
        if (typeof winningProbe.getResolvedDeviceId === 'function') {
          const nativeResolvedId = winningProbe.getResolvedDeviceId();
          if (nativeResolvedId) resolvedId = nativeResolvedId;
        }
        // Task 4.6 (design Section 3, discovery HANDOFF continuation): in
        // discovery-fixture mode, the pre-roll above is a slice of the SAME
        // scripted WAV the post-HANDOFF live FixtureCapture will stream (see
        // captureFactory's IAGO_FIXTURE_MIC/IAGO_FIXTURE_SPEAKER substitution)
        // -- so the live capture must resume from latchIndex, not replay from
        // byte 0, or the opening words captured in the pre-roll above would
        // be duplicated by the live capture re-streaming them from scratch.
        // int16 PCM is 2 bytes/sample; both FixtureAudioProbe and
        // FixtureCapture operate at the SAME 16kHz canonical rate (see
        // FixtureAudioProbe.ts's doc comment), so no resampling is needed.
        if (isDiscoveryFixtureMode()) {
          const channel = side === 'mic' ? 'mic' : 'system';
          setPendingFixtureStartOffsetBytes(channel, latchIndex * 2);
          if (side === 'speaker') {
            // Speaker/system HANDOFF only advances once a resolved_device
            // truth event fires (waitForResolvedDeviceTruth, below) --
            // FixtureCapture never emits one on its own (see
            // FixtureCaptureOptions.resolvedDeviceId's doc comment), so
            // discovery-fixture mode would otherwise hang 10s and re-arm
            // forever every time. resolvedId here is the fixture manifest's
            // own device id (from getResolvedDeviceId() above), so this is
            // never a real hardware id crossing into the fixture path.
            setPendingFixtureResolvedDeviceId('system', resolvedId);
          }
        }
      } catch (err) {
        console.warn(`[AudioDiscovery] takeBuffered failed for ${side} winner ${winner}:`, err);
      } finally {
        // The winner's probe job is done -- the real capture takes over from
        // here. Pause + release it the same way teardownLosers does.
        try { winningProbe.pause?.(); } catch { /* best-effort */ }
        if (winner) probes.delete(winner);
      }
    }

    // Fix iteration 3 (review of commits through cc76cd4): promise
    // RESOLUTION of rebindMicrophoneCapture/rebindSystemAudioCapture does
    // NOT mean the winner actually survived to a live, truthful capture --
    // three concrete leaks fixed here:
    //   Leak 1 (mic fallback masks failure): rebindMicrophoneCapture used to
    //     silently fall back to the default device and RESOLVE when the
    //     winner failed to open, so 'resolved' fired (LIVE + persist) for a
    //     device that was never actually opened.
    //   Leak 2 (silent-bail early returns): rebindMicrophoneCapture/
    //     rebindSystemAudioCapture bail (return early) on _isQuitting,
    //     !isCurrentMeeting(), and various in-flight mutex flags -- these
    //     used to RESOLVE too, firing 'resolved' with NO capture opened.
    //   Leak 3 (speaker promise is meaningless): createSystemAudioCapture is
    //     LAZY -- Rust resolves/falls back to a device ASYNCHRONOUSLY after
    //     start() (SystemAudioDeviceTruth's 'resolved_device' event); the
    //     promise essentially never rejects for a dead winner.
    //
    // Fix: both rebinds now return a status -- 'rebound' | 'bailed' |
    // 'fell-back' (rebindSystemAudioCapture never knows 'fell-back'
    // synchronously, so it only returns 'rebound' | 'bailed'; the speaker
    // branch below derives the fallback case from the TRUTH event instead,
    // per Leak 3). dispatchResolved fires ONLY once real success is proven
    // (mic: status === 'rebound'; speaker: a resolved_device event with
    // usedFallback === false). Every other outcome dispatches winnerFailed
    // (re-arms discovery from scratch, no persist -- design Section 3).
    //
    // 'bailed' handling (Leak 2 resolution): rather than a silent no-op that
    // could strand the side in HANDOFF forever, 'bailed' dispatches
    // winnerFailed too. This is safe and cannot strand or mis-persist:
    //   - A bail caused by an in-flight mutex (_micRecoveryInProgress /
    //     _systemAudioRecoveryInProgress / _defaultInputSwitchInProgress /
    //     _defaultOutputSwitchInProgress) dispatches 'winnerFailed', which
    //     AudioDiscoveryCoordinator.dispatch() ALREADY defers (queues, does
    //     not drop -- see MUTEX_DEFERRED_EVENTS) while that same mutex is
    //     held, and replays via retryAllDeferred() from the SAME finally
    //     block that clears it. It cannot be dropped.
    //   - A bail caused by quit/meeting-end is a safe no-op in effect --
    //     stopDiscoveryProbes/resetSide already tear down or reset this side
    //     by the time it would matter (meeting-end/quit convergence).
    // Either way, 'resolved' never fires for a bail, so no wrong preference
    // is ever persisted.
    const dispatchResolved = () => {
      // Fix iteration 1 (Issue 2): bail if this side's discovery cycle has
      // moved on since `generation` was captured at the top of this method
      // (a meeting end / re-arm during the async wait above bumped
      // _discoveryGeneration[side]). The pure core's reducer only gates on
      // phase, not on WHICH cycle produced the event -- without this guard a
      // stale resolution could wrongly persist/latch a LATER, unrelated
      // discovery cycle's side.
      if (this._discoveryGeneration[side] !== generation) {
        console.warn(`[AudioDiscovery] Stale ${side} discovery generation -- dropping late 'resolved' dispatch for winner '${winner}' (expected gen ${generation}, current ${this._discoveryGeneration[side]}).`);
        return;
      }
      this.audioDiscoveryCoordinator.dispatch(side, { type: 'resolved', resolvedId });
    };
    const dispatchWinnerFailed = (err: unknown) => {
      // Fix iteration 1 (Issue 2): same stale-generation bail as
      // dispatchResolved above -- a stale winnerFailed must not re-arm/unwind
      // a LATER, unrelated discovery cycle that has already started.
      if (this._discoveryGeneration[side] !== generation) {
        console.warn(`[AudioDiscovery] Stale ${side} discovery generation -- dropping late 'winnerFailed' dispatch for winner '${winner}' (expected gen ${generation}, current ${this._discoveryGeneration[side]}):`, err);
        return;
      }
      console.error(`[AudioDiscovery] Rebind failed for ${side} discovery winner ${winner} -- re-arming discovery from scratch:`, err);
      // Fix iteration 2 (Issue 3): the pre-roll buffer captured above (for
      // the winner that just failed to open) must not survive into the
      // re-armed discovery cycle -- otherwise it leaks forward and gets
      // prepended to a LATER, unrelated capture's first chunk (even a
      // different meeting, if no chunk ever arrives before this fires).
      this.discoveryPendingPreroll[side] = null;
      // Part C review fix (asymmetric stale-state cleanup, fixture-mode
      // only): setPendingFixtureStartOffsetBytes/setPendingFixtureResolvedDeviceId
      // above (this method's fixture branch) populate captureFactory's
      // module-level pending maps synchronously, BEFORE the async rebind
      // that just failed -- so a bailed rebind (this call site) must clear
      // them here too, exactly like discoveryPendingPreroll[side] above, or
      // they leak forward into the next fixture capture built for this
      // channel. Same side->channel mapping as this method's fixture branch.
      clearPendingFixtureOptions(side === 'mic' ? 'mic' : 'system');
      this.audioDiscoveryCoordinator.dispatch(side, { type: 'winnerFailed' });
    };

    const rebindTarget = winner === 'default' ? undefined : winner;
    if (side === 'mic') {
      // Mic side (design: "mic capture has no resolved_device event") -- the
      // rebind's own status IS the truth; no separate truth event to await.
      const handleMicRebindStatus = (status: 'rebound' | 'bailed' | 'fell-back') => {
        if (status === 'rebound') {
          dispatchResolved();
          return;
        }
        if (status === 'fell-back') {
          dispatchWinnerFailed(new Error(`mic rebind fell back to the default device instead of winner '${winner}'`));
          return;
        }
        dispatchWinnerFailed(new Error(`mic rebind bailed for winner '${winner}' (quit/meeting-end/mutex in flight)`));
      };
      void this.rebindMicrophoneCapture(rebindTarget, { logPrefix: '[AudioDiscovery]' })
        .then(handleMicRebindStatus)
        .catch(dispatchWinnerFailed);
    } else {
      // Speaker side (Leak 3): gate dispatchResolved on the FIRST
      // resolved_device TRUTH event from the freshly-created capture, not on
      // the rebind promise settling. Use the truth event's id (never the
      // requested winner) -- see this method's top-of-function doc comment /
      // Task 3.5's two-branch persist rule.
      const handleSpeakerRebindStatus = async (status: 'rebound' | 'bailed') => {
        if (status === 'bailed') {
          dispatchWinnerFailed(new Error(`speaker rebind bailed for winner '${winner}' (quit/meeting-end/mutex in flight)`));
          return;
        }
        const capture = this.systemAudioCapture;
        if (!capture) {
          dispatchWinnerFailed(new Error('speaker rebind reported rebound but produced no capture instance'));
          return;
        }
        const truth = await this.waitForResolvedDeviceTruth(capture);
        if (!truth) {
          dispatchWinnerFailed(new Error(`speaker rebind: no resolved_device truth event within bound for winner '${winner}'`));
          return;
        }
        if (truth.usedFallback) {
          dispatchWinnerFailed(new Error(`speaker rebind fell back to the default device instead of winner '${winner}'`));
          return;
        }
        resolvedId = truth.id;
        dispatchResolved();
      };
      void this.rebindSystemAudioCapture(rebindTarget, {
        logPrefix: '[AudioDiscovery]',
        broadcastReason: 'discovery-latch',
      })
        .then(handleSpeakerRebindStatus)
        .catch(dispatchWinnerFailed);
    }
  }

  /**
   * Leak 3 (Fix iteration 3): createSystemAudioCapture is LAZY -- Rust
   * resolves (or falls back) to a device ASYNCHRONOUSLY after start() and
   * reports the ground truth via the SystemAudioDeviceTruth 'resolved_device'
   * event (SystemAudioCapture.ts's pollResolvedDevice, polled at 1s/8s post-
   * start -- see wireSystemCapture's matching listener). A settled
   * rebindSystemAudioCapture PROMISE proves only that construction was
   * attempted and did not bail; it is NOT proof the winner actually opened.
   * discoveryOpenStt's speaker branch awaits this helper instead of trusting
   * promise settlement, per design's "persisted preference is not written
   * until a winner survives to LIVE." Bounded to `timeoutMs` (default 10s,
   * comfortably past the 8s poll) -- no event within the bound resolves null,
   * which the caller treats as a failure (dispatchWinnerFailed).
   */
  private waitForResolvedDeviceTruth(
    capture: SystemAudioCapture,
    timeoutMs: number = 10000,
  ): Promise<ResolvedDeviceTruth | null> {
    return new Promise(resolve => {
      let settled = false;
      const onResolved = (payload: ResolvedDeviceTruth) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(payload);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        capture.off('resolved_device', onResolved);
        resolve(null);
      }, timeoutMs);
      capture.once('resolved_device', onResolved);
    });
  }

  /**
   * Marks a side proven (idempotent) and broadcasts device-proven to the
   * renderer so it can persist inputProven/outputProven in localStorage
   * (Task 3.9, design Section 5). Called from three sites:
   *   - persistDiscoveryLatch: a discovery latch is proven by definition --
   *     it heard sound during CONFIRMING, before the production capture is
   *     even rewired.
   *   - wireSystemCapture: the moment systemAudioHealth.proven flips true on
   *     first meaningful chunk.
   *   - wireMicCapture: the moment the zero-fill detector observes its first
   *     non-zero chunk -- tracked here for cross-session persistence parity
   *     even though wireMicCapture does not yet CONSUME a pre-armed proven
   *     seed to gate its own warnings (see the doc comment at that call
   *     site; parity is deliberately deferred, matching Section 5's
   *     mic-side TODO).
   */
  private markSideProven(side: Side): void {
    if (this.provenState[side]) return;
    this.provenState[side] = true;
    this.sendToSettingsSurfaces('device-proven', { side, proven: true });
  }

  /**
   * DiscoveryDeps.persist (Task 3.5 -- design Section 5's two-branch latch
   * write path). By the time this fires, the pure core has already computed
   * `value`/`follow` from the RESOLVED (truth) id dispatched in
   * discoveryOpenStt's 'resolved' event -- never the requested id (design:
   * "Discovery consults the resolved device from the existing resolved_device
   * truth events, never the requested ID -- SystemAudioCapture.ts:90"):
   *   - follow branch: value === 'default', follow === true (winner IS the
   *     OS default -- the existing DefaultOutputWatcher / DefaultInputWatcher
   *     stays in charge of this side).
   *   - concrete branch: value === the resolved device id, follow === false.
   * Main does not own localStorage (that's the renderer -- Task 3.7); it
   * broadcasts a discovery-latched event carrying { side, value, follow } for
   * the renderer to write into preferredInputDeviceId/preferredOutputDeviceId,
   * and re-broadcasts device-selection-applied so the widget pills / Settings
   * selectors immediately reflect the latch via the same sync path manual
   * selection already uses.
   */
  private persistDiscoveryLatch(side: Side, value: string, follow: boolean): void {
    console.log(`[AudioDiscovery] Discovery latched ${side} -> '${value}' (follow=${follow}).`);
    // Task 4.7 (design Section 8, fixture-smoke discovery scenario): the
    // ONLY point this method's own value/follow computation (from the
    // reducer's RESOLVED truth id) is observable from outside the process --
    // logs it so the smoke scenario can assert the correct candidate latched.
    fixtureLog('discovery_latched', { side, value, follow });
    // Task 3.9 (design Section 5): a discovery latch is proven BY DEFINITION
    // -- it heard real sound during CONFIRMING, before the production
    // capture is even rewired to the winner. Mark it now rather than
    // waiting for the production classifier's own first-chunk transition.
    // Fix iteration 1 (Issue 2, review of commit 5ab56d3): delegate to
    // markSideProven instead of inlining its body -- the previous inline
    // form duplicated both the direct state assignment and its own
    // sendToSettingsSurfaces call, bypassing markSideProven's idempotency
    // guard, so re-latching an already-proven side re-broadcast a
    // redundant device-proven event.
    this.markSideProven(side);
    this.sendToSettingsSurfaces('discovery-latched', { side, value, follow });
    this.broadcastDeviceSelection({
      kind: side === 'mic' ? 'input' : 'output',
      requested: value,
      actual: value,
      fellBack: false,
    });
  }

  /**
   * Task 3.10 (design Section 5): "If a pinned device is missing at meeting
   * start, that side silently reverts to Auto (re-arms discovery) instead
   * of showing the fallback banner." Persists the reverted 'auto'
   * preference via the SAME discovery-latched channel persistDiscoveryLatch
   * uses -- SettingsOverlay's onDiscoveryLatched handler writes `value`
   * into preferredInputDeviceId/preferredOutputDeviceId exactly like a real
   * discovery latch, so the revert survives restarts.
   *
   * Deliberately does NOT delegate to persistDiscoveryLatch itself: a stale
   * pinned device going missing proves nothing about whether the newly
   * (re-)armed Auto side will ever hear sound, so markSideProven must not
   * fire here, and there is no resolved device to report via
   * broadcastDeviceSelection -- that fallback-banner broadcast (fellBack:
   * true) is exactly what design Section 5 says NOT to show for this case.
   */
  private revertStalePinnedDeviceToAuto(side: Side): void {
    console.log(`[Main] Stale pinned ${side} device -- silently reverting preference to 'auto' (no fallback banner).`);
    this.sendToSettingsSurfaces('discovery-latched', { side, value: 'auto', follow: false });
  }

  /**
   * Best-effort friendly-name lookup for a device id, for the
   * discovery-state-changed payload's `resolvedName` (design Section 4: the
   * pill shows the truncated device name, e.g. "Yeti X").
   */
  private resolveDiscoveryDeviceName(side: Side, deviceId: string | undefined): string | undefined {
    if (!deviceId) return undefined;
    try {
      const devices = side === 'mic' ? AudioDevices.getInputDevices() : AudioDevices.getOutputDevices();
      return devices.find(d => d.id === deviceId)?.name;
    } catch {
      return undefined;
    }
  }

  /**
   * DiscoveryDeps.emitState (Task 3.6): broadcast discovery-state-changed to
   * the widget (meeting surfaces -- launcher + overlay, the same targeting
   * stt-status/audio-capture-failed already use; see
   * AudioStatusBroadcastTargeting.test.mjs) so the pills can render
   * Auto ●, CONFIRMING, or the resolved device name (design Section 4/6).
   * The pure core's effect shape names the device id differently per phase
   * (`candidate` while CONFIRMING, `winner` at HANDOFF, `resolvedId` at
   * LIVE) -- normalized here to one `deviceId` key so the renderer doesn't
   * need to know the state machine's internal vocabulary.
   */
  private emitDiscoveryState(side: Side, payload: DiscoveryEffect): void {
    const raw = payload as unknown as Record<string, unknown>;
    const deviceId = (raw.candidate ?? raw.winner ?? raw.resolvedId) as string | undefined;
    // Task 4.7 (design Section 8, fixture-smoke discovery scenario): every
    // ARMED/CONFIRMING/HANDOFF/LIVE transition, in file order -- lets the
    // discovery scenario's verifier bound "no capture-issue warning during
    // the ARMED window" using event ORDER (this side's first ARMED line
    // through its LIVE line) rather than fragile wall-clock timestamps.
    fixtureLog('discovery_state', { side, phase: raw.phase, deviceId });
    this.sendToMeetingSurfaces('discovery-state-changed', {
      side,
      phase: raw.phase as string,
      deviceId,
      resolvedName: this.resolveDiscoveryDeviceName(side, deviceId),
    });
    this.handleDiscoveryPhaseForEnergyPolling(side, raw.phase as string);
  }

  /**
   * Energy-polling loop lifecycle, driven by the coordinator's own emitState
   * effect (the cleanest observable phase-transition point -- see the task's
   * "detect via the coordinator's emitState effect or state inspection" note):
   *   - CONFIRMING: schedule the confirmTimeout tie-break timer (idempotent --
   *     a later confirmer during the same CONFIRMING window must not reset it).
   *   - anything else (HANDOFF / LIVE / ARMED): cancel any pending confirmTimeout
   *     timer -- the side left CONFIRMING (latched, or re-armed).
   *   - HANDOFF / LIVE specifically: stop the energy-polling loop too -- design
   *     Section 3's "poll while ARMED or CONFIRMING" no longer applies once a
   *     winner has latched (teardownLosers/openStt have already claimed/closed
   *     the probes this side would otherwise keep polling).
   * ARMED does not need to (re)start polling here -- discoveryOpenCandidates
   * (the 'openCandidates' effect, which fires in the SAME effects batch as
   * this 'emitState' effect for 'start'/'pinnedMissing'/'winnerFailed') already
   * did that.
   */
  private handleDiscoveryPhaseForEnergyPolling(side: Side, phase: string): void {
    if (phase === 'CONFIRMING') {
      this.scheduleDiscoveryConfirmTimeout(side);
      return;
    }
    this.cancelDiscoveryConfirmTimeout(side);
    if (phase === 'HANDOFF' || phase === 'LIVE') {
      this.stopDiscoveryPolling(side);
    }
  }

  /**
   * DiscoveryDeps.warn: the existing capture-issue warning broadcast path
   * (design Section 5's "discovery exhausted -- all candidates fail to
   * OPEN" case, the only warn path reachable pre-latch).
   */
  private discoveryWarn(side: Side): void {
    this.sendAudioCaptureFailed({
      channel: side === 'mic' ? 'mic' : 'system',
      message: `Audio discovery could not find a working ${side === 'mic' ? 'microphone' : 'speaker'} device.`,
      attempt: 0,
      maxAttempts: 0,
      terminal: false,
      stuck: false,
    });
  }

  /**
   * Fixture autorun lifecycle hook: aggregate unsettled final-transcribe work
   * across both STT channels. Cloud providers do not expose this optional
   * capability and therefore contribute zero.
   */
  public getPendingSttFinalCount(): number {
    return (this.googleSTT?.getPendingFinalCount?.() ?? 0)
      + (this.googleSTT_User?.getPendingFinalCount?.() ?? 0);
  }

  /**
   * Fixture autorun lifecycle hook: endMeeting() intentionally returns after
   * launching _pendingTeardown so the live UI stays responsive. Autorun must
   * await it before exiting the process, or trailing finals are truncated.
   */
  public async waitForMeetingTeardown(): Promise<void> {
    await this._pendingTeardown;
  }

  private createSTTProvider(speaker: 'interviewer' | 'user'): STTProvider | null {
    const { CredentialsManager } = require('./services/CredentialsManager');
    const sttProvider = CredentialsManager.getInstance().getSttProvider();
    const sttLanguage = CredentialsManager.getInstance().getSttLanguage();

    // 'none' means the user has explicitly disabled STT (no provider selected).
    // Return null so the pipeline skips STT without falling back to Google.
    if (sttProvider === 'none') {
      console.log(`[Main] STT provider is 'none' — audio capture will proceed but transcription is disabled.`);
      return null;
    }

    let stt: STTProvider;

    if (sttProvider === 'deepgram') {
      const apiKey = CredentialsManager.getInstance().getDeepgramApiKey();
      if (apiKey) {
        console.log(`[Main] Using DeepgramStreamingSTT for ${speaker}`);
        const dg = new DeepgramStreamingSTT(apiKey, speaker === 'interviewer' ? 'system' : 'mic');
        // Opt-in diarization (#3): only on the remote/system channel ('interviewer'), where
        // multiple people may speak. The mic channel is always the local user ('me'), so
        // diarizing it adds cost with no benefit. Default OFF via flag.
        try {
          if (speaker === 'interviewer' && isIntelligenceFlagEnabled('speakerDiarizationV1')) {
            dg.setDiarization(true);
          }
        } catch { /* flag read non-fatal */ }
        stt = dg;
      } else {
        console.warn(`[Main] No API key for Deepgram STT, falling back to GoogleSTT`);
        stt = new GoogleSTT(speaker);
      }
    } else if (sttProvider === 'soniox') {
      const apiKey = CredentialsManager.getInstance().getSonioxApiKey();
      if (apiKey) {
        console.log(`[Main] Using SonioxStreamingSTT for ${speaker}`);
        stt = new SonioxStreamingSTT(apiKey);
      } else {
        console.warn(`[Main] No API key for Soniox STT, falling back to GoogleSTT`);
        stt = new GoogleSTT(speaker);
      }
    } else if (sttProvider === 'elevenlabs') {
      const apiKey = CredentialsManager.getInstance().getElevenLabsApiKey();
      if (apiKey) {
        console.log(`[Main] Using ElevenLabsStreamingSTT for ${speaker}`);
        stt = new ElevenLabsStreamingSTT(apiKey);
      } else {
        console.warn(`[Main] No API key for ElevenLabs STT, falling back to GoogleSTT`);
        stt = new GoogleSTT(speaker);
      }
    } else if (sttProvider === 'openai') {
      // OpenAI: WebSocket Realtime (gpt-realtime-whisper → gpt-4o-transcribe → gpt-4o-mini-transcribe) with whisper-1 REST fallback.
      // If a custom OpenAI-compatible base URL is configured (e.g. Speaches), the STT class
      // skips the Realtime WS path and uses REST against the custom endpoint.
      const apiKey = CredentialsManager.getInstance().getOpenAiSttApiKey();
      const baseUrl = CredentialsManager.getInstance().getOpenAiSttBaseUrl();
      const { OneCLIGatewayService } = require('./services/OneCLIGatewayService');
      const { ONECLI_PLACEHOLDER_KEY } = require('./services/onecliTransport');
      const oneCliGw = OneCLIGatewayService.getInstance();
      let sttGatewayTransport: { agent: unknown; ca: string } | null = null;
      // A custom non-default baseUrl bypasses WS entirely today (the class
      // forces REST-only against that endpoint) — keep that behavior: never
      // engage the gateway when a custom endpoint is configured.
      const isDefaultSttEndpoint = !baseUrl || baseUrl === 'https://api.openai.com';
      // MIRROR NOTE: applySttGatewayRouting() re-evaluates this same decision
      // when gateway status changes later (late-bind push) -- keep in sync.
      if (isDefaultSttEndpoint && oneCliGw.isProviderRouted('openai') && oneCliGw.isRealtimeWsRoutable()) {
        const agent = oneCliGw.nodeHttpsAgent();
        const ca = oneCliGw.getCaCertificate();
        if (agent && ca) sttGatewayTransport = { agent, ca };
      }
      if (apiKey || sttGatewayTransport) {
        const effectiveSttKey = sttGatewayTransport ? ONECLI_PLACEHOLDER_KEY : apiKey;
        if (sttGatewayTransport) console.log('[STT] OpenAI streaming STT routed via OneCLI gateway');
        console.log(`[Main] Using OpenAIStreamingSTT for ${speaker}${baseUrl ? ` (custom endpoint: ${baseUrl})` : ' (WebSocket+REST fallback)'}`);
        // BOOT-RACE SUSPENDERS (docs/plans/2026-08-09-stt-boot-race-repair.md):
        // construction stays SYNCHRONOUS (an await here would let a reconfigure
        // clobber a started provider). If the boot coverage answer isn't known yet
        // (no pass has FOUND the gateway and the boot detection window is open),
        // arm the instance's bounded FIRST-CONNECT deferral instead — the ring
        // buffer holds pre-session audio, so no speech is lost while the first
        // connect waits (<=3s) for the pushed route. Custom endpoints and
        // already-routed constructions never defer.
        const gatewayCoverageSettled =
          !isDefaultSttEndpoint || sttGatewayTransport !== null || oneCliGw.isCoverageSettled();
        stt = new OpenAIStreamingSTT(
          effectiveSttKey,
          baseUrl,
          sttGatewayTransport,
          gatewayCoverageSettled ? null : (timeoutMs: number) => oneCliGw.awaitCoverage(timeoutMs),
        );
      } else {
        console.warn(`[Main] No API key for OpenAI STT, falling back to GoogleSTT`);
        stt = new GoogleSTT(speaker);
      }
    } else if (sttProvider === 'groq' || sttProvider === 'azure' || sttProvider === 'ibmwatson') {
      let apiKey: string | undefined;
      let region: string | undefined;
      let modelOverride: string | undefined;

      if (sttProvider === 'groq') {
        apiKey = CredentialsManager.getInstance().getGroqSttApiKey();
        modelOverride = CredentialsManager.getInstance().getGroqSttModel();
      } else if (sttProvider === 'azure') {
        apiKey = CredentialsManager.getInstance().getAzureApiKey();
        region = CredentialsManager.getInstance().getAzureRegion();
      } else if (sttProvider === 'ibmwatson') {
        apiKey = CredentialsManager.getInstance().getIbmWatsonApiKey();
        region = CredentialsManager.getInstance().getIbmWatsonRegion();
      }

      if (apiKey) {
        console.log(`[Main] Using RestSTT (${sttProvider}) for ${speaker}`);
        stt = new RestSTT(sttProvider, apiKey, modelOverride, region);
      } else {
        console.warn(`[Main] No API key for ${sttProvider} STT, falling back to GoogleSTT`);
        stt = new GoogleSTT(speaker);
      }
    } else if (sttProvider === 'local-whisper') {
      const { LocalWhisperSTT } = require('./audio/LocalWhisperSTT');
      const sm = SettingsManager.getInstance();
      const globalModel = sm.get('localWhisperModel') ?? 'Xenova/whisper-small.en';
      // Per-channel override: when enabled the two STT instances may load
      // different models (e.g. Moonshine Tiny for mic, Moonshine Base for
      // system audio). Falls back to globalModel if the per-channel slot is
      // empty or the feature is disabled.
      let modelId = globalModel;
      if (sm.get('localWhisperPerChannelEnabled')) {
        const override = speaker === 'interviewer'
          ? sm.get('localWhisperModelSystem')
          : sm.get('localWhisperModelMic');
        if (override) modelId = override;
      }
      console.log(`[Main] Using LocalWhisperSTT for ${speaker}, model: ${modelId}`);
      const lws = new LocalWhisperSTT(modelId);
      // Channel label disambiguates the two concurrent instances in latency logs.
      lws.setChannel(speaker === 'interviewer' ? 'system' : 'mic');
      stt = lws as any;
    } else {
      stt = new GoogleSTT(speaker);
    }

    stt.setRecognitionLanguage(sttLanguage);

    // Wire Transcript Events
    stt.on('transcript', (segment: { text: string, isFinal: boolean, confidence: number, speakerId?: string, startedAtMs?: number, endedAtMs?: number }) => {
      // Accept transcripts while a meeting is active OR while we're draining
      // trailing finals after Stop. `_isDraining` covers the ~250 ms grace
      // window between Stop click and STT socket close so the user's last
      // sentence isn't silently dropped.
      if (!this.isMeetingActive && !this._isDraining) {
        // [STTTRACE] Log-only, finals only (partials would be too noisy) —
        // shows exactly when a completed transcript is dropped by this guard.
        if (segment.isFinal) {
          console.log(`[STTTRACE] t=${Date.now()} ch=${speaker} MAIN_GUARD drop isMeetingActive=${this.isMeetingActive} isDraining=${this._isDraining}`);
        }
        return;
      }
      if (segment.isFinal) {
        console.log(`[STTTRACE] t=${Date.now()} ch=${speaker} MAIN_GUARD accept isMeetingActive=${this.isMeetingActive} isDraining=${this._isDraining}`);
      }

      // Utterance coalescing (2026-07-20): a coalesced final carries startedAtMs
      // (the nowMs of its FIRST fragment) so the persisted transcript row is
      // stamped with when the speaker actually started the utterance, not when
      // this (possibly seconds-later, post-coalescing) event happened to arrive.
      // Segment end timestamps (2026-08-09): endedAtMs is the provider's best
      // end-of-utterance estimate (Deepgram word offsets / ElevenLabs word
      // timestamps); providers without timing fall back to Date.now() at
      // receipt = wall-clock at finalization (overshoots the true end by the
      // finalization latency — documented fidelity difference).
      // Below, the RAG live feed and the throttled UI display payload
      // deliberately keep Date.now() (receipt-time) instead -- only this
      // durable transcript row uses the utterance's own times.
      this.intelligenceManager.handleTranscript({
        speaker: speaker,
        ...(segment.speakerId ? { speakerId: segment.speakerId } : {}),
        text: segment.text,
        timestamp: segment.startedAtMs ?? Date.now(),
        endTimestamp: segment.endedAtMs ?? Date.now(),
        final: segment.isFinal,
        confidence: segment.confidence
      });

      // Dev-only fixture playback mode: record transcript segments to the JSONL
      // run log. No-op unless IAGO_FIXTURE_MIC + IAGO_FIXTURE_SPEAKER are set.
      if (isFixtureMode()) {
        recordTranscript(speaker, { text: segment.text, isFinal: segment.isFinal, confidence: segment.confidence });
      }

      // Feed final transcript to JIT RAG indexer
      if (segment.isFinal && this.ragManager) {
        this.ragManager.feedLiveTranscript([{
          speaker: speaker,
          text: segment.text,
          timestamp: Date.now()
        }]);
      }

      const payload = {
        speaker: speaker,
        ...(segment.speakerId ? { speakerId: segment.speakerId } : {}),
        text: segment.text,
        timestamp: Date.now(),
        final: segment.isFinal,
        confidence: segment.confidence
      };
      // Display-only send, partial-throttled (finals pass through immediately).
      // The answer path above (handleTranscript / RAG feed) is unaffected.
      this.sendThrottledTranscript(payload);

      // Feed final recruiter (system audio) transcripts to the premium
      // negotiation tracker. Issue #272: gate by active mode template so the
      // tracker never accumulates negotiation state in modes where salary is
      // out of scope (technical-interview, team-meet, lecture). Output gating
      // in LLMHelper is the primary defense; gating at the source stops state
      // from carrying over to any future read site. Fails open if ModesManager
      // is unavailable.
      if (segment.isFinal && speaker === 'interviewer') {
        let trackerFeedAllowed = true;
        try {
          const { ModesManager } = require('./services/ModesManager');
          trackerFeedAllowed = ModesManager.getInstance().isPremiumKnowledgeInterceptAllowed();
        } catch (_err) {
          // fail open — preserve existing behaviour for modes that need the tracker
        }
        if (trackerFeedAllowed) {
          this.knowledgeOrchestrator?.feedInterviewerUtterance?.(segment.text);
        }
      }
    });

    // Consecutive failure counter — reset on any successful final transcript
    let _consecutiveErrors = 0;

    // B2: Track state so we broadcast 'connected' on recovery from failed/reconnecting.
    // Initialize to 'awaiting-audio' so the renderer's UI starts in the neutral
    // "Listening for audio…" state until the first isFinal transcript proves
    // the pipeline is actually flowing. Pre-fix this was 'reconnecting' which
    // implied a recovery state from the get-go.
    let _lastState: 'connected' | 'reconnecting' | 'failed' | 'awaiting-audio' = 'awaiting-audio';

    stt.on('error', (err: Error) => {
      // Google streamingRecognize's 10s silence timeout closes the stream
      // with gRPC code 11 ("Audio Timeout Error"). GoogleSTT already
      // swallows this case before it reaches us, but other providers may
      // surface a similar idle-timeout that the lazy-reconnect path
      // recovers from cleanly. Downgrade to a one-liner here as well so
      // a stray bubble-up doesn't cascade into stack-trace noise.
      const grpcCode = (err as any)?.code;
      if (grpcCode === 11 || /Audio Timeout Error/i.test(err.message || '')) {
        console.warn(`[Main] STT (${speaker}) idle-timed-out (provider's no-audio limit), reconnecting on next chunk.`);
        return;
      }

      console.error(`[Main] STT (${speaker}) Error:`, err);

      // Extract richer error info from Axios errors (RestSTT)
      let errorMessage = err.message;
      const axiosErr = err as any;
      const httpStatus = axiosErr?.response?.status || 0;
      if (axiosErr?.response?.data?.error) {
        const respErr = axiosErr.response.data.error;
        const respMsg = typeof respErr === 'string' ? respErr : (respErr.message || respErr.code || JSON.stringify(respErr));
        errorMessage = httpStatus ? `${httpStatus} ${respMsg}` : respMsg;
      } else if (httpStatus) {
        errorMessage = `${httpStatus} ${axiosErr.response.statusText}`;
      }

      // Dev-only fixture playback mode: surface STT errors in the JSONL run
      // log (Bug 2 from the Windows e2e run: Deepgram auth failures were
      // console-only and the fixture log showed zero errors). Same guard
      // pattern as recordTranscript. Logged AFTER the idle-timeout early
      // return above, so benign no-audio reconnects don't pollute the log.
      if (isFixtureMode()) {
        fixtureLog('error', {
          stage: 'stt',
          channel: speaker,
          provider: sttProvider,
          message: errorMessage,
          ...(httpStatus ? { httpStatus } : {}),
        });
      }

      // Immediately fatal: auth/account problems — no amount of retrying helps
      const isAuthError = httpStatus === 401
        || err.message.toLowerCase().includes('auth_timeout')
        || err.message.toLowerCase().includes('invalid_key')
        || err.message.toLowerCase().includes('invalid api')
        || err.message.toLowerCase().includes('authentication');

      const isQuotaError = err.message.toLowerCase().includes('transcription_quota_exceeded')
        || err.message.toLowerCase().includes('quota');

      if (isAuthError) {
        _consecutiveErrors = 0;
        _lastState = 'failed';
        this.sendSttStatus( {
          state: 'failed',
          provider: sttProvider,
          error: errorMessage,
          channel: speaker,
        } as SttStatusPayload);
        return;
      }

      // Retryable: network drop, timeout, 5xx, 400, 429, WS drop
      _consecutiveErrors++;
      const maxErrors = 5;

      if (_consecutiveErrors >= maxErrors || isQuotaError) {
        _lastState = 'failed';
        this.sendSttStatus( {
          state: 'failed',
          provider: sttProvider,
          error: isQuotaError
            ? errorMessage
            : `STT provider failed (${_consecutiveErrors} consecutive errors): ${errorMessage}`,
          channel: speaker,
          reconnectAttempts: _consecutiveErrors,
        } as SttStatusPayload);
      } else {
        _lastState = 'reconnecting';
        this.sendSttStatus( {
          state: 'reconnecting',
          provider: sttProvider,
          error: errorMessage,
          channel: speaker,
          reconnectAttempts: _consecutiveErrors,
        } as SttStatusPayload);
      }
    });

    // Track successful transcripts — resets consecutive error counter
    // Broadcasts 'connected' whenever we recover from reconnecting/failed
    stt.on('transcript', (segment: { text: string, isFinal: boolean, confidence: number }) => {
      if (segment.isFinal) {
        _consecutiveErrors = 0; // Success — reset counter
        if (_lastState !== 'connected') {
          _lastState = 'connected';
          this.sendSttStatus( {
            state: 'connected',
            provider: sttProvider,
            channel: speaker,
          } as SttStatusPayload);
        }
      }
    });

    // Non-fatal telemetry from providers (e.g. OpenAIStreamingSTT emits this
    // when the pre-session ring buffer evicts leading audio while waiting for
    // the WebSocket handshake). Surface it in the main-process log so the
    // signal isn't silently dropped — the event is informational, not a status
    // change, so we don't push it through the stt-status channel.
    stt.on('warning', (w: { code?: string; message?: string; droppedBytes?: number }) => {
      console.warn(`[Main] STT (${speaker}) warning: ${w?.code ?? 'unknown'}`,
        { provider: sttProvider, message: w?.message, droppedBytes: w?.droppedBytes });
    });

    // Persistent-reconnect signal: some providers (e.g. Deepgram) retry
    // indefinitely with a capped backoff, but we want the user to know after
    // ~5 attempts (~30–90s of dead transcript) that the issue is sustained,
    // not a blip. Reuse the stt-status channel with state='reconnecting' and
    // a higher attempts count so the renderer's existing banner picks it up.
    // Harmless no-op for providers that never emit this event.
    stt.on('persistent-reconnect', (info: { attempts: number }) => {
      console.warn(`[Main] STT persistent reconnect (${speaker}): ${info.attempts} consecutive attempts.`);
      this.sendSttStatus( {
        state: 'reconnecting',
        provider: sttProvider,
        error: `Reconnecting to transcription service — ${info.attempts} consecutive attempts. Check your network connection.`,
        channel: speaker,
        reconnectAttempts: info.attempts,
      } as SttStatusPayload);
    });

    // B2: Emit 'awaiting-audio' once the STT provider is wired up but before
    // any audio has flowed. Renderers that joined mid-session sync to this
    // unverified state and display "Listening for audio…" until the first
    // isFinal transcript fires the 'connected' transition above.
    this.sendSttStatus({
      state: 'awaiting-audio',
      provider: sttProvider,
      channel: speaker,
    } as SttStatusPayload);

    // Dev-only fixture playback mode: record which STT instance was actually
    // constructed. instanceClass can differ from provider on key-missing
    // fallbacks (e.g. provider 'deepgram' with no key → GoogleSTT), so a
    // provider/instance mismatch is diagnosable from the JSONL alone (Bug 2).
    if (isFixtureMode()) {
      fixtureLog('stt_instance_created', {
        speaker,
        provider: sttProvider,
        instanceClass: (stt as object)?.constructor?.name,
      });
    }

    return stt;
  }

  /**
   * REFACTOR: wireSystemCapture / wireMicCapture.
   *
   * Previously the listener-wiring blocks for SystemAudioCapture were
   * duplicated three times (setupSystemAudioPipeline + happy-path of
   * reconfigureAudio + fallback-path of reconfigureAudio), each with its own
   * closure-local chunk counter (`_sysChunkCount` / `_rcfgSysChunkCount` /
   * `_dfltSysChunkCount`) and slightly different log prefix. That made it
   * impossible to know which counter was active from the logs.
   *
   * Consolidation: a single helper attaches all four listeners against the
   * given capture instance. The `label` parameter only affects logging so
   * the originating call site is still identifiable. setupAudioRecoveryHandler
   * is also called here so every wire-up path gets recovery for free.
   */
  private wireSystemCapture(capture: SystemAudioCapture, label: string = ''): void {
    const prefix = label ? `[Main] ${label} ` : '[Main] ';
    let chunkCount = 0;

    // TRUTH: broadcast what the native backend ACTUALLY opened once Rust
    // resolves it (~1-8s after start() -- see SystemAudioCapture.
    // getResolvedDeviceId doc comment). This replaces the pre-fix pattern of
    // broadcasting the REQUESTED device id optimistically right after the
    // synchronous, lazy-init constructor returned -- before Rust had
    // resolved (or even opened) any device. Root cause of a 2026-07 incident:
    // a stale persisted WASAPI endpoint GUID silently opened the default
    // device while the UI claimed the user's chosen device for days, with no
    // signal anywhere that a fallback had occurred. Wiring this once here
    // (rather than at each construction call site) means every path that
    // creates a SystemAudioCapture -- initial pipeline setup, reconfigure,
    // resume-from-sleep, recovery, default-output-follow, explicit
    // set-output-device -- gets the same ground-truth broadcast for free.
    capture.on('resolved_device', ({ id, usedFallback }: { id: string; usedFallback: boolean }) => {
      console.log(`${prefix}Resolved output device: '${id}' (fallback: ${usedFallback})`);
      this.broadcastDeviceSelection({
        kind: 'output',
        requested: this._lastRequestedOutputDeviceId || null,
        actual: usedFallback ? 'default' : id,
        fellBack: usedFallback,
        // Reuse the existing fallback-notice UI path so a silently-resolved
        // fallback surfaces the same banner as every other output fallback.
        reason: usedFallback ? 'device-not-found' : undefined,
      });
    });
    // Mid-session stall detector \u2014 see MID_SESSION_STALL_MS below for full
    // rationale. Tracks the last time ANY 'data' event arrived (not amplitude,
    // just presence) so the heartbeat timer can distinguish "dead capture" from
    // "quiet room".
    let lastDataAtMs = 0;
    let midSessionStallEmitted = false;
    let heartbeatTimer: NodeJS.Timeout | null = null;
    // Watchdog: if no chunks arrive within 8s of capture start, the most likely
    // causes are (a) Screen Recording permission was revoked between the TCC
    // check and SCK init, (b) the meeting app routes audio to a device the
    // CoreAudio Tap isn't bound to, or (c) the system is genuinely silent.
    // Production-grade apps surface this so the user knows their interviewer's
    // audio isn't being picked up — instead of staring at an empty transcript.
    //
    // B11: timeout extended from 8000 → 12000ms. The ScreenCaptureKit fallback
    // path (macOS <14.4 hosts or where CoreAudio Tap init fails) takes 5-7s
    // to deliver its first audio buffer on a warm system, and ~8-10s on a
    // slower/contended host. The previous 8s timeout had only a 1-3s margin
    // and produced false-positive "0 chunks in 8s" banners during legitimate
    // SCK cold-start.
    const STUCK_WATCHDOG_MS = 12000;
    const systemAudioHealth = new SystemAudioHealthClassifier({ watchdogMs: STUCK_WATCHDOG_MS, proven: this.provenState.speaker });
    // Fix iteration 1 (Issue 1, review of commit 5ab56d3): one-shot guard for
    // the proven-transition mark below, mirroring wireMicCapture's
    // zerofillLatched. Without this, the data handler re-checked
    // systemAudioHealth.proven on EVERY chunk with no latch, so once a
    // capture proved itself, every subsequent chunk called markSideProven
    // again. That's harmless on its own (markSideProven is idempotent) --
    // UNTIL something else resets provenState.speaker=false out from under a
    // still-running, already-proven capture (e.g. setOutputDevice's reset
    // racing a rebindSystemAudioCapture that bails and leaves the OLD
    // capture in place): the very next chunk would immediately re-latch
    // provenState.speaker back to true and re-broadcast device-proven,
    // silently undoing the reset and persisting `proven` against a device
    // that was never actually rebound to. Latching per-capture-instance
    // (like zerofillLatched) means a torn-down/bailed-around capture can
    // never re-fire once it has already reported its own transition.
    let speakerProvenMarked = false;
    const handleSystemAudioHealthDecision = (decision: any) => {
      if (!decision || decision.type === 'none') return;
      if (decision.type === 'log') {
        const logger = decision.level === 'info' ? console.log : console.warn;
        logger(`${prefix}${decision.message}`);
        return;
      }
      if (decision.type === 'warn-user' && decision.reason === 'same-device-input-output') {
        const msg = formatPermissionMessage('mac-same-device-input-output', { device: decision.device });
        console.warn(`${prefix}SystemAudioCapture ${msg}`);
        this.sendAudioCaptureFailed( {
          channel: 'system',
          message: msg,
          attempt: 0,
          maxAttempts: 3,
          terminal: decision.terminal,
          stuck: decision.stuck,
        });
      }
      // Design Section 5 warning semantics (Task 3.8): a device that has
      // NEVER produced real sound warns on sustained zero-valued chunks --
      // the classifier only ever emits this reason pre-proven (see
      // SystemAudioHealthClassifier.handleChunk's `if (this.proven) return`
      // guard), so no additional proven check is needed here.
      if (decision.type === 'warn-user' && decision.reason === 'sustained-zero-valued-silence') {
        console.warn(`${prefix}${decision.message}`);
        this.sendAudioCaptureFailed( {
          channel: 'system',
          message: decision.message,
          attempt: 0,
          maxAttempts: 3,
          terminal: decision.terminal,
          stuck: decision.stuck,
        });
      }
      // Failure to OPEN always warns, proven or not (design Section 5).
      if (decision.type === 'warn-user' && decision.reason === 'failed-to-open') {
        console.warn(`${prefix}${decision.message}`);
        this.sendAudioCaptureFailed( {
          channel: 'system',
          message: decision.message,
          attempt: 0,
          maxAttempts: 3,
          terminal: decision.terminal,
          stuck: decision.stuck,
        });
      }
      // Zero-chunk escalation: the classifier re-arms after its 12s soft log
      // (initial-silence-no-chunks) and, if STILL zero chunks at 45s, escalates
      // to warn-user instead of logging forever. This mirrors the mid-session
      // stall detector's rationale above (MID_SESSION_STALL_MS) but for a
      // capture that never produced a single chunk in the first place — most
      // often because the selected Output Device isn't the one actually
      // routing the remote party's audio (e.g. a stale pinned device from the
      // 2026-07-17 output-picker bug). Synthesize an 'error' the same way the
      // mid-session heartbeat does so this reuses the existing capped/mutexed
      // destroy+recreate recovery path instead of duplicating recovery logic.
      if (decision.type === 'warn-user' && decision.reason === 'no-chunks-ever-received') {
        console.warn(`${prefix}${decision.message}`);
        this.sendAudioCaptureFailed( {
          channel: 'system',
          message: decision.message,
          attempt: 0,
          maxAttempts: 3,
          terminal: decision.terminal,
          stuck: decision.stuck,
        });
        this.broadcastDeviceSelection({
          kind: 'output',
          requested: this._lastRequestedOutputDeviceId || null,
          actual: null,
          fellBack: true,
          reason: 'system-audio-no-chunks',
        });
        capture.emit('error', new Error(decision.message));
      }
    };
    // MID-SESSION STALL DETECTOR.
    //
    // Distinct from the 0-chunks-at-startup watchdog above, which permanently
    // disarms itself the instant `chunkCount > 0` (see armStuckWatchdog below)
    // and from SystemAudioHealthClassifier's "sustained-zero-valued-silence"
    // case, which requires 'data' events to KEEP ARRIVING (just near-zero
    // amplitude) \u2014 i.e. a genuinely quiet room where the capture is still alive.
    //
    // Root cause (confirmed from production Windows logs, 2026-07-16/17): the
    // native WASAPI loopback capture thread can silently stop delivering ANY
    // 'data' events for extended periods \u2014 minutes, sometimes for the rest of
    // the meeting \u2014 with no native 'error' emitted. The Rust capture loop's
    // `h_event.wait_for_event(3000)` just keeps timing out; the thread is alive,
    // it simply never wakes again on its own. One observed session: the system
    // channel delivered 65 chunks in the first ~30s, then delivered ZERO more
    // for 28 straight minutes (confirmed via DeepgramSTT:system 30s summaries
    // frozen at sent=65 while DeepgramSTT:mic climbed from ~10k to ~35k in the
    // same window) \u2014 i.e. the meeting was demonstrably active the whole time.
    //
    // setupAudioRecoveryHandler()'s destroy+recreate recovery (capped at 3
    // attempts, mutex'd against route changes, user-facing banner) only fires
    // on an explicit 'error' event, so this silent stall previously went
    // completely undetected: no banner, no recovery, remote audio lost for the
    // rest of the meeting \u2014 exactly the "picks up my mic, never the remote
    // party" symptom. A prolonged total ABSENCE of events after having
    // previously seen normal delivery is a much stronger, qualitatively
    // different signal than amplitude silence, so we synthesize an 'error' to
    // reuse the existing capped/mutexed recovery path rather than duplicating
    // recovery logic here.
    const MID_SESSION_STALL_MS = 45000;
    heartbeatTimer = setInterval(() => {
      if (this.systemAudioCapture !== capture) return; // capture replaced/recovered
      if (!this.isMeetingActive) return;
      if (chunkCount === 0) return; // startup case owned by armStuckWatchdog below
      if (midSessionStallEmitted) return;
      // Design Section 5 residual risk (Task 3.8): once a side is PROVEN
      // (has heard real sound), silence -- including total event cessation
      // -- is never monitored again. "A device that genuinely dies quietly
      // after having worked won't raise the capture-issue banner" is an
      // explicit, accepted trade-off, not an oversight.
      if (systemAudioHealth.proven) return;
      const idleMs = Date.now() - lastDataAtMs;
      if (idleMs < MID_SESSION_STALL_MS) return;
      midSessionStallEmitted = true;
      console.warn(`${prefix}SystemAudioCapture produced no audio events for ${Math.round(idleMs / 1000)}s after ${chunkCount} chunks \u2014 treating as a dead capture (not silence) and triggering recovery.`);
      capture.emit('error', new Error(`SystemAudioCapture stalled: no audio events for ${Math.round(idleMs / 1000)}s`));
    }, 5000);

    let stuckTimer: NodeJS.Timeout | null = null;
    const armStuckWatchdog = () => {
      handleSystemAudioHealthDecision(systemAudioHealth.handle({ kind: 'capture-started', nowMs: Date.now() }));
      if (stuckTimer) clearTimeout(stuckTimer);
      stuckTimer = setTimeout(() => {
        if (this.systemAudioCapture !== capture) return; // capture was replaced
        if (chunkCount > 0) return;                       // already producing
        if (!this.isMeetingActive) return;                // meeting ended

        // Bluetooth devices like AirPods register with separate identifiers
        // for input (cpal device name) and output (CoreAudio UID with
        // optional :input/:output suffix). When the user has the same
        // physical device on both sides of the pipeline, macOS cannot run a
        // CoreAudio Process Tap on it while it's also the active microphone
        // — the tap initializes "successfully" but every IO callback yields
        // zero frames. Surface the actual cause instead of a generic
        // "route mismatch" hint so the user knows what to change.
        // The same-device-input-output limitation is a CoreAudio Process Tap
        // constraint — only relevant on macOS. detectSameInputOutputDevice
        // is itself macOS-specific; skip the check on other platforms.
        const sameDeviceName = process.platform === 'darwin'
          ? this.detectSameInputOutputDevice()
          : null;
        if (sameDeviceName) {
          handleSystemAudioHealthDecision(systemAudioHealth.handle({
            kind: 'same-device-route-detected',
            nowMs: Date.now(),
            device: sameDeviceName,
          }));
          return;
        }

        handleSystemAudioHealthDecision(systemAudioHealth.handle({ kind: 'watchdog-tick', nowMs: Date.now() }));
      }, STUCK_WATCHDOG_MS);
    };

    // Synchronous disarm closure exposed on the capture instance so endMeeting()
    // and abortStaleAudioInit() can cancel the stuck watchdog BEFORE stop()/destroy()
    // — without relying on the on('stop') event firing synchronously. Otherwise a
    // short meeting that produced 0 chunks can fire a false "system-audio-stuck"
    // banner up to 12s after the user already stopped.
    const disarmStuckWatchdog = () => {
      if (stuckTimer) { clearTimeout(stuckTimer); stuckTimer = null; }
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
      handleSystemAudioHealthDecision(systemAudioHealth.handle({ kind: 'capture-stopped', nowMs: Date.now() }));
    };
    (capture as any).__disarmStuckWatchdog = disarmStuckWatchdog;
    capture.on('start', armStuckWatchdog);
    capture.on('stop', disarmStuckWatchdog);
    capture.on('data', (chunk: Buffer) => {
      const now = Date.now();
      handleSystemAudioHealthDecision(systemAudioHealth.handle({ kind: 'chunk', nowMs: now, chunk }));
      // Task 3.9: the classifier flips its OWN `.proven` true the instant it
      // sees real (non-zero) signal (systemAudioHealthClassifier.mjs's
      // handleChunk). Mirror that transition into the AppState-held
      // provenState so it (a) survives this classifier instance being torn
      // down and recreated later in the SAME session, and (b) gets
      // broadcast to the renderer for cross-session persistence.
      if (!speakerProvenMarked && systemAudioHealth.proven) {
        speakerProvenMarked = true;
        this.markSideProven('speaker');
      }
      chunkCount++;
      // Feed the mid-session stall heartbeat: any 'data' event (regardless of
      // amplitude) proves the capture is still alive, so reset both the clock
      // and the one-shot emission guard.
      lastDataAtMs = now;
      midSessionStallEmitted = false;
      if (chunkCount === 1 && stuckTimer) {
        clearTimeout(stuckTimer);
        stuckTimer = null;
      }
      if (!this._sysSttRateApplied && this.googleSTT && this.systemAudioCapture === capture) {
        const rate = capture.getSampleRate();
        this.googleSTT.setSampleRate(rate);
        this.googleSTT.setAudioChannelCount?.(1);
        this._sysSttRateApplied = true;
        console.log(`${prefix}Interviewer STT rate locked from first chunk: ${rate}Hz`);
      }
      if (chunkCount <= 3 || chunkCount % 500 === 0) {
        console.log(`${prefix}SystemAudio->STT: chunk #${chunkCount}, ${chunk.length}B, googleSTT=${this.googleSTT ? 'active' : 'NULL'}`);
      }

      // Discovery pre-roll seam (design Section 3 "no lost words" -- see
      // discoveryOpenStt's doc comment): on the FIRST chunk of a capture that
      // just won discovery, prepend the winner's buffered pre-onset audio to
      // the same STT stream, ahead of this live chunk, so the words that
      // triggered detection aren't lost.
      if (chunkCount === 1 && this.discoveryPendingPreroll.speaker) {
        const preroll = this.discoveryPendingPreroll.speaker;
        this.discoveryPendingPreroll.speaker = null;
        const prerollRate = this.discoveryPendingPrerollRate.speaker;
        this.discoveryPendingPrerollRate.speaker = null;
        console.log(`${prefix}Prepending discovery pre-roll (${preroll.length}B) to Interviewer STT stream.`);
        // Debug-recording tee: the pre-roll is part of what STT hears, so it
        // belongs in the WAV -- but ONLY when its rate matches the stream's
        // locked rate (ledger A3). On live hardware the discovery pre-roll is
        // at the probe's NATIVE rate (~48kHz; no resampler exists in the
        // probe path -- microphone.rs, probePcm.mjs) while this stream is
        // locked at capture.getSampleRate() (16k), so recording it would
        // embed ~3x-slow audio in a 16k-labeled WAV. In fixture mode probe
        // and capture are both genuinely 16k, so the pre-roll IS recorded.
        // The skip mirrors a PRE-EXISTING product bug (ledger N2): the
        // native-rate pre-roll is fed to the 16k-locked STT stream today
        // (chipmunked pre-roll) -- follow-up outside this change.
        if (prerollRate === capture.getSampleRate()) {
          this.meetingAudioRecorder?.writeChunk('system', preroll, prerollRate);
        } else if (this.meetingAudioRecorder) {
          console.warn(`${prefix}debugRecordMeetings: NOT recording discovery pre-roll (rate ${prerollRate ?? 'unknown'}Hz != locked ${capture.getSampleRate()}Hz) -- mirrors the pre-existing chipmunked-preroll STT bug.`);
        }
        this.googleSTT?.write(preroll);
      }

      this.meetingAudioRecorder?.writeChunk('system', chunk, capture.getSampleRate());
      this.googleSTT?.write(chunk);
    });
    capture.on('sample_rate_changed', (rate: number) => {
      console.log(`${prefix}SystemAudioCapture rate updated dynamically to ${rate}Hz`);
      this.googleSTT?.setSampleRate(rate);
    });
    capture.on('speech_ended', () => {
      this.googleSTT?.notifySpeechEnded?.();
    });
    // setupAudioRecoveryHandler registers its own 'error' listener — do not
    // add a duplicate logger here or the same error reports twice.
    this.setupAudioRecoveryHandler();
  }

  private wireMicCapture(capture: MicrophoneCapture, label: string = ''): void {
    const prefix = label ? `[Main] ${label} ` : '[Main] ';
    let chunkCount = 0;
    // Mirror of the system-audio stuck watchdog: if the cpal callback never
    // produces samples within STUCK_WATCHDOG_MS of start (USB mic that
    // disappears on open, exclusive-mode contention with another app,
    // default device returning a handle that's actually muted), surface a
    // clear UI signal instead of letting the user transcript silently die.
    //
    // B11: timeout extended from 8000 → 12000ms to mirror the system-audio
    // watchdog. cpal cold-start on USB hot-replug or Bluetooth HFP transition
    // can take 5-9s on contended hardware.
    const STUCK_WATCHDOG_MS = 12000;
    let stuckTimer: NodeJS.Timeout | null = null;
    const armStuckWatchdog = () => {
      if (stuckTimer) clearTimeout(stuckTimer);
      stuckTimer = setTimeout(() => {
        if (this.microphoneCapture !== capture) return;
        if (chunkCount > 0) return;
        if (!this.isMeetingActive) return;
        console.warn(`${prefix}MicrophoneCapture produced 0 chunks in ${STUCK_WATCHDOG_MS / 1000}s — likely silent capture (device contention, hot-unplug, or muted input).`);
        this.sendAudioCaptureFailed( {
          channel: 'mic',
          message: `No audio detected from your microphone for ${STUCK_WATCHDOG_MS / 1000}s. Check that your input device is unmuted and not in use by another app.`,
          attempt: 0,
          maxAttempts: 3,
          terminal: false,
          stuck: true,
        });
      }, STUCK_WATCHDOG_MS);
    };
    // Mirror wireSystemCapture: expose a synchronous disarm closure so the mic
    // stuck watchdog can be cancelled BEFORE stop()/destroy() during teardown.
    const disarmStuckWatchdog = () => {
      if (stuckTimer) { clearTimeout(stuckTimer); stuckTimer = null; }
    };
    (capture as any).__disarmStuckWatchdog = disarmStuckWatchdog;
    capture.on('start', armStuckWatchdog);
    capture.on('stop', disarmStuckWatchdog);
    // Inter-chunk gap tracking — see wireSystemCapture for rationale.
    let lastChunkAt = 0;
    // Mic TCC / muted-input zero-fill detector. cpal will happily open a mic
    // stream and deliver silent (peak=0) buffers when:
    //   - macOS Microphone permission was revoked between TCC check and start,
    //   - the OS muted the input via the menu bar mic indicator,
    //   - the hardware mic is physically muted (some Jabra/Bose headsets),
    //   - exclusive-mode contention with a meeting app (Zoom/Teams) on Windows.
    // Same shape as the system tap zero-fill: chunks arrive on cadence but every
    // sample is 0. Without this, the user just sees an empty user transcript
    // and assumes the meeting itself is broken.
    //
    // Proven-gating parity DEFERRED (Task 3.9, design Section 5): unlike
    // wireSystemCapture's SystemAudioHealthClassifier, this detector does
    // NOT yet accept a pre-armed `proven` seed to skip the initial
    // ZEROFILL_OBSERVATION_MS window on a mic that already proved itself in
    // a previous session (or earlier this one). `zerofillTriggered` still
    // marks the mic side proven below (provenState.mic) for cross-session
    // PERSISTENCE parity, but this detector does not yet CONSUME that seed
    // to gate its own pre-first-sound timings the way the system-audio side
    // does. Mic-side gating parity is explicitly out of scope for this task
    // per the Phase 3 plan -- future work.
    const ZEROFILL_OBSERVATION_MS = 12000;
    let firstChunkAt = 0;
    let zerofillLatched = false;
    let zerofillTriggered = false;
    // One-shot guard for the mid-meeting HFP-degradation backstop below.
    let hfpDegradationChecked = false;
    capture.on('data', (chunk: Buffer) => {
      const now = Date.now();
      if (lastChunkAt > 0) {
        const gap = now - lastChunkAt;
        if (gap > 2000 && gap < 8000) {
          console.warn(`${prefix}Mic chunk gap ${gap}ms — likely transient device change (USB hot-plug, BT reconnect). Resuming.`);
        }
      }
      lastChunkAt = now;
      chunkCount++;
      if (chunkCount === 1 && stuckTimer) {
        clearTimeout(stuckTimer);
        stuckTimer = null;
      }
      // Discovery pre-roll seam -- mirror of wireSystemCapture's (see that
      // handler's matching comment for the full rationale).
      if (chunkCount === 1 && this.discoveryPendingPreroll.mic) {
        const preroll = this.discoveryPendingPreroll.mic;
        this.discoveryPendingPreroll.mic = null;
        const prerollRate = this.discoveryPendingPrerollRate.mic;
        this.discoveryPendingPrerollRate.mic = null;
        console.log(`${prefix}Prepending discovery pre-roll (${preroll.length}B) to User STT stream.`);
        // Debug-recording tee + rate gate -- mirror of wireSystemCapture's
        // (see that handler's comment for the full rationale).
        if (prerollRate === capture.getSampleRate()) {
          this.meetingAudioRecorder?.writeChunk('mic', preroll, prerollRate);
        } else if (this.meetingAudioRecorder) {
          console.warn(`${prefix}debugRecordMeetings: NOT recording discovery pre-roll (rate ${prerollRate ?? 'unknown'}Hz != locked ${capture.getSampleRate()}Hz) -- mirrors the pre-existing chipmunked-preroll STT bug.`);
        }
        this.googleSTT_User?.write(preroll);
      }
      if (!this._micSttRateApplied && this.googleSTT_User && this.microphoneCapture === capture) {
        const rate = capture.getSampleRate();
        this.googleSTT_User.setSampleRate(rate);
        this.googleSTT_User.setAudioChannelCount?.(1);
        this._micSttRateApplied = true;
        console.log(`${prefix}User STT rate locked from first mic chunk: ${rate}Hz`);
      }

      // HFP-degradation backstop. The proactive reconfigureAudio check handles
      // the common case (default mic + Bluetooth output) at meeting start; this
      // catches what it can't see statically: the OS default mic resolving to a
      // Bluetooth device while output is the laptop speakers, or a device
      // dropping into HFP mid-meeting. The NATIVE rate is ground truth — macOS
      // opens a built-in/USB mic at 44.1/48kHz, but a Bluetooth mic in HFP "call
      // mode" reports ≤24kHz. So ≤24kHz native means the mic is degraded
      // regardless of how it's named ('default' lists as "Default Microphone",
      // never the hardware name — which is why the name check alone missed
      // AirPods). Checked once per capture (hfpDegradationChecked), after open.
      // Darwin-only: Windows BT mics don't exhibit this exact rate collapse.
      if (!hfpDegradationChecked && process.platform === 'darwin' && this.microphoneCapture === capture) {
        hfpDegradationChecked = true;
        try {
          const nativeRate = capture.getNativeSampleRate?.() ?? 0;
          if (nativeRate > 0 && nativeRate <= 24000) {
            const builtIn = this.findBuiltInInputDevice();
            const alreadyBuiltIn =
              !!builtIn &&
              !!this._lastRequestedInputDeviceId &&
              this.normalizeDeviceName(builtIn.name) ===
                this.normalizeDeviceName(this._lastRequestedInputDeviceId);

            if (builtIn && !alreadyBuiltIn) {
              // Auto-switch to the built-in mic — the "just works" path. The BT
              // device stays the audio OUTPUT (A2DP), so the user keeps hearing
              // the meeting in their earbuds. reconfigureAudio tears down +
              // recreates the mic capture, so defer it off the data handler to
              // avoid re-entrancy on the live stream.
              console.warn(`${prefix}Mic native rate ${nativeRate}Hz indicates Bluetooth HFP (degraded). Auto-switching to built-in mic "${builtIn.name}".`);
              this.broadcast('audio-input-auto-switched', {
                from: 'Bluetooth mic',
                to: builtIn.name,
                reason: 'bluetooth-hfp-avoided',
              });
              const outputId = this._lastRequestedOutputDeviceId;
              setImmediate(() => {
                if (this.isMeetingActive && this.microphoneCapture === capture) {
                  void this.reconfigureAudio(builtIn.id, outputId).catch(err =>
                    console.warn(`${prefix}HFP auto-switch reconfigure failed:`, err),
                  );
                }
              });
            } else if (!builtIn) {
              console.warn(`${prefix}Mic in HFP (native ${nativeRate}Hz) but no built-in mic to switch to.`);
              this.sendAudioCaptureFailed({
                channel: 'mic',
                message: `Your microphone is in low-quality Bluetooth call mode. Set your audio output to the speakers, or use a different mic, for better transcription.`,
                attempt: 0,
                maxAttempts: 0,
                terminal: false,
                stuck: false,
              });
            }
          }
        } catch (e) {
          console.warn(`${prefix}HFP degradation check failed (non-fatal):`, e);
        }
      }

      if (!zerofillLatched && !zerofillTriggered) {
        if (firstChunkAt === 0) firstChunkAt = now;
        // B10: peak-to-peak detection — see wireSystemCapture for full rationale.
        // Pre-fix `abs(sample) > 8` false-latched on DC bias from muted-but-biased
        // mics (USB/Bluetooth hardware bias of ±10..±50 is common), permanently
        // disabling the detector. Peak-to-peak (max - min) is DC-offset invariant.
        let minS = 32767;
        let maxS = -32768;
        const stride = Math.max(2, (chunk.length >> 5) & ~1);
        for (let i = 0; i + 1 < chunk.length; i += stride) {
          const s = chunk.readInt16LE(i);
          if (s < minS) minS = s;
          if (s > maxS) maxS = s;
        }
        const peakToPeak = maxS - minS;
        if (peakToPeak > 100) {
          zerofillLatched = true;
          // Cross-session PERSISTENCE parity only (Task 3.9) -- see the
          // "Proven-gating parity DEFERRED" comment above ZEROFILL_OBSERVATION_MS.
          this.markSideProven('mic');
        } else if (now - firstChunkAt >= ZEROFILL_OBSERVATION_MS) {
          zerofillTriggered = true;
          console.warn(`${prefix}Mic chunks all zero-filled (peak-to-peak < 100) for ${ZEROFILL_OBSERVATION_MS / 1000}s — TCC denial or device-mute suspected.`);
          this.sendAudioCaptureFailed( {
            channel: 'mic',
            message: formatPermissionMessage('mic-zero-fill'),
            attempt: 0,
            maxAttempts: 3,
            terminal: false,
            stuck: true,
          });
        }
      }

      this.meetingAudioRecorder?.writeChunk('mic', chunk, capture.getSampleRate());
      this.googleSTT_User?.write(chunk);
    });
    capture.on('sample_rate_changed', (rate: number) => {
      console.log(`${prefix}MicrophoneCapture rate updated dynamically to ${rate}Hz`);
      this.googleSTT_User?.setSampleRate(rate);
    });
    capture.on('speech_ended', () => {
      this.googleSTT_User?.notifySpeechEnded?.();
    });
    // setupMicRecoveryHandler registers its own 'error' listener.
    this.setupMicRecoveryHandler();
  }

  private async setupSystemAudioPipeline(): Promise<void> {
    // REMOVED EARLY RETURN: if (this.systemAudioCapture && this.microphoneCapture) return; // Already initialized

    try {
      // 1. Initialize Captures if missing
      // If they already exist (e.g. from reconfigureAudio), they are already wired to write to this.googleSTT/User
      //
      // B6: ALWAYS re-evaluate screen-recording permission at pipeline setup,
      // regardless of whether a SystemAudioCapture wrapper already exists.
      // Pre-fix this check was gated on `!this.systemAudioCapture`, so a stale
      // wrapper that survived from a prior meeting (mid-stream reconfigureAudio
      // failure, deferred teardown, etc.) would prevent the permission re-check,
      // and a between-meeting TCC revoke would cause the next meeting to
      // silently zero-fill with no banner — the exact pattern the audit
      // identified for "permissions granted (then revoked), no transcription."
      const screenCapability = await resolveMacScreenCaptureCapability('system audio pipeline setup');

      if (screenCapability.effectiveDenied) {
        const message = screenCapability.message ?? formatPermissionMessage('screen-recording-denied');
        console.warn('[Main] Screen Recording permission denied at pipeline setup. Tearing down any stale system audio capture; meeting will run mic-only.');
        this.sendSystemAudioPermissionDenied(message);
        this.broadcastDeviceSelection({
          kind: 'output',
          requested: null,
          actual: null,
          fellBack: true,
          reason: 'screen-recording-permission-denied',
        });
        // B6: tear down any stale capture so the 2nd meeting after a
        // between-meeting TCC revoke doesn't continue feeding the STT
        // pipeline zero-filled audio against a now-denied permission.
        if (this.systemAudioCapture) {
          try {
            await this.systemAudioCapture.destroy();
          } catch (destroyErr) {
            console.warn('[Main] Stale system audio capture destroy failed during permission-denied path:', destroyErr);
          }
          this.systemAudioCapture = null;
          this._sysSttRateApplied = false;
        }
      } else if (!this.systemAudioCapture) {
        // B3: wrap construction + wiring in its own try/catch so a native-module
        // failure (NAPI throw, HAL/WASAPI resource exhaustion, internal error
        // from SystemAudioCapture ctor) doesn't silently leave systemAudioCapture
        // null with no watchdog armed and no UI signal. Pre-fix the throw was
        // caught by the outer catch at the bottom of the function, which only
        // console.error'd — the caller then proceeded with a null capture, the
        // STT WS connected, the user saw "Listening for audio…" forever, and
        // no banner ever surfaced.
        try {
          this.systemAudioCapture = createSystemAudioCapture();
          // Transparency: tell the renderer which device is actually being
          // captured, even on the no-metadata default path. wireSystemCapture's
          // 'resolved_device' listener broadcasts this once Rust reports the
          // REAL resolved device (after start() -- construction alone hasn't
          // opened anything yet, see the listener's doc comment).
          this.wireSystemCapture(this.systemAudioCapture);
        } catch (capErr) {
          console.error('[Main] SystemAudioCapture construction failed:', capErr);
          this.systemAudioCapture = null;
          this.sendAudioCaptureFailed({
            channel: 'system',
            message: 'System audio capture failed to initialize. The native audio module could not allocate the capture device. Restarting Iago may help; if the problem persists, file a bug.',
            attempt: 0,
            maxAttempts: 0,
            terminal: true,
            stuck: false,
          });
        }
      }
      // If !effectiveDenied && this.systemAudioCapture already exists, the
      // existing wrapper is assumed correct (its watchdogs will detect any
      // zero-fill or stuck state and surface via audio-capture-failed).

      if (!this.microphoneCapture) {
        // B3: same defense for mic ctor throws (USB device disappears on open,
        // exclusive-mode steal). Outer try/catch only logged; user got no banner.
        try {
          this.microphoneCapture = createMicrophoneCapture();
          this.wireMicCapture(this.microphoneCapture);
        } catch (capErr) {
          console.error('[Main] MicrophoneCapture construction failed:', capErr);
          this.microphoneCapture = null;
          this.sendAudioCaptureFailed({
            channel: 'mic',
            message: 'Microphone capture failed to initialize. The native audio module could not open the default input device. Check that the device is connected and not in exclusive use by another app, then restart Iago.',
            attempt: 0,
            maxAttempts: 0,
            terminal: true,
            stuck: false,
          });
        }
      }

      // 2. Initialize STT Services if missing
      // STT init wraps each createSTTProvider in its own try/catch so a single
      // provider failure (bad API key, missing credentials file, network error
      // during constructor) doesn't break the entire pipeline AND the user gets
      // a specific UI signal instead of the generic "no transcript" experience.
      const { CredentialsManager } = require('./services/CredentialsManager');
      const sttProv = CredentialsManager.getInstance().getSttProvider();

      if (!this.googleSTT) {
        console.log(`[Main] Creating interviewer STT provider: ${sttProv}`);
        try {
          this.googleSTT = this.createSTTProvider('interviewer');
        } catch (sttErr) {
          console.error(`[Main] Interviewer STT init failed (${sttProv}):`, sttErr);
          this.googleSTT = null;
        }
        if (!this.googleSTT) {
          this.sendAudioCaptureFailed( {
            channel: 'system',
            message: `Speech-to-text provider "${sttProv}" failed to initialize for the interviewer channel. Check your API key and credentials in Settings.`,
            attempt: 0,
            maxAttempts: 0,
            terminal: true,
            stuck: false,
          });
        }
      }

      if (!this.googleSTT_User) {
        console.log(`[Main] Creating user STT provider: ${sttProv}`);
        try {
          this.googleSTT_User = this.createSTTProvider('user');
        } catch (sttErr) {
          console.error(`[Main] User STT init failed (${sttProv}):`, sttErr);
          this.googleSTT_User = null;
        }
        if (!this.googleSTT_User) {
          this.sendAudioCaptureFailed( {
            channel: 'mic',
            message: `Speech-to-text provider "${sttProv}" failed to initialize for the microphone channel. Check your API key and credentials in Settings.`,
            attempt: 0,
            maxAttempts: 0,
            terminal: true,
            stuck: false,
          });
        }
      }

      // STT sample rate is now applied lazily on the first chunk arrival
      // (see the 'data' handlers above). Pre-configuring here was racy because
      // SystemAudioCapture's monitor doesn't exist until start() and returns
      // the constructor default (48000) until the native bg-init thread
      // publishes the real rate — which on Windows after Fix #2 is known
      // synchronously, but on macOS CoreAudio Tap takes ~5-7s to propagate.
      this._sysSttRateApplied = false;
      this._micSttRateApplied = false;

      if (this._verboseLogging) console.log('[Main] Full Audio Pipeline (System + Mic) Initialized (Ready)');

    } catch (err) {
      console.error('[Main] Failed to setup System Audio Pipeline:', err);
    }
  }

  /**
   * GATEWAY-FIRST (standing user decision from the OneCLI feature): when the
   * gateway is available and covers openai, it wins over stored/env keys -- a
   * stale stored key must never beat an available gateway.
   *
   * createSTTProvider's construction-time gate is evaluated ONCE, but gateway
   * coverage (including the live realtime-WS probe) resolves seconds after
   * boot -- AFTER prewarmSttProviders() has already constructed the STT
   * objects. This recomputes the current best route and pushes it into live
   * OpenAIStreamingSTT instances; they apply it on their next connect (no
   * mid-flight socket surgery). Wired to OneCLIGatewayService.onStatusChange,
   * the same hook that rebuilds the LLM clients.
   *
   * MIRROR NOTE: the decision below deliberately mirrors createSTTProvider's
   * openai branch (same pattern as test-stt-connection in ipcHandlers.ts,
   * which also mirrors it). Keep the two in sync.
   */
  public applySttGatewayRouting(): void {
    const targets: Array<{ setGatewayTransport: (t: { agent: unknown; ca: string } | null, k: string) => void }> = [];
    for (const s of [this.googleSTT, this.googleSTT_User]) {
      if (s && typeof (s as any).setGatewayTransport === 'function') targets.push(s as any);
    }
    if (targets.length === 0) return; // no live OpenAI streaming STT instances
    const { CredentialsManager } = require('./services/CredentialsManager');
    const apiKey = CredentialsManager.getInstance().getOpenAiSttApiKey();
    const baseUrl = CredentialsManager.getInstance().getOpenAiSttBaseUrl();
    const { OneCLIGatewayService } = require('./services/OneCLIGatewayService');
    const { ONECLI_PLACEHOLDER_KEY } = require('./services/onecliTransport');
    const oneCliGw = OneCLIGatewayService.getInstance();
    let transport: { agent: unknown; ca: string } | null = null;
    // A custom non-default baseUrl is never gateway-routed (same rule as construction).
    const isDefaultSttEndpoint = !baseUrl || baseUrl === 'https://api.openai.com';
    if (isDefaultSttEndpoint && oneCliGw.isProviderRouted('openai') && oneCliGw.isRealtimeWsRoutable()) {
      const agent = oneCliGw.nodeHttpsAgent();
      const ca = oneCliGw.getCaCertificate();
      if (agent && ca) transport = { agent, ca };
    }
    const effectiveKey = transport ? ONECLI_PLACEHOLDER_KEY : apiKey;
    if (!effectiveKey) return; // no gateway route and no stored key: nothing better to push
    if (transport) console.log('[STT] OpenAI streaming STT routed via OneCLI gateway (late-bound)');
    for (const stt of targets) stt.setGatewayTransport(transport, effectiveKey);
  }

  /**
   * Keyless STT boot-race banner (docs/plans/2026-08-09-stt-boot-race-repair.md):
   * when the OpenAI STT provider is selected with no stored key and no OneCLI
   * gateway coverage, the keyless GoogleSTT fallback is silently dead for the
   * whole meeting (GoogleSTT has no setGatewayTransport, so applySttGatewayRouting
   * cannot rescue it). Decision table, evaluated only once the boot coverage
   * answer is due: covered -> no banner (the push fix owns routing);
   * not-covered + key present -> no banner; not-covered + no key -> banner.
   * Idempotent: emits only on state transitions. Cleared when a key is saved,
   * the provider changes, or a later gateway status change falsifies the condition.
   */
  public evaluateSttOpenAiKeyMissing(): void {
    if (!this.sttCoverageAnswerDue) return;
    const { CredentialsManager } = require('./services/CredentialsManager');
    const sttProvider = CredentialsManager.getInstance().getSttProvider();
    const apiKey = CredentialsManager.getInstance().getOpenAiSttApiKey();
    const baseUrl = CredentialsManager.getInstance().getOpenAiSttBaseUrl();
    const { OneCLIGatewayService } = require('./services/OneCLIGatewayService');
    const oneCliGw = OneCLIGatewayService.getInstance();
    // MIRROR NOTE: same three-predicate coverage gate as createSTTProvider's
    // openai branch and applySttGatewayRouting — keep in sync.
    const isDefaultSttEndpoint = !baseUrl || baseUrl === 'https://api.openai.com';
    const covered = isDefaultSttEndpoint && oneCliGw.isProviderRouted('openai') && oneCliGw.isRealtimeWsRoutable();
    const active = sttProvider === 'openai' && !apiKey && !covered;
    if (active === this.sttOpenAiKeyMissing) return;
    this.sttOpenAiKeyMissing = active;
    this.sendToMeetingSurfaces('stt-openai-key-missing', { active });
  }

  // Pull-side counterpart of the 'stt-openai-key-missing' push (same pairing as
  // recording-status / get-meeting-active): a one-shot webContents.send can fire
  // before the overlay's listener exists, so the overlay pulls this once on mount.
  public getSttOpenAiKeyMissing(): boolean {
    return this.sttOpenAiKeyMissing;
  }

  /**
   * PERF: Pre-construct STT provider objects at app launch so the meeting-start
   * critical path doesn't pay for createSTTProvider (which does CredentialsManager
   * lookup + listener wiring + per-provider class init).
   *
   * NOTE: this only constructs the JS objects. Provider sockets are still opened
   * lazily on first .write() / .start() — opening idle sockets at app launch
   * would burn provider quota and is provider-specific behavior we don't want
   * to assume. The actual streaming-WebSocket cold-start is a separate (larger)
   * optimization that should be done per-provider.
   *
   * Safe to call multiple times: existence guards in setupSystemAudioPipeline
   * prevent duplicate construction.
   */
  public prewarmSttProviders(): void {
    if (this.googleSTT && this.googleSTT_User) return;
    try {
      if (!this.googleSTT) {
        console.log('[Main] Pre-warming interviewer STT provider...');
        this.googleSTT = this.createSTTProvider('interviewer');
      }
      if (!this.googleSTT_User) {
        console.log('[Main] Pre-warming user STT provider...');
        this.googleSTT_User = this.createSTTProvider('user');
      }
    } catch (err) {
      // Pre-warm failure is non-fatal; setupSystemAudioPipeline will retry on
      // first meeting start with full error handling.
      console.warn('[Main] STT pre-warm failed (will retry on meeting start):', err);
    }
  }

  /**
   * Restart system + mic captures after a macOS sleep/wake cycle.
   *
   * Why this exists: when the laptop sleeps (lid close, "Sleep" menu, idle
   * timeout), CoreAudio invalidates the AggregateDevice handle, the SCK
   * stream silently dies, and the Process Tap stops delivering buffers. On
   * resume the OS doesn't notify our IO proc, so the captures sit there
   * looking healthy (chunkCount > 0 from before sleep, isRecording=true)
   * but never produce another chunk. The 8s no-chunks watchdog *would*
   * eventually fire, but only on the path where chunkCount stays at 0 — it
   * doesn't help mid-meeting after we've already seen audio.
   *
   * The WS connection is similarly half-dead: TCP keepalive won't notice
   * for 2+ hours on macOS, and meanwhile the renderer shows a frozen
   * transcript and a "Connected" badge.
   *
   * Cleanest fix: on system resume, if a meeting is active, destroy and
   * recreate both captures using the same device IDs the user originally
   * picked. The STT WS will close as a side effect of the capture stop and
   * reconnect via the existing scheduleReconnect path. Total dead air is
   * ~500ms — a small price for guaranteed recovery.
   */
  public async restartCapturesAfterResume(): Promise<void> {
    if (!this.isMeetingActive) {
      console.log('[Main] System resume — no active meeting, nothing to restart.');
      return;
    }
    console.log('[Main] System resume — restarting captures so CoreAudio/cpal handles are fresh.');

    // B7: reset ALL audio recovery state BEFORE recreating captures. State is
    // tied to a SPECIFIC capture instance's failure history; once we destroy
    // + recreate, the fresh captures must get a clean slate. Mirrors the
    // fuller reset done in startMeeting. Pre-fix:
    //   1. Counter saturation (attempts == 3) caused the early-return guards
    //      in setupMicRecoveryHandler / setupAudioRecoveryHandler to drop
    //      the FIRST post-wake error event silently — cpal frequently
    //      emits a transient 'error' on wake, which was the exact bug.
    //   2. A pre-sleep recovery in flight (`_*RecoveryInProgress = true`)
    //      AND its pending `_*RecoveryTimer` would still be referenced by
    //      the abandoned recovery promise after wake, so a stale recovery
    //      could land on a freshly recreated capture.
    this._systemAudioRecoveryInProgress = false;
    this._systemAudioRecoveryAttempts = 0;
    this._systemAudioConsecutiveFailures = 0;
    if (this._systemAudioRecoveryTimer) {
      clearTimeout(this._systemAudioRecoveryTimer);
      this._systemAudioRecoveryTimer = null;
    }
    this._micRecoveryInProgress = false;
    this._micRecoveryAttempts = 0;
    if (this._micRecoveryTimer) {
      clearTimeout(this._micRecoveryTimer);
      this._micRecoveryTimer = null;
    }

    // STT sockets do NOT reliably survive a sleep/wake cycle: the WebSocket can be
    // half-open (no FIN observed) so writes after wake silently go nowhere and no
    // transcript ever arrives. Recreating the captures alone (below) left the OLD
    // STT instances in place, relying on an assumed-but-not-coded reconnect (audit
    // finding #5). Explicitly tear them down here — same pattern as
    // _doReconfigureSttProvider — and recreate fresh instances after the captures
    // are back, so the data path wires to live sockets. Captures are already
    // stopped/destroyed below, so no audio events race this teardown.
    if (this.googleSTT) {
      try { this.googleSTT.stop(); this.googleSTT.removeAllListeners(); } catch (e) { console.warn('[Main] Resume: googleSTT teardown threw:', e); }
      this.googleSTT = null;
    }
    if (this.googleSTT_User) {
      try { this.googleSTT_User.stop(); this.googleSTT_User.removeAllListeners(); } catch (e) { console.warn('[Main] Resume: googleSTT_User teardown threw:', e); }
      this.googleSTT_User = null;
    }

    // System audio (CoreAudio Tap is the most fragile across sleep cycles).
    if (this.systemAudioCapture) {
      try {
        this.systemAudioCapture.destroy();
      } catch (e) {
        console.warn('[Main] Resume: system capture destroy threw:', e);
      }
      this.systemAudioCapture = null;
    }
    try {
      const screenCapability = await resolveMacScreenCaptureCapability('resume capture restart');
      if (screenCapability.effectiveDenied) {
        this.sendSystemAudioPermissionDenied( screenCapability.message ?? formatPermissionMessage('screen-recording-denied'));
        this.broadcastDeviceSelection({
          kind: 'output',
          requested: this._lastRequestedOutputDeviceId || null,
          actual: null,
          fellBack: true,
          reason: 'screen-recording-permission-denied',
        });
      } else {
        this.systemAudioCapture = createSystemAudioCapture(this._lastRequestedOutputDeviceId);
        this._sysSttRateApplied = false;
        this.wireSystemCapture(this.systemAudioCapture, '(Resume)');
        this.systemAudioCapture.start();
      }
    } catch (err) {
      console.error('[Main] Resume: failed to restart system capture:', err);
      this.sendAudioCaptureFailed( {
        channel: 'system',
        message: 'System audio capture failed to restart after wake. End and restart the meeting to recover.',
        attempt: 0,
        maxAttempts: 0,
        terminal: true,
        stuck: false,
      });
    }

    // Mic — usually survives sleep but recreate to be safe; cpal exclusive
    // mode on Windows can silently drop the stream.
    if (this.microphoneCapture) {
      try {
        this.microphoneCapture.destroy();
      } catch (e) {
        console.warn('[Main] Resume: mic capture destroy threw:', e);
      }
      this.microphoneCapture = null;
    }
    try {
      this.microphoneCapture = createMicrophoneCapture(this._lastRequestedInputDeviceId);
      this._micSttRateApplied = false;
      this.wireMicCapture(this.microphoneCapture, '(Resume)');
      this.microphoneCapture.start();
    } catch (err) {
      console.error('[Main] Resume: failed to restart mic capture:', err);
      this.sendAudioCaptureFailed( {
        channel: 'mic',
        message: 'Microphone failed to restart after wake. Check that no other app holds the mic, then end and restart the meeting.',
        attempt: 0,
        maxAttempts: 0,
        terminal: true,
        stuck: false,
      });
    }

    // Recreate the STT providers we tore down above so the freshly-restarted
    // captures feed live sockets (audit finding #5). Mirrors the STT block in
    // setupSystemAudioPipeline + the .start() in _doReconfigureSttProvider. Each
    // is guarded so a single provider failure doesn't abort the other channel; a
    // failed createSTTProvider leaves the field null and the capture's `?.write`
    // becomes a no-op rather than throwing. We only recreate ones we nulled, so
    // there is no risk of double-starting an existing provider.
    if (!this.googleSTT) {
      try {
        this.googleSTT = this.createSTTProvider('interviewer');
        this.googleSTT?.start();
      } catch (sttErr) {
        console.error('[Main] Resume: interviewer STT recreate failed:', sttErr);
        this.googleSTT = null;
      }
    }
    if (!this.googleSTT_User) {
      try {
        this.googleSTT_User = this.createSTTProvider('user');
        this.googleSTT_User?.start();
      } catch (sttErr) {
        console.error('[Main] Resume: user STT recreate failed:', sttErr);
        this.googleSTT_User = null;
      }
    }
  }

  /**
   * Broadcast which device the main process actually opened, vs what the
   * renderer requested. Renderer subscribes to this so it can show a banner
   * when fallback to default occurred (e.g. saved AirPods name no longer in
   * the cpal list because they're disconnected). Without this signal the UI
   * shows "AirPods selected" but capture is silently using built-in mic.
   */
  private broadcastDeviceSelection(payload: {
    kind: 'input' | 'output';
    requested: string | null;
    actual: string | null;
    fellBack: boolean;
    reason?: string;
  }): void {
    console.log(`[Main] device-selection-applied:`, payload);
    this.sendToSettingsSurfaces('device-selection-applied', payload);
  }

  /**
   * Normalize a device id from the renderer/localStorage into the canonical
   * "use the system default" form (undefined). Treats null, empty string, and
   * the literal sentinel "default" as equivalent to "no preference".
   *
   * This matters because Rust's `list_input_devices()` returns ("default",
   * "Default Microphone") as the first option, so the renderer's "Default"
   * dropdown choice gets persisted as the literal string "default" — which
   * is truthy in JS and would otherwise:
   *   - defeat the default-output watcher's `_lastRequestedOutputDeviceId`
   *     guard (it skipped polling for users on Default because the field
   *     was the truthy string "default" instead of undefined),
   *   - leave the reconfigureAudio device-id comparison dependent on the
   *     exact string the renderer happened to send,
   *   - cause the mic recovery handler to attempt recreation with the
   *     literal "default" string (which Rust handles correctly, but only
   *     because of explicit special-casing in microphone.rs/sck.rs).
   * Centralizing the normalization here keeps every downstream consumer on
   * the same page about what "default" actually means.
   */
  private normalizeDeviceId(id: string | null | undefined): string | undefined {
    if (!id) return undefined;
    const trimmed = id.trim();
    if (!trimmed) return undefined;
    if (trimmed.toLowerCase() === 'default') return undefined;
    return trimmed;
  }

  /**
   * Detect the case where the requested input and output devices are the same
   * physical hardware (typically AirPods on both sides). Input IDs come from
   * cpal (device name), output IDs come from CoreAudio (UID with optional
   * :input/:output suffix), so direct string comparison won't catch the
   * conflict. We resolve the output UID to a friendly name via
   * AudioDevices.getOutputDevices() and compare it to the input name (case-
   * insensitive). Returns the friendly name when a same-device conflict is
   * detected, undefined otherwise.
   */
  private detectSameInputOutputDevice(): string | undefined {
    return this.checkSameInputOutputDevice(this._lastRequestedInputDeviceId, this._lastRequestedOutputDeviceId);
  }

  /**
   * Pure variant of detectSameInputOutputDevice that takes the IDs as args
   * instead of reading from instance state. Used by reconfigureAudio so the
   * conflict check runs against the INCOMING request before instance state
   * is mutated, which would otherwise interact badly with the skip-if-
   * unchanged early-exit.
   */
  private checkSameInputOutputDevice(inputId?: string, outputId?: string): string | undefined {
    if (!inputId || !outputId) return undefined;

    // Strip the macOS CoreAudio :input/:output suffix before any comparison —
    // a single Bluetooth device can appear with both suffixes.
    const stripSuffix = (s: string) => s.replace(/:(input|output)$/i, '');
    const inputBase = stripSuffix(inputId).toLowerCase();
    const outputBase = stripSuffix(outputId).toLowerCase();
    if (inputBase === outputBase) {
      return stripSuffix(inputId);
    }

    // Resolve the output UID to its friendly name and compare to the input
    // name (input IDs from cpal ARE the device name, e.g. "User's AirPods Pro").
    try {
      const outputName = this.getEffectiveOutputDeviceName(outputId);
      if (outputName && outputName.toLowerCase() === inputId.toLowerCase()) {
        return outputName;
      }
    } catch {
      // Native module unavailable — fall through to "no conflict detected".
    }
    return undefined;
  }

  /**
   * Resolve an explicit output device id — or the current default output route
   * when the user selected Default — to the friendly output name. This is only
   * for HFP/default-input decision-making; it must not pin the persisted Default
   * output selection to a concrete device id.
   */
  private getEffectiveOutputDeviceName(outputDeviceId?: string): string {
    const stripSuffix = (s: string) => s.replace(/:(input|output)$/i, '');

    try {
      const outputs = AudioDevices.getOutputDevices();
      const resolveOutputName = (id?: string): string => {
        if (!id) return '';
        const outputBase = stripSuffix(id).toLowerCase();
        return outputs.find(
          d => stripSuffix(d.id).toLowerCase() === outputBase,
        )?.name ?? '';
      };

      const explicitName = resolveOutputName(outputDeviceId);
      if (explicitName) return explicitName;

      const NativeModule: any = loadNativeModule();
      if (NativeModule && typeof NativeModule.getDefaultOutputDeviceId === 'function') {
        const defaultOutputId = NativeModule.getDefaultOutputDeviceId() || undefined;
        return resolveOutputName(defaultOutputId);
      }
      return '';
    } catch {
      return '';
    }
  }

  /**
   * Pick the best mic to use when the requested input conflicts with the
   * audio output (same physical device — typically AirPods on both sides).
   * Built-in mics get first preference because they are always available
   * and never participate in the Bluetooth aggregate that's blocking the
   * tap. Falls back to any other input that isn't the conflicting device.
   * Returns undefined if nothing else is plugged in.
   */
  private pickFallbackInputDevice(conflictingName: string): { id: string; name: string } | undefined {
    try {
      const inputs = AudioDevices.getInputDevices();
      if (!inputs?.length) return undefined;

      const stripSuffix = (s: string) => s.replace(/:(input|output)$/i, '');
      const conflictBase = stripSuffix(conflictingName).toLowerCase();
      const isConflicting = (d: { id: string; name: string }) =>
        stripSuffix(d.id).toLowerCase() === conflictBase ||
        d.name.toLowerCase() === conflictBase;
      // Built-in mics on macOS show up as "MacBook Pro Microphone" / "MacBook
      // Air Microphone" / "Built-in Microphone" / "iMac Microphone". Match
      // loosely so we don't miss future Apple naming changes.
      const isBuiltIn = (d: { id: string; name: string }) =>
        /macbook|built[- ]?in|imac|mac\s+studio|mac\s+mini/i.test(d.name);

      return inputs.find(d => !isConflicting(d) && isBuiltIn(d))
          ?? inputs.find(d => !isConflicting(d));
    } catch {
      return undefined;
    }
  }

  /**
   * Loosely normalize a device name for comparison (lowercase, trim, collapse
   * unicode dashes, strip a :input/:output suffix). Mirrors the Rust-side
   * normalize_device_name so a single Bluetooth device that appears with
   * different suffixes/casing across the input and output lists compares equal.
   */
  private normalizeDeviceName(name: string): string {
    return (name || '')
      .replace(/:(input|output)$/i, '')
      .replace(/[–—−]/g, '-')
      .trim()
      .toLowerCase();
  }

  /**
   * Heuristic: is this device name a Bluetooth headset/earbud that macOS will
   * force into HFP ("Hands-Free"/call mode) when used as a microphone? In HFP
   * the mic collapses to ~16/24kHz, heavily band-limited telephone-grade audio
   * that wrecks STT accuracy (the AirPods "0 transcripts on Google" bug). We
   * match the explicit "Hands-Free" profile suffix macOS appends plus the
   * common BT families. Name-based because cpal/CoreAudio don't expose the
   * transport type at this layer.
   */
  private isBluetoothInputName(name: string): boolean {
    const n = this.normalizeDeviceName(name);
    if (!n) return false;
    if (n.includes('hands-free') || n.includes('handsfree') || n.includes('(hfp')) return true;
    const families = [
      'airpods', 'beats', 'bose', 'sony wh', 'sony wf', 'wh-1000', 'wf-1000',
      'jabra', 'galaxy buds', 'pixel buds', 'soundcore', 'jbl', 'sennheiser',
      'momentum', 'oneplus', 'one plus', 'buds', 'earbuds', 'earbud', 'tws',
      'bluetooth',
    ];
    return families.some(f => n.includes(f));
  }

  /** Find the built-in mic among current input devices, if present. */
  private findBuiltInInputDevice(): { id: string; name: string } | undefined {
    try {
      const builtIn = AudioDevices.getInputDevices().find(d =>
        /macbook|built[- ]?in|imac|mac\s+studio|mac\s+mini|internal/i.test(d.name),
      );
      return builtIn ? { id: builtIn.id, name: builtIn.name } : undefined;
    } catch {
      return undefined;
    }
  }

  private async reconfigureAudio(inputDeviceId?: string | null, outputDeviceId?: string | null): Promise<void> {
    console.log(`[Main] Reconfiguring Audio: Input=${inputDeviceId}, Output=${outputDeviceId}`);

    // 'auto' sentinel (design Section 5): arm discovery, not a pinned device.
    // 'let' (not 'const'): Task 3.10's stale-pinned-device revert (design
    // Section 5) flips inputWantsAuto to true further down when a CONCRETE
    // pinned mic id turns out to be stale, so the rest of this function
    // treats that side exactly like a literal 'auto' selection (discovery
    // owns it) -- see the stale-input validation block below.
    let inputWantsAuto = typeof inputDeviceId === 'string' && inputDeviceId.trim().toLowerCase() === 'auto';
    const outputWantsAuto = typeof outputDeviceId === 'string' && outputDeviceId.trim().toLowerCase() === 'auto';
    // Fix iteration 1 (Issue 3, IMPORTANT): native open_audio_probe only
    // implements kind 'speaker' under #[cfg(target_os = "windows")]
    // (native-module/src/lib.rs) -- on macOS EVERY speaker candidate throws,
    // so arming probe-based discovery for the speaker side on darwin would
    // hit allCandidatesFailedToOpen on every single meeting start and warn
    // the user for no reason. Design Section 2 is explicit: macOS speaker
    // Auto = follow the OS default output route (the existing
    // DefaultOutputWatcher / SCK behavior) and latch the resolved device on
    // first sound -- NOT probe-based racing. So on darwin, speaker Auto
    // skips discovery entirely and falls through to the ordinary
    // follow-default production-capture path below (wantedOutput stays
    // undefined -- see !speakerAutoUsesDiscovery guard further down).
    // TODO(Task 3.x / macOS): this only implements the "follow default, no
    // probing, no warning" half of Section 2 -- the "latch the resolved
    // device on first sound" half (turning a proven default-follow into a
    // concrete persisted id once real audio is heard) is NOT yet
    // implemented for macOS and remains future work.
    const isDarwin = process.platform === 'darwin';
    // 'let' (not 'const'): Task 3.10's stale-pinned-device revert (design
    // Section 5) flips this to true further down when a CONCRETE pinned
    // output id turns out to be stale on a non-darwin platform, so the rest
    // of this function treats the speaker side exactly like a literal
    // 'auto' selection (discovery owns it) -- see the stale-output
    // validation block below.
    let speakerAutoUsesDiscovery = outputWantsAuto && !isDarwin;
    if (inputWantsAuto) this.armAudioDiscovery('mic');
    if (speakerAutoUsesDiscovery) this.armAudioDiscovery('speaker');

    // PERF: skip the entire destroy+recreate cycle when neither device changed
    // since the last reconfigure AND both captures already exist. Each
    // destroy()+new() costs 50–200ms (macOS CoreAudio Tap re-init, Windows
    // WASAPI device contention, CPAL stream open). The common case — user
    // starts a second meeting with the same mic/speakers — hits this path.
    let wantedInput = this.normalizeDeviceId(inputDeviceId);
    let wantedOutput = this.normalizeDeviceId(outputDeviceId);
    // 'auto' passes through normalizeDeviceId unchanged; override it here.
    if (inputWantsAuto) wantedInput = undefined;
    if (outputWantsAuto) wantedOutput = undefined;

    // FORENSICS: log the full live output-device enumeration once at
    // meeting start. Root-cause incident: a persisted WASAPI endpoint GUID
    // went stale with nothing in the logs showing what devices were actually
    // available at the time, making the silent fallback nearly undiagnosable
    // after the fact. One log call, id + name per line.
    let liveOutputDevices: Array<{ id: string; name: string }> = [];
    try {
      liveOutputDevices = AudioDevices.getOutputDevices();
      console.log(
        `[Main] Output device enumeration at meeting start (${liveOutputDevices.length}):\n` +
        liveOutputDevices.map(d => `  - ${d.id} :: ${d.name}`).join('\n'),
      );
    } catch (e) {
      console.warn('[Main] Output device enumeration failed (non-fatal):', e);
    }

    // Same forensic enumeration for the input side (Task 3.10, design
    // Section 5 parity) -- a persisted mic id can go stale exactly like a
    // persisted output id (device unplugged/renamed between sessions).
    let liveInputDevices: Array<{ id: string; name: string }> = [];
    try {
      liveInputDevices = AudioDevices.getInputDevices();
      console.log(
        `[Main] Input device enumeration at meeting start (${liveInputDevices.length}):\n` +
        liveInputDevices.map(d => `  - ${d.id} :: ${d.name}`).join('\n'),
      );
    } catch (e) {
      console.warn('[Main] Input device enumeration failed (non-fatal):', e);
    }

    // VALIDATE the persisted output id against the live enumeration before
    // using it. A concrete (non-"default") id that no longer appears live
    // means the persisted selection is stale -- device unplugged/renamed, or
    // the confirmed root cause: Windows regenerated the WASAPI endpoint GUID.
    //
    // Task 3.10 (design Section 5) changes the OUTCOME here from the
    // pre-3.10 behavior (commit 51f6d09: fall back to 'default' + broadcast
    // a fallback-notice banner) to a SILENT revert to Auto: re-arm discovery
    // for this side (dispatching 'pinnedMissing', exactly as if the user had
    // picked Auto) and persist the 'auto' preference via the same
    // discovery-latched channel a real discovery latch uses -- design
    // Section 5: "that side silently reverts to Auto (re-arms discovery)
    // instead of showing the fallback banner. The pill visibly flips back to
    // Auto \u25cf so the user can see why." This block only covers THIS
    // meeting-start pinned-id check; the fallback-notice broadcast stays
    // intact everywhere else output fallback can happen (e.g.
    // wireSystemCapture's 'resolved_device' truth listener for a mid-meeting
    // setOutputDevice failure) -- those are unrelated, unchanged paths.
    if (wantedOutput && liveOutputDevices.length > 0 && !liveOutputDevices.some(d => d.id === wantedOutput)) {
      const staleOutputId = wantedOutput;
      console.warn(`[Main] Persisted output device id '${staleOutputId}' not found in live enumeration -- stale pinned device, silently reverting speaker to Auto instead of falling back to default.`);
      if (isDarwin) {
        // Design Section 2 / Issue 3 (above): macOS speaker Auto never arms
        // probe-based discovery -- native openAudioProbe('speaker', ...) is
        // Windows-only, so every candidate would throw and falsely warn. A
        // stale speaker pin on darwin therefore reverts to plain
        // follow-default: wantedOutput stays undefined below, which routes
        // through the EXISTING production-capture path (normalizeDeviceId's
        // "no preference" convention / !speakerAutoUsesDiscovery guard), not
        // a discovery arm.
        console.log('[Main] darwin: stale speaker pin reverts to follow-default (no probe discovery) per design Section 2.');
      } else {
        this.armAudioDiscovery('speaker', { pinnedMissingId: staleOutputId });
        // Mirror outputWantsAuto's effect on the rest of this function:
        // discovery now owns the speaker side exactly like a literal 'auto'
        // selection would, so the normal production-capture block below
        // must not ALSO open a competing capture for it.
        speakerAutoUsesDiscovery = true;
      }
      this.revertStalePinnedDeviceToAuto('speaker');
      wantedOutput = undefined;
    }

    // VALIDATE the persisted input id against the live enumeration (Task
    // 3.10, design Section 5 parity with the output validation above). A
    // stale pinned mic id silently reverts to Auto (re-arms discovery) --
    // mic-side probe discovery has no platform gate (unlike speaker, whose
    // native probe is Windows-only), so this arms unconditionally on both
    // platforms.
    if (wantedInput && liveInputDevices.length > 0 && !liveInputDevices.some(d => d.id === wantedInput)) {
      const staleInputId = wantedInput;
      console.warn(`[Main] Persisted input device id '${staleInputId}' not found in live enumeration -- stale pinned device, silently reverting mic to Auto instead of falling back to default.`);
      this.armAudioDiscovery('mic', { pinnedMissingId: staleInputId });
      this.revertStalePinnedDeviceToAuto('mic');
      wantedInput = undefined;
      // Mirror inputWantsAuto's effect on the rest of this function:
      // discovery now owns the mic side exactly like a literal 'auto'
      // selection would -- most importantly the microphone construction
      // block's `if (!inputWantsAuto)` guard further down must skip.
      inputWantsAuto = true;
    }

    // Auto-fallback for the "same device on both sides" conflict (most common
    // with AirPods used for both listening and the meeting mic). macOS won't
    // tap a device while it's also the active microphone — the system audio
    // capture would silently produce zero-filled buffers and the interviewer
    // transcript would stay empty. Switch the mic to a non-conflicting input
    // (built-in preferred) so the user can keep their headphones for audio
    // output without touching system settings.
    //
    // This check runs BEFORE the skip-if-unchanged comparison so the skip
    // path uses the post-fallback wantedInput. Otherwise a stale identical
    // request could short-circuit a needed re-resolution (e.g., user
    // unplugged the built-in fallback after the first reconfigure).
    let micAutoSwitched = false;
    if (wantedInput && wantedOutput) {
      const conflict = this.checkSameInputOutputDevice(wantedInput, wantedOutput);
      if (conflict) {
        const fallback = this.pickFallbackInputDevice(conflict);
        if (fallback) {
          console.warn(`[Main] I/O conflict detected (${conflict} on both sides). Auto-switching mic to "${fallback.name}".`);
          wantedInput = this.normalizeDeviceId(fallback.id);
          micAutoSwitched = true;
          this.broadcast('audio-input-auto-switched', {
            from: conflict,
            to: fallback.name,
            reason: 'same-device-conflict',
          });
        } else {
          console.warn(`[Main] I/O conflict detected (${conflict}) but no alternate input available — system audio will likely be silent.`);
        }
      }
    }

    // HFP avoidance: a Bluetooth mic forces macOS into HFP "call mode" the moment
    // it is opened for input — collapsing it to ~16/24kHz telephone-grade audio
    // that ruins STT (the AirPods bug). Prefer the built-in mic so the Bluetooth
    // device stays in high-quality A2DP for OUTPUT (the user keeps hearing the
    // meeting in their earbuds) — the "just works" path that matches competitors.
    //
    // Detection must handle the dominant real case: inputDeviceId === 'default'.
    // The 'default' list entry is literally named "Default Microphone" (Rust
    // list_input_devices), NOT the underlying hardware, so a name check on the
    // input alone never sees "AirPods". Reliable signals:
    //   (a) the input EXPLICITLY names a Bluetooth device, OR
    //   (b) the input is 'default' AND the OUTPUT is a Bluetooth device — macOS
    //       routes the default mic to that BT device in HFP whenever it is the
    //       active output. (Output = built-in speakers → default mic stays on the
    //       built-in mic, so we must NOT switch.)
    // The wireMicCapture native-rate backstop (≤24kHz after open) catches any
    // residual case this static check can't see. Skipped if the same-device
    // switch above fired, or no built-in mic exists (e.g. Mac mini / desktop).
    if (!micAutoSwitched) {
      try {
        const inputs = AudioDevices.getInputDevices();

        const explicitName = wantedInput
          ? inputs.find(d => d.id === wantedInput)?.name ?? ''
          : '';
        const inputIsExplicitBt = !!explicitName && this.isBluetoothInputName(explicitName);

        const outputName = this.getEffectiveOutputDeviceName(wantedOutput);
        const outputIsBt = !!outputName && this.isBluetoothInputName(outputName);
        const outputResolutionUnknown = !!wantedOutput && !outputName;
        const inputIsDefault = !wantedInput;
        const willBeHfp = inputIsExplicitBt || (inputIsDefault && (outputIsBt || outputResolutionUnknown));

        if (willBeHfp) {
          const fromLabel = inputIsExplicitBt ? explicitName : (outputName || 'Bluetooth mic');
          const builtIn = this.findBuiltInInputDevice();
          if (builtIn && this.normalizeDeviceName(builtIn.name) !== this.normalizeDeviceName(fromLabel)) {
            console.warn(`[Main] Bluetooth mic ("${fromLabel}") would force HFP (low quality). Auto-switching mic to "${builtIn.name}" to keep it in A2DP.`);
            wantedInput = this.normalizeDeviceId(builtIn.id);
            micAutoSwitched = true;
            this.broadcast('audio-input-auto-switched', {
              from: fromLabel,
              to: builtIn.name,
              reason: 'bluetooth-hfp-avoided',
            });
          } else if (!builtIn) {
            console.warn(`[Main] Bluetooth mic ("${fromLabel}") will run in HFP — no built-in mic available to switch to.`);
          }
        }
      } catch (e) {
        console.warn('[Main] HFP avoidance check failed (non-fatal):', e);
      }
    }

    if (
      this.systemAudioCapture &&
      this.microphoneCapture &&
      this._lastRequestedInputDeviceId === wantedInput &&
      this._lastRequestedOutputDeviceId === wantedOutput
    ) {
      console.log('[Main] Audio reconfigure skipped — device IDs unchanged.');
      return;
    }

    // Remember the (possibly fallback-overridden) input id so the mic-recovery
    // handler can recreate with the same selection if the cpal stream errors
    // out mid-meeting.
    this._lastRequestedInputDeviceId = wantedInput;
    this._lastRequestedOutputDeviceId = wantedOutput;
    // Reset mic recovery counter for the new device choice.
    this._micRecoveryAttempts = 0;

    // 1. System Audio (Output Capture)
    // 'auto' (design Section 2/3): discovery owns this side now (armed
    // above) -- it opens its own probe candidates and hands off to
    // rebindSystemAudioCapture via discoveryOpenStt once a winner latches.
    // Do NOT also open a pinned/default production capture here.
    // Fix iteration 1 (Issue 3): on macOS, speaker Auto skips discovery
    // entirely (speakerAutoUsesDiscovery is false there), so it must fall
    // through to this normal production-capture path instead -- wantedOutput
    // is already undefined (follow-default), matching the existing
    // DefaultOutputWatcher behavior design Section 2 specifies for macOS.
    if (!speakerAutoUsesDiscovery) {
    if (this.systemAudioCapture) {
      // destroy() calls stop() AND removeAllListeners(), preventing EventEmitter listener leaks.
      // Using stop()+null would orphan all 'data', 'speech_ended', 'sample_rate_changed'
      // closures (they still hold a ref to `this`) and trigger them on the next meeting.
      const oldSystemAudioCapture = this.systemAudioCapture;
      this.systemAudioCapture = null;
      await oldSystemAudioCapture.destroy();
    }

    const screenCapability = await resolveMacScreenCaptureCapability('audio reconfigure');
    if (screenCapability.effectiveDenied) {
      const message = screenCapability.message ?? formatPermissionMessage('screen-recording-denied');
      console.warn('[Main] Skipping SystemAudioCapture reconfigure — Screen Recording permission denied. Meeting will run mic-only.');
      this.sendSystemAudioPermissionDenied( message);
      this.broadcastDeviceSelection({
        kind: 'output',
        requested: wantedOutput || null,
        actual: null,
        fellBack: true,
        reason: 'screen-recording-permission-denied',
      });
    } else {
      try {
        console.log('[Main] Initializing SystemAudioCapture...');
        this.systemAudioCapture = createSystemAudioCapture(wantedOutput);
        this._sysSttRateApplied = false;
        // wireSystemCapture's 'resolved_device' listener broadcasts the REAL
        // resolved device once Rust reports it (after start(), below) --
        // see that listener's doc comment for why the optimistic broadcast
        // that used to live here (assuming wantedOutput was honored) was the
        // root cause of a silent-fallback incident.
        this.wireSystemCapture(this.systemAudioCapture, '(Reconfigured)');
        console.log('[Main] SystemAudioCapture initialized.');
      } catch (err) {
        console.warn('[Main] Failed to initialize SystemAudioCapture with preferred ID. Falling back to default.', err);
        try {
          this.systemAudioCapture = createSystemAudioCapture(); // Default
          this._sysSttRateApplied = false;
          this.wireSystemCapture(this.systemAudioCapture, '(Default)');
          this.broadcastDeviceSelection({
            kind: 'output',
            requested: wantedOutput || null,
            actual: 'default',
            fellBack: true,
            reason: (err as Error)?.message || 'unknown',
          });
        } catch (err2) {
          console.error('[Main] Failed to initialize SystemAudioCapture (Default):', err2);
          this.broadcastDeviceSelection({
            kind: 'output',
            requested: wantedOutput || null,
            actual: null,
            fellBack: true,
            reason: `Both preferred and default failed: ${(err2 as Error)?.message || 'unknown'}`,
          });
        }
      }
    }
    } // !outputWantsAuto

    // 2. Microphone (Input Capture)
    // 'auto' (design Section 2/3): discovery owns this side now (armed
    // above) -- see the matching comment on the System Audio block.
    if (!inputWantsAuto) {
    if (this.microphoneCapture) {
      // destroy() calls stop() AND removeAllListeners(), preventing EventEmitter listener leaks.
      const oldMicrophoneCapture = this.microphoneCapture;
      this.microphoneCapture = null;
      await oldMicrophoneCapture.destroy();
    }

    try {
      console.log('[Main] Initializing MicrophoneCapture...');
      this.microphoneCapture = createMicrophoneCapture(wantedInput);
      this._micSttRateApplied = false;
      this.wireMicCapture(this.microphoneCapture, '(Reconfigured)');
      console.log('[Main] MicrophoneCapture initialized.');
      this.broadcastDeviceSelection({
        kind: 'input',
        requested: wantedInput || null,
        actual: wantedInput || 'default',
        fellBack: false,
      });
    } catch (err) {
      console.warn('[Main] Failed to initialize MicrophoneCapture with preferred ID. Falling back to default.', err);
      try {
        this.microphoneCapture = createMicrophoneCapture(); // Default
        this._micSttRateApplied = false;
        this.wireMicCapture(this.microphoneCapture, '(Default)');
        this.broadcastDeviceSelection({
          kind: 'input',
          requested: wantedInput || null,
          actual: 'default',
          fellBack: true,
          reason: (err as Error)?.message || 'unknown',
        });
      } catch (err2) {
        // Third-level fallback: enumerate every available input device and try
        // each in order. Common case where this matters: user has only
        // Bluetooth-HFP mics available (AirPods/Sony XM5), one of which
        // returns an unsupported sample format from cpal. Without this,
        // both `wantedInput` and `default` could be the SAME failing device,
        // and the user is left with a meeting that has zero mic input.
        console.warn('[Main] Default mic also failed. Enumerating remaining input devices to try each.', err2);
        const tried = new Set<string>([
          wantedInput ?? '',
          'default',
        ].filter(Boolean));
        const candidates = AudioDevices.getInputDevices()
          .map((d) => d.id)
          .filter((id) => id && !tried.has(id));
        let success = false;
        let lastErr: unknown = err2;
        for (const candidateId of candidates) {
          try {
            console.log(`[Main] Trying mic fallback candidate: ${candidateId}`);
            this.microphoneCapture = createMicrophoneCapture(candidateId);
            this._micSttRateApplied = false;
            this.wireMicCapture(this.microphoneCapture, `(Fallback:${candidateId})`);
            this.broadcastDeviceSelection({
              kind: 'input',
              requested: wantedInput || null,
              actual: candidateId,
              fellBack: true,
              reason: `Preferred and default failed; using ${candidateId}.`,
            });
            success = true;
            break;
          } catch (errN) {
            lastErr = errN;
            console.warn(`[Main] Fallback candidate ${candidateId} failed:`, errN);
          }
        }
        if (!success) {
          console.error('[Main] All input devices failed to initialize.', lastErr);
          this.microphoneCapture = null;
          this.broadcastDeviceSelection({
            kind: 'input',
            requested: wantedInput || null,
            actual: null,
            fellBack: true,
            reason: `All ${candidates.length + 2} input devices failed: ${(lastErr as Error)?.message || 'unknown'}`,
          });
          // Surface to UI so the user knows the meeting will be system-audio-only.
          this.sendAudioCaptureFailed( {
            channel: 'mic',
            message: 'No working microphone could be initialized. Disconnect and reconnect your audio devices, or restart the app.',
            attempt: 0,
            maxAttempts: 0,
            terminal: true,
            stuck: false,
          });
        }
      }
    }
    } // !inputWantsAuto

    if (this.isMeetingActive) {
      this.systemAudioCapture?.start();
      this.microphoneCapture?.start();
      this.googleSTT?.start();
      this.googleSTT_User?.start();
    }
  }

  /**
   * Serialization mutex for reconfigureSttProvider.
   *
   * Crash/hang fix (2026-06-05): a single "save Iago API key" action can
   * fire up to TWO reconfigure calls back-to-back — one from the
   * `set-iago-api-key` handler (which auto-promotes the STT provider to
   * 'iago' and reconfigures), and one from the renderer's follow-up
   * `set-stt-provider('iago')` call. Each call tears down and rebuilds the
   * native captures (SystemAudioCapture / MicrophoneCapture → CoreAudio /
   * ScreenCaptureKit / WASAPI). Two interleaved teardown+construct sequences
   * against the same native device handles is a native-resource race that
   * deadlocks the OS audio stack or crashes the process — manifesting as the
   * "app hangs / freezes the system right after entering the key" reports on
   * BOTH macOS and Windows (the bug is in this cross-platform JS orchestration,
   * not in any OS-specific native code).
   *
   * Every other capture-mutating flow in this class is already guarded
   * (`_systemAudioRecoveryInProgress`, `_defaultOutputSwitchInProgress`); this
   * path was the one gap. We serialize rather than drop: the second caller
   * genuinely needs to apply the latest provider config, so it awaits the
   * in-flight reconfigure and then runs its own against fresh state.
   */
  private _sttReconfigureChain: Promise<void> = Promise.resolve();

  /**
   * Reconfigure STT provider mid-session (called from IPC when user changes provider)
   * Destroys existing STT instances and recreates them with the new provider.
   *
   * Concurrency: serialized via `_sttReconfigureChain`. Concurrent callers are
   * queued and run one-at-a-time, so the native captures are never torn down /
   * rebuilt in parallel. A throw in one queued reconfigure must not break the
   * chain for the next caller, so the chain link swallows the error here and
   * re-throws to THIS caller only.
   */
  public async reconfigureSttProvider(): Promise<void> {
    const run = this._sttReconfigureChain.then(
      () => this._doReconfigureSttProvider(),
      // Previous link rejected — its error already surfaced to its own caller.
      // Don't let it poison this link; proceed with our reconfigure.
      () => this._doReconfigureSttProvider(),
    );
    // Keep the chain alive regardless of this run's outcome so a failure never
    // wedges all future reconfigures.
    this._sttReconfigureChain = run.then(
      (): void => undefined,
      (): void => undefined,
    );
    return run;
  }

  private async _doReconfigureSttProvider(): Promise<void> {
    console.log('[Main] Reconfiguring STT Provider...');

    // RC-01 fix: pause audio captures FIRST so their EventEmitter queues drain
    // before we null-out the STT instances. Without this, buffered 'data' events
    // still in-flight call this.googleSTT?.write() while googleSTT is already null.
    if (this.isMeetingActive) {
      this.systemAudioCapture?.stop();
      this.microphoneCapture?.stop();
    }

    // Now safe to destroy STT instances — no more audio events incoming
    if (this.googleSTT) {
      this.googleSTT.stop();
      this.googleSTT.removeAllListeners();
      this.googleSTT = null;
    }
    if (this.googleSTT_User) {
      this.googleSTT_User.stop();
      this.googleSTT_User.removeAllListeners();
      this.googleSTT_User = null;
    }

    // Only reinitialize the pipeline when a meeting is already active.
    // Outside a meeting, defer pipeline creation to startMeeting() so we never
    // eagerly construct a MicrophoneCapture (which calls build_input_stream on
    // macOS and immediately triggers the orange mic indicator even without .play()).
    if (this.isMeetingActive) {
      await this.setupSystemAudioPipeline();
      this.systemAudioCapture?.start();
      this.microphoneCapture?.start();
      this.googleSTT?.start();
      this.googleSTT_User?.start();
    }

    console.log('[Main] STT Provider reconfigured');

    // Broadcast the new STT config state to all windows so they can update banners / warnings
    const { CredentialsManager: CM } = require('./services/CredentialsManager');
    const newProvider = CM.getInstance().getSttProvider();
    this.broadcast('stt-config-changed', { configured: newProvider !== 'none', provider: newProvider });
    this.evaluateSttOpenAiKeyMissing();
  }

  /**
   * PR #173: Audio Recovery Handler
   *
   * Listens for 'audio-capture-failed' emit from SystemAudioCapture and
   * transparently restarts the full capture + STT pipeline without ending the
   * meeting session. Prevents silent audio loss when macOS CoreAudio or SCK
   * drops the capture stream mid-session (e.g. device re-plug, Display Sleep).
   */
  private _systemAudioRecoveryInProgress = false;
  private _systemAudioRecoveryAttempts = 0;
  private _systemAudioRecoveryTimer: NodeJS.Timeout | null = null;
  private _systemAudioLastFailureAt: number | null = null;
  private _systemAudioSuccessfulRestarts = 0;
  private _systemAudioConsecutiveFailures = 0;

  private setupAudioRecoveryHandler(): void {
    if (!this.systemAudioCapture) return;

    this.systemAudioCapture.on('error', async (err: Error) => {
      const recoveryMeetingGeneration = this._meetingGeneration;
      const isRecoveryCurrentMeeting = () => this.isMeetingActive && this._meetingGeneration === recoveryMeetingGeneration;
      if (!isRecoveryCurrentMeeting()) return; // Only attempt recovery during active meetings

      // Cross-flow mutex with handleDefaultOutputChanged. Both flows
      // destroy+recreate `this.systemAudioCapture`; without this guard, a
      // route change racing with a recovery would leave one of the two `fresh`
      // captures orphaned (still running, emitting chunks to nothing). The
      // route change will rebuild the capture on its next watcher tick, so
      // dropping the recovery attempt here is safe — the new capture won't
      // carry the original error condition.
      // Bail BEFORE incrementing _systemAudioConsecutiveFailures so the
      // counter only reflects errors we actually attempted to recover from.
      if (this._defaultOutputSwitchInProgress) {
        console.warn('[AudioRecovery] Route change in progress — deferring recovery to that flow.');
        return;
      }

      const now = Date.now();
      this._systemAudioLastFailureAt = now;
      this._systemAudioConsecutiveFailures++;

      // Cap at 3 consecutive recovery attempts to avoid infinite restart loops
      if (this._systemAudioRecoveryInProgress || this._systemAudioRecoveryAttempts >= 3) {
        console.warn(
          `[AudioRecovery] Skipping recovery — already in progress or max attempts (${this._systemAudioRecoveryAttempts}/3) reached.`,
        );
        return;
      }

      this._systemAudioRecoveryInProgress = true;
      this._systemAudioRecoveryAttempts++;
      console.warn(
        `[AudioRecovery] SystemAudioCapture error — attempting recovery #${this._systemAudioRecoveryAttempts}: ${err.message}`,
      );

      // Surface the failure to the UI so the user sees the actual cause (e.g.
      // "ScreenCaptureKit access denied", "No displays found") instead of just
      // a generic STT 'reconnecting' indicator. This event is non-fatal — the
      // recovery attempt may still succeed.
      this.sendAudioCaptureFailed( {
        channel: 'system',
        message: err.message,
        attempt: this._systemAudioRecoveryAttempts,
        maxAttempts: 3,
      });

      try {
        // Brief delay so the OS can release the device before re-acquisition
        await new Promise<void>(resolve => {
          this._systemAudioRecoveryTimer = setTimeout(resolve, 1500);
        });
        this._systemAudioRecoveryTimer = null;
        if (!isRecoveryCurrentMeeting()) {
          return;
        }

        // Recovery via destroy+recreate, NOT stop()+start():
        //   - SystemAudioCapture.stop() defers the native teardown via setImmediate
        //     so the synchronously-following start() runs while the Rust capture_thread
        //     is still Some, and Rust's start() returns "Capture already running".
        //   - The deferred stop also leaves the SCK/CoreAudio Tap holding device
        //     resources, so even if start() succeeded the BG thread couldn't
        //     re-acquire them.
        // destroy() (called via the new instance shadow) synchronously removes
        // listeners; the old monitor's stop/join still completes in setImmediate.
        // The new instance has its own fresh state so there's no race.
        const oldCapture = this.systemAudioCapture;
        oldCapture?.destroy();
        this.systemAudioCapture = null;
        this._sysSttRateApplied = false;

        const screenCapability = await resolveMacScreenCaptureCapability('system audio recovery');
        if (!isRecoveryCurrentMeeting()) {
          return;
        }
        if (screenCapability.effectiveDenied) {
          this.sendSystemAudioPermissionDenied( screenCapability.message ?? formatPermissionMessage('screen-recording-denied'));
          this.broadcastDeviceSelection({
            kind: 'output',
            requested: this._lastRequestedOutputDeviceId || null,
            actual: null,
            fellBack: true,
            reason: 'screen-recording-permission-denied',
          });
          return;
        }

        const fresh = createSystemAudioCapture(this._lastRequestedOutputDeviceId);
        this.systemAudioCapture = fresh;
        this.wireSystemCapture(fresh, '(Recovery)');
        fresh.start();

        this._systemAudioSuccessfulRestarts++;
        this._systemAudioConsecutiveFailures = 0;
        console.log(
          `[AudioRecovery] SystemAudioCapture recreated successfully (total restarts: ${this._systemAudioSuccessfulRestarts}).`,
        );
      } catch (recoveryErr: any) {
        console.error(`[AudioRecovery] Recovery attempt #${this._systemAudioRecoveryAttempts} failed:`, recoveryErr);
        // If we've exhausted recovery, tell the renderer the failure is now terminal
        // for this meeting so it can stop showing "reconnecting" and surface a
        // mic-only banner instead.
        if (this._systemAudioRecoveryAttempts >= 3 && isRecoveryCurrentMeeting()) {
          this.sendAudioCaptureFailed( {
            channel: 'system',
            message: `System audio capture gave up after 3 attempts. Last error: ${recoveryErr?.message || err.message}`,
            attempt: this._systemAudioRecoveryAttempts,
            maxAttempts: 3,
            terminal: true,
          });
        }
      } finally {
        this._systemAudioRecoveryInProgress = false;
        // Fix iteration 1 (Issue 1): isRecoveryInProgress() is a GLOBAL gate
        // (not per-side) on the discovery coordinator's mutex-deferred events
        // (confirmTimeout/winnerFailed) -- clearing this flag can unblock a
        // deferred event on EITHER side, so replay both here in the same
        // finally block that clears the flag, rather than leaving a deferred
        // event stranded until some unrelated dispatch() happens to arrive.
        this.audioDiscoveryCoordinator.retryAllDeferred();
      }
    });
  }

  /**
   * Default-output-device watcher.
   *
   * macOS CoreAudio Tap is per-device — it captures audio from one specific
   * output device. When SystemAudioCapture is created with no device id (the
   * common case), the Rust side binds the tap to whatever the system default
   * output WAS at meeting start. If the user later changes their default
   * output (plugs in headphones, switches AirPods, routes to a virtual cable),
   * the tap stays bound to the original device and captures silence — the
   * interviewer transcript suddenly stops with no obvious cause.
   *
   * Production-grade fix: poll the platform default output id every few
   * seconds while a meeting is active. When the id changes, recreate the
   * SystemAudioCapture so the tap follows the new route. This only runs when
   * we're using the default route (no explicit user-selected output device);
   * if the user picked a specific device, we honor that choice and don't
   * second-guess it.
   *
   * Cost: one napi call (CoreAudio HAL property read) every 4s — negligible.
   */
  private _defaultOutputWatcherInterval: NodeJS.Timeout | null = null;
  private _lastObservedDefaultOutputId: string | null = null;
  private _defaultOutputSwitchInProgress = false;

  private startDefaultOutputWatcher(): void {
    if (this._defaultOutputWatcherInterval) return; // already running
    const NativeModule: any = loadNativeModule();
    if (!NativeModule || typeof NativeModule.getDefaultOutputDeviceId !== 'function') {
      // Older binary without the export — silently skip; the rest of the
      // pipeline still works, just without auto-recovery on route changes.
      console.log('[DefaultOutputWatcher] Native getDefaultOutputDeviceId unavailable — skipping route-change watcher.');
      return;
    }
    try {
      this._lastObservedDefaultOutputId = NativeModule.getDefaultOutputDeviceId() || '';
    } catch {
      this._lastObservedDefaultOutputId = '';
    }
    console.log(`[DefaultOutputWatcher] Started. Initial default output: ${this._lastObservedDefaultOutputId || '(none)'}`);

    this._defaultOutputWatcherInterval = setInterval(() => {
      if (this._isQuitting) return;
      if (!this.isMeetingActive) return;
      // Only watch when we're on the default route. If the user explicitly
      // picked an output device, respect that choice.
      if (this._lastRequestedOutputDeviceId) return;
      if (this._defaultOutputSwitchInProgress) return;
      if (!this.systemAudioCapture) return;

      let currentId = '';
      try {
        currentId = NativeModule.getDefaultOutputDeviceId() || '';
      } catch (err) {
        // CoreAudio momentarily unavailable during route change — skip this tick.
        return;
      }
      if (!currentId) return;
      if (currentId === this._lastObservedDefaultOutputId) return;

      console.warn(`[DefaultOutputWatcher] Default output changed: ${this._lastObservedDefaultOutputId} → ${currentId}. Rebinding CoreAudio Tap.`);
      this._lastObservedDefaultOutputId = currentId;
      this.handleDefaultOutputChanged().catch(err => {
        console.error('[DefaultOutputWatcher] Failed to rebind tap:', err);
      });
    }, 4000);
  }

  private stopDefaultOutputWatcher(): void {
    if (this._defaultOutputWatcherInterval) {
      clearInterval(this._defaultOutputWatcherInterval);
      this._defaultOutputWatcherInterval = null;
    }
    this._lastObservedDefaultOutputId = null;
  }

  // Public wrapper for the before-quit hook so shutdown can cancel the
  // interval without poking into a private method. Mirrors the meeting-end
  // path's stopDefaultOutputWatcher() call but is invoked from a context that
  // does not own a `this` reference inside the AppState class.
  public stopDefaultOutputWatcherForShutdown(): void {
    this.stopDefaultOutputWatcher();
  }

  /**
   * Default-input-device watcher -- mic mirror of DefaultOutputWatcher
   * above. cpal's default input device is resolved only at construction
   * time. If the user changes their default input mid-meeting (unplugs a
   * USB mic, swaps a Bluetooth headset), MicrophoneCapture stays bound to
   * whatever was the default at meeting start, and the transcript silently
   * stops picking up the user's voice.
   *
   * Production-grade fix: poll cpal's default input device name every few
   * seconds while a meeting is active. When it changes, rebind
   * MicrophoneCapture via rebindMicrophoneCapture so it follows the new
   * route -- but only when the mic is in follow-default mode (no explicit
   * device pinned via `_lastRequestedInputDeviceId`); if the user (or the
   * discovery latch, docs/designs/audio-device-auto-selection.md Section 5)
   * pinned a specific device, we honor that choice and stay inert. See
   * startDefaultOutputWatcher's doc comment above for the full rationale
   * this mirrors.
   */
  private _defaultInputWatcherInterval: NodeJS.Timeout | null = null;
  private _lastObservedDefaultInputId: string | null = null;

  private startDefaultInputWatcher(): void {
    if (this._defaultInputWatcherInterval) return; // already running
    const NativeModule: any = loadNativeModule();
    if (!NativeModule || typeof NativeModule.getDefaultInputDeviceId !== 'function') {
      // Older binary without the export — silently skip; the rest of the
      // pipeline still works, just without auto-recovery on route changes.
      console.log('[DefaultInputWatcher] Native getDefaultInputDeviceId unavailable — skipping route-change watcher.');
      return;
    }
    try {
      this._lastObservedDefaultInputId = NativeModule.getDefaultInputDeviceId() || '';
    } catch {
      this._lastObservedDefaultInputId = '';
    }
    console.log(`[DefaultInputWatcher] Started. Initial default input: ${this._lastObservedDefaultInputId || '(none)'}`);

    this._defaultInputWatcherInterval = setInterval(() => {
      if (this._isQuitting) return;
      if (!this.isMeetingActive) return;
      // Only watch when we're on the default/follow route. If the user (or
      // discovery) pinned a specific input device, respect that choice and
      // stay inert -- mirrors the output watcher's
      // `_lastRequestedOutputDeviceId` guard.
      if (this._lastRequestedInputDeviceId) return;
      if (this._defaultInputSwitchInProgress) return;
      if (!this.microphoneCapture) return;

      let currentId = '';
      try {
        currentId = NativeModule.getDefaultInputDeviceId() || '';
      } catch (err) {
        // Native module momentarily unavailable during route change — skip this tick.
        return;
      }
      if (!currentId) return;
      if (currentId === this._lastObservedDefaultInputId) return;

      console.warn(`[DefaultInputWatcher] Default input changed: ${this._lastObservedDefaultInputId} → ${currentId}. Rebinding microphone.`);
      this._lastObservedDefaultInputId = currentId;
      this.rebindMicrophoneCapture(undefined, {
        logPrefix: '[DefaultInputWatcher]',
      }).catch(err => {
        console.error('[DefaultInputWatcher] Failed to rebind mic:', err);
      });
    }, 4000);
  }

  private stopDefaultInputWatcher(): void {
    if (this._defaultInputWatcherInterval) {
      clearInterval(this._defaultInputWatcherInterval);
      this._defaultInputWatcherInterval = null;
    }
    this._lastObservedDefaultInputId = null;
  }

  // Public wrapper for the before-quit hook, mirroring
  // stopDefaultOutputWatcherForShutdown -- so the before-quit handler
  // (BeforeQuitShutdownRace) can cancel this interval before native-module
  // teardown begins.
  public stopDefaultInputWatcherForShutdown(): void {
    this.stopDefaultInputWatcher();
  }

  /**
   * Shared device-swap core used by BOTH the default-output watcher's
   * automatic rebind (OS route changed, follow the new default) and the
   * explicit mid-meeting output-device change requested via Settings
   * (setOutputDevice below). Destroys the current SystemAudioCapture and
   * recreates it bound to `targetDeviceId` (undefined = follow system
   * default).
   *
   * Extracted from the route-change-only handleDefaultOutputChanged so a
   * user picking a *specific* output device mid-meeting gets the same
   * live-rebind behavior instead of requiring a full meeting restart to
   * pick up the change (see setOutputDevice).
   */
  /**
   * Fix iteration 3 (review of discoveryOpenStt's promise-based dispatch,
   * task 3.4, Leak 2): a SETTLED promise from this method does NOT mean the
   * winner actually survived -- the quit/meeting-end/mutex-in-flight guards
   * below used to `return;` (resolve) with NO capture rebound at all, so a
   * caller trusting the promise alone would wrongly treat this as success.
   * 'bailed' distinguishes that outcome from real success ('rebound').
   * Note this method can never know synchronously whether the native layer
   * fell back to a different device than requested (createSystemAudioCapture
   * is LAZY -- see discoveryOpenStt's waitForResolvedDeviceTruth doc comment
   * / Leak 3), so unlike rebindMicrophoneCapture there is no 'fell-back'
   * status here; callers that need that truth must consult the
   * 'resolved_device' event on the capture this method assigns to
   * `this.systemAudioCapture`.
   * Non-discovery callers (DefaultOutputWatcher, setOutputDevice) are
   * unaffected -- they already ignore/await the resolved value without
   * inspecting it.
   */
  private async rebindSystemAudioCapture(
    targetDeviceId: string | undefined,
    opts: { logPrefix: string; broadcastReason: string; resetProvenOnRebind?: boolean },
  ): Promise<'rebound' | 'bailed'> {
    const meetingGeneration = this._meetingGeneration;
    const isCurrentMeeting = () => this.isMeetingActive && this._meetingGeneration === meetingGeneration;
    if (this._isQuitting) return 'bailed';
    if (!isCurrentMeeting()) return 'bailed';
    if (this._defaultOutputSwitchInProgress) return 'bailed';
    // Cross-flow mutex: also bail if the recovery handler is mid-rebuild.
    // Both flows destroy + recreate `this.systemAudioCapture` and both await
    // resolveMacScreenCaptureCapability. Without this guard, the two `await`s
    // can interleave such that the recovery's `fresh` instance is assigned to
    // `this.systemAudioCapture`, then this rebind's `fresh` overwrites it
    // — leaving recovery's instance orphaned (still running, emitting chunks,
    // holding a CoreAudio Tap, double-writing to STT). Dropping this cycle is
    // safe: the watcher's setInterval (or the user re-picking the device)
    // will re-fire once recovery's instance is in place.
    if (this._systemAudioRecoveryInProgress) {
      console.log(opts.logPrefix + ' Recovery in progress — deferring rebind.');
      return 'bailed';
    }
    this._defaultOutputSwitchInProgress = true;
    try {
      // Same destroy+recreate pattern as setupAudioRecoveryHandler — never
      // stop+start, since the deferred native teardown races the synchronous
      // start. Reset the recovery counter so a subsequent unrelated failure
      // gets its full 3-attempt budget.
      const oldCapture = this.systemAudioCapture;
      oldCapture?.destroy();
      this.systemAudioCapture = null;
      this._sysSttRateApplied = false;
      this._systemAudioRecoveryAttempts = 0;
      this._systemAudioConsecutiveFailures = 0;

      const screenCapability = await resolveMacScreenCaptureCapability(opts.broadcastReason);
      if (this._isQuitting) return 'bailed';
      if (!isCurrentMeeting()) {
        return 'bailed';
      }
      if (screenCapability.effectiveDenied) {
        this.sendSystemAudioPermissionDenied( screenCapability.message ?? formatPermissionMessage('screen-recording-denied'));
        this.broadcastDeviceSelection({
          kind: 'output',
          requested: targetDeviceId || null,
          actual: null,
          fellBack: true,
          reason: 'screen-recording-permission-denied',
        });
        return 'bailed';
      }

      // Fix iteration 1 (Issue 1, review of commit 5ab56d3): commit the
      // caller's requested provenState.speaker reset HERE -- this is the
      // last bail point in this method; every path below unconditionally
      // reaches 'rebound'. Committing it here (instead of in setOutputDevice
      // before this await) fixes two things: (1) a bailed rebind above never
      // touches provenState.speaker at all, leaving the OLD, still-running
      // capture's genuinely-proven status intact; (2) wireSystemCapture just
      // below reads this.provenState.speaker to seed the fresh classifier,
      // so resetting it here (rather than only after this function returns)
      // still correctly seeds a genuinely new device as unproven.
      if (opts.resetProvenOnRebind) this.provenState.speaker = false;

      // Pass targetDeviceId straight through: undefined means "follow the
      // system default" (CoreAudio/WASAPI resolve it at construction time —
      // binding to a stable id here would defeat the whole point of
      // "follow the user's route"); a concrete id means the user explicitly
      // picked that device and we honor it.
      const fresh = createSystemAudioCapture(targetDeviceId);
      this.systemAudioCapture = fresh;
      // wireSystemCapture's 'resolved_device' listener broadcasts the REAL
      // resolved device (and clears "interviewer went silent" banners) once
      // Rust reports it after start(), below -- see that listener's doc
      // comment for why the optimistic broadcast that used to live here was
      // the root cause of a silent-fallback incident.
      this.wireSystemCapture(fresh, opts.logPrefix);
      fresh.start();
      console.log(`${opts.logPrefix} SystemAudioCapture rebound (target=${targetDeviceId || 'default'}).`);
      return 'rebound';
    } finally {
      this._defaultOutputSwitchInProgress = false;
      // Fix iteration 1 (Issue 1): see the matching comment in
      // setupAudioRecoveryHandler's finally -- isDefaultSwitchInProgress()
      // is a global (not per-side) gate, so replay both sides here.
      this.audioDiscoveryCoordinator.retryAllDeferred();
    }
  }

  private async handleDefaultOutputChanged(): Promise<void> {
    await this.rebindSystemAudioCapture(undefined, {
      logPrefix: '[DefaultOutputWatcher]',
      broadcastReason: 'output-route-changed',
    });
  }

  /**
   * Live-apply an output-device change made in Settings while a meeting is
   * in progress. Pre-fix, a mid-meeting output-device change only updated
   * localStorage — it took effect on the NEXT meeting, silently ignoring the
   * user's choice for the one currently running. If no meeting is active,
   * this just records the preference for the next reconfigureAudio/
   * startMeeting call (mirroring what localStorage already does, but keeping
   * `_lastRequestedOutputDeviceId` — and therefore the DefaultOutputWatcher
   * gate — in sync immediately rather than only at meeting start).
   *
   * `deviceId` of null/undefined/''/'default' means "follow system default"
   * (see normalizeDeviceId's doc comment for why that keeps
   * DefaultOutputWatcher active instead of pinning forever).
   */
  public async setOutputDevice(deviceId: string | null | undefined): Promise<void> {
    const wantedOutput = this.normalizeDeviceId(deviceId);
    // Preference-coupling (Task 3.9, Section 5): a new concrete device is unproven.
    const isNewOutputDevice = !!wantedOutput && wantedOutput !== this._lastRequestedOutputDeviceId;
    this._lastRequestedOutputDeviceId = wantedOutput;
    if (!this.isMeetingActive) {
      // No live capture exists yet to bail out from, so it's safe to commit
      // the reset immediately here -- it just seeds whichever classifier
      // reconfigureAudio/startMeeting constructs next.
      if (isNewOutputDevice) this.provenState.speaker = false;
      console.log(`[Main] set-output-device: no meeting active — remembered for next start (target=${wantedOutput || 'default'}).`);
      return;
    }
    // Fix iteration 1 (Issue 1, review of commit 5ab56d3): do NOT reset the
    // speaker side of provenState here unconditionally. rebindSystemAudioCapture
    // can legitimately bail (switch/recovery mutex in flight, quitting, stale
    // meeting generation) WITHOUT touching the running capture -- the OLD
    // (still genuinely proven) device keeps capturing. Resetting here
    // regardless would falsely mark a still-good device unproven, and (pre
    // one-shot-guard fix) that reset used to get silently undone by the old
    // capture's very next chunk re-latching it back to proven and re-persisting
    // that against the NEW, never-opened device. Pass the intent through and
    // let rebindSystemAudioCapture commit it only once it's actually past
    // every bail point (see that method's matching comment).
    await this.rebindSystemAudioCapture(wantedOutput, {
      logPrefix: '[SetOutputDevice]',
      broadcastReason: 'output-device-changed',
      resetProvenOnRebind: isNewOutputDevice,
    });
  }

  // Mic-side equivalent of setupAudioRecoveryHandler. Pre-fix the cpal err_fn
  // (USB unplug, device-format change, exclusive-mode steal) only logged to
  // stderr — JS never learned the mic stream had stopped producing samples
  // and the user's voice silently disappeared from the transcript.
  private _micRecoveryInProgress = false;
  private _micRecoveryAttempts = 0;
  private _micRecoveryTimer: NodeJS.Timeout | null = null;
  /** Last input device id passed to reconfigureAudio; used by mic recovery. */
  private _lastRequestedInputDeviceId: string | undefined = undefined;

  private setupMicRecoveryHandler(): void {
    if (!this.microphoneCapture) return;

    this.microphoneCapture.on('error', async (err: Error) => {
      // Guard with both live isMeetingActive and the meeting generation. The
      // live flag drops errors after Stop, while the generation check prevents
      // an old meeting's delayed recovery timer from restarting the mic after a
      // new meeting has begun.
      const micRecoveryMeetingGeneration = this._meetingGeneration;
      const isMicRecoveryCurrentMeeting = () => this.isMeetingActive && this._meetingGeneration === micRecoveryMeetingGeneration;
      if (!isMicRecoveryCurrentMeeting()) return;

      // Cross-flow mutex with rebindMicrophoneCapture (DefaultInputWatcher /
      // setInputDevice). Both flows destroy+recreate this.microphoneCapture;
      // without this guard, a device-switch racing with a recovery would
      // leave one of the two `fresh` captures orphaned (still running,
      // double-writing to STT). The switch flow will rebuild the capture on
      // its own, so dropping the recovery attempt here is safe -- the new
      // capture won't carry the original error condition. Bail BEFORE
      // incrementing _micRecoveryAttempts so the counter only reflects
      // errors we actually attempted to recover from. Mirrors
      // setupAudioRecoveryHandler's guard on _defaultOutputSwitchInProgress.
      if (this._defaultInputSwitchInProgress) {
        console.warn('[MicRecovery] Device switch in progress \u2014 deferring recovery to that flow.');
        return;
      }

      if (this._micRecoveryInProgress || this._micRecoveryAttempts >= 3) {
        console.warn(
          `[MicRecovery] Skipping recovery — already in progress or max attempts (${this._micRecoveryAttempts}/3) reached.`,
        );
        return;
      }

      this._micRecoveryInProgress = true;
      this._micRecoveryAttempts++;
      console.warn(
        `[MicRecovery] MicrophoneCapture error — attempting recovery #${this._micRecoveryAttempts}: ${err.message}`,
      );

      try {
        await new Promise<void>(resolve => {
          this._micRecoveryTimer = setTimeout(resolve, 1500);
        });
        this._micRecoveryTimer = null;
        if (!isMicRecoveryCurrentMeeting()) {
          return;
        }

        // Tear down + recreate the mic only (don't touch the system-audio
        // capture; cpal needs a fresh device handle after error).
        if (this.microphoneCapture) {
          this.microphoneCapture.destroy();
          this.microphoneCapture = null;
        }
        this._micSttRateApplied = false;

        let usedFallback = false;
        try {
          this.microphoneCapture = createMicrophoneCapture(this._lastRequestedInputDeviceId);
        } catch (createErr) {
          console.warn('[MicRecovery] Saved device unavailable on recovery, falling back to default.', createErr);
          this.microphoneCapture = createMicrophoneCapture();
          usedFallback = true;
        }

        // Use the canonical wiring path (wireMicCapture) instead of hand-rolling
        // data/sample_rate_changed/speech_ended. Hand-rolled wiring drifts: this
        // recovery path used to omit the stuck-watchdog and zero-fill detector
        // (lines 1612-1693 of wireMicCapture), so after a mic recovery the user
        // would silently get zero-filled audio with no UI signal — exactly the
        // failure mode the watchdog was built to surface. setupMicRecoveryHandler
        // is invoked at the tail of wireMicCapture so we don't need a separate
        // call here either. Mirrors the system-audio recovery pattern at L2413.
        this.wireMicCapture(this.microphoneCapture, '(Recovery)');
        this.microphoneCapture.start();
        // Unlike the output/system-audio side (wireSystemCapture's
        // 'resolved_device' listener broadcasts for free on every capture it
        // wires, including its own recovery path), MicrophoneCapture has no
        // equivalent truth event -- so this success path must broadcast
        // directly, mirroring rebindMicrophoneCapture's pattern exactly
        // (never echo the requested id as actual when a fallback occurred --
        // repo incident 51f6d09). Pre-fix, a mic recovery that silently fell
        // back to the default device left both the widget pill and Settings
        // showing the stale requested device.
        this.broadcastDeviceSelection({
          kind: 'input',
          requested: this._lastRequestedInputDeviceId || null,
          actual: usedFallback ? 'default' : (this._lastRequestedInputDeviceId || 'default'),
          fellBack: usedFallback,
        });

        this._micRecoveryAttempts = 0;
        console.log('[MicRecovery] MicrophoneCapture restarted successfully.');
      } catch (recoveryErr: any) {
        console.error(`[MicRecovery] Recovery attempt #${this._micRecoveryAttempts} failed:`, recoveryErr);
        // B4: surface a terminal failure to the CURRENT meeting after the same
        // 3-attempt cap that setupAudioRecoveryHandler uses for system audio
        // (see L2456-2464). Pre-fix, mic recovery exhausted attempts only via
        // console.error and the next 'error' was silently dropped by the
        // early-return guard at the top of this handler — user heard nothing
        // was being transcribed but no banner ever showed. Meeting-generation
        // check mirrors isRecoveryCurrentMeeting() in the system-side handler.
        if (this._micRecoveryAttempts >= 3 && isMicRecoveryCurrentMeeting()) {
          this.sendAudioCaptureFailed({
            channel: 'mic',
            message: `Microphone capture gave up after 3 attempts. Last error: ${recoveryErr?.message || err.message}`,
            attempt: this._micRecoveryAttempts,
            maxAttempts: 3,
            terminal: true,
          });
        }
      } finally {
        this._micRecoveryInProgress = false;
        // Fix iteration 2 (Issue 5 remainder): isDefaultSwitchInProgress() is
        // a GLOBAL (not per-side) gate on the discovery coordinator's
        // mutex-deferred events -- see the matching comment in
        // setupAudioRecoveryHandler's / rebindSystemAudioCapture's finally
        // blocks. This site was missing the replay call, so a
        // confirmTimeout/winnerFailed deferred while mic recovery was
        // in-flight could be stranded until some unrelated dispatch()
        // happened to arrive for that side.
        this.audioDiscoveryCoordinator.retryAllDeferred();
      }
    });
  }

  // Default-input-device switch-in-progress mutex flag. Declared alongside
  // rebindMicrophoneCapture (ahead of DefaultInputWatcher itself, added in a
  // follow-up task) because rebindMicrophoneCapture must guard against
  // racing an in-flight default-input rebind the same way
  // rebindSystemAudioCapture guards on _defaultOutputSwitchInProgress.
  private _defaultInputSwitchInProgress = false;

  /**
   * Shared device-swap core for the microphone, mirroring
   * rebindSystemAudioCapture (the output/system-audio equivalent). Used by
   * BOTH DefaultInputWatcher's automatic rebind (OS default-input route
   * changed, follow it) and the explicit mid-meeting input-device change
   * requested via Settings/the pill (setInputDevice below). Destroys the
   * current MicrophoneCapture and recreates it bound to `targetDeviceId`
   * (undefined = follow system default).
   *
   * Pre-fix, a mid-meeting input-device change only updated localStorage and
   * took effect on the NEXT meeting -- output already live-rebinds via
   * rebindSystemAudioCapture; the mic side had no equivalent (the missing
   * live mic-rebind path -- see docs/designs/audio-device-auto-selection.md
   * Section 6).
   */
  /**
   * Fix iteration 3 (review of discoveryOpenStt's promise-based dispatch,
   * task 3.4): a SETTLED promise from this method does NOT mean the winner
   * actually survived. Two leaks this return status closes for callers that
   * care (discoveryOpenStt):
   *   Leak 1 -- mic fallback masks failure: if createMicrophoneCapture(target)
   *     throws, this used to silently fall back to createMicrophoneCapture()
   *     (the default device) and still RESOLVE -- discoveryOpenStt would then
   *     dispatch 'resolved' (LIVE + persist the WINNER's id) while the
   *     DEFAULT device is actually capturing. 'fell-back' distinguishes this
   *     from real success.
   *   Leak 2 -- silent-bail early returns: quit/meeting-end/mutex-in-flight
   *     guards below used to `return;` (resolve) with NO capture opened at
   *     all. 'bailed' distinguishes this too.
   * Non-discovery callers (DefaultInputWatcher, setInputDevice) are
   * unaffected -- they already ignore/await the resolved value without
   * inspecting it.
   */
  private async rebindMicrophoneCapture(
    targetDeviceId: string | undefined,
    opts: { logPrefix: string; resetProvenOnRebind?: boolean },
  ): Promise<'rebound' | 'bailed' | 'fell-back'> {
    const meetingGeneration = this._meetingGeneration;
    const isCurrentMeeting = () => this.isMeetingActive && this._meetingGeneration === meetingGeneration;
    if (this._isQuitting) return 'bailed';
    if (!isCurrentMeeting()) return 'bailed';
    if (this._defaultInputSwitchInProgress) return 'bailed';
    // Cross-flow mutex, mirroring rebindSystemAudioCapture's guard on
    // _systemAudioRecoveryInProgress: bail if the mic recovery handler is
    // mid-rebuild (_micRecoveryInProgress) -- both flows destroy + recreate
    // this.microphoneCapture, and letting the two `await`s interleave can
    // orphan one of the instances (still running, emitting chunks, holding
    // an open device handle, double-writing to STT). Also defer if system-
    // audio recovery is mid-flight (_systemAudioRecoveryInProgress), per the
    // design doc's requirement that new teardown actors participate in the
    // existing mutex flags -- dropping this cycle is safe: the caller
    // (watcher poll or user re-picking the device) will re-fire.
    if (this._micRecoveryInProgress) {
      console.log(opts.logPrefix + ' Mic recovery in progress \u2014 deferring rebind.');
      return 'bailed';
    }
    if (this._systemAudioRecoveryInProgress) {
      console.log(opts.logPrefix + ' System-audio recovery in progress \u2014 deferring rebind.');
      return 'bailed';
    }
    this._defaultInputSwitchInProgress = true;
    try {
      // Same destroy+recreate pattern as rebindSystemAudioCapture -- never
      // stop+start, since the deferred native teardown races the synchronous
      // start. Reset the recovery counter so a subsequent unrelated failure
      // gets its full 3-attempt budget.
      const oldMicrophoneCapture = this.microphoneCapture;
      oldMicrophoneCapture?.destroy();
      this.microphoneCapture = null;
      this._micSttRateApplied = false;
      this._micRecoveryAttempts = 0;

      if (this._isQuitting || !isCurrentMeeting()) return 'bailed';

      // Fix iteration 1 (Issue 1, review of commit 5ab56d3): mirrors
      // rebindSystemAudioCapture's matching comment. This is the last bail
      // point in this method -- every path below returns 'rebound' or
      // 'fell-back', both of which really did tear down and recreate the
      // capture. Committing the caller's requested provenState.mic reset
      // here (rather than unconditionally in setInputDevice before this
      // await) means a bailed rebind never touches it, leaving the OLD,
      // still-running capture's genuinely-proven status intact.
      if (opts.resetProvenOnRebind) this.provenState.mic = false;

      this._lastRequestedInputDeviceId = targetDeviceId;
      let usedFallback = false;
      try {
        this.microphoneCapture = createMicrophoneCapture(targetDeviceId);
      } catch (err) {
        console.warn(opts.logPrefix + ' Failed to initialize target device, falling back to default.', err);
        this.microphoneCapture = createMicrophoneCapture();
        usedFallback = true;
      }
      this.wireMicCapture(this.microphoneCapture, opts.logPrefix);
      this.microphoneCapture.start();
      this.broadcastDeviceSelection({
        kind: 'input',
        requested: targetDeviceId || null,
        actual: usedFallback ? 'default' : (targetDeviceId || 'default'),
        fellBack: usedFallback,
      });
      console.log(`${opts.logPrefix} MicrophoneCapture rebound (target=${targetDeviceId || 'default'}).`);
      return usedFallback ? 'fell-back' : 'rebound';
    } finally {
      this._defaultInputSwitchInProgress = false;
      // Fix iteration 1 (Issue 1): see the matching comment in
      // setupAudioRecoveryHandler's finally -- isDefaultSwitchInProgress()
      // is a global (not per-side) gate, so replay both sides here.
      this.audioDiscoveryCoordinator.retryAllDeferred();
    }
  }

  /**
   * Live-apply an input-device change made in Settings/the pill while a
   * meeting is in progress. Mirrors setOutputDevice. If no meeting is
   * active, this just records the preference for the next
   * reconfigureAudio/startMeeting call (mirroring what localStorage already
   * does, but keeping `_lastRequestedInputDeviceId` in sync immediately
   * rather than only at meeting start).
   *
   * `deviceId` of null/undefined/''/'default' means "follow system default"
   * (see normalizeDeviceId's doc comment for why that keeps
   * DefaultInputWatcher active instead of pinning forever).
   */
  public async setInputDevice(deviceId: string | null | undefined): Promise<void> {
    const wantedInput = this.normalizeDeviceId(deviceId);
    // Preference-coupling (Task 3.9, design Section 5) -- mirrors
    // setOutputDevice's matching comment.
    const isNewInputDevice = !!wantedInput && wantedInput !== this._lastRequestedInputDeviceId;
    this._lastRequestedInputDeviceId = wantedInput;
    if (!this.isMeetingActive) {
      // No live capture exists yet to bail out from -- safe to commit now.
      if (isNewInputDevice) this.provenState.mic = false;
      console.log(`[Main] set-input-device: no meeting active \u2014 remembered for next start (target=${wantedInput || 'default'}).`);
      return;
    }
    // Fix iteration 1 (Issue 1, review of commit 5ab56d3) -- mirrors
    // setOutputDevice's matching comment: pass the intent through rather
    // than resetting the mic side of provenState unconditionally before the
    // rebind, which can legitimately bail and leave the OLD, still-proven
    // mic capture running untouched.
    await this.rebindMicrophoneCapture(wantedInput, {
      logPrefix: '[SetInputDevice]',
      resetProvenOnRebind: isNewInputDevice,
    });
  }

  public async startAudioTest(deviceId?: string): Promise<void> {
    // P2-12: guard against two concurrent calls both passing the async permission check
    // before either has created a capture — the second call would orphan the first capture.
    if (this._audioTestStarting) return;
    // Block audio test while a meeting is live. Both code paths construct
    // their own MicrophoneCapture instance against the same device; on Windows
    // cpal grants exclusive access, so the second open silently degrades, and
    // on macOS the meeting's capture and the test capture compete for the
    // same input handle — symptom: meeting transcript stalls until the test
    // is closed. Reject the request loudly via the IPC error path so the
    // renderer can disable the Test button instead of letting the user think
    // their mic is broken.
    if (this.isMeetingActive) {
      throw new Error('Audio test is unavailable while a meeting is active. End the meeting first, then test your microphone.');
    }
    this._audioTestStarting = true;
    try {
      await this._startAudioTestImpl(deviceId);
    } finally {
      this._audioTestStarting = false;
    }
  }

  // UX4: system-audio probe runs in parallel with the mic test so users can
  // verify their system-audio capture path BEFORE starting a meeting.
  // Without this, the only signals were post-meeting watchdogs (8-12s after
  // meeting start), which is too late for a smooth "verify and proceed"
  // onboarding flow.
  private audioTestSystemCapture: SystemAudioCapture | null = null;
  // UX4 hardening (code-review HIGH): bumped on every startAudioTest call
  // AND every stopAudioTest call. The system-audio probe awaits
  // resolveMacScreenCaptureCapability for ~seconds; if the user closes the
  // Audio tab during that await, stopAudioTest fires but the subsequent
  // `new SystemAudioCapture(); start()` would orphan a capture with no
  // shutdown path. Snapshot this token before the await and bail if it has
  // changed by the time the await resolves.
  private _audioTestEpoch = 0;
  // HANG FIX: pending timer for the debounced system-audio probe. The CoreAudio
  // process-tap + aggregate-device teardown is a synchronous HAL operation that,
  // on a Bluetooth output route (e.g. AirPods), can stall coreaudiod's global HAL
  // lock for seconds — freezing the whole machine — when a tap is created and then
  // destroyed within ~1-2s. Rapidly opening the Audio tab and switching away does
  // exactly that. By deferring tap CREATION behind this timer (cleared on
  // stopAudioTest), a quick tab switch never creates the tap at all, so there is
  // nothing to tear down. The mic-level probe stays eager; only the system probe
  // (which owns the CoreAudio tap) is debounced.
  private _audioTestSystemProbeTimer: NodeJS.Timeout | null = null;

  private async _startAudioTestImpl(deviceId?: string): Promise<void> {
    console.log(`[Main] Starting Audio Test on device: ${deviceId || 'default'}`);
    this.stopAudioTest(); // Stop any existing test (also bumps _audioTestEpoch)
    // UX4 hardening: snapshot epoch BEFORE the system-audio probe's awaited
    // permission probe. If stopAudioTest fires while we're awaiting, the
    // post-await check below catches it and skips system-capture construction.
    const startEpoch = ++this._audioTestEpoch;
    const isCurrentTest = () => this._audioTestEpoch === startEpoch;

    if (!(await ensureMacMicrophoneAccess('audio test'))) {
      throw new Error(formatPermissionMessage('mic-denied'));
    }

    const broadcastTargets = (): BrowserWindow[] =>
      [
        this.settingsWindowHelper.getSettingsWindow(),
        this.getWindowHelper().getLauncherWindow(),
        this.getWindowHelper().getOverlayWindow(),
      ].filter((win): win is BrowserWindow => !!win && !win.isDestroyed());

    const computeRmsLevel = (chunk: Buffer): number => {
      let sum = 0;
      const step = 10;
      const len = chunk.length;
      for (let i = 0; i < len; i += 2 * step) {
        const val = chunk.readInt16LE(i);
        sum += val * val;
      }
      const count = len / (2 * step);
      if (count <= 0) return 0;
      const rms = Math.sqrt(sum / count);
      return Math.min(rms / 10000, 1.0);
    };

    const attachAudioTestListeners = (capture: MicrophoneCapture) => {
      capture.on('data', (chunk: Buffer) => {
        const targets = broadcastTargets();
        if (targets.length === 0) return;
        const level = computeRmsLevel(chunk);
        for (const target of targets) {
          target.webContents.send('audio-test-level', level);
        }
      });

      capture.on('error', (err: Error) => {
        console.error('[Main] AudioTest Error:', err);
      });
    };

    // UX4: parallel system-audio probe. Wired AFTER the mic capture so a
    // missing screen-recording grant doesn't block the mic level meter.
    // Listeners include a TCC zero-fill detector (peak-to-peak < 100 for
    // the entire probe = TCC silently denied even though SCK started).
    const attachSystemTestListeners = (capture: SystemAudioCapture) => {
      capture.on('data', (chunk: Buffer) => {
        const targets = broadcastTargets();
        if (targets.length === 0) return;
        const level = computeRmsLevel(chunk);
        for (const target of targets) {
          target.webContents.send('audio-test-system-level', level);
        }
      });
      capture.on('error', (err: Error) => {
        console.error('[Main] AudioTest System Error:', err);
        for (const target of broadcastTargets()) {
          target.webContents.send('audio-test-system-error', err.message || String(err));
        }
      });
    };

    try {
      this.audioTestCapture = createMicrophoneCapture(deviceId || undefined);
      attachAudioTestListeners(this.audioTestCapture);
      this.audioTestCapture.start();
    } catch (err) {
      console.warn('[Main] Failed to start audio test on preferred device. Falling back to default.', err);
      // RC-02 fix: explicitly stop and null the failed capture before creating
      // the fallback to prevent a brief double-microphone-capture window.
      try { this.audioTestCapture?.stop(); } catch { /* ignore errors on already-failed capture */ }
      this.audioTestCapture = null;
      try {
        this.audioTestCapture = createMicrophoneCapture();
        attachAudioTestListeners(this.audioTestCapture);
        this.audioTestCapture.start();
      } catch (fallbackErr) {
        console.error('[Main] Failed to start audio test:', fallbackErr);
        throw fallbackErr;
      }
    }

    // Independent system-audio probe — failure here does NOT abort the mic
    // test. The renderer renders the system-level bar greyed-out + a
    // permission-denied notice if the screen capture probe couldn't start.
    try {
      const screenCapability = await resolveMacScreenCaptureCapability('audio test');
      // UX4 hardening: bail if a stopAudioTest fired during the await.
      // Constructing+starting a SystemAudioCapture after stop would orphan
      // the capture with no shutdown path.
      if (!isCurrentTest()) {
        console.log('[Main] Audio test was stopped during permission probe — skipping system capture construction.');
        return;
      }
      if (screenCapability.effectiveDenied) {
        for (const target of broadcastTargets()) {
          target.webContents.send(
            'audio-test-system-error',
            screenCapability.message ?? formatPermissionMessage('screen-recording-denied'),
          );
        }
      } else {
        // HANG FIX: defer the CoreAudio tap creation behind a debounce. If the
        // user switches away from the Audio tab within this window, stopAudioTest
        // clears the timer and the tap is NEVER created — so coreaudiod never has
        // to tear down a freshly-created Bluetooth aggregate-device tap (the
        // operation that stalls the system-wide HAL lock and hangs the machine).
        // 600ms is long enough to absorb an accidental click-through, short enough
        // that a deliberate visit to the Audio tab still shows the system meter
        // promptly.
        if (this._audioTestSystemProbeTimer) {
          clearTimeout(this._audioTestSystemProbeTimer);
          this._audioTestSystemProbeTimer = null;
        }
        this._audioTestSystemProbeTimer = setTimeout(() => {
          this._audioTestSystemProbeTimer = null;
          // Re-check the epoch: a stopAudioTest (tab switch / close) bumps it and
          // would have cleared this timer, but guard anyway against races.
          if (!isCurrentTest()) {
            console.log('[Main] Audio test stopped during system-probe debounce — skipping CoreAudio tap creation.');
            return;
          }
          try {
            this.audioTestSystemCapture = createSystemAudioCapture();
            attachSystemTestListeners(this.audioTestSystemCapture);
            // INVARIANT: SystemAudioCapture.start() MUST remain synchronous (its
            // native CoreAudio init runs on a background thread and start()
            // returns instantly). Because nothing awaits between start() and the
            // isCurrentTest() re-check below, no stopAudioTest can interleave, so
            // this guard cannot itself trigger a create-then-immediately-destroy
            // teardown — the exact HAL stall this debounce exists to avoid. If
            // start() is ever made async/awaiting, this inline stop() would run
            // right after the tap is created and REINTRODUCE the hang; in that
            // case, defer/cancel here instead of calling stop() inline.
            this.audioTestSystemCapture.start();
            if (!isCurrentTest()) {
              try { this.audioTestSystemCapture?.stop(); } catch { /* ignore */ }
              this.audioTestSystemCapture = null;
            }
          } catch (probeErr: any) {
            console.warn('[Main] Deferred system-audio probe failed to start:', probeErr);
            for (const target of broadcastTargets()) {
              target.webContents.send(
                'audio-test-system-error',
                probeErr?.message || 'System audio probe failed to start.',
              );
            }
          }
        }, 600);
      }
    } catch (sysErr: any) {
      console.warn('[Main] Failed to start system-audio probe:', sysErr);
      for (const target of broadcastTargets()) {
        target.webContents.send(
          'audio-test-system-error',
          sysErr?.message || 'System audio probe failed to start.',
        );
      }
    }
  }

  public stopAudioTest(): void {
    // UX4 hardening: bump epoch so any in-flight _startAudioTestImpl that's
    // awaiting resolveMacScreenCaptureCapability sees the change and skips
    // constructing the system capture (avoids orphaned-capture race).
    this._audioTestEpoch++;
    // HANG FIX: cancel a pending debounced system-audio probe. If the user
    // switched away from the Audio tab before the 600ms timer fired, the
    // CoreAudio tap was never created — clearing the timer here ensures it
    // never will be for this (now stale) test, so there is no Bluetooth
    // aggregate-device teardown to stall coreaudiod.
    if (this._audioTestSystemProbeTimer) {
      clearTimeout(this._audioTestSystemProbeTimer);
      this._audioTestSystemProbeTimer = null;
    }
    // Also disable pre-warm so stop() doesn't pre-warm a new monitor that would
    // keep the DSP thread alive after the settings panel is closed. Mirrors
    // the endMeeting() pattern where disablePreWarm() is called before stop().
    this.audioTestCapture?.disablePreWarm();
    if (this.audioTestCapture) {
      console.log('[Main] Stopping Audio Test');
      this.audioTestCapture.stop();
      this.audioTestCapture = null;
    }
    // UX4: also stop the parallel system probe.
    if (this.audioTestSystemCapture) {
      try {
        this.audioTestSystemCapture.stop();
      } catch (e) {
        console.warn('[Main] Stopping system audio test threw:', e);
      }
      this.audioTestSystemCapture = null;
    }
  }

  public finalizeMicSTT(): void {
    // We only want to finalize the user microphone, because the context is Manual Answer
    if (this.googleSTT_User?.finalize) {
      console.log('[Main] Finalizing STT');
      this.googleSTT_User.finalize();
    }
  }

  public async startMeeting(metadata?: any): Promise<void> {
    console.log('[Main] Starting Meeting...', metadata);

    // If a previous endMeeting() is still draining STT in the background, wait
    // for it to finish before we boot a new session — otherwise the BG teardown
    // could call STT.stop() on instances the new meeting just started using.
    // In the common case (Stop, then Start seconds later) this awaits an
    // already-resolved promise and is free.
    if (this._pendingTeardown) {
      try {
        await this._pendingTeardown;
      } catch {
        // teardown already logs; safe to swallow here
      }
      this._pendingTeardown = null;
    }

    // Mark the session start timestamp NOW. SessionTracker's sessionStartTime is
    // otherwise only set at construction (app boot) or by reset() at meeting END,
    // so a meeting started hours after boot would be saved with a start_time in
    // the past and an absurd duration (e.g. a 20s recording saved as 211min).
    this.intelligenceManager.markSessionStart();

    // PR #173: Reset audio recovery state for fresh session
    this._systemAudioRecoveryInProgress = false;
    this._systemAudioRecoveryAttempts = 0;
    this._systemAudioConsecutiveFailures = 0;
    this._micRecoveryAttempts = 0;
    if (this._systemAudioRecoveryTimer) {
      clearTimeout(this._systemAudioRecoveryTimer);
      this._systemAudioRecoveryTimer = null;
    }

    if (!(await ensureMacMicrophoneAccess('meeting start'))) {
      const message = formatPermissionMessage('mic-denied');
      this.broadcast('meeting-audio-error', message);
      // Tag the thrown error so the renderer's start-meeting caller (still on
      // the launcher — the overlay/meeting surface hasn't been shown yet, so
      // the in-overlay audio banner would not be visible) can recognise this
      // as a recoverable mic-permission denial and re-open the permissions
      // card instead of failing silently with only a console.error. Pre-fix,
      // a denied/revoked mic grant made "Start Iago" do nothing on screen.
      const err = new Error(message) as Error & { code?: string; channel?: string };
      err.code = 'mic-permission-denied';
      err.channel = 'mic';
      throw err;
    }

    // Check Screen Recording permission required for system audio capture
    // (CoreAudio Global Process Tap + ScreenCaptureKit both need this).
    // NOTE: The 'not-determined' TCC dialog is triggered once at app startup
    // (in initializeApp) so it never pops up mid-meeting here. We only act on
    // explicit 'denied' — in that case warn the user but let the meeting continue
    // with microphone-only transcription.
    if (process.platform === 'darwin') {
      const screenCapability = await resolveMacScreenCaptureCapability('meeting start');
      console.log(`[Main] macOS screen recording permission status: ${screenCapability.status}; capturable=${screenCapability.capturable}; sources=${screenCapability.sourceCount}`);
      if (screenCapability.effectiveDenied) {
        // Permission was explicitly denied — warn the user via the UI but do NOT
        // auto-open System Settings. Forcing that window open every meeting start
        // is extremely disruptive, especially when mic transcription is still working.
        // The UI will show a non-blocking banner; the user can fix it deliberately.
        const message = screenCapability.message ?? formatPermissionMessage('screen-recording-denied');
        console.warn('[Main]', message);
        this.sendSystemAudioPermissionDenied( message);
        // NOTE: Do NOT call shell.openExternal() here — it hijacks focus on every meeting
        // start. The UI banner (system-audio-permission-denied IPC event) handles this.
      }
      // 'not-determined': Handled at startup. SCK/CoreAudio will trigger the TCC
      // dialog itself when it first attempts to access screen content.
    }

    // Reset the overlay's SESSION-local position BEFORE the switch so the new
    // meeting reopens at the user's persisted overlay position (durably saved
    // to WindowBoundsStore on every drag), falling back to the centered
    // default only when no position has ever been saved. (Moved up from below
    // so setWindowMode('overlay') reads the reset bounds.)
    this.windowHelper.resetOverlayPosition();

    // ─── WINDOW SWAP BEFORE STATE BROADCAST ───────────────────────────────
    // Switch to the overlay BEFORE flipping `isMeetingActive` to true. If we
    // broadcast meeting-state-changed:{isActive:true} while the launcher is
    // still visible, the launcher's CTA pill briefly crossfades blue→green
    // before the renderer's follow-up setWindowMode('overlay') hides it —
    // visible as a flash. Switching first means the launcher hides before
    // the state event arrives, so the user only ever sees the overlay.
    this.windowHelper.setWindowMode('overlay');

    const meetingGeneration = ++this._meetingGeneration;
    this.isMeetingActive = true;
    this.broadcastMeetingState()
    // Debug meeting-audio recording (docs/designs/meeting-audio-recording.md):
    // when the hand-edited settings.json flag is on, tee exactly the bytes
    // STT hears into per-channel WAVs for replay as local evals. Strictly
    // best-effort -- failure must never interrupt capture or STT. Started
    // before the audio-init IIFE below so the very first chunk is teed.
    try {
      // Idempotent start (ledger A13): startMeeting has NO re-entrancy guard
      // (unlike endMeeting's _endMeetingInFlight), and both the calendar
      // notification click and the start-meeting IPC can re-enter it while a
      // meeting is already active. The audio pipeline self-heals via
      // _meetingGeneration; the recorder must not double-start or leak the
      // stale instance -- stop it loudly and start fresh.
      if (this.meetingAudioRecorder) {
        console.warn('[Main] debugRecordMeetings: re-entrant startMeeting with a recorder still active -- stopping the stale recorder before starting fresh.');
        this.meetingAudioRecorder.stop();
        this.meetingAudioRecorder = null;
        this.sendRecordingStatus({ recording: false });
      }
      if (SettingsManager.getInstance().get('debugRecordMeetings') === true) {
        // Privacy gate (ledger A7 -- extends MeetingPersistence.stopMeeting's
        // fail-secure posture to meeting START): when the user asked for no
        // persistence -- globally (meetingRetention 'never') or per-meeting
        // (metadata.doNotPersist, stamped by the launcher at start) -- audio,
        // which is strictly MORE sensitive than the transcript that gate
        // protects, must not hit the disk either. Loud skip-log so a
        // developer expecting a recording knows exactly why there is none.
        const retentionNever = SettingsManager.getInstance().get('meetingRetention') === 'never';
        const doNotPersistMeeting = metadata?.doNotPersist === true;
        if (retentionNever || doNotPersistMeeting) {
          console.warn(
            `[Main] debugRecordMeetings: NOT recording this meeting -- ${retentionNever ? "meetingRetention is 'never'" : 'meeting metadata sets doNotPersist'}, which takes precedence over the debug flag (privacy gate).`,
          );
        } else {
          const recorder = new MeetingAudioRecorder({
            baseDir: path.join(os.tmpdir(), 'iago-recordings'),
            onFailure: () => {
              // Recorder already tore itself down and logged; clear the UI note.
              this.meetingAudioRecorder = null;
              this.sendRecordingStatus({ recording: false });
            },
          });
          if (recorder.start() && recorder.directory) {
            this.meetingAudioRecorder = recorder;
            this._lastRecordingDirectory = recorder.directory;
            this.sendRecordingStatus({ recording: true, directory: recorder.directory });
          }
        }
      }
    } catch (e) {
      console.error('[Main] debugRecordMeetings: failed to start meeting audio recorder:', e);
    }
    if (metadata) {
      this.intelligenceManager.setMeetingMetadata(metadata);
    }

    // Phase 3 — bind dynamic action engine to this meeting + active mode.
    // Action store is per-(sessionId, modeId), so a fresh sessionId here gives
    // us per-meeting isolation. Re-binding on mode switch is handled in the
    // modes:set-active IPC handler.
    let _meetingTelemetrySessionId: string | undefined;
    try {
      const { ModesManager } = require('./services/ModesManager');
      const activeMode = ModesManager.getInstance().getActiveMode();
      if (activeMode) {
        const sessionId = `session_${crypto.randomUUID()}`;
        _meetingTelemetrySessionId = sessionId;
        this.intelligenceManager.setDynamicActionContext({
          sessionId,
          modeId: activeMode.id,
          modeTemplateType: activeMode.templateType,
        });
      } else {
        // No active mode resolved at meeting start (e.g. DatabaseManager failed
        // to initialize — every ModesManager/DatabaseManager read/write no-ops
        // to null/void rather than throwing, see DatabaseManager.ts `if (!this.db)
        // return ...` guards — so this branch is reached silently with no
        // exception to catch below). Without a bound context,
        // IntelligenceEngine.detectAndEmitDynamicActions() early-returns for
        // every transcript segment for the rest of the meeting (dynamic
        // actions silently disabled). Surface it loudly instead of letting the
        // meeting proceed with an undiagnosable silent feature loss.
        console.warn('[Main] no active mode at meeting start — dynamic action detection will be disabled for this meeting.');
        fixtureLog('dynamic_action_context_unbound', { reason: 'no_active_mode' });
      }
    } catch (err) {
      // Auxiliary feature — never block meeting start.
      console.warn('[Main] failed to bind dynamic action context at meeting start:', (err as Error)?.message);
      fixtureLog('dynamic_action_context_unbound', { reason: 'exception', message: (err as Error)?.message });
    }

    // Phase 6 — meeting_start telemetry (no transcript / no PII).
    try {
      const { telemetryService } = require('./services/telemetry/TelemetryService');
      const { ModesManager } = require('./services/ModesManager');
      const am = ModesManager.getInstance().getActiveMode();
      telemetryService.track({
        name: 'meeting_start',
        sessionId: _meetingTelemetrySessionId,
        modeId: am?.id,
        properties: { modeTemplateType: am?.templateType, hasMetadata: Boolean(metadata) },
      });
    } catch { /* non-fatal */ }

    // Emit session reset to clear UI state immediately
    this.getWindowHelper().getOverlayWindow()?.webContents.send('session-reset');
    this.getWindowHelper().getLauncherWindow()?.webContents.send('session-reset');

    // LOCAL-MODEL WARMUP: if the active model is a local Ollama model, warm + pin
    // it now (fire-and-forget) so the cold weight-load (8-12s for a 7-9B model)
    // happens DURING the meeting-start / audio-init window instead of on the user's
    // first live question — where it would otherwise blow the first-token deadline
    // and surface the canned fallback. Cloud models no-op here (prewarm returns
    // fast for non-Ollama), so a cloud session pays nothing. Never blocks start.
    try {
      const llmHelper = this.processingHelper.getLLMHelper();
      if (llmHelper?.isUsingOllama?.()) {
        llmHelper.prewarmPromptCache().catch((_e: any): void => {});
      }
    } catch { /* non-fatal — warmup must never block meeting start */ }

    // ★ ASYNC AUDIO INIT: Return INSTANTLY so the IPC response goes back
    // to the renderer immediately, allowing the UI to switch to overlay
    // without waiting for SCK/audio initialization (which takes 5-7 seconds).
    const audioInitController = new AbortController();
    this._audioInitController = audioInitController;
    const audioInitSignal = audioInitController.signal;
    this._audioInitPromise = (async () => {
      const isCurrentMeeting = () => this.isMeetingActive && this._meetingGeneration === meetingGeneration && !audioInitSignal.aborted;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      let systemCaptureOwnedByInit = this.systemAudioCapture;
      let microphoneCaptureOwnedByInit = this.microphoneCapture;
      let systemSttOwnedByInit = this.googleSTT;
      let userSttOwnedByInit = this.googleSTT_User;
      let ragManagerOwnedByInit = this.ragManager;
      let systemSttStartedByInit = false;
      let userSttStartedByInit = false;
      let liveIndexingStartedByInit = false;
      const abortStaleAudioInit = () => {
        if (this.systemAudioCapture === systemCaptureOwnedByInit) {
          (this.systemAudioCapture as any)?.__disarmStuckWatchdog?.();
          this.systemAudioCapture?.destroy();
          this.systemAudioCapture = null;
        }
        if (this.microphoneCapture === microphoneCaptureOwnedByInit) {
          (this.microphoneCapture as any)?.__disarmStuckWatchdog?.();
          this.microphoneCapture?.destroy();
          this.microphoneCapture = null;
        }
        if (systemSttStartedByInit) {
          if (this.googleSTT === systemSttOwnedByInit) this.googleSTT?.stop();
        }
        if (userSttStartedByInit) {
          if (this.googleSTT_User === userSttOwnedByInit) this.googleSTT_User?.stop();
        }
        if (liveIndexingStartedByInit) {
          if (this.ragManager === ragManagerOwnedByInit) this.ragManager?.stopLiveIndexing?.();
        }
      };

      if (!isCurrentMeeting()) {
        console.warn('[Main] Meeting was cancelled before audio pipeline could start — aborting init.');
        return;
      }
      try {
        // Check for audio configuration preference
        if (metadata?.audio) {
          // Task 3.9 (design Section 5, cross-session persistence): seed the
          // AppState-held proven state from what the renderer carried
          // through from localStorage inputProven/outputProven BEFORE
          // reconfigureAudio constructs this meeting's captures -- so the
          // very first wireSystemCapture classifier construction already
          // picks it up via `proven: this.provenState.speaker`, instead of
          // every meeting starting unproven regardless of history.
          if (typeof metadata.audio.inputProven === 'boolean') this.provenState.mic = metadata.audio.inputProven;
          if (typeof metadata.audio.outputProven === 'boolean') this.provenState.speaker = metadata.audio.outputProven;
          await this.reconfigureAudio(metadata.audio.inputDeviceId, metadata.audio.outputDeviceId);
          if (!isCurrentMeeting()) {
            abortStaleAudioInit();
            return;
          }
          systemCaptureOwnedByInit = this.systemAudioCapture;
          microphoneCaptureOwnedByInit = this.microphoneCapture;
          systemSttOwnedByInit = this.googleSTT;
          userSttOwnedByInit = this.googleSTT_User;
          ragManagerOwnedByInit = this.ragManager;
        } else if (metadata?.source === 'auto-detected' || metadata?.source === 'calendar') {
          await this.reconfigureAudio(
            this._lastRequestedInputDeviceId ?? 'auto',
            this._lastRequestedOutputDeviceId ?? 'auto',
          );
          if (!isCurrentMeeting()) {
            abortStaleAudioInit();
            return;
          }
          systemCaptureOwnedByInit = this.systemAudioCapture;
          microphoneCaptureOwnedByInit = this.microphoneCapture;
          systemSttOwnedByInit = this.googleSTT;
          userSttOwnedByInit = this.googleSTT_User;
          ragManagerOwnedByInit = this.ragManager;
        }

        // LAZY INIT: Ensure pipeline is ready (if not reconfigured above)
        await this.setupSystemAudioPipeline();
        if (!isCurrentMeeting()) {
          abortStaleAudioInit();
          return;
        }
        systemCaptureOwnedByInit = this.systemAudioCapture;
        microphoneCaptureOwnedByInit = this.microphoneCapture;
        systemSttOwnedByInit = this.googleSTT;
        userSttOwnedByInit = this.googleSTT_User;
        ragManagerOwnedByInit = this.ragManager;

        // Start System Audio
        this.systemAudioCapture?.start();
        this.googleSTT?.start();
        systemSttStartedByInit = true;

        // Start Microphone
        this.microphoneCapture?.start();
        this.googleSTT_User?.start();
        userSttStartedByInit = true;

        // Start JIT RAG live indexing
        if (this.ragManager) {
          this.ragManager.startLiveIndexing('live-meeting-current');
          liveIndexingStartedByInit = true;
        }

        if (!isCurrentMeeting()) {
          abortStaleAudioInit();
          return;
        }

        // Watch for default-output route changes so the CoreAudio Tap follows
        // the user when they swap output devices mid-meeting (AirPods plug,
        // headphones, virtual cable). No-op if the user picked a specific
        // output or if the native binary lacks the getDefaultOutputDeviceId
        // export.
        this.startDefaultOutputWatcher();
        // Mic mirror: watch for default-input route changes so the mic
        // follows the user when they swap input devices mid-meeting. No-op
        // if the user (or discovery) pinned a specific input or if the
        // native binary lacks the getDefaultInputDeviceId export.
        this.startDefaultInputWatcher();

        if (this._verboseLogging) {
          const requestedInput = metadata?.audio?.inputDeviceId || 'default';
          const requestedOutput = metadata?.audio?.outputDeviceId || 'default';
          const backend = requestedOutput === 'sck' ? 'sck' : 'coreaudio';
          const sysRate = this.systemAudioCapture?.getSampleRate() || 48000;
          const micRate = this.microphoneCapture?.getSampleRate() || 48000;
          console.log(`[Main][debug] Audio pipeline: input=${requestedInput} output=${requestedOutput} backend=${backend} sysRate=${sysRate}Hz micRate=${micRate}Hz`);
        }
        console.log('[Main] Audio pipeline started successfully.');
      } catch (err) {
        // An endMeeting()-driven abort (or a generation change) is expected — it is
        // NOT a real audio failure, so we must not surface a "pipeline failed" banner
        // for a Stop the user initiated themselves.
        const isAbort = (err as Error)?.message === 'audio_init_aborted' || !isCurrentMeeting();
        if (!isAbort) {
          console.error('[Main] Error initializing audio pipeline:', err);
          // Notify UI so user knows microphone/audio failed to start
          this.broadcast('meeting-audio-error', (err as Error).message || 'Audio pipeline failed to start');
        } else {
          abortStaleAudioInit();
        }
      } finally {
        if (this._meetingGeneration === meetingGeneration) this._audioInitPromise = null;
        if (this._audioInitController === audioInitController) {
          this._audioInitController = null;
        }
      }
    })(); // Defer to next event loop tick — ensures IPC response reaches renderer before audio init
  }

  public async endMeeting(): Promise<void> {
    // Idempotency guard: a double-click on Stop, or a Stop racing with a
    // global-shortcut reset, can deliver two endMeeting() calls within ms of
    // each other. Without this, both invocations would run the synchronous
    // teardown block (overwriting the in-flight `_pendingTeardown` promise
    // reference, breaking startMeeting()'s await on it, and both `finally`
    // handlers could clear `_isDraining` prematurely — truncating the trailing
    // transcript finals from the first teardown).
    if (this._endMeetingInFlight || (!this.isMeetingActive && this._pendingTeardown)) {
      console.log('[Main] endMeeting() ignored — teardown already in flight.');
      await this._pendingTeardown?.catch((): void => {});
      return;
    }
    // Cover the window between here and `_pendingTeardown` assignment, during which
    // the new in-flight-audio-init await below yields the event loop.
    this._endMeetingInFlight = true;
    console.log('[Main] Ending Meeting...');

    // Phase 6 — meeting_stop telemetry. Emit BEFORE any teardown so a crash
    // in stop logic still records the stop event.
    try {
      const { telemetryService } = require('./services/telemetry/TelemetryService');
      const { ModesManager } = require('./services/ModesManager');
      const am = ModesManager.getInstance().getActiveMode();
      telemetryService.track({
        name: 'meeting_stop',
        modeId: am?.id,
        properties: { modeTemplateType: am?.templateType },
      });
    } catch { /* non-fatal */ }

    // Reset Mouse Passthrough so the next meeting overlay starts fresh and focusable
    if (this.overlayMousePassthrough) {
      this.setOverlayMousePassthrough(false);
    }

    // ─── WINDOW SWAP BEFORE STATE BROADCAST ───────────────────────────────
    // Mirror startMeeting()'s ordering: swap the window BEFORE flipping
    // `isMeetingActive` and broadcasting. If the overlay receives
    // `meeting-state-changed:{isActive:false}` while it is still visible, the
    // overlay's React tree may begin unmount/cleanup paths (cancel streams,
    // clear effects) while still painted — combined with a same-instance theme
    // switch, that interleaving produces the half-painted overlay symptom the
    // user can only escape via force-quit. Hide first, then broadcast.
    this.windowHelper.setWindowMode('launcher');

    // ─── CLEAR THE OVERLAY TREE WHILE IT IS HIDDEN ─────────────────────────
    // The overlay BrowserWindow is PERSISTENT — created once with show:false
    // and thereafter only hide()/show()'d; its React tree is never unmounted
    // between meetings. The line above just hid it. If we don't clear it now,
    // the previous meeting's messages + expanded width survive into the next
    // meeting and are briefly VISIBLE the instant startMeeting() show()s the
    // window again — then torn down ON SCREEN (chat-list unmount + height
    // recompute + the shellWidth→OS-resize shrink) when the start-side
    // session-reset finally lands a few frames after show(). That on-screen
    // teardown is the "old UI flashes, then a choppy collapse" the user sees.
    //
    // Clearing HERE — after the window is hidden, with a whole meeting of idle
    // time before the next show() — means the overlay's mounted state is
    // already the clean collapsed baseline by the next meeting, so its FIRST
    // visible frame is clean and there is nothing to resize/tear down on
    // screen. The renderer's onSessionReset handler does the full synchronous
    // clear (messages, shellWidth→collapsed, code-expansion refs/timers); the
    // only change is that it now runs while hidden instead of while visible.
    //
    // Safe: the overlay is already hidden above and shows nothing post-stop —
    // trailing transcript finals (_isDraining), meeting save, and the
    // title/summary all run against the DB / other windows, never this tree.
    // The start-side session-reset (in startMeeting) is kept as a safety net
    // for the cold-start / crash-recovery path where endMeeting never ran; on
    // the normal Stop→Start path it is now a no-op (state already clean).
    this.getWindowHelper().getOverlayWindow()?.webContents.send('session-reset');

    // ─── UX STATE FLIP — SYNCHRONOUS ───────────────────────────────────────
    // Now flip the UX-facing meeting flag and broadcast. The launcher's
    // "Meeting ongoing" pill reverts to "Start Iago" immediately;
    // trailing transcript finals are still accepted via `_isDraining`.
    this.isMeetingActive = false;
    this._meetingGeneration++;
    this._isDraining = true;
    this.broadcastMeetingState();

    // ─── ABORT + AWAIT IN-FLIGHT AUDIO INIT (before any capture teardown) ───
    // If startMeeting()'s async audio init is still mid-`setupSystemAudioPipeline()`
    // it can construct/start a FRESH native capture AFTER our stop()/destroy() runs,
    // leaving a dangling CoreAudio/SCK handle — or both the dying and fresh captures
    // grab the HAL property-listener lock at once and freeze the main thread mid-paint.
    // abort() is synchronous (flips audioInitSignal.aborted so the init's
    // isCurrentMeeting() guards short-circuit and it tears down its own captures);
    // the await is INSTANT in the common case (_audioInitPromise is already null once
    // init completed) and only blocks in the narrow cold-start-then-immediate-Stop
    // window — where waiting is exactly what prevents the freeze. The launcher UI
    // already reverted above via broadcastMeetingState(), so perceived responsiveness
    // is unaffected.
    this._audioInitController?.abort();
    try {
      await this._audioInitPromise;
    } catch {
      // The init body may reject with the `audio_init_aborted` sentinel on abort — expected.
    }
    this._audioInitPromise = null;
    // The await (the only yield point before `_pendingTeardown` is assigned) is done;
    // the remaining teardown runs synchronously, so re-entry is no longer possible here
    // and the `_pendingTeardown`-based guard above takes over once it's set.
    this._endMeetingInFlight = false;

    // ─── SYNCHRONOUS: things the user expects "right now" on Stop click ────
    // Disarm the stuck-capture watchdogs BEFORE stop() — stop() flips isRecording
    // and schedules a deferred native teardown, so we cannot rely on the on('stop')
    // listener firing in time to cancel the 12s timer. Without this, a short meeting
    // that captured 0 chunks can fire a false "system-audio-stuck" banner after the
    // user already stopped. clearTimeout(null) is a no-op, so this is always safe.
    (this.systemAudioCapture as any)?.__disarmStuckWatchdog?.();
    (this.microphoneCapture as any)?.__disarmStuckWatchdog?.();

    // ─── CAPTURE TEARDOWN — DESTROY + RECREATE, NOT STOP + REUSE ───────────
    // Snapshot the live capture wrappers, then null the fields SYNCHRONOUSLY.
    // This is the fix for the second-meeting UI freeze: if we leave the
    // wrappers in place, a fast Stop→Start on the SAME device skips the
    // reconfigureAudio destroy+recreate path ("reconfigure skipped — device
    // IDs unchanged") and setupSystemAudioPipeline's `if (!this.microphoneCapture)`
    // guard, so MicrophoneCapture.start() ends up SYNCHRONOUSLY constructing a
    // fresh `new RustMicCapture` on the main thread WHILE the previous meeting's
    // deferred `monitor.stop()` is still releasing the same CoreAudio device —
    // both grab the HAL property-listener lock and deadlock the main thread.
    // Nulling here forces the next meeting down the serialized reconstruction
    // path, and the destroy() promises below are threaded into _pendingTeardown
    // (awaited by the next startMeeting) so the dying native handle is fully
    // released BEFORE any new capture is constructed on the same device.
    //
    // destroy() = disablePreWarm + (deferred) stop + removeAllListeners + null
    // monitor. It returns within ~1ms (the native teardown is on setImmediate);
    // we do NOT await it here — endMeeting still returns instantly.
    const dyingSystemCapture = this.systemAudioCapture;
    const dyingMicrophoneCapture = this.microphoneCapture;
    this.systemAudioCapture = null;
    this.microphoneCapture = null;
    // Debug meeting-audio recording: stop now that the captures are detached
    // (writeChunk is a safe no-op for any straggler 'data' events from the
    // dying captures). Keep a handle so meta.json can be stamped with the
    // meeting id once persistence mints it below.
    const finishedRecorder = this.meetingAudioRecorder;
    this.meetingAudioRecorder = null;
    if (finishedRecorder) {
      finishedRecorder.stop();
      this.sendRecordingStatus({ recording: false });
    }
    const captureTeardownPromise = Promise.all([
      Promise.resolve(dyingSystemCapture?.destroy()).catch((e) => {
        console.error('[Main] System capture teardown failed:', e);
      }),
      Promise.resolve(dyingMicrophoneCapture?.destroy()).catch((e) => {
        console.error('[Main] Microphone capture teardown failed:', e);
      }),
    ]).then(() => {});

    // Stop the default-output watcher — no point polling CoreAudio while
    // there's no active capture to rebind.
    this.stopDefaultOutputWatcher();
    // Mic mirror: no point polling for default-input route changes either.
    this.stopDefaultInputWatcher();
    // Fix iteration 1 (Issue 2): close any discovery probes still open for a
    // side that never reached LIVE (still ARMED/CONFIRMING/HANDOFF) by the
    // time the meeting stopped -- otherwise those native CPAL/WASAPI handles
    // leak indefinitely and the next meeting's re-arm would (pre-fix)
    // silently skip reopening them.
    this.stopAllDiscoveryProbes();

    // Tell STT to mark the audio stream as ended; trailing finals will arrive
    // over the next ~150ms while we're already returning to the renderer.
    this.googleSTT?.finalize?.();
    this.googleSTT_User?.finalize?.();

    // ─── BACKGROUND: STT drain + meeting save + RAG embed ────────────────
    // Note: `isMeetingActive` was already flipped to false synchronously above
    // (so the launcher UI updates instantly). `_isDraining` is true during the
    // 250 ms grace window so the transcript handler keeps accepting trailing
    // finals — without that, the user's last sentence vanishes. We expose the
    // in-flight teardown as `_pendingTeardown` so a fast start→stop→start
    // sequence awaits this completion in startMeeting() before booting a new
    // session on the (still-shared) STT instances.
    const ragManager = this.ragManager;
    this._pendingTeardown = (async () => {
      // CRITICAL ORDERING: await the native capture teardown FIRST, before any
      // of the STT/RAG drain below. startMeeting() awaits this whole
      // _pendingTeardown promise before it constructs/starts a new capture, so
      // resolving captureTeardownPromise inside it guarantees the previous
      // meeting's `monitor.stop()` has released the CoreAudio device before the
      // next meeting opens it — closing the HAL-lock deadlock window. It is
      // awaited up front (not in parallel) so even a slow native release blocks
      // the next start rather than racing it.
      await captureTeardownPromise;
      try {
        // 0. Revert to Default Model. Moved into BG: getDefaultModel() and the
        //    provider list reads touch disk, and the 'model-changed' broadcast
        //    re-renders all open windows — both block the main thread/renderer
        //    during the Stop-click critical path. Doing it here means the
        //    revert lands ~250 ms after Stop, by which point the launcher is
        //    already painted and the overlay is hidden, so the user never
        //    sees a stutter.
        try {
          const { CredentialsManager } = require('./services/CredentialsManager');
          const cm = CredentialsManager.getInstance();
          const defaultModel = cm.getDefaultModel();
          const all = [...(cm.getCurlProviders() || []), ...(cm.getCustomProviders() || [])];
          console.log(`[Main] Reverting model to default: ${defaultModel}`);
          this.processingHelper.getLLMHelper().setModel(defaultModel, all);
          BrowserWindow.getAllWindows().forEach(win => {
            if (!win.isDestroyed()) win.webContents.send('model-changed', defaultModel);
          });
        } catch (e) {
          console.error('[Main] Failed to revert model:', e);
        }

        // 1. Grace window for STT trailing finals (Google/Soniox/Deepgram all
        //    reply to finalize() within 100–200ms). 250ms is conservative.
        await new Promise(resolve => setTimeout(resolve, 250));

        // 2. Tear down STT sockets now that finals have arrived.
        this.googleSTT?.stop();
        this.googleSTT_User?.stop();

        // 2b. Wait for any outstanding local-whisper transcription backlog to
        //     drain before snapshotting the transcript below. Cloud providers
        //     don't implement waitForDrain (optional-chained \u2014 no-op, resolves
        //     instantly). LocalWhisperSTT's serial per-channel worker can still
        //     have 1+ finals queued/in-flight here \u2014 whisper-small.en runs
        //     6\u201315s+ per final, far past the 250ms grace window above \u2014 and
        //     `_isDraining` (which keeps the transcript handler above accepting
        //     trailing finals) stays true for the rest of this IIFE, so this
        //     wait is what actually keeps the window open long enough for them
        //     to land. Without it, stopMeeting()'s synchronous session.reset()
        //     races the backlog and silently drops the user's last sentence(s)
        //     (the fixture-smoke `dm_rules_question` tail-segment-loss bug).
        //     Capped at STT_DRAIN_MAX_MS as a safety bound so a stuck backlog
        //     can't hang Stop indefinitely \u2014 each individual transcribe already
        //     self-times-out via whisperWorker's TRANSCRIBE_TIMEOUT_MS (20s);
        //     this cap only matters when multiple finals queue behind each other.
        await Promise.all([
          this.googleSTT?.waitForDrain?.(STT_DRAIN_MAX_MS),
          this.googleSTT_User?.waitForDrain?.(STT_DRAIN_MAX_MS),
        ]);

        // 3. Snapshot transcript + persist placeholder + queue title/summary LLM.
        //    intelligenceManager.stopMeeting itself runs LLM in background.
        const meetingId = await this.intelligenceManager.stopMeeting();

        // Debug meeting-audio recording: pair the recording with its
        // transcript. The id is null for <1s meetings or retention 'never'.
        if (meetingId && finishedRecorder) {
          finishedRecorder.setMeetingId(meetingId);
        }

        // 5. RAG cleanup — same logic as before, just inside the BG IIFE.
        if (meetingId) {
          if (ragManager) {
            await ragManager.stopLiveIndexing();
            console.log('[Main] Live RAG indexing stopped.');
          }
          await this.processCompletedMeetingForRAG(meetingId);
          if (ragManager && !this.isMeetingActive) {
            ragManager.deleteMeetingData('live-meeting-current');
            console.log('[Main] JIT RAG provisional chunks cleaned up.');
          } else if (this.isMeetingActive) {
            console.log('[Main] New meeting started during cleanup — skipping live-meeting-current deletion.');
          }
        } else {
          if (ragManager) {
            await ragManager.stopLiveIndexing().catch((): void => {});
            if (!this.isMeetingActive) ragManager.deleteMeetingData('live-meeting-current');
          }
        }
      } catch (err) {
        console.error('[Main] Background meeting teardown failed:', err);
      } finally {
        this._isDraining = false;
        this.clearTranscriptThrottle();
      }
    })();
    // endMeeting returns NOW — the IPC handler resolves and the renderer's
    // "Stop" button transitions instantly. Total endMeeting wall-clock time
    // is now bounded by the synchronous block above (~1–5ms typical).
  }

  private async processCompletedMeetingForRAG(meetingId: string): Promise<void> {
    if (!this.ragManager) return;

    // In-flight guard: rapid teardown paths (recovery retry + normal completion,
    // or back-to-back endMeeting calls) can enqueue the same meeting twice
    // before the first completes. Each invocation re-reads the transcript,
    // re-chunks, and re-queues embeddings — duplicating ~100ms-2s of work and
    // racing the SQLite INSERT-OR-IGNORE. Short-circuit if already in flight.
    if (this._ragProcessingInFlight.has(meetingId)) {
      console.log(`[AppState] RAG processing for ${meetingId} already in flight — skipping duplicate.`);
      return;
    }
    this._ragProcessingInFlight.add(meetingId);

    try {
      // Use the explicit meetingId passed from endMeeting() — deterministic, never
      // picks up a concurrently started meeting the way getRecentMeetings(1) could.
      const meeting = DatabaseManager.getInstance().getMeetingDetails(meetingId);
      if (!meeting || !meeting.transcript || meeting.transcript.length === 0) return;

      // Convert transcript to RAG format
      const segments = meeting.transcript.map(t => ({
        speaker: t.speaker,
        text: t.text,
        timestamp: t.timestamp,
        ...(typeof t.endTimestamp === 'number' ? { endTimestamp: t.endTimestamp } : {})
      }));

      // Generate summary from detailedSummary if available
      let summary: string | undefined;
      if (meeting.detailedSummary) {
        summary = [
          ...(meeting.detailedSummary.keyPoints || []),
          ...(meeting.detailedSummary.actionItems || []).map(a => `Action: ${a}`)
        ].join('. ');
      }

      const result = await this.ragManager.processMeeting(meeting.id, segments, summary);
      console.log(`[AppState] RAG processed meeting ${meeting.id}: ${result.chunkCount} chunks`);

    } catch (error) {
      console.error('[AppState] Failed to process meeting for RAG:', error);
    } finally {
      this._ragProcessingInFlight.delete(meetingId);
    }
  }

  private setupIntelligenceEvents(): void {
    const mainWindow = this.getMainWindow.bind(this)

    // Sprint 9: time-batched IPC token sends.
    //
    // Each LLM streaming token previously fired one webContents.send → one
    // structured-clone serialization → one IPC message. For a 400-token
    // answer at 100 tok/s that's 400 IPC messages over 4 seconds. With
    // Groq at 200+ tok/s the rate gets uncomfortable.
    //
    // Coalesce per-tick: a token arriving in the current libuv iteration
    // adds to a per-kind buffer. The first add schedules a setImmediate
    // flush that drains all buffers in one webContents.send per kind
    // (carrying an items array). Net: ~3-5× fewer IPC messages on hot
    // streams with no perceptible latency cost (sub-frame).
    //
    // The old per-token channels (intelligence-suggested-answer-token, etc.)
    // are NO LONGER USED for these 5 streams. The single
    // 'intelligence-token-batch' channel replaces them. The old channel
    // names + preload bridges are kept (defense-in-depth, no callers).
    type BatchKind = 'suggested_answer' | 'refined_answer' | 'recap' | 'clarify' | 'follow_up_questions';
    const tokenBatches = new Map<BatchKind, any[]>();
    let batchFlushScheduled = false;
    const flushBatchesNow = () => {
      const win = mainWindow();
      if (!win) { tokenBatches.clear(); return; }
      for (const [kind, items] of tokenBatches.entries()) {
        if (items.length > 0) {
          win.webContents.send('intelligence-token-batch', { kind, items });
        }
      }
      tokenBatches.clear();
    };
    const scheduleBatchFlush = () => {
      if (batchFlushScheduled) return;
      batchFlushScheduled = true;
      setImmediate(() => {
        batchFlushScheduled = false;
        flushBatchesNow();
      });
    };
    const queueBatch = (kind: BatchKind, item: any) => {
      let arr = tokenBatches.get(kind);
      if (!arr) { arr = []; tokenBatches.set(kind, arr); }
      arr.push(item);
      scheduleBatchFlush();
    };
    // ORDER: every final-answer handler must call this BEFORE its own send so
    // the renderer sees (..., last tokens, final answer) and not (..., final
    // answer, trailing tokens) — the latter would clobber the just-finalized
    // row with appended text from a pending setImmediate batch.
    const flushBatchesBeforeFinal = flushBatchesNow;

    // Forward intelligence events to renderer
    this.intelligenceManager.on('assist_update', (insight: string) => {
      // Send to both if both exist, though mostly overlay needs it
      const helper = this.getWindowHelper();
      helper.getLauncherWindow()?.webContents.send('intelligence-assist-update', { insight });
      helper.getOverlayWindow()?.webContents.send('intelligence-assist-update', { insight });
    })

    // Phase 3 — dynamic dynamic action card. Forward to all open windows
    // (launcher + overlay) so whichever surface the user has up shows the card.
    this.intelligenceManager.on('dynamic_action_emitted', (action: any) => {
      const helper = this.getWindowHelper();
      helper.getLauncherWindow()?.webContents.send('intelligence-dynamic-action', { action });
      helper.getOverlayWindow()?.webContents.send('intelligence-dynamic-action', { action });
      // Dev-only fixture playback mode: record the firing to the JSONL run log.
      // No-op unless IAGO_FIXTURE_MIC + IAGO_FIXTURE_SPEAKER are set.
      if (isFixtureMode()) {
        recordDynamicAction(action);
      }
      // Phase 6 — telemetry: log detection (sanitized: NO transcript text, NO
      // evidence body — only ids, type, mode, confidence). The TelemetryService
      // sanitizer also strips transcript-shaped fields defensively.
      try {
        const { telemetryService } = require('./services/telemetry/TelemetryService');
        telemetryService.track({
          name: 'dynamic_action_detected',
          sessionId: action?.sessionId,
          modeId: action?.modeId,
          properties: {
            actionId: action?.id,
            actionType: action?.type,
            modeTemplateType: action?.modeTemplateType,
            confidence: action?.confidence,
            priority: action?.priority,
          },
        });
      } catch { /* non-fatal */ }
    })

    this.intelligenceManager.on('suggested_answer', (answer: string, question: string, confidence: number) => {
      flushBatchesBeforeFinal();
      const win = mainWindow()
      if (win) {
        win.webContents.send('intelligence-suggested-answer', { answer, question, confidence })
      }

    })

    this.intelligenceManager.on('suggested_answer_token', (token: string, question: string, confidence: number, generationId?: number) => {
      // Sprint 9: batch instead of per-token webContents.send.
      // generationId (audit finding #3): carried per-item so the renderer can
      // drop a batch belonging to a superseded live answer. Undefined for the
      // other live streams (code hint / brainstorm) — id-less items are accepted.
      queueBatch('suggested_answer', { token, question, confidence, generationId });
    })

    // Orphaned-scaffold fix: a what-to-answer stream that already showed a
    // coding scaffold ended with no final answer (superseded/declined/errored).
    // Tell the renderer to drop the open scaffold row. Flush pending token
    // batches first so a late scaffold batch can't re-mount the row afterwards.
    this.intelligenceManager.on('suggested_answer_discard', (reason: string) => {
      flushBatchesBeforeFinal();
      const win = mainWindow()
      if (win) {
        win.webContents.send('intelligence-suggested-answer-discard', { reason })
      }
    })

    // Verified code execution (background): a ✓ badge when the shown code passed
    // its executed test cases, and a NEW corrected message when it failed and a
    // re-verified fix was produced. Both arrive AFTER the answer was shown.
    this.intelligenceManager.on('code_verified', (info: { question: string; passed: number; total: number; language: string }) => {
      const win = mainWindow()
      if (win) win.webContents.send('intelligence-code-verified', info)
    })
    this.intelligenceManager.on('code_correction', (info: { question: string; answer: string; note: string; reVerified: boolean }) => {
      flushBatchesBeforeFinal();
      const win = mainWindow()
      if (win) win.webContents.send('intelligence-code-correction', info)
    })

    // Sprint 7: dedicated negotiation-coaching channel. Engine emits this
    // INSTEAD of suggested_answer / suggested_answer_token when it detects
    // the coaching sentinel, so the renderer no longer needs JSON.parse-
    // every-token detection.
    this.intelligenceManager.on('negotiation_coaching', (payload: unknown) => {
      // Sprint 9: flush any pending batched tokens first so the renderer
      // sees them before the coaching card swap.
      flushBatchesBeforeFinal();
      const win = mainWindow()
      if (win) {
        win.webContents.send('intelligence-negotiation-coaching', { payload })
      }
    })

    this.intelligenceManager.on('refined_answer_token', (token: string, intent: string) => {
      // Sprint 9: batch.
      queueBatch('refined_answer', { token, intent });
    })

    this.intelligenceManager.on('refined_answer', (answer: string, intent: string) => {
      flushBatchesBeforeFinal();
      const win = mainWindow()
      if (win) {
        win.webContents.send('intelligence-refined-answer', { answer, intent })
      }

    })

    this.intelligenceManager.on('recap', (summary: string) => {
      flushBatchesBeforeFinal();
      const win = mainWindow()
      if (win) {
        win.webContents.send('intelligence-recap', { summary })
      }
    })

    this.intelligenceManager.on('recap_token', (token: string) => {
      // Sprint 9: batch.
      queueBatch('recap', { token });
    })

    this.intelligenceManager.on('clarify', (clarification: string) => {
      flushBatchesBeforeFinal();
      const win = mainWindow()
      if (win) {
        win.webContents.send('intelligence-clarify', { clarification })
      }
    })

    this.intelligenceManager.on('clarify_token', (token: string) => {
      // Sprint 9: batch.
      queueBatch('clarify', { token });
    })

    this.intelligenceManager.on('follow_up_questions_update', (questions: string) => {
      flushBatchesBeforeFinal();
      const win = mainWindow()
      if (win) {
        win.webContents.send('intelligence-follow-up-questions-update', { questions })
      }
    })

    this.intelligenceManager.on('follow_up_questions_token', (token: string) => {
      // Sprint 9: batch.
      queueBatch('follow_up_questions', { token });
    })

    this.intelligenceManager.on('manual_answer_started', () => {
      const win = mainWindow()
      if (win) {
        win.webContents.send('intelligence-manual-started')
      }
    })

    this.intelligenceManager.on('manual_answer_result', (answer: string, question: string) => {
      const win = mainWindow()
      if (win) {
        win.webContents.send('intelligence-manual-result', { answer, question })
      }

    })

    this.intelligenceManager.on('mode_changed', (mode: string) => {
      const win = mainWindow()
      if (win) {
        win.webContents.send('intelligence-mode-changed', { mode })
      }
    })

    this.intelligenceManager.on('error', (error: Error, mode: string) => {
      console.error(`[IntelligenceManager] Error in ${mode}:`, error)
      const win = mainWindow()
      if (win) {
        win.webContents.send('intelligence-error', { error: error.message, mode })
      }
    })
  }





  public updateGoogleCredentials(keyPath: string): void {
    console.log(`[AppState] Updating Google Credentials to: ${keyPath}`);
    // Set global environment variable so new instances pick it up
    process.env.GOOGLE_APPLICATION_CREDENTIALS = keyPath;

    if (this.googleSTT) {
      this.googleSTT.setCredentials(keyPath);
    }

    if (this.googleSTT_User) {
      this.googleSTT_User.setCredentials(keyPath);
    }
  }

  public setRecognitionLanguage(key: string): void {
    console.log(`[AppState] Setting recognition language to: ${key}`);
    const { CredentialsManager } = require('./services/CredentialsManager');
    CredentialsManager.getInstance().setSttLanguage(key);

    // 'auto' is not meaningful for any current provider — fall back to en-US.
    const effectiveKey = key === 'auto' ? 'english-us' : key;

    this.googleSTT?.setRecognitionLanguage(effectiveKey);
    this.googleSTT_User?.setRecognitionLanguage(effectiveKey);
    this.processingHelper.getLLMHelper().setSttLanguage(effectiveKey);
  }

  public static getInstance(): AppState {
    if (!AppState.instance) {
      AppState.instance = new AppState()
    }
    return AppState.instance
  }

  // Getters and Setters
  public getMainWindow(): BrowserWindow | null {
    return this.windowHelper.getMainWindow()
  }

  public getWindowHelper(): WindowHelper {
    return this.windowHelper
  }

  public getIntelligenceManager(): IntelligenceManager {
    return this.intelligenceManager
  }

  public getThemeManager(): ThemeManager {
    return this.themeManager
  }

  public getRAGManager(): RAGManager | null {
    return this.ragManager;
  }

  public getKnowledgeOrchestrator(): any {
    return this.knowledgeOrchestrator;
  }

  public getView(): "queue" | "solutions" {
    return this.view
  }

  public setView(view: "queue" | "solutions"): void {
    this.view = view
    this.screenshotHelper.setView(view)
  }

  public isVisible(): boolean {
    return this.windowHelper.isVisible()
  }

  public getScreenshotHelper(): ScreenshotHelper {
    return this.screenshotHelper
  }

  public getProblemInfo(): any {
    return this.problemInfo
  }

  public setProblemInfo(problemInfo: any): void {
    this.problemInfo = problemInfo
  }

  public getScreenshotQueue(): string[] {
    return this.screenshotHelper.getScreenshotQueue()
  }

  public getExtraScreenshotQueue(): string[] {
    return this.screenshotHelper.getExtraScreenshotQueue()
  }

  // Window management methods
  public setupOllamaIpcHandlers(): void {
    ipcMain.handle('get-ollama-models', async () => {
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 2000); // 2s timeout for detection

        const response = await fetch('http://localhost:11434/api/tags', {
          signal: controller.signal
        });
        clearTimeout(timeoutId);

        if (response.ok) {
          const data = await response.json();
          // data.models is an array of objects: { name: "llama3:latest", ... }
          return data.models.map((m: any) => m.name);
        }
        return [];
      } catch (error) {
        // console.warn("Ollama detection failed:", error);
        return [];
      }
    });
  }

  public createWindow(): void {
    this.windowHelper.createWindow()
  }

  public hideMainWindow(): void {
    this.windowHelper.hideMainWindow()
  }

  public showMainWindow(inactive?: boolean): void {
    if (this.windowHelper) {
      this.windowHelper.showMainWindow(inactive)
    }
  }

  public toggleMainWindow(): void {
    console.log(
      "Screenshots: ",
      this.screenshotHelper.getScreenshotQueue().length,
      "Extra screenshots: ",
      this.screenshotHelper.getExtraScreenshotQueue().length
    )

    const mode = this.windowHelper.getCurrentWindowMode();

    if (mode === 'launcher') {
      // In launcher mode, just physically hide/show the window
      this.windowHelper.toggleMainWindow();
    } else {
      // In overlay mode, send toggle-expand IPC to expand/collapse the UI
      const targetWindow = this.windowHelper.getOverlayWindow();
      if (targetWindow && !targetWindow.isDestroyed()) {
        targetWindow.webContents.send('toggle-expand');
      }
    }
  }

  public setWindowDimensions(width: number, height: number): void {
    this.windowHelper.setWindowDimensions(width, height)
  }

  public clearQueues(): void {
    this.screenshotHelper.clearQueues()

    // Clear problem info
    this.problemInfo = null

    // Reset view to initial state
    this.setView("queue")
  }

  private createScreenshotCaptureSession(
    captureKind: ScreenshotCaptureKind,
    restoreFocus: boolean
  ): ScreenshotCaptureSession {
    const settingsWindow = this.settingsWindowHelper.getSettingsWindow();
    const modelSelectorWindow = this.modelSelectorWindowHelper.getWindow();

    return {
      captureKind,
      wasMainWindowVisible: this.windowHelper.isVisible(),
      windowMode: this.windowHelper.getCurrentWindowMode(),
      wasSettingsVisible: !!settingsWindow && !settingsWindow.isDestroyed() && settingsWindow.isVisible(),
      wasModelSelectorVisible: !!modelSelectorWindow && !modelSelectorWindow.isDestroyed() && modelSelectorWindow.isVisible(),
      overlayBounds: this.windowHelper.getLastOverlayBounds(),
      overlayDisplayId: this.windowHelper.getLastOverlayDisplayId(),
      restoreWithoutFocus: process.platform === 'darwin' || !restoreFocus
    };
  }

  private getDisplayById(displayId: number | null): Electron.Display | undefined {
    if (displayId === null) return undefined;
    return screen.getAllDisplays().find(display => display.id === displayId);
  }

  private getTargetDisplayForFullScreenshot(session: ScreenshotCaptureSession): Electron.Display {
    if (session.windowMode === 'overlay' && session.overlayBounds) {
      return screen.getDisplayMatching(session.overlayBounds);
    }

    const lastOverlayDisplay = this.getDisplayById(session.overlayDisplayId);
    if (lastOverlayDisplay) {
      return lastOverlayDisplay;
    }

    return screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  }

  private hideWindowsForScreenshot(session: ScreenshotCaptureSession): void {
    if (session.wasModelSelectorVisible) {
      this.modelSelectorWindowHelper.hideWindow();
    }

    if (session.wasSettingsVisible) {
      this.settingsWindowHelper.closeWindow();
    }

    if (session.wasMainWindowVisible) {
      this.hideMainWindow();
    }
  }

  private restoreWindowsAfterScreenshot(session: ScreenshotCaptureSession): void {
    const activate = !session.restoreWithoutFocus;
    const shouldRestoreMainWindow = session.wasMainWindowVisible;

    if (shouldRestoreMainWindow) {
      if (session.windowMode === 'overlay') {
        this.windowHelper.switchToOverlay(!activate);
      } else {
        this.windowHelper.switchToLauncher(!activate);
      }
    }

    if (session.wasSettingsVisible) {
      const settingsWindow = this.settingsWindowHelper.getSettingsWindow();
      if (settingsWindow && !settingsWindow.isDestroyed()) {
        const { x, y } = settingsWindow.getBounds();
        this.settingsWindowHelper.showWindow(x, y, { activate });
      }
    }

    if (session.wasModelSelectorVisible) {
      const modelSelectorWindow = this.modelSelectorWindowHelper.getWindow();
      if (modelSelectorWindow && !modelSelectorWindow.isDestroyed()) {
        const { x, y } = modelSelectorWindow.getBounds();
        this.modelSelectorWindowHelper.showWindow(x, y, { activate });
      }
    }
  }

  private async withScreenshotCaptureSession<T>(
    captureKind: ScreenshotCaptureKind,
    restoreFocus: boolean,
    capture: (session: ScreenshotCaptureSession) => Promise<T>
  ): Promise<T> {
    if (!this.getMainWindow()) {
      throw new Error("No main window available");
    }

    if (this.screenshotCaptureInProgress) {
      throw new Error("Screenshot capture already in progress");
    }

    const session = this.createScreenshotCaptureSession(captureKind, restoreFocus);
    this.screenshotCaptureInProgress = true;

    try {
      this.hideWindowsForScreenshot(session);
      // setOpacity(0) makes the window invisible to the compositor immediately
      // (within the current frame). hide() removes it from the event dispatch
      // tree synchronously. One compositor frame flush (~16ms) is enough for
      // macOS to stop including the window in the next capture frame. We wait
      // 80ms to give the GPU render server one full v-sync cycle + overhead,
      // which consistently avoids the black-frame artifact without the
      // excessive 150ms latency the old value imposed.
      await new Promise(resolve => setTimeout(resolve, process.platform === 'darwin' ? 80 : 40));
      return await capture(session);
    } finally {
      try {
        this.restoreWindowsAfterScreenshot(session);
      } finally {
        this.screenshotCaptureInProgress = false;
      }
    }
  }

  // Screenshot management methods
  public async takeScreenshot(restoreFocus: boolean = true): Promise<string> {
    return this.withScreenshotCaptureSession('full', restoreFocus, (session) =>
      this.screenshotHelper.takeScreenshot(this.getTargetDisplayForFullScreenshot(session))
    )
  }

  /**
   * Capture the current screen and immediately request AI analysis (the
   * "capture-and-process" single-trigger). Extracted so both the
   * `general:capture-and-process` hotkey and the `general:capture-dom`
   * screenshot fallback share one path.
   */
  private async captureScreenAndProcess(): Promise<void> {
    const screenshotPath = await this.takeScreenshot(false);
    const preview = await this.getImagePreview(screenshotPath);
    // Ensure the window is visible so the user can see the response without stealing focus
    this.showMainWindow(true);
    // win.focus() can cause macOS to re-activate the app. Re-hide the dock
    // if we are in undetectable mode.
    if (process.platform === 'darwin' && this.isUndetectable) {
      app.dock.hide();
    }
    const mainWindow = this.getMainWindow();
    if (mainWindow) {
      mainWindow.webContents.send("capture-and-process", {
        path: screenshotPath,
        preview
      });
    }
  }

  public async takeSelectiveScreenshot(restoreFocus: boolean = true): Promise<string> {
    return this.withScreenshotCaptureSession('selective', restoreFocus, async () => {
      let captureArea: Electron.Rectangle | undefined;

      if (process.platform === 'win32' || process.platform === 'darwin') {
        captureArea = await this.cropperWindowHelper.showCropper();

        if (!captureArea) {
          throw new Error("Selection cancelled");
        }
      }

      return this.screenshotHelper.takeSelectiveScreenshot(captureArea)
    })
  }

  public async getImagePreview(filepath: string): Promise<string> {
    return this.screenshotHelper.getImagePreview(filepath)
  }

  public async deleteScreenshot(
    path: string
  ): Promise<{ success: boolean; error?: string }> {
    return this.screenshotHelper.deleteScreenshot(path)
  }

  // New methods to move the window
  public moveWindowLeft(): void {
    this.windowHelper.moveWindowLeft()
  }

  public moveWindowRight(): void {
    this.windowHelper.moveWindowRight()
  }
  public moveWindowDown(): void {
    this.windowHelper.moveWindowDown()
  }
  public moveWindowUp(): void {
    this.windowHelper.moveWindowUp()
  }

  public centerAndShowWindow(): void {
    this.windowHelper.centerAndShowWindow()
  }

  public createTray(): void {
    this.showTray();
  }

  public showTray(): void {
    if (this.tray) return;

    // Try to find a template image first for macOS
    const resourcesPath = app.isPackaged ? process.resourcesPath : app.getAppPath();

    // Potential paths for tray icon
    const templatePath = path.join(resourcesPath, 'assets', 'iconTemplate.png');
    const defaultIconPath = app.isPackaged
      ? path.join(resourcesPath, 'src/components/icon.png')
      : path.join(app.getAppPath(), 'src/components/icon.png');

    let iconToUse = defaultIconPath;

    // Check if template exists (sync check is fine for startup/rare toggle)
    try {
      if (require('fs').existsSync(templatePath)) {
        iconToUse = templatePath;
        console.log('[Tray] Using template icon:', templatePath);
      } else {
        // Also check src/components for dev
        const devTemplatePath = path.join(app.getAppPath(), 'src/components/iconTemplate.png');
        if (require('fs').existsSync(devTemplatePath)) {
          iconToUse = devTemplatePath;
          console.log('[Tray] Using dev template icon:', devTemplatePath);
        } else {
          console.log('[Tray] Template icon not found, using default:', defaultIconPath);
        }
      }
    } catch (e) {
      console.error('[Tray] Error checking for icon:', e);
    }

    const trayIcon = nativeImage.createFromPath(iconToUse).resize({ width: 16, height: 16 });
    // IMPORTANT: specific template settings for macOS if needed, but 'Template' in name usually suffices
    trayIcon.setTemplateImage(iconToUse.endsWith('Template.png'));

    this.tray = new Tray(trayIcon)
    this.tray.setToolTip('Iago') // This tooltip might also need update if we change global shortcut, but global shortcut is removed.
    this.updateTrayMenu();

    // Double-click to show window
    this.tray.on('double-click', () => {
      this.centerAndShowWindow()
    })
  }

  public updateTrayMenu() {
    if (!this.tray) return;

    const meetingDetectionTrayItems = (): any[] => {
      try {
        const { MeetingDetector } = require('./services/MeetingDetector');
        return MeetingDetector.maybeGetInstance()?.getTrayMenuItems() ?? [];
      } catch {
        return [];
      }
    };

    const keybindManager = KeybindManager.getInstance();
    const screenshotAccel = keybindManager.getKeybind('general:take-screenshot') || 'CommandOrControl+H';

    console.log('[Main] updateTrayMenu called. Screenshot Accelerator:', screenshotAccel);

    // Update tooltip for verification
    this.tray.setToolTip('Iago');

    // Helper to format accelerator for display (e.g. CommandOrControl+H -> Cmd+H)
    const formatAccel = (accel: string) => {
      return accel
        .replace('CommandOrControl', 'Cmd')
        .replace('Command', 'Cmd')
        .replace('Control', 'Ctrl')
        .replace('OrControl', '') // Cleanup just in case
        .replace(/\+/g, '+');
    };

    const displayScreenshot = formatAccel(screenshotAccel);
    // We can also get the toggle visibility shortcut if desired
    const toggleKb = keybindManager.getKeybind('general:toggle-visibility');
    const toggleAccel = toggleKb || 'CommandOrControl+B';
    const displayToggle = formatAccel(toggleAccel);

    const contextMenu = Menu.buildFromTemplate([
      {
        label: 'Show Iago',
        click: () => {
          this.centerAndShowWindow()
        }
      },
      {
        label: `Toggle Window (${displayToggle})`,
        click: () => {
          this.toggleMainWindow()
        }
      },
      {
        type: 'separator'
      },
      {
        label: `Take Screenshot (${displayScreenshot})`,
        accelerator: screenshotAccel,
        click: async () => {
          try {
            const screenshotPath = await this.takeScreenshot()
            const preview = await this.getImagePreview(screenshotPath)
            const mainWindow = this.getMainWindow()
            if (mainWindow) {
              mainWindow.webContents.send("screenshot-taken", {
                path: screenshotPath,
                preview
              })
            }
          } catch (error) {
            console.error("Error taking screenshot from tray:", error)
          }
        }
      },
      {
        type: 'separator'
      },
      ...meetingDetectionTrayItems(),
      {
        type: 'separator'
      },
      {
        label: 'Quit',
        accelerator: 'Command+Q',
        click: () => {
          app.quit()
        }
      }
    ])

    this.tray.setContextMenu(contextMenu)
  }

  public hideTray(): void {
    if (this.tray) {
      this.tray.destroy();
      this.tray = null;
    }
  }

  public setHasDebugged(value: boolean): void {
    this.hasDebugged = value
  }

  public getHasDebugged(): boolean {
    return this.hasDebugged
  }

  public setUndetectable(state: boolean): void {
    const decision = decideToggle(this.isUndetectable, state);

    // RC-2 fix: even when the value is unchanged, RE-BROADCAST the authoritative
    // state so a renderer whose optimistic toggle drifted out of sync (dropped/
    // duplicate event, concurrent shortcut press) heals itself. Previously this
    // path returned silently, leaving the UI showing the wrong state until the
    // user toggled to a *different* value (the "toggle does nothing" symptom).
    // The expensive macOS dock/focus side-effects below still only run on a real
    // change, so we don't thrash the dock on a no-op.
    if (!decision.changed) {
      this._broadcastToAllWindows('undetectable-changed', this.isUndetectable);
      return;
    }

    console.log(`[Stealth] setUndetectable(${state}) called`);

    this.isUndetectable = state
    this.windowHelper.setContentProtection(state)
    this.settingsWindowHelper.setContentProtection(state)
    this.modelSelectorWindowHelper.setContentProtection(state)
    this.cropperWindowHelper.setContentProtection(state)
    this.meetingPromptWindowHelper.setContentProtection(state)

    if (process.platform === 'win32') {
      this.windowHelper.syncOverlayInteractionPolicy();
      this.settingsWindowHelper.syncActivationPolicy();
      this.modelSelectorWindowHelper.syncActivationPolicy();
    }

    // Persist state via SettingsManager
    SettingsManager.getInstance().set('isUndetectable', state);

    // Cancel all pending disguise timers to prevent their app.setName() calls
    // from re-registering the dock icon after we hide it
    if (state) {
      for (const timer of this._disguiseTimers) {
        clearTimeout(timer);
      }
      this._disguiseTimers = [];
    }

    // Cancel any pending content-protection re-assert from a PREVIOUS toggle —
    // a fresh toggle supersedes it, and we don't want a stale follow-up pushing
    // an outdated sharingType after the user has changed their mind.
    for (const timer of this._dockReassertTimers) {
      clearTimeout(timer);
    }
    this._dockReassertTimers = [];

    // Broadcast state change to all relevant windows
    this._broadcastToAllWindows('undetectable-changed', state);

    // --- STEALTH MODE LOGIC ---
    // The dock hide/show is debounced: rapid toggles update isUndetectable
    // immediately (so content protection, IPC broadcasts and the guard above are
    // always current), but the actual macOS dock/tray/focus operation only fires
    // once the user stops toggling. The debounce window MUST be longer than a
    // human's fast toggle cadence (~250-350ms/click); at the old 150ms it
    // expired between clicks and every click fired its own dock op, churning the
    // activation policy. 350ms collapses a burst into a single settled
    // transition, after which _enforceDockState() verifies it actually stuck.
    if (process.platform === 'darwin') {
      if (this._dockDebounceTimer) {
        clearTimeout(this._dockDebounceTimer);
        this._dockDebounceTimer = null;
      }

      this._dockDebounceTimer = setTimeout(() => {
        this._dockDebounceTimer = null;

        // Read the settled state — may differ from the `state` captured above
        // if the user toggled again before the timer fired.
        const settled = this.isUndetectable;

        // Pre-toggle focus bookkeeping so the dock transition doesn't hand
        // keyboard focus to whatever app is behind us.
        const activeWindow = this.windowHelper.getMainWindow();
        const settingsWindow = this.settingsWindowHelper.getSettingsWindow();
        let targetFocusWindow = activeWindow;
        if (settingsWindow && !settingsWindow.isDestroyed() && settingsWindow.isVisible()) {
          targetFocusWindow = settingsWindow;
        }
        const modelSelectorWindow = this.modelSelectorWindowHelper.getWindow();
        const isModelSelectorVisible = modelSelectorWindow && !modelSelectorWindow.isDestroyed() && modelSelectorWindow.isVisible();

        if (targetFocusWindow && targetFocusWindow === settingsWindow) {
          this.settingsWindowHelper.setIgnoreBlur(true);
        }
        if (isModelSelectorVisible) {
          /* this.modelSelectorWindowHelper.setIgnoreBlur(true); */
        }

        // Drive the dock/tray to the settled state via a SELF-VERIFYING loop.
        // Issuing app.dock.hide()/show() once is unreliable after a burst of
        // toggles: macOS coalesces rapid activation-policy flips and can DROP
        // the final call (the symptom: "still shows in dock even in undetectable
        // mode"). enforceDockState() re-reads app.dock.isVisible() — the OS
        // ground truth — and re-applies until reality matches intent.
        this._enforceDockState(settled, targetFocusWindow, 0);

        if (targetFocusWindow && targetFocusWindow === settingsWindow) {
          setTimeout(() => { this.settingsWindowHelper.setIgnoreBlur(false); }, 500);
        }
        if (isModelSelectorVisible) {
          setTimeout(() => { /* this.modelSelectorWindowHelper.setIgnoreBlur(false); */ }, 500);
        }
      }, 350);
    }
  }

  // Self-verifying dock/tray enforcement. macOS asynchronously coalesces and
  // sometimes DROPS rapid app.dock.hide()/show() calls (each flips the app's
  // activation policy), so a single fire-and-forget call is not reliable after a
  // toggle burst. We poll app.dock.isVisible() — the OS ground truth — and
  // re-apply the desired state until it sticks (or the user changes intent).
  // Also re-asserts content protection on every hide, because the activation-
  // policy flip can reset each window's NSWindowSharingType.
  private _enforceDockState(
    wantUndetectable: boolean,
    targetFocusWindow: BrowserWindow | null,
    attempt: number,
    maxAttempts: number = 6,
  ): void {
    if (process.platform !== 'darwin') return;

    // Abort if the user toggled again since this enforcement was scheduled —
    // the newer toggle owns the dock now (and cleared these timers anyway).
    if (this.isUndetectable !== wantUndetectable) return;

    // app.dock.isVisible() is the OS ground truth. decideDockTransition tells us
    // whether the dock needs changing given the desired state and what's
    // currently applied (currentlyHidden = !visible).
    const currentlyHidden = !app.dock.isVisible();
    const { shouldApply } = decideDockTransition(wantUndetectable, currentlyHidden);

    if (shouldApply) {
      if (wantUndetectable) {
        const iagoWasFocused =
          targetFocusWindow != null &&
          !targetFocusWindow.isDestroyed() &&
          targetFocusWindow.isFocused();

        console.log(`[Stealth] app.dock.hide() (enforce attempt ${attempt})`);
        app.dock.hide();
        this.hideTray();

        // Re-assert content protection: the activation-policy flip can reset
        // the windows' sharingType, silently undoing screen-capture stealth.
        this.reassertAllContentProtection();

        // Keep focus on Iago (win.focus(), not app.focus()) so dock.hide()'s
        // implicit app-deactivation doesn't hand control to the app behind us.
        if (iagoWasFocused && targetFocusWindow && !targetFocusWindow.isDestroyed()) {
          targetFocusWindow.focus();
        }
      } else {
        console.log(`[Stealth] app.dock.show() (enforce attempt ${attempt})`);
        app.dock.show();
        this.showTray();
        // Do NOT call focus() — let the user's current app retain focus.
      }
    }

    // Verify it actually stuck. macOS may apply the policy change a tick later
    // (or drop it), so re-check a few times even when this pass looked correct.
    // Timers are tracked so the next toggle cancels stale enforcement.
    if (attempt < maxAttempts) {
      const t = setTimeout(() => {
        this._dockReassertTimers = this._dockReassertTimers.filter((x) => x !== t);
        this._enforceDockState(wantUndetectable, targetFocusWindow, attempt + 1, maxAttempts);
      }, 130);
      this._dockReassertTimers.push(t);
    }
  }

  // Force-reapply the current content-protection state to every window helper,
  // bypassing their dedupe guards. See setUndetectable() for why this is needed
  // after macOS dock/activation-policy transitions.
  private reassertAllContentProtection(): void {
    this.windowHelper.reassertContentProtection();
    this.settingsWindowHelper.reassertContentProtection();
    this.modelSelectorWindowHelper.reassertContentProtection();
    this.cropperWindowHelper.reassertContentProtection();
  }

  public getUndetectable(): boolean {
    return this.isUndetectable
  }

  // Converge a persisted-ON undetectable session to actually-stealth at startup.
  //
  // WHY this is needed separately from the pre-emptive app.dock.hide() in
  // initializeApp(): that hide runs BEFORE createWindow(), but creating and
  // showing the launcher window re-registers the app with macOS and re-shows the
  // dock icon, silently undoing the pre-emptive hide. The old startup code
  // assumed "dock already hidden, no action needed" — which is false — and never
  // ran any enforcement, so a persisted-ON launch came up NOT undetectable until
  // the user toggled off/on (which routes through the robust _enforceDockState
  // loop). This method runs that SAME self-verifying enforcement at startup:
  // re-assert content protection (window show can flip the activation policy and
  // reset sharingType) and drive the dock to hidden, retrying against the OS
  // ground truth so a late ready-to-show dock re-show is corrected.
  public applyInitialUndetectableState(): void {
    if (process.platform !== 'darwin') return;
    if (!this.isUndetectable) return;
    this.reassertAllContentProtection();
    const focusWindow = this.windowHelper.getMainWindow();
    // Longer retry budget than the toggle path (~2.5s vs ~0.8s): at startup the
    // dock re-show lands at the launcher's ready-to-show, which on a cold launch
    // can arrive later than the toggle path's 6-retry window. Extra isVisible()
    // re-checks are cheap and stop early via the isUndetectable guard.
    this._enforceDockState(true, focusWindow, 0, 18);
  }

  // --- Mouse Passthrough (Adapted from public PR #113 — verify premium interaction) ---
  private overlayMousePassthrough: boolean = false;

  public setOverlayMousePassthrough(state: boolean): void {
    const decision = decideToggle(this.overlayMousePassthrough, state);

    // RC-2 fix (see setUndetectable): always reconcile the renderer with the
    // authoritative state, even on a no-op, so the UI can never stay desynced.
    if (!decision.changed) {
      this._broadcastToAllWindows('overlay-mouse-passthrough-changed', this.overlayMousePassthrough);
      return;
    }

    console.log(`[Overlay] setOverlayMousePassthrough(${state}) called`);

    this.overlayMousePassthrough = state;
    this.windowHelper.syncOverlayInteractionPolicy();

    // Immediately revalidate global shortcuts after the window interaction-policy
    // changes.  The OS can silently drop Carbon/IOKit hotkey registrations when
    // window focusability or visibility changes; revalidating surgically
    // re-registers any that were lost without clobbering the others.
    KeybindManager.getInstance().revalidateShortcuts();

    this._broadcastToAllWindows('overlay-mouse-passthrough-changed', state);
  }

  public toggleOverlayMousePassthrough(): boolean {
    const next = !this.overlayMousePassthrough;
    this.setOverlayMousePassthrough(next);
    return next;
  }

  public getOverlayMousePassthrough(): boolean {
    return this.overlayMousePassthrough;
  }

  public getVerboseLogging(): boolean {
    return this._verboseLogging;
  }

  public setVerboseLogging(enabled: boolean): void {
    this._verboseLogging = enabled;
    setVerboseLoggingFlag(enabled);
    SettingsManager.getInstance().set('verboseLogging', enabled);
    console.log(`[AppState] verboseLogging set to ${enabled}`);
    // Notify all renderer windows so they can start/stop forwarding their console output
    this.broadcast('verbose-logging-changed', enabled);
  }

  public setDisguise(mode: 'terminal' | 'settings' | 'activity' | 'none'): void {
    this.disguiseMode = mode;
    SettingsManager.getInstance().set('disguiseMode', mode);

    // DUAL-DOCK-ICON FIX (runtime half): _applyDisguise() performs the same
    // app.setName() + setProcessDisplayName() LaunchServices re-registration that
    // duplicates the dock tile at startup. At runtime the app is on 'regular'
    // with a tile already showing, so a live disguise change can paint a second
    // tile too. Bracket the rename in accessory→regular (no visible tile during
    // re-registration) exactly like the startup path. macOS-only; skipped in
    // stealth (the dock is already hidden and must stay hidden — never promote).
    const bracketDock =
      process.platform === 'darwin' && !this.isUndetectable;

    // Capture which Iago window currently holds focus BEFORE the bracket.
    // The accessory→regular activation-policy churn deactivates the app and
    // resigns key-window status (AppKit does not auto-restore it on the way
    // back to 'regular'), which would silently hand control to the app behind
    // Iago — the same hazard the stealth dock-hide path guards against via
    // win.focus() (see _enforceDockState). setDisguise runs while the user is
    // foregrounded in Settings, so we restore focus to the same surface after.
    const focusWin = bracketDock
      ? (this.settingsWindowHelper.getSettingsWindow()
          ?? this.windowHelper.getMainWindow())
      : null;
    const iagoWasFocused =
      !!focusWin && !focusWin.isDestroyed() && focusWin.isFocused();

    if (bracketDock) {
      app.setActivationPolicy('accessory');
    }

    // Apply the disguise regardless of undetectable state
    // (disguise affects Activity Monitor name via process.title,
    //  dock icon only updates when NOT in stealth)
    this._applyDisguise(mode);

    if (bracketDock) {
      app.setActivationPolicy('regular');
      // Restore key-window so the live disguise switch doesn't drop Iago
      // behind the previously-active app. win.focus(), not app.focus().
      if (iagoWasFocused && focusWin && !focusWin.isDestroyed()) {
        focusWin.focus();
      }
    }
  }

  public applyInitialDisguise(): void {
    this._applyDisguise(this.disguiseMode);
  }

  private _applyDisguise(mode: 'terminal' | 'settings' | 'activity' | 'none'): void {
    let appName = "Iago";
    let iconPath = "";

    const isWin = process.platform === 'win32';
    const isMac = process.platform === 'darwin';

    switch (mode) {
      case 'terminal':
        appName = isWin ? "Command Prompt " : "Terminal ";
        if (isWin) {
          iconPath = app.isPackaged
            ? path.join(process.resourcesPath, "assets/fakeicon/win/terminal.png")
            : path.join(app.getAppPath(), "assets/fakeicon/win/terminal.png");
        } else {
          iconPath = app.isPackaged
            ? path.join(process.resourcesPath, "assets/fakeicon/mac/terminal.png")
            : path.join(app.getAppPath(), "assets/fakeicon/mac/terminal.png");
        }
        break;
      case 'settings':
        appName = isWin ? "Settings " : "System Settings ";
        if (isWin) {
          iconPath = app.isPackaged
            ? path.join(process.resourcesPath, "assets/fakeicon/win/settings.png")
            : path.join(app.getAppPath(), "assets/fakeicon/win/settings.png");
        } else {
          iconPath = app.isPackaged
            ? path.join(process.resourcesPath, "assets/fakeicon/mac/settings.png")
            : path.join(app.getAppPath(), "assets/fakeicon/mac/settings.png");
        }
        break;
      case 'activity':
        appName = isWin ? "Task Manager " : "Activity Monitor ";
        if (isWin) {
          iconPath = app.isPackaged
            ? path.join(process.resourcesPath, "assets/fakeicon/win/activity.png")
            : path.join(app.getAppPath(), "assets/fakeicon/win/activity.png");
        } else {
          iconPath = app.isPackaged
            ? path.join(process.resourcesPath, "assets/fakeicon/mac/activity.png")
            : path.join(app.getAppPath(), "assets/fakeicon/mac/activity.png");
        }
        break;
      case 'none':
        appName = "Iago";
        if (isMac) {
          iconPath = app.isPackaged
            ? path.join(process.resourcesPath, "iago.icns")
            : path.join(app.getAppPath(), "assets/iago.icns");
        } else if (isWin) {
          iconPath = app.isPackaged
            ? path.join(process.resourcesPath, "assets/icons/win/icon.ico")
            : path.join(app.getAppPath(), "assets/icons/win/icon.ico");
        } else {
          iconPath = app.isPackaged
            ? path.join(process.resourcesPath, "icon.png")
            : path.join(app.getAppPath(), "assets/icon.png");
        }
        break;
    }

    console.log(`[AppState] Applying disguise: ${mode} (${appName}) on ${process.platform}`);

    // 1. Update process title (affects Activity Monitor / Task Manager)
    process.title = appName;

    // 2. Update app name (affects macOS Menu / Dock)
    // Skip when undetectable — app.setName() causes macOS to re-register
    // the app and re-show the dock icon even after dock.hide()
    if (!this.isUndetectable) {
      app.setName(appName);
    }

    if (isMac) {
      process.env.CFBundleName = appName.trim();
    }

    // 3. Update App User Model ID (Windows Taskbar grouping)
    if (isWin) {
      // Use unique AUMID per disguise to avoid grouping with the real app
      app.setAppUserModelId(`com.iago.assistant.${mode}`);
    }

    // 4. Update Icons
    if (fs.existsSync(iconPath)) {
      const image = nativeImage.createFromPath(iconPath);

      if (isMac) {
        // Skip dock icon update when dock is hidden to avoid potential flicker
        if (!this.isUndetectable) {
          app.dock.setIcon(image);
        }
      } else {
        // Windows/Linux: Update all window icons
        this.windowHelper.getLauncherWindow()?.setIcon(image);
        this.windowHelper.getOverlayWindow()?.setIcon(image);
        this.settingsWindowHelper.getSettingsWindow()?.setIcon(image);
      }
    } else {
      console.warn(`[AppState] Disguise icon not found: ${iconPath}`);
    }

    // 5. Update Window Titles
    const launcher = this.windowHelper.getLauncherWindow();
    if (launcher && !launcher.isDestroyed()) {
      launcher.setTitle(appName.trim());
      launcher.webContents.send('disguise-changed', mode);
    }

    const overlay = this.windowHelper.getOverlayWindow();
    if (overlay && !overlay.isDestroyed()) {
      overlay.setTitle(appName.trim());
      overlay.webContents.send('disguise-changed', mode);
    }

    const settingsWin = this.settingsWindowHelper.getSettingsWindow();
    if (settingsWin && !settingsWin.isDestroyed()) {
      settingsWin.setTitle(appName.trim());
      settingsWin.webContents.send('disguise-changed', mode);
    }

    // Cancel any stale forceUpdate timeouts from previous disguise changes
    for (const timer of this._disguiseTimers) {
      clearTimeout(timer);
    }
    this._disguiseTimers = [];

    // Periodically re-assert process.title only — it can drift on some systems.
    // NOTE: We intentionally do NOT call app.setName() here — it was already called
    // synchronously above, and repeated calls on macOS cause the system to briefly
    // show a second dock tile while re-registering the app identity.
    const scheduleUpdate = (ms: number) => {
      const ts = setTimeout(() => {
        process.title = appName;
        this._disguiseTimers = this._disguiseTimers.filter(t => t !== ts);
      }, ms);
      this._disguiseTimers.push(ts);
    };

    scheduleUpdate(200);
    scheduleUpdate(1000);
    scheduleUpdate(5000);
  }

  // Helper: broadcast an IPC event to all windows
  private _broadcastToAllWindows(channel: string, ...args: any[]): void {
    const windows = [
      this.windowHelper.getMainWindow(),
      this.windowHelper.getLauncherWindow(),
      this.windowHelper.getOverlayWindow(),
      this.settingsWindowHelper.getSettingsWindow(),
      this.modelSelectorWindowHelper.getWindow(),
    ];
    const sent = new Set<number>();
    for (const win of windows) {
      if (win && !win.isDestroyed() && !sent.has(win.id)) {
        sent.add(win.id);
        win.webContents.send(channel, ...args);
      }
    }
  }

  public getDisguise(): string {
    return this.disguiseMode;
  }
}

// ─── Fail-loud diagnostics: persistent main-process log sink ───────────────
// Wraps console.log/warn/error so every call is ALSO appended to a rotating
// per-day file under userData/logs. This is the only way to inspect what
// happened in a real (already-closed) meeting — the in-memory console is
// gone the moment the app quits. Must never throw: a logging failure must
// never break the app it's trying to help debug.
let _persistentLogFilePath: string | null = null;

function installPersistentLogSink(): void {
  const logsDir = path.join(app.getPath('userData'), 'logs');
  fs.mkdirSync(logsDir, { recursive: true });

  // Simple retention: drop main-*.log files older than 14 days so the
  // directory doesn't grow unbounded across long-lived installs.
  try {
    const maxAgeMs = 14 * 24 * 60 * 60 * 1000;
    const cutoff = Date.now() - maxAgeMs;
    for (const name of fs.readdirSync(logsDir)) {
      if (!/^main-\d{4}-\d{2}-\d{2}\.log$/.test(name)) continue;
      const full = path.join(logsDir, name);
      try {
        if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
      } catch { /* ignore per-file retention errors */ }
    }
  } catch (err) {
    console.warn('[Main] Log retention cleanup failed (non-fatal):', err);
  }

  const dayStamp = () => new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  let currentDay = dayStamp();
  let logFilePath = path.join(logsDir, `main-${currentDay}.log`);
  _persistentLogFilePath = logFilePath;

  const appendLine = (level: string, args: unknown[]) => {
    try {
      const today = dayStamp();
      if (today !== currentDay) {
        currentDay = today;
        logFilePath = path.join(logsDir, `main-${currentDay}.log`);
        _persistentLogFilePath = logFilePath;
      }
      const line = `${new Date().toISOString()} [${level}] ${util.format(...(args as [unknown, ...unknown[]]))}\n`;
      fs.appendFileSync(logFilePath, line);
    } catch {
      // Never throw from the log sink — logging must not break the app.
    }
  };

  const originalLog = console.log.bind(console);
  const originalWarn = console.warn.bind(console);
  const originalError = console.error.bind(console);

  console.log = (...args: unknown[]) => { originalLog(...args); appendLine('INFO', args); };
  console.warn = (...args: unknown[]) => { originalWarn(...args); appendLine('WARN', args); };
  console.error = (...args: unknown[]) => { originalError(...args); appendLine('ERROR', args); };

  console.log(`[Main] Persistent log sink installed: ${logFilePath}`);
}

// Application initialization

async function initializeApp() {
  // 1. Enforce single instance — prevent duplicate dock icons from leftover processes.
  // In development mode with hot-reload this is still safe because electron is restarted
  // by the build step, not re-launched by concurrently while the old process is alive.
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    console.log('[Main] Another instance is already running. Exiting this instance.');
    // Use app.exit(0) — app.quit() before whenReady can be deferred or no-op'd
    // (it tries to close all windows first, but none exist yet), leaving the
    // duplicate process alive long enough to register a second tray icon on
    // macOS Tahoe + Spotlight launches. exit() terminates immediately and
    // cannot be intercepted by before-quit handlers.
    app.exit(0);
    return;
  }

  // When a duplicate launch is attempted (e.g. user invokes Spotlight again
  // while Iago is running), focus and show the existing window in place so
  // the launch is visibly handled instead of silently absorbed. (It re-centers
  // only if the window is off-screen -- centerAndShowWindow's guard;
  // unconditional recentering would defeat window-bounds persistence.)
  app.on('second-instance', () => {
    try {
      const appState = AppState.getInstance();
      appState.centerAndShowWindow();
    } catch (err) {
      console.error('[Main] second-instance handler failed:', err);
    }
  });

  // 2. Wait for app to be ready
  await app.whenReady()

  // 2z. Fail-loud diagnostics: persistent main-process log sink. Mirrors every
  // console.log/warn/error call to a rotating per-day file under userData/logs
  // so a real meeting's STT/trigger behavior can be inspected after the fact
  // (the in-memory console is lost once the app is closed or crashes). Must
  // never throw — a logging failure must never take down the app.
  try {
    installPersistentLogSink();
  } catch (err) {
    console.warn('[Main] installPersistentLogSink failed (non-fatal):', err);
  }

  // 2a. PRE-EMPTIVE dock hide / activation-policy clamp: must happen before ANY
  // operation that causes macOS to register a dock entry (app.setName, the
  // LaunchServices live-rename in _applyDisguise, BrowserWindow creation, etc.).
  //
  // DUAL-DOCK-ICON FIX: even in NORMAL (non-stealth) mode, applyInitialDisguise()
  // → app.setName() + the native setProcessDisplayName() LaunchServices rename
  // re-register the running app's LS identity. Doing that while the app is on the
  // default 'regular' activation policy makes macOS paint a SECOND dock tile (the
  // old identity's tile lingers while the renamed one registers) — the duplicate
  // "Iago" icon multiple users reported. We therefore drop to 'accessory'
  // (no dock tile) for the whole rename+window-creation window, then promote back
  // to 'regular' exactly once AFTER createWindow() so a single, correctly-named
  // tile appears together with the window. Stealth mode stays hidden via dock.hide()
  // and is never promoted.
  // We read isUndetectable directly from settings here — AppState singleton isn't
  // constructed yet, so we cannot call appState.getUndetectable().
  if (process.platform === 'darwin') {
    // SettingsManager is already statically imported — no require() needed.
    const isUndetectableOnStartup = SettingsManager.getInstance().get('isUndetectable') ?? false;
    if (isUndetectableOnStartup) {
      app.dock.hide();
    } else {
      // Non-stealth: clamp to accessory (dock-tile-less) until the disguised
      // name/icon is painted and the window exists. Do NOT promote to 'regular'
      // here — that happens once after createWindow() below.
      app.setActivationPolicy('accessory');
    }
  }

  // 3. Initialize Managers
  // Phase 6 — bind TelemetryService to the Electron userData path. The
  // singleton was constructed with cwd-relative paths at module-load time
  // (before app.whenReady), so we reconfigure here. Honors the user's
  // telemetry-enabled setting (default: on, local-only JSONL).
  try {
    const { telemetryService } = require('./services/telemetry/TelemetryService');
    const userDataPath = app.getPath('userData');
    const telemetryEnabledSetting = SettingsManager.getInstance().get('telemetryEnabled');

    // Remote sinks are built from env (set at app launch / packaged build). Each
    // is added ONLY when its credential is present, so unset = silently local-only.
    // A stable, NON-PII install id (random, persisted in settings) lets PostHog
    // dedupe sessions without ever shipping a key/email.
    const release = (typeof app.getVersion === 'function' ? app.getVersion() : undefined) || process.env.APP_VERSION || 'unknown';
    const environment = process.env.NODE_ENV === 'development' ? 'development' : 'production';
    let distinctId: string | undefined;
    try {
      const sm = SettingsManager.getInstance() as unknown as { get: (k: string) => unknown; set: (k: string, v: unknown) => void };
      distinctId = sm.get('telemetryInstallId') as string | undefined;
      if (!distinctId) {
        distinctId = `nd_${Array.from({ length: 16 }, () => Math.floor(Math.random() * 16).toString(16)).join('')}`;
        sm.set('telemetryInstallId', distinctId);
      }
    } catch { /* settings unavailable — distinctId stays undefined */ }

    const sinks: Array<Record<string, unknown>> = [{ name: 'local-jsonl', enabled: true }];
    if (process.env.POSTHOG_API_KEY) {
      sinks.push({ name: 'posthog', enabled: true, apiKey: process.env.POSTHOG_API_KEY, endpoint: process.env.POSTHOG_HOST || 'https://app.posthog.com', distinctId });
    }
    if (process.env.SENTRY_DSN) {
      sinks.push({ name: 'sentry', enabled: true, dsn: process.env.SENTRY_DSN, release, environment });
    }
    if (process.env.AXIOM_TOKEN && process.env.AXIOM_DATASET) {
      sinks.push({ name: 'axiom', enabled: true, apiKey: process.env.AXIOM_TOKEN, dataset: process.env.AXIOM_DATASET });
    }

    telemetryService.configure({
      userDataPath,
      enabled: telemetryEnabledSetting !== false, // default true
      localEnabled: true,
      sinks,
    });
    const remote = sinks.filter(s => s.name !== 'local-jsonl').map(s => s.name);
    console.log(`[Telemetry] sinks: local-jsonl${remote.length ? ' + ' + remote.join(' + ') : ' (remote unconfigured)'} release=${release}`);
    telemetryService.track({ name: 'app_start', properties: { platform: process.platform, release } });
  } catch (err) {
    console.warn('[Init] TelemetryService configure threw (non-fatal):', err);
  }

  // Initialize CredentialsManager and load keys explicitly
  // This fixes the issue where keys (especially in production) aren't loaded in time for RAG/LLM
  const { CredentialsManager } = require('./services/CredentialsManager');
  CredentialsManager.getInstance().init();

  // Dev-only fixture playback mode: the fixture userData dir is fresh (see
  // fixtureUserData.ts), so no STT keys are stored. Seed empty STT key slots
  // from conventional env vars (.env is loaded in dev) AND apply the
  // IAGO_FIXTURE_STT provider override BEFORE the STT pre-warm below
  // constructs provider instances — a post-prewarm override leaves the
  // meeting wired to stale instances of the old provider (Bug 1 from the
  // Windows e2e run). No-op unless fixture mode is on.
  if (isFixtureMode()) {
    const { seedFixtureSttCredentialsFromEnv, applyFixtureSttProviderOverride } = require('./FixtureRun');
    seedFixtureSttCredentialsFromEnv();
    applyFixtureSttProviderOverride();
  }

  // 4. Initialize State
  const appState = AppState.getInstance()

  // Explicitly load credentials into helpers
  appState.processingHelper.loadStoredCredentials();

  // Seed the un-deletable General mode once at startup. Idempotent.
  try {
    const { ModesManager } = require('./services/ModesManager');
    ModesManager.getInstance().ensureSeeded();
  } catch (err) {
    console.warn('[Init] ModesManager.ensureSeeded threw (non-fatal):', err);
  }

  // Initialize IPC handlers before window creation
  initializeIpcHandlers(appState)

  // Apply the full disguise payload (names, dock icon, AUMID) early
  appState.applyInitialDisguise();

  // Start the Ollama lifecycle manager
  OllamaManager.getInstance().init().catch(console.error);

  // NOTE: CredentialsManager.init() and loadStoredCredentials() are already called
  // above before this block — do NOT call them again here to avoid double key-load.

  // Anonymous install ping - one-time, non-blocking
  // See electron/services/InstallPingManager.ts for privacy details
  const { sendAnonymousInstallPing } = require('./services/InstallPingManager');
  sendAnonymousInstallPing();

  // Load stored Google Service Account path (for Speech-to-Text)
  // Fall back to GOOGLE_APPLICATION_CREDENTIALS env var (set in terminal but not Spotlight)
  const storedServiceAccountPath = CredentialsManager.getInstance().getGoogleServiceAccountPath()
    || process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (storedServiceAccountPath) {
    console.log("[Init] Loading stored Google Service Account path");
    appState.updateGoogleCredentials(storedServiceAccountPath);
    // Persist env-var path so Spotlight launches also work going forward
    if (!CredentialsManager.getInstance().getGoogleServiceAccountPath()) {
      CredentialsManager.getInstance().setGoogleServiceAccountPath(storedServiceAccountPath);
    }
  }

  console.log("App is ready")

  // DEV-ONLY: thinking-budget sweep. Runs after credentials are loaded (so the
  // LIVE Gemini key is available — the .env key is billing-dead), prints the
  // table + writes userData/thinking-budget-bench-results.json, then quits.
  //   THINKING_BENCH=1 npm run electron:build
  //   THINKING_BENCH=1 THINKING_BENCH_BUDGETS=0,256,512,1024 THINKING_BENCH_REPEATS=2 npm run electron:build
  if (process.env.THINKING_BENCH === '1') {
    (async () => {
      try {
        const llmHelper = appState.processingHelper?.getLLMHelper?.();
        if (!llmHelper) { console.error('[ThinkingBudgetBench] LLMHelper unavailable'); app.quit(); return; }
        const { runThinkingBudgetBench } = require('./services/dev/ThinkingBudgetBench');
        const budgets = (process.env.THINKING_BENCH_BUDGETS || '0,128,512,1024,-1').split(',').map((s: string) => Number(s.trim()));
        const repeats = Number(process.env.THINKING_BENCH_REPEATS || '1');
        const model = process.env.THINKING_BENCH_MODEL || 'gemini-3.1-flash-lite';
        // Give the embedding/provider init a moment to settle.
        await new Promise(r => setTimeout(r, 2000));
        await runThinkingBudgetBench(llmHelper, { budgets, repeats, model, log: (s: string) => console.log(s) });
      } catch (e: any) {
        console.error('[ThinkingBudgetBench] failed:', e?.message || e);
      } finally {
        console.log('[ThinkingBudgetBench] done — quitting.');
        app.quit();
      }
    })();
    return; // skip the rest of startup (no meeting/STT prewarm needed for the bench)
  }

  // DEV-ONLY: thinking MATRIX (budgets × levels) on a focused problem subset.
  //   THINKING_MATRIX=1 THINKING_BENCH_MODEL=gemini-3.5-flash THINKING_BENCH_DATASET=$(pwd)/electron/services/dev/cf10.json npm run electron:build
if (process.env.THINKING_MATRIX === '1') {
    (async () => {
      try {
        const llmHelper = appState.processingHelper?.getLLMHelper?.();
        if (!llmHelper) { console.error('[ThinkingMatrix] LLMHelper unavailable'); app.quit(); return; }
        const { runThinkingMatrix } = require('./services/dev/ThinkingBudgetBench');
        const model = process.env.THINKING_BENCH_MODEL || 'gemini-3.1-flash-lite';
        const delayMs = Number(process.env.THINKING_BENCH_DELAY_MS || '500');
        const configs = process.env.THINKING_MATRIX_CONFIGS || undefined;
        await new Promise(r => setTimeout(r, 2000));
        await runThinkingMatrix(llmHelper, { model, delayMs, configs, log: (s: string) => console.log(s) });
      } catch (e: any) {
        console.error('[ThinkingMatrix] failed:', e?.message || e);
      } finally {
        console.log('[ThinkingMatrix] done — quitting.');
        app.quit();
      }
    })();
    return;
  }

  // PERF: pre-construct STT provider objects so the meeting-start critical
  // path doesn't pay for class init + listener wiring. Runs after all
  // credentials are loaded (so the provider can read its API key) and is
  // non-blocking — failures are logged and retried at meeting start.
  try {
    appState.prewarmSttProviders();
  } catch (err) {
    console.warn('[Init] STT pre-warm threw (non-fatal):', err);
  }

  appState.createWindow()

  // Dev-only "fixture playback mode" autorun (see FixtureRun.ts). No-op unless
  // IAGO_FIXTURE_MIC + IAGO_FIXTURE_SPEAKER + IAGO_FIXTURE_AUTORUN=1 are all
  // set and the app is unpackaged. Fire-and-forget: the driver ends the
  // process itself (app.exit) once the run completes or times out.
  void initFixtureRun(appState).catch((err) => {
    console.error('[Main] Fixture autorun failed:', err);
  });

  // Defer the zero-shot intent classifier warmup until after the launcher has
  // had a chance to paint and settle. The classifier still lazy-loads on first
  // use, so this only moves startup CPU work out of the visible launch path.
  setTimeout(() => {
    try {
      warmupIntentClassifier();
    } catch (err) {
      console.warn('[Init] Intent classifier warmup scheduling failed (non-fatal):', err);
    }
  }, Number(process.env.IAGO_INTENT_WARMUP_DELAY_MS || '2500'));

  // DUAL-DOCK-ICON FIX (promotion half): now that the disguised name/icon are
  // applied and the window exists, promote back to 'regular' so a SINGLE dock
  // tile appears together with the window. Gated on darwin && !undetectable so
  // stealth mode is never promoted (it must stay dock-tile-less). This pairs
  // with the 'accessory' clamp in step 2a above — together they ensure the LS
  // re-registration from app.setName()/setProcessDisplayName() happens while no
  // tile is visible, so macOS never paints a second "Iago" icon.
  if (process.platform === 'darwin' && !appState.getUndetectable()) {
    app.setActivationPolicy('regular');
  }

  // Apply initial stealth state based on isUndetectable setting.
  if (!appState.getUndetectable()) {
    // Normal mode: show tray (dock is already showing — no need to call dock.show() again)
    appState.showTray();
  } else {
    // Persisted undetectable: the pre-emptive app.dock.hide() above is NOT
    // sufficient — createWindow() + the launcher's first show re-registers the
    // app and re-shows the dock. Converge through the same self-verifying
    // enforcement the runtime toggle uses, so the app comes up actually
    // undetectable without the user having to toggle off/on. The enforcement
    // loop re-checks app.dock.isVisible() across several retries, which also
    // catches the dock re-show that lands at the launcher's ready-to-show.
    appState.applyInitialUndetectableState();
  }
  // Register global shortcuts using KeybindManager
  KeybindManager.getInstance().registerGlobalShortcuts()

  // System sleep/wake handling. macOS invalidates CoreAudio AggregateDevice
  // handles on sleep — without this the Process Tap silently stops delivering
  // buffers on resume and the user sits in front of a frozen transcript with
  // no idea why. Fire restartCapturesAfterResume on resume; it's a no-op if
  // no meeting is active. The 'lock-screen' event isn't useful here (the OS
  // doesn't tear down audio on lock) so we don't subscribe to it.
  try {
    const { powerMonitor } = require('electron') as typeof import('electron');
    powerMonitor.on('resume', () => {
      console.log('[Main] powerMonitor: system resumed from sleep.');
      appState.restartCapturesAfterResume().catch((err) =>
        console.error('[Main] restartCapturesAfterResume threw:', err)
      );
      try {
        const { MeetingDetector } = require('./services/MeetingDetector');
        MeetingDetector.maybeGetInstance()?.handleResume();
      } catch (err) {
        console.warn('[Main] meeting-detection resume hook failed:', err);
      }
    });
    powerMonitor.on('suspend', () => {
      console.log('[Main] powerMonitor: system suspending. Captures will be recreated on resume if a meeting is active.');
      try {
        const { MeetingDetector } = require('./services/MeetingDetector');
        MeetingDetector.maybeGetInstance()?.handleSuspend();
      } catch (err) {
        console.warn('[Main] meeting-detection suspend hook failed:', err);
      }
    });
  } catch (err) {
    console.warn('[Main] powerMonitor unavailable — sleep/wake recovery disabled:', err);
  }

  // Close the detached popup panels (settings + model selector) when the
  // user switches to another application. Per-window blur is unreliable
  // under NSPanel-nonactivating (the panel may never become key), so this
  // is the app-level fallback the ModelSelectorWindowHelper close-path
  // design documents. win/linux: 'browser-window-blur' with no
  // newly-focused window means focus left the app. macOS: nonactivating
  // panels may produce no blur at all, so 'did-resign-active' catches the
  // app deactivation directly.
  //
  // KNOWN LIMITS (load-bearing review, 2026-07-25):
  // - Native dialogs (dialog.showOpenDialog) leave getFocusedWindow()
  //   null while the user is still in the app, so a dialog opened while
  //   a popup is visible closes it. Acceptable today: all 3 dialog
  //   sites are launcher-only UI, and the only launcher+popup
  //   coexistence is a popup re-shown over the launcher by the
  //   screenshot-restore flow (restoreWindowsAfterScreenshot) — closing
  //   that orphaned popup matches the outside-click design. If you add
  //   a dialog reachable from a popup itself, add an open-dialog guard
  //   here.
  // - macOS stealth (_setPreventsActivation + becomesKeyOnlyIfNeeded):
  //   the app may never become active, so 'did-resign-active' may never
  //   fire, and the model selector (shown with activate:false, no text
  //   inputs) may never blur — this handler is expected to be a NO-OP
  //   for the model selector on macOS. Real fix if it matters:
  //   NSWorkspace.didActivateApplication observer.
  const closePopupsOnAppLeave = () => {
    try {
      // Deliberate log: QA observability for the focus-heuristic checks.
      console.log('[Main] app-switch detected — closing popup panels');
      const st = AppState.getInstance();
      st.settingsWindowHelper.closeIfOpen();
      const msWin = st.modelSelectorWindowHelper.getWindow();
      if (msWin && !msWin.isDestroyed() && msWin.isVisible()) {
        st.modelSelectorWindowHelper.hideWindow();
      }
    } catch (err) {
      console.error('[Main] closePopupsOnAppLeave failed:', err);
    }
  };
  app.on('browser-window-blur', () => {
    // Defer one tick: during intra-app focus transfers getFocusedWindow()
    // is transiently null; after the tick it points at the newly-focused
    // window (or stays null when the user really left the app). NOTE:
    // this ordering is empirically reliable but not a documented Electron
    // guarantee — it is the FIRST thing the Windows manual QA checklist
    // exercises.
    setTimeout(() => {
      if (BrowserWindow.getFocusedWindow() === null) closePopupsOnAppLeave();
    }, 0);
  });
  if (process.platform === 'darwin') {
    // 'did-resign-active' is a typed app event in Electron 33.4.11
    // (electron.d.ts:457) — no cast needed.
    app.on('did-resign-active', () => closePopupsOnAppLeave());
  }

  // Pre-create detached overlay companion windows in background for faster first open
  appState.settingsWindowHelper.preloadWindow()
  appState.modelSelectorWindowHelper.preloadWindow()

  // Restore Phone Mirror service if it was enabled in a previous session.
  // Failure here is non-fatal — the user can re-enable from Settings.
  if (SettingsManager.getInstance().get('phoneMirrorEnabled')) {
    PhoneMirrorService.getInstance()
      .start({ exposeOnLan: !!SettingsManager.getInstance().get('phoneMirrorExposeOnLan'), persist: false })
      .catch((err) => console.error('[Init] PhoneMirror auto-start failed:', err));
  }

  // One-time macOS screen recording permission prompt.
  //
  // We must fire this AFTER createWindow() so that:
  //   1. The Iago launcher window is visible and focused when the TCC dialog
  //      appears — macOS anchors the dialog to the frontmost app window on Ventura+.
  //      Without a visible window the dialog can appear behind other apps (Sequoia).
  //   2. In stealth/undetectable mode the dock icon is hidden, but the window is
  //      still visible — the dialog still has a surface to attach to.
  //
  // The 800ms delay lets the launcher's ready-to-show animation complete so the
  // window is fully composited before the system sheet appears above it.
  //
  // TCC caches the decision permanently after the first response — this block
  // runs exactly ONCE on the first launch of each unique packaged binary.
  // On every subsequent launch the status is 'granted' or 'denied', and we skip.
  if (process.platform === 'darwin') {
    setTimeout(async () => {
      try {
        const screenStatus = systemPreferences.getMediaAccessStatus('screen');
        console.log(`[Init] Screen recording permission status at startup: ${screenStatus}`);

        if (isDevTccBypassEnabled()) {
          // B5: Legacy dev bypass — see isDevTccBypassEnabled() docstring.
          // Without the env var, dev users get the same startup TCC flow as
          // production so production bugs are reproducible locally.
          console.log('[Init] Dev TCC bypass enabled — skipping startup screen-recording check');
          return;
        }

        if (screenStatus === 'not-determined') {
          // First launch: trigger the one-time TCC dialog by making a minimal
          // desktopCapturer call. macOS will show the permission sheet anchored
          // to our window. The user's response is stored permanently in the TCC
          // database — we do NOT check status immediately after because the dialog
          // is still open; the status will be read correctly next time `startMeeting`
          // is called (which is the correct gate for system audio access).
          console.log('[Init] Screen recording not-determined — showing one-time TCC dialog...');
          try {
            await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } });
          } catch (e) {
            // On some Electron builds getSources throws when permission is pending —
            // that's fine; the TCC dialog has still been triggered.
            console.log('[Init] getSources threw (expected during TCC pending state):', (e as Error).message);
          }
          // NOTE: Do NOT read afterStatus here — TCC response is async (dialog still open).
          // startMeeting() reads the status when the user actually tries to use audio.

        } else if (screenStatus === 'denied') {
          const screenCapability = await resolveMacScreenCaptureCapability('startup permission check');
          if (screenCapability.effectiveDenied) {
            // Returning user who previously denied — show the banner immediately at startup
            // so they know system audio won't work before they even start a meeting.
            console.warn('[Init] Screen recording was previously denied — notifying UI banner.');
            appState.sendSystemAudioPermissionDenied(screenCapability.message ?? formatPermissionMessage('screen-recording-denied'));
          }
        } else {
          // 'granted' or 'restricted' — nothing to do for screen recording.
          console.log(`[Init] Screen recording permission already resolved: ${screenStatus}`);
        }

        // UX1: also check Microphone permission at startup. The existing
        // screen-recording check above gave returning users with a denied
        // grant immediate feedback; do the same for the mic so users know
        // before they start a meeting that audio capture is blocked.
        // Symmetric to the screen-recording branch above.
        try {
          const micStatus = systemPreferences.getMediaAccessStatus('microphone');
          console.log(`[Init] Microphone permission status at startup: ${micStatus}`);
          if (micStatus === 'denied') {
            console.warn('[Init] Microphone was previously denied — notifying UI banner.');
            appState.sendAudioCaptureFailed({
              channel: 'mic',
              message: formatPermissionMessage('mic-denied'),
              attempt: 0,
              maxAttempts: 0,
              terminal: true,
              stuck: false,
            });
          } else if (micStatus === 'restricted') {
            console.warn('[Init] Microphone is restricted by device policy at startup.');
            appState.sendAudioCaptureFailed({
              channel: 'mic',
              message: 'Microphone is restricted by device policy. Contact your administrator to enable microphone access for Iago.',
              attempt: 0,
              maxAttempts: 0,
              terminal: true,
              stuck: false,
            });
          }
          // 'granted' or 'not-determined' — no banner. 'not-determined' is
          // resolved at first meeting start via ensureMacMicrophoneAccess.
        } catch (micErr) {
          console.warn('[Init] Startup microphone permission check failed:', micErr);
        }
      } catch (e) {
        console.warn('[Init] Startup screen recording permission check failed:', e);
      }
    }, 800);
  }

  // Initialize CalendarManager
  try {
    const { CalendarManager } = require('./services/CalendarManager');
    const calMgr = CalendarManager.getInstance();
    calMgr.init();

    calMgr.on('start-meeting-requested', (event: any) => {
      console.log('[Main] Start meeting requested from calendar notification', event);
      appState.centerAndShowWindow();
      appState.startMeeting({
        title: event.title,
        calendarEventId: event.id,
        source: 'calendar'
      });
    });

    calMgr.on('open-requested', () => {
      appState.centerAndShowWindow();
    });

    console.log('[Main] CalendarManager initialized');
  } catch (e) {
    console.error('[Main] Failed to initialize CalendarManager:', e);
  }

  // Initialize MeetingDetector (docs/designs/meeting-detection-ui.md).
  // main.ts does wiring only — all detection logic lives in services/meeting-detection/.
  try {
    const { MeetingDetector } = require('./services/MeetingDetector');
    const { SettingsManager } = require('./services/SettingsManager');
    const detector = MeetingDetector.getInstance();

    detector.on('start-meeting-requested', (info: any) => {
      // startMeeting has NO re-entrancy guard (main.ts:5897) — the strict no-op rule for
      // detection during an active recording is enforced here AND in the detector core.
      if (appState.getIsMeetingActive()) {
        // Roll the core's optimistic session back exactly like the .catch below — otherwise
        // the next poll's awaitingConfirm sync confirms the user's manual/calendar recording
        // as detector-owned, and grace may later endMeeting() it (§2f violation).
        // queueMicrotask: this listener fires synchronously from inside the detector's own
        // action loop — never dispatch back into it re-entrantly.
        console.warn('[Main] meeting-detection start ignored — a recording is already active.');
        queueMicrotask(() => detector.handleStartFailed('recording-already-active'));
        return;
      }
      console.log('[Main] Start meeting requested by meeting detection:', info?.detectedApp);
      // NOT fire-and-forget (A10/V6): startMeeting can reject (e.g. code
      // 'mic-permission-denied', main.ts:5835-5848) — feed the failure back so the core
      // rolls its optimistic session back instead of leaving ghost state + an unhandled
      // rejection.
      appState.startMeeting({ source: 'auto-detected', detectedApp: info?.detectedApp })
        .catch((err: any) => {
          console.error('[Main] meeting-detection startMeeting failed:', err);
          detector.handleStartFailed(err?.code ?? err?.message);
        });
    });

    detector.on('end-meeting-requested', () => {
      appState.endMeeting().catch((err: any) =>
        console.error('[Main] meeting-detection endMeeting failed:', err));
    });

    detector.on('open-requested', () => {
      appState.centerAndShowWindow();
    });

    detector.on('show-prompt-window', () => {
      appState.meetingPromptWindowHelper.showPrompt();
    });
    detector.on('close-prompt-window', () => {
      appState.meetingPromptWindowHelper.closePrompt();
    });

    detector.init({
      isRecordingActive: () => appState.getIsMeetingActive(),
      broadcast: (channel: string, ...args: any[]) => appState.broadcast(channel, ...args),
      updateTrayMenu: () => appState.updateTrayMenu(),
      getSettings: () => SettingsManager.getInstance().getMeetingDetectionSettings(),
      persistSetting: (key: string, value: any) => SettingsManager.getInstance().set(key as any, value),
    });

    console.log('[Main] MeetingDetector initialized');
  } catch (e) {
    console.error('[Main] Failed to initialize MeetingDetector:', e);
  }

  // Recover unprocessed meetings (persistence check)
  appState.getIntelligenceManager().recoverUnprocessedMeetings().catch(err => {
    console.error('[Main] Failed to recover unprocessed meetings:', err);
  });

  // Note: We do NOT force dock show here anymore, respecting stealth mode.

  app.on("activate", () => {
    console.log("App activated")
    if (process.platform === 'darwin') {
      // Do NOT call dock.show() while a meeting is running — the dock icon
      // appearing mid-meeting is a critical stealth failure.
      if (!appState.getUndetectable() && !appState.getIsMeetingActive()) {
        app.dock.show();
      }
    }

    // If no window exists, create it
    if (appState.getMainWindow() === null) {
      appState.createWindow()
    } else {
      // If the window exists but is hidden, clicking the dock icon should restore it
      if (!appState.isVisible()) {
        appState.toggleMainWindow();
      }
    }
  })

  // Quit when all windows are closed, except on macOS
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit()
    }
  })

  // Scrub API keys from memory on quit to minimize exposure window
  app.on("before-quit", (event) => {
    console.log("App is quitting, cleaning up resources...");
    appState.setQuitting(true);
    // Flush pending window-bounds before teardown (sync; app.exit() paths
    // bypass before-quit -- debounced saves cover those).
    WindowBoundsStore.getInstance().flush();

    // Stop an app-managed Hindsight server SYNCHRONOUSLY (kills the detached process group
    // → no orphaned Python/Postgres). No-op unless we spawned one. Must be sync: the app
    // can exit before any async kill completes.
    try {
      const { HindsightManager } = require('./services/HindsightManager');
      HindsightManager.getInstance().stopSync();
    } catch { /* optional */ }

    // Stop the default-output watcher so the setInterval doesn't keep calling
    // into the native module while V8 is tearing down. Without this, quitting
    // mid-meeting extends shutdown by 1–2s on slow CoreAudio teardown because
    // the next tick fires after Electron has begun releasing native handles.
    try {
      appState.stopDefaultOutputWatcherForShutdown?.();
    } catch (e) {
      console.error('[main] Failed to stop DefaultOutputWatcher during shutdown:', e);
    }

    // Mic mirror: same rationale as above, for the DefaultInputWatcher interval.
    try {
      appState.stopDefaultInputWatcherForShutdown?.();
    } catch (e) {
      console.error('[main] Failed to stop DefaultInputWatcher during shutdown:', e);
    }

    // Fix iteration 1 (Issue 2): close any discovery probes still open (a
    // side stuck ARMED/CONFIRMING/HANDOFF at quit) before V8 tears down --
    // same rationale as the watcher stops above: stray native probe handles
    // must not keep calling into the native module mid-teardown.
    try {
      appState.stopAllDiscoveryProbesForShutdown?.();
    } catch (e) {
      console.error('[main] Failed to stop discovery probes during shutdown:', e);
    }

    // ROUND 2 FIX (#9): synchronously stop the CGEventTap worker thread
    // BEFORE V8 starts tearing down. The tap callback holds an
    // Arc<ThreadsafeFunction> that calls into napi from a non-V8 thread;
    // if V8 is mid-teardown when the callback runs, napi's release path
    // crashes. stop() joins the worker, guaranteeing no in-flight callbacks
    // remain by the time we return.
    //
    // ORDERING NOTE: this MUST happen before any subsequent napi-touching
    // cleanup (cropper.dispose, ollama.stop, phoneMirror.dispose). Those
    // can spawn their own native threads or release napi resources, which
    // would race with our worker if it's still alive.
    if (process.platform === 'darwin') {
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { StealthKeyboardManager } = require('./services/StealthKeyboardManager');
        StealthKeyboardManager.getInstance().stop();
      } catch (e) {
        console.error('[main] Failed to stop StealthKeyboardManager during shutdown:', e);
      }
    }

    // Dispose CropperWindowHelper to clean up IPC listeners and prevent memory leaks
    // This is critical to prevent resource leaks and ensure proper cleanup
    if (appState?.cropperWindowHelper) {
      appState.cropperWindowHelper.dispose();
    }

    // Cancel any pending RAG auto-reindex timer (could fire ~15s — or the long
    // drain-poll — after quit) and terminate the VectorStore worker thread.
    try {
      const rag = appState.getRAGManager();
      rag?.cancelPendingReindex();
      void rag?.dispose();
    } catch (e) {
      console.error('[main] Failed to dispose RAGManager during shutdown:', e);
    }

    // Kill Ollama if we started it
    OllamaManager.getInstance().stop();

    // Tear down the Phone Mirror service so the OS port is freed cleanly.
    PhoneMirrorService.getInstance().dispose().catch((err) =>
      console.error('[Main] PhoneMirror dispose failed:', err)
    );

    try {
      const { CredentialsManager } = require('./services/CredentialsManager');
      CredentialsManager.getInstance().scrubMemory();
      appState.processingHelper.getLLMHelper().scrubKeys();
      console.log('[Main] Credentials scrubbed from memory on quit');
    } catch (e) {
      console.error('[Main] Failed to scrub credentials on quit:', e);
    }

    // Clean up screenshot queues to prevent residual PNG files on disk
    try {
      const { ScreenshotHelper } = require('./ScreenshotHelper');
      // Clear screenshot queues - this deletes all queued screenshot files
      const screenshotHelper = new ScreenshotHelper();
      screenshotHelper.clearQueues();
      console.log('[Main] Screenshot queues cleared on quit');
    } catch (e) {
      console.error('[Main] Failed to clear screenshot queues on quit:', e);
    }
  })



  // app.dock?.hide() // REMOVED: User wants Dock icon visible
  app.commandLine.appendSwitch("disable-background-timer-throttling")
}

// Start the application
initializeApp().catch(console.error)
