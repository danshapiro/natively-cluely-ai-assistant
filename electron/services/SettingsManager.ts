import { app } from 'electron';
import fs from 'fs';
import path from 'path';
import { resolveMeetingDetectionSettings } from './meeting-detection/settingsResolver';
import type { MeetingDetectionResolvedSettings } from './meeting-detection/types';

export interface AppSettings {
    // Only boot-critical or non-encrypted settings should live here.
    // In the future, other non-secret data like 'language' or 'theme'
    // can be moved here from CredentialsManager to allow early boot access.
    isUndetectable?: boolean;
    disguiseMode?: 'terminal' | 'settings' | 'activity' | 'none';
    verboseLogging?: boolean;
    actionButtonMode?: 'recap' | 'brainstorm';
    groqFastTextMode?: boolean;
    codexCliEnabled?: boolean;
    codexCliPath?: string;
    codexCliModel?: string;
    codexCliFastModel?: string;
    codexCliTimeoutMs?: number;
    codexCliSandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access';
    codexCliServiceTier?: 'default' | 'fast' | 'flex';
    codexCliModelReasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
    // Hindsight long-term memory server (optional, user-provisioned sidecar — Cloud OR
    // local). baseUrl empty by default → feature off. Env (HINDSIGHT_BASE_URL) overrides
    // these for dev. apiKey only for Hindsight Cloud. autoStart/serverCommand reserved for
    // the deferred auto-spawn follow-up (auto-start-when-installed, like Ollama).
    hindsightBaseUrl?: string;
    hindsightApiKey?: string;
    hindsightAutoStart?: boolean;
    hindsightServerCommand?: string;
    hindsightLlmProvider?: string;
    // OneCLI credential gateway (local MITM proxy that injects real provider
    // keys). 'auto' = route via gateway when detected + provider covered;
    // 'on' = same, but detection failure surfaces a visible warning;
    // 'off' = never use the gateway. Dashboard URL is overridable for
    // non-default installs (env ONECLI_URL wins over this setting).
    // The agent token is NEVER stored — memory only, re-fetched each run.
    onecliMode?: 'auto' | 'on' | 'off';
    onecliDashboardUrl?: string;
    knowledgeMode?: boolean;
    phoneMirrorEnabled?: boolean;
    phoneMirrorExposeOnLan?: boolean;
    // ── Smart Browser Context v2 ───────────────────────────────────────────
    // Manual browser capture is always available (no flag). These control the
    // AUTOMATIC behaviour. Defaults (read at the use sites): coding auto-detect
    // and auto-attach default ON (high-confidence coding only); the AI metadata
    // classifier is OFF (opt-in); job-desc/dev-docs auto-detect OFF. Sensitive
    // categories (email/chat/banking/auth) are ALWAYS blocked — there is no
    // setting to disable that floor.
    browserAutoDetectCoding?: boolean;        // default true
    browserAutoAttachCoding?: boolean;        // default true
    browserAskBeforeUnknown?: boolean;        // default true
    browserAiClassifierEnabled?: boolean;     // default false (opt-in)
    browserAutoDetectJobDescriptions?: boolean; // default false
    browserAutoDetectDeveloperDocs?: boolean; // default false
    // EXPERIMENTAL: when true, the auto-capture path attaches the FULL page
    // content (readable text) for ANY non-sensitive page — not just coding — and
    // lets the answer model pick what it needs. Default false. Sensitive pages
    // (email/chat/banking/auth) are STILL hard-blocked; this only relaxes the
    // coding-only / high-confidence-only gate, never the sensitive floor.
    browserExperimentalFullPageCapture?: boolean; // default false (experimental)
    localWhisperModel?: string;
    // Per-channel model overrides for local Whisper. When
    // localWhisperPerChannelEnabled is true, the two LocalWhisperSTT instances
    // pick their own model (mic / system) instead of sharing localWhisperModel.
    // Use case: tiny model for the user's own voice (predictable, fast) + a
    // larger one for system audio (varied accents / jargon).
    localWhisperPerChannelEnabled?: boolean;
    localWhisperModelMic?: string;
    localWhisperModelSystem?: string;
    // Phase 6 — TelemetryService toggle. Defaults to true (local-only JSONL).
    // When false, no telemetry is written to disk and no sinks fire.
    telemetryEnabled?: boolean;
    // Phase 9 — privacy/retention controls. Foundation only. Encryption is
    // documented in docs/engineering/LOCAL_DB_ENCRYPTION_DESIGN.md.
    // 'forever' (default), '7d', '30d', or 'never' (do not store transcripts).
    meetingRetention?: 'forever' | '7d' | '30d' | 'never';
    providerDataScopes?: {
        transcript?: boolean;
        screenshots?: boolean;
        documents?: boolean;
        prior_assistant_responses?: boolean;
        embeddings?: boolean;
        post_call_summary?: boolean;
        // Verified code execution: when false, the model's code is NOT sent to
        // the cloud (Piston) runner for languages we can't run locally. Default
        // allowed; only the cloud path consults this (local py/js never sends).
        code_execution?: boolean;
    };
    // Kill-switch for verified code execution (running model code against test
    // cases in a sandbox after the answer). Default ON; set false to disable at
    // runtime without a redeploy. Also overridable by env IAGO_CODE_VERIFY=off.
    codeVerificationEnabled?: boolean;
    // Screen-understanding routing — VISION-ONLY architecture (legacy OCR removed from runtime).
    //   vision_first   — Default. Send screenshot to the first available vision-capable provider; cascade through fallback chain on failure.
    //   vision_only    — Stricter: require vision-capable provider. No text-only provider fallback. No OCR fallback.
    //   private_vision — Local vision only (Ollama image-capable / Codex local / approved local custom). Never call cloud vision. Hard error if no local vision provider available.
    screenUnderstandingMode?: 'vision_first' | 'vision_only' | 'private_vision';
    // When true (default) and the active mode is a technical / coding interview, prefer
    // direct vision LLM over structured-extract-then-answer for lowest latency.
    technicalInterviewVisionFirst?: boolean;
    // Onboarding and gate flags for persistent settings backup
    seenStartup?: boolean;
    seenProfileOnboarding?: boolean;
    seenModesOnboarding?: boolean;
    permsShown?: boolean;
    // Live SessionMemory rollout controls (release 2026-06-07c). Env vars take
    // precedence; these let the rollout be driven from settings without a redeploy.
    enableLiveSessionMemory?: boolean;
    liveSessionMemoryKillSwitch?: boolean;
    liveSessionMemoryRolloutPercent?: number;

    // ── Configurable trigger system ──────────────────────────────────────
    // Per-mode trigger configuration for auto-suggestions.
    triggerConfigs?: Record<string, TriggerConfig>;

    // Debug meeting-audio recording (docs/designs/meeting-audio-recording.md).
    // Hand-edited flag, no settings UI: when true, each meeting's per-channel
    // STT audio is recorded to <os.tmpdir()>/iago-recordings/ for local evals.
    debugRecordMeetings?: boolean;

    // ────── Meeting detection (docs/designs/meeting-detection-ui.md §6.3 + §3.7 Advanced) ──────
    // Master switch for microphone-based meeting detection. Default: true.
    // Tray "Pause detection" flips this without touching mode or durations.
    meetingDetectionEnabled?: boolean;
    // Behaviour on detection: 'off' | 'ask' (prompt) | 'auto' (countdown then record). Default: 'ask'.
    meetingDetectionMode?: 'off' | 'ask' | 'auto';
    // Countdown length in seconds for auto mode. Default: 10.
    meetingDetectionCountdownSec?: 5 | 10 | 15 | 30;
    // Prompt surface: native toast (v1) or frameless floating window (v2). Default: 'window'
    // (toast display unproven under the dynamic AUMID — plan decision #4).
    meetingDetectionPromptSurface?: 'toast' | 'window';
    // App ids permanently suppressed via "Ignore this app always". Default: [].
    // Capped at 50; remove oldest on overflow.
    meetingDetectionIgnoredApps?: string[];
    // Advanced — ENDING_GRACE length in seconds after the app releases the mic. Default: 25. Clamp 5–120.
    meetingDetectionEndGraceSec?: number;
    // Advanced — minimum session age in seconds before auto-end may engage (mic blips must not
    // end a young meeting). Default: 120. Clamp 0–600.
    meetingDetectionMinSessionSec?: number;
    // Advanced — per-app cooldown after any dismissal, in minutes. Default: 10. Clamp 1–120.
    meetingDetectionCooldownMin?: number;
    // Advanced — detection dwell (debounce) in seconds before a prompt fires. Default: 4 (Chromium's
    // transient enumerate-and-close mic acquisitions last <2 s; churn quarantine + deny list guard the
    // rest — a longer dwell only delays the prompt vs. competitors that fire near-instantly). Clamp 3–60.
    // Measured from the OS-recorded acquisition time (ConsentStore LastUsedTimeStart), not from when
    // Iago first observes it — the elapsed hold is credited against the dwell (cold-start/baseline
    // detections excepted: stale Start timestamps get no credit).
    meetingDetectionDwellSec?: number;
}

export interface TriggerCriterion {
    id: string;
    type: 'silence' | 'punctuation' | 'interval' | 'wordCount' | 'confidence' | 'questionSignal';
    threshold: number;
    enabled: boolean;
}

export interface TriggerConfig {
    enabled: boolean;
    criteria: TriggerCriterion[];
    fastModelGate: {
        enabled: boolean;
        model: string;
        gatePrompt: string;
        transcriptWindow: number;
    };
    bigModel: {
        transcriptWindow: number;
        cooldown: number;
    };
    debounceMs: number;
    /**
     * Which transcript channel(s) can fire proactive suggestions. Defaults to
     * ['interviewer'] (system/other-side audio only) to preserve legacy
     * behavior. Mirrors ModeTriggerConfig.triggerSpeakers in
     * services/modes/ModeSettings.ts (the per-mode, normalized source of truth).
     */
    triggerSpeakers: Array<'interviewer' | 'user'>;
}

export const DEFAULT_TRIGGER_CONFIG: TriggerConfig = {
    enabled: true,
    criteria: [
        { id: 'c1', type: 'punctuation', threshold: 1, enabled: true },
        { id: 'c2', type: 'silence', threshold: 5, enabled: true },
        { id: 'c3', type: 'questionSignal', threshold: 0, enabled: true },
    ],
    fastModelGate: {
        enabled: true,
        model: 'groq/llama-3.1-8b-instant',
        gatePrompt: 'You are evaluating whether the user would benefit from an AI suggestion based on the recent conversation transcript. Consider the active mode and context. Respond with ONLY a JSON object: {"shouldRespond": true/false}',
        transcriptWindow: 60,
    },
    bigModel: {
        transcriptWindow: 180,
        cooldown: 5000,
    },
    debounceMs: 500,
    triggerSpeakers: ['interviewer'],
};

export const VALID_SCREEN_UNDERSTANDING_MODES = ['vision_first', 'vision_only', 'private_vision'] as const;
export type ScreenUnderstandingMode = typeof VALID_SCREEN_UNDERSTANDING_MODES[number];

// LEGACY values kept ONLY for migration of existing settings.json files written by older builds.
// New code MUST NOT branch on these — they are normalized to a VALID_SCREEN_UNDERSTANDING_MODES value on load.
const LEGACY_SCREEN_MODE_MIGRATION: Record<string, ScreenUnderstandingMode> = {
    auto: 'vision_first',
    balanced: 'vision_first',
    best: 'vision_first',
    fast: 'vision_first',
    ocr_only: 'vision_first',
    private: 'private_vision',
};

export class SettingsManager {
    private static instance: SettingsManager;
    private settings: AppSettings = {};
    private settingsPath: string;

    private constructor() {
        if (!app.isReady()) {
            throw new Error('[SettingsManager] Cannot initialize before app.whenReady()');
        }
        this.settingsPath = path.join(app.getPath('userData'), 'settings.json');
        this.loadSettings();
    }

    public static getInstance(): SettingsManager {
        if (!SettingsManager.instance) {
            SettingsManager.instance = new SettingsManager();
        }
        return SettingsManager.instance;
    }

    public get<K extends keyof AppSettings>(key: K): AppSettings[K] {
        return this.settings[key];
    }

    public set<K extends keyof AppSettings>(key: K, value: AppSettings[K]): void {
        this.settings[key] = value;
        this.saveSettings();
    }

    // Resolved screen-understanding mode with default and runtime validation.
    // Use this instead of get('screenUnderstandingMode') from callers so the default applies consistently.
    public getScreenUnderstandingMode(): ScreenUnderstandingMode {
        const stored = this.settings.screenUnderstandingMode;
        if (stored && (VALID_SCREEN_UNDERSTANDING_MODES as readonly string[]).includes(stored)) {
            return stored;
        }
        return 'vision_first';
    }

    public setScreenUnderstandingMode(mode: ScreenUnderstandingMode): void {
        if (!(VALID_SCREEN_UNDERSTANDING_MODES as readonly string[]).includes(mode)) {
            throw new Error(`[SettingsManager] Invalid screenUnderstandingMode: ${mode}`);
        }
        this.settings.screenUnderstandingMode = mode;
        this.saveSettings();
    }

    public getTechnicalInterviewVisionFirst(): boolean {
        return this.settings.technicalInterviewVisionFirst !== false;
    }

    // ── Smart Browser Context v2 — resolved settings (single default source) ──
    // Manual capture is always on (not represented here). These resolve the
    // documented defaults so callers never repeat them. Sensitive blocking is a
    // hard floor in the policy engine and is intentionally NOT a setting.
    public getBrowserContextSettings(): {
        autoDetectCoding: boolean;
        autoAttachCoding: boolean;
        askBeforeUnknown: boolean;
        aiClassifierEnabled: boolean;
        autoDetectJobDescriptions: boolean;
        autoDetectDeveloperDocs: boolean;
        experimentalFullPageCapture: boolean;
    } {
        const s = this.settings;
        return {
            autoDetectCoding: s.browserAutoDetectCoding !== false, // default true
            autoAttachCoding: s.browserAutoAttachCoding !== false, // default true
            askBeforeUnknown: s.browserAskBeforeUnknown !== false, // default true
            aiClassifierEnabled: s.browserAiClassifierEnabled === true, // default false (opt-in)
            autoDetectJobDescriptions: s.browserAutoDetectJobDescriptions === true, // default false
            autoDetectDeveloperDocs: s.browserAutoDetectDeveloperDocs === true, // default false
            experimentalFullPageCapture: s.browserExperimentalFullPageCapture === true, // default false (experimental)
        };
    }

    // ────── Meeting detection — resolved settings (single default source) ──────
    public getMeetingDetectionSettings(): MeetingDetectionResolvedSettings {
        return resolveMeetingDetectionSettings(this.settings);
    }

    private loadSettings(): void {
        try {
            if (fs.existsSync(this.settingsPath)) {
                const data = fs.readFileSync(this.settingsPath, 'utf8');
                try {
                    const parsed = JSON.parse(data);
                    // Minimal validation to ensure it's an object before assigning
                    if (typeof parsed === 'object' && parsed !== null) {
                        this.settings = parsed;
                        this.migrateLegacySettings();
                        console.log('[SettingsManager] Settings loaded successfully', { keys: Object.keys(this.settings).length });
                    } else {
                        throw new Error('Settings JSON is not a valid object');
                    }
                } catch (parseError) {
                    console.error('[SettingsManager] Failed to parse settings.json. Continuing with empty settings. Error:', parseError);
                    this.settings = {};
                }
                console.log('[SettingsManager] Settings loaded');
            }
        } catch (e) {
            console.error('[SettingsManager] Failed to read settings file:', e);
            this.settings = {};
        }
    }

    // Normalize legacy screen-understanding mode values written by older builds.
    // Runs once on load; rewrites settings.json if any migration was applied.
    private migrateLegacySettings(): void {
        const raw = this.settings.screenUnderstandingMode as unknown as string | undefined;
        if (!raw) return;
        if ((VALID_SCREEN_UNDERSTANDING_MODES as readonly string[]).includes(raw)) return;
        const migrated = LEGACY_SCREEN_MODE_MIGRATION[raw];
        if (migrated) {
            console.warn(`[SettingsManager] Migrating legacy screenUnderstandingMode "${raw}" → "${migrated}" (OCR runtime path removed)`);
            this.settings.screenUnderstandingMode = migrated;
            this.saveSettings();
        } else {
            console.warn(`[SettingsManager] Unknown legacy screenUnderstandingMode "${raw}" — defaulting to vision_first`);
            this.settings.screenUnderstandingMode = 'vision_first';
            this.saveSettings();
        }
    }

    private saveSettings(): void {
        try {
            const tmpPath = this.settingsPath + '.tmp';
            fs.writeFileSync(tmpPath, JSON.stringify(this.settings, null, 2));
            fs.renameSync(tmpPath, this.settingsPath);
        } catch (e) {
            console.error('[SettingsManager] Failed to save settings:', e);
        }
    }
}
