/**
 * OpenAIStreamingSTT - WebSocket-first, REST-fallback Speech-to-Text for OpenAI
 *
 * Priority chain (automatic, with audio buffering during transitions):
 *   1. WebSocket Realtime API → gpt-realtime-whisper     (client commit engine, noise reduction)
 *   2. WebSocket Realtime API → gpt-4o-transcribe        (server VAD, noise reduction)
 *   3. WebSocket Realtime API → gpt-4o-mini-transcribe   (server VAD, noise reduction)
 *   4. REST API              → whisper-1                 (client VAD flush)
 *
 * Implements the same EventEmitter interface as all other STT providers:
 *   Events:  'transcript' ({ text, isFinal, confidence }), 'error' (Error)
 *   Methods: start(), stop(), write(chunk), setSampleRate(), setAudioChannelCount(),
 *            setRecognitionLanguage(), setCredentials(), notifySpeechEnded()
 */

import { EventEmitter } from 'events';
import WebSocket from 'ws';
import axios from 'axios';
import FormData from 'form-data';
import { RECOGNITION_LANGUAGES } from '../config/languages';
import { streamingStttWsOptions } from './dnsHelpers';
import { OpenAITranscriptTurnCoalescer } from './openaiTranscriptTurnCoalescer';

// ─── Constants ────────────────────────────────────────────────────────────────

const DEFAULT_OPENAI_BASE = 'https://api.openai.com';
const REALTIME_WS_URL = 'wss://api.openai.com/v1/realtime?intent=transcription';
const REST_ENDPOINT   = 'https://api.openai.com/v1/audio/transcriptions';

/** Bounded wait for the OneCLI coverage pass before the FIRST connect (boot-race suspenders). */
export const STT_GATEWAY_COVERAGE_WAIT_MS = 3_000;

/** Derive REST transcription endpoint from a user-supplied base URL.
 *  Strips a trailing slash so we don't end up with `//v1/...`. Accepts both
 *  `https://my-host.tld` and `https://my-host.tld/v1` (the latter occurs in the wild). */
function deriveRestEndpoint(baseUrl: string): string {
    const trimmed = baseUrl.replace(/\/+$/, '');
    return /\/v\d+$/.test(trimmed)
        ? `${trimmed}/audio/transcriptions`
        : `${trimmed}/v1/audio/transcriptions`;
}

/** Per-model WebSocket session configuration.
 *  turnDetection:true  → server_vad drives turn boundaries (existing behavior).
 *  turnDetection:false → the model REJECTS turn_detection (live-verified 2026-07-24:
 *                        "Turn detection is not supported for this transcription model");
 *                        the client commit engine drives finalization instead. */
interface WsModelConfig {
    id: string;
    turnDetection: boolean;
    /** Transcription delay hint for no-VAD models (docs enum: minimal|low|medium|high|xhigh).
     *  Best-effort: the live spike (2026-07-24) sent 'low' but session.updated did NOT echo
     *  it back — unverified whether the server applies it. */
    delay?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
}

/** WebSocket model priority order */
const WS_MODELS: readonly WsModelConfig[] = [
    // OpenAI's recommended streaming transcription model (GA). Rejects
    // turn_detection — the client commit engine drives finalization.
    { id: 'gpt-realtime-whisper', turnDetection: false, delay: 'low' },
    { id: 'gpt-4o-transcribe', turnDetection: true },
    { id: 'gpt-4o-mini-transcribe', turnDetection: true },
];

/** Max consecutive WebSocket failures before advancing to next model / REST */
const MAX_WS_FAILURES_PER_MODEL = 3;

/** Minimum appended real audio before a commit is legal — the server hard-errors
 *  below this (input_audio_buffer_commit_empty: "buffer too small. Expected at
 *  least 100ms of audio"; live-verified 2026-07-24). */
const MIN_COMMIT_MS = 100;

/** Force a commit once this much uncommitted audio has been appended — bounds the
 *  per-item size (16k-token context / 2k-token output ceiling) and transcript-row
 *  latency when local VAD never fires (e.g. music / constant noise). */
const FORCE_COMMIT_MS = 30_000;

/** Proactive reconnect margin under the 60-minute realtime session cap. The cap is
 *  documented for conversation sessions and UNCONFIRMED for transcription sessions —
 *  treated as real; restarting at 50min costs one cheap reconnect per hour. */
const SESSION_RESTART_MS = 50 * 60_000;

/** Exponential backoff reconnect delays */
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS  = 30_000;

/** Keep-alive ping interval (ms) — prevents idle disconnects */
const KEEPALIVE_INTERVAL_MS = 20_000;

/** Rolling audio ring-buffer: sized for worst-case raw INPUT audio (48kHz stereo 16-bit × 30s).
 *  The ring buffer stores PRE-RESAMPLED chunks from write(), not the 24kHz WS output. */
const MAX_RING_BUFFER_BYTES = 48_000 * 2 * 2 * 30; // 5 760 000 bytes (48kHz stereo × 16-bit × 30s)

/** REST safety-net flush interval when in REST fallback mode */
const REST_SAFETY_NET_MS = 10_000;

/** Minimum buffered bytes before attempting a REST upload */
const REST_MIN_UPLOAD_BYTES = 4_000;

/** WebSocket Audio Batching: Number of 24kHz samples to accumulate before sending to prevent rate limits (~250ms) */
const SEND_THRESHOLD_SAMPLES = 6000;

/** Silence RMS threshold — skip REST uploads for silent buffers */
const SILENCE_RMS_THRESHOLD = 50;

/** PCM parameters */
const WS_SAMPLE_RATE      = 24_000; // OpenAI Realtime API requires 24 kHz for pcm16
const REST_SAMPLE_RATE    = 16_000; // whisper-1 REST accepts 16 kHz
const BITS_PER_SAMPLE     = 16;
const NUM_CHANNELS        = 1;

// ─── State ────────────────────────────────────────────────────────────────────

type Mode = 'ws' | 'rest';

// ─── Class ────────────────────────────────────────────────────────────────────

export class OpenAIStreamingSTT extends EventEmitter {
    // Public config
    private apiKey: string;
    private languageKey = 'en';

    // Audio config (set from pipeline)
    private inputSampleRate = 16_000;
    private numChannels     = NUM_CHANNELS;

    // Lifecycle
    private isActive     = false;
    private isConnecting = false;
    private shouldReconnect = false;

    // WebSocket state
    private ws: WebSocket | null = null;
    private wsModelIndex = 0;           // index into WS_MODELS
    private wsFailures   = 0;           // consecutive failures for current WS model
    private reconnectAttempts = 0;
    private reconnectTimer: NodeJS.Timeout | null = null;
    private keepAliveTimer: NodeJS.Timeout | null = null;
    private sessionRestartTimer: NodeJS.Timeout | null = null;
    /** True while a restart's close→reconnect drain is pending — repeated
     *  triggers (e.g. the server repeating session_expired once a minute)
     *  must not stack restarts. */
    private sessionRestartInFlight = false;
    private connectionTimeoutTimer: NodeJS.Timeout | null = null;
    private sessionSetupTimer: NodeJS.Timeout | null = null;
    private isSessionReady = false;     // set on inbound session.created
    /** True once the server ACKed our session.update (session.updated). Errors that
     *  arrive BEFORE this and match config-rejection wording advance the ladder. */
    private sessionConfigApplied = false;

    // Audio batching state
    private pcmAccumulator: Int16Array[] = [];
    private pcmAccumulatorLen = 0;

    // ── Client commit-engine accounting ────────────────────────────────────
    // Milliseconds of REAL audio appended to the server input buffer since the
    // last commit (client-side, from 24kHz samples actually sent). Keepalive
    // zero-byte frames are deliberately EXCLUDED — they must never trigger or
    // count toward a commit.
    private msAppendedSinceCommit = 0;

    /** Has the coalescer been opened (onSpeechStarted) since the last commit? (no-VAD models) */
    private speechOpenSinceCommit = false;
    /** Server-PRE-ASSIGNED item_id observed on deltas for the CURRENT (not yet
     *  committed) buffer — deltas arrive BEFORE the committed ack that names
     *  their item (guide-verified 2026-07-27). Bound to the commit at ack time. */
    private activeDeltaItemId: string | null = null;
    /** One entry per commit SENT, awaiting its input_audio_buffer.committed ack,
     *  FIFO (acks arrive in commit order). itemId = the pre-assigned id seen on
     *  deltas (null when none carried one); text = the final emitted at commit
     *  time (null = none emitted). A commit the server REJECTS emits an error
     *  instead of an ack — the error handler NACK-pops the entry (see the
     *  commit-NACK guard in the 'error' case). */
    private pendingCommitFinals: Array<{ itemId: string | null; text: string | null }> = [];
    /** item_id → final text emitted at commit time (null = none emitted).
     *  `.completed` events may arrive OUT OF ORDER across commits — always keyed
     *  by item_id, never by arrival order (documented API caveat). */
    private committedItemFinals = new Map<string, string | null>();

    // Mode
    private mode: Mode = 'ws';

    // Rolling pre-buffer: holds audio while connecting / transitioning
    // Used to avoid losing speech at the start of a WS session or during fallback
    private ringBuffer: Buffer[] = [];
    private ringBufferBytes = 0;
    private ringEvictedThisSession = false;
    private ringEvictedBytes = 0;

    // Rate-limit warning de-dup: per-session set of rate-limit names we've
    // already surfaced an upstream warning for. Server emits rate_limits.updated
    // on every turn; we only warn once per crossing per session.
    private rateLimitWarned: Set<string> = new Set();

    // REST fallback state
    private restChunks: Buffer[]   = [];
    private restTotalBytes         = 0;
    private restSafetyTimer: NodeJS.Timeout | null = null;
    private restIsUploading        = false;
    private restFlushPending       = false;

    // Custom OpenAI-compatible endpoint (e.g. self-hosted Speaches). When set, the
    // WebSocket Realtime path is skipped — third-party servers don't implement it.
    private restEndpoint: string = REST_ENDPOINT;
    private isCustomEndpoint = false;

    /** OneCLI gateway WS transport (agent tunnels the upgrade; ca trusts the MITM cert). Null = direct. */
    private gatewayTransport: { agent: unknown; ca: string } | null = null;

    /** Resolves when OneCLI gateway coverage is settled (or after its own bounded timeout).
     *  Injected by main.ts createSTTProvider ONLY when the coverage answer was still
     *  unresolved at construction time. Null = no gating (gateway off/absent/settled,
     *  or custom endpoint). */
    private gatewayCoverageWait: ((timeoutMs: number) => Promise<boolean>) | null = null;
    /** The first-connect coverage gate has been passed (or was never needed). At most once per instance. */
    private firstConnectGateDone = false;
    /** A deferral is currently awaiting coverage; suppresses duplicate connect triggers (write() lazy path). */
    private connectDeferralInFlight = false;

    // Coalesce word-level GA completed events into one final turn per utterance.
    private turnCoalescer = new OpenAITranscriptTurnCoalescer();

    /** Ladder entry for the current/most-recent WS connection (set in _connectWs).
     *  Tests set this directly to exercise per-model behavior. */
    private activeModelCfg: WsModelConfig = WS_MODELS[0];

    // Suppress duplicate final emits (finalize flush + speech_stopped, etc.).
    private lastFinalEmitText = '';
    private lastFinalEmitAt = 0;
    private static readonly FINAL_DEDUPE_MS = 2500;

    // ─── Constructor ──────────────────────────────────────────────────────────

    constructor(apiKey: string, baseUrl?: string, gatewayTransport?: { agent: unknown; ca: string } | null,
                gatewayCoverageWait?: ((timeoutMs: number) => Promise<boolean>) | null) {
        super();
        this.apiKey = apiKey;
        this.gatewayTransport = gatewayTransport || null;
        this.gatewayCoverageWait = gatewayCoverageWait || null;
        const effectiveBase = (baseUrl || '').trim();
        if (effectiveBase && effectiveBase !== DEFAULT_OPENAI_BASE) {
            this.restEndpoint = deriveRestEndpoint(effectiveBase);
            this.isCustomEndpoint = true;
            console.log(`[OpenAIStreaming] Initialized — custom endpoint (REST only): ${this.restEndpoint}`);
        } else {
            console.log('[OpenAIStreaming] Initialized — WebSocket priority (gpt-realtime-whisper → gpt-4o-transcribe → gpt-4o-mini-transcribe → whisper-1 REST)');
        }
    }

    // ─── Public Configuration (STTProvider interface) ─────────────────────────

    public setApiKey(apiKey: string): void {
        const changed = this.apiKey !== apiKey;
        this.apiKey = apiKey;
        console.log('[OpenAIStreaming] API key updated');
        // The WebSocket's Authorization header is sent in the handshake and cannot
        // be updated on an established connection. If we're already streaming, the
        // live socket would continue to authenticate with the previous key until
        // its next reconnect — which is the wrong behavior for a security-relevant
        // setter (e.g. rotation of a leaked key). Mirror setRecognitionLanguage's
        // close+reopen so a rotated key takes effect immediately.
        if (changed && this.isActive && this.mode === 'ws') {
            console.log('[OpenAIStreaming] Reconnecting WS to apply new API key');
            this._closeWs(true);
            // Through the GATE, not _connectWs directly: during the bounded
            // first-connect deferral this coalesces into the pending deferred
            // connect (which reads this.apiKey at handshake time) instead of
            // opening an ungated socket that the deferral's proceed() would then
            // duplicate (_connectWs never closes a live predecessor). Outside a
            // deferral the gate is a synchronous pass-through.
            this._connectWsGated();
        }
    }

    /**
     * Late-bind (or drop) the OneCLI gateway transport on a live instance.
     *
     * WHY: gateway coverage (detect -> introspection/probe -> live realtime-WS
     * probe) resolves seconds AFTER boot, while prewarmSttProviders()
     * constructs this object at app launch -- so the construction-time gateway
     * decision in main.ts createSTTProvider can be permanently stale
     * (2026-07-27 Windows fixture QA: 23x 'Incorrect API key' sent direct
     * while the gateway was available). main.ts pushes the fresh decision
     * here from its OneCLIGatewayService.onStatusChange subscriber
     * (applySttGatewayRouting -- the same hook that rebuilds the LLM clients).
     *
     * Unlike setApiKey, this does NOT close+reopen a live socket: an
     * established session may finish on its previous route; every fresh
     * connect (lazy write-connect, backoff reconnect, model advance,
     * proactive session restart) and every REST upload reads
     * this.gatewayTransport / this.apiKey at attempt time, so the next
     * attempt picks up the current best route. No mid-flight socket surgery.
     *
     * The key travels with the transport because they are one decision:
     * gateway => ONECLI_PLACEHOLDER_KEY (the gateway injects the real
     * credential in transit), direct => stored key.
     */
    public setGatewayTransport(transport: { agent: unknown; ca: string } | null, apiKey: string): void {
        if (this.isCustomEndpoint) {
            // Custom OpenAI-compatible endpoints are never gateway-routed
            // (REST-only against that endpoint) -- same rule as construction.
            return;
        }
        const changed = this.gatewayTransport !== transport || this.apiKey !== apiKey;
        this.gatewayTransport = transport;
        this.apiKey = apiKey;
        if (changed) {
            console.log(`[OpenAIStreaming] Gateway route updated: ${transport ? 'gateway' : 'direct'} (applies on next connect)`);
        }
    }

    public setSampleRate(rate: number): void {
        if (this.inputSampleRate === rate) return;
        this.inputSampleRate = rate;
        console.log(`[OpenAIStreaming] Input sample rate set to ${rate}Hz`);
    }

    public setAudioChannelCount(count: number): void {
        if (this.numChannels === count) return;
        this.numChannels = count;
        console.log(`[OpenAIStreaming] Channel count set to ${count}`);
    }

    public setRecognitionLanguage(key: string): void {
        const prev = this.languageKey;
        this.languageKey = key;
        if (key !== prev && this.isActive && this.mode === 'ws') {
            console.log(`[OpenAIStreaming] Language changed to ${key} — restarting WS session`);
            this._closeWs(true);
            // Through the GATE — same reasoning as setApiKey above: a language
            // change mid-deferral must coalesce into the single deferred connect,
            // not open an ungated stale-key socket plus a later duplicate.
            this._connectWsGated();
        }
    }

    /** No-op — no credential files needed */
    public setCredentials(_path: string): void {}

    // ─── Lifecycle ────────────────────────────────────────────────────────────

    public start(): void {
        if (this.isActive) return;
        console.log('[OpenAIStreaming] Starting...');
        this.isActive       = true;
        this.shouldReconnect = true;
        this.wsModelIndex   = 0;
        this.wsFailures     = 0;
        this.reconnectAttempts = 0;
        this.ringEvictedThisSession = false;
        this.ringEvictedBytes = 0;
        this.rateLimitWarned.clear();
        // Defensive: if a prior stop() raced an in-flight REST upload, these
        // flags might be stale. Clean slate guarantees the first REST flush
        // after restart isn't surprise-deferred by an orphaned axios promise.
        this.restIsUploading  = false;
        this.restFlushPending = false;
        this.turnCoalescer.reset();
        this.msAppendedSinceCommit = 0;
        this.speechOpenSinceCommit = false;
        this.activeDeltaItemId = null;
        this.pendingCommitFinals = [];
        this.committedItemFinals.clear();

        // Custom endpoints (e.g. Speaches) don't implement OpenAI's Realtime WebSocket
        // protocol. Go straight to REST mode for them.
        if (this.isCustomEndpoint) {
            this.mode = 'rest';
            this._switchToRest();
            return;
        }

        this.mode = 'ws';
        this._connectWsGated();
    }

    public stop(): void {
        if (!this.isActive) return;
        console.log('[OpenAIStreaming] Stopping...');
        this._flushTurnCoalescer();
        this.isActive        = false;
        this.shouldReconnect = false;

        // Flush any remaining buffered audio to the WS before closing so we
        // don't silently drop up to ~250ms of speech at the end of a session.
        // Then commit the input buffer (guarded — the server hard-errors on
        // commits below 100ms of buffered audio) so the server transcribes the
        // trailing audio even if its VAD hasn't tripped on the silence yet.
        if (this.mode === 'ws' && this.ws?.readyState === WebSocket.OPEN &&
            this.isSessionReady) {
            this._flushPcmAccumulator();
            this._commitIfEligible('stop');
        }

        this._clearTimers();
        this._closeWs(false);
        this._stopRestTimer();

        this.restChunks     = [];
        this.restTotalBytes = 0;
        // Reset REST flush state too — without this, a `restFlushPending=true`
        // left over from an in-flight upload at stop time would cause the
        // finally re-entry in _restFlushAndUpload() to schedule another
        // upload that the new isActive guard at entry now correctly rejects,
        // but it's cleaner to flip the latch here so future readers don't
        // wonder why the entry guard exists at all.
        this.restFlushPending = false;
        // Note: restIsUploading is NOT reset to false synchronously — there
        // may be an in-flight axios POST whose finally needs to observe the
        // true value to take its early-return branch. The axios timeout caps
        // the wait at 30s in the worst case.
        this.ringBuffer     = [];
        this.ringBufferBytes = 0;
        this.pcmAccumulator = [];
        this.pcmAccumulatorLen = 0;
    }

    public write(chunk: Buffer): void {
        if (!this.isActive) return;

        if (this.mode === 'ws') {
            // Always push to ring-buffer while not yet connected (pre-buffer)
            if (!this.isSessionReady) {
                this._ringBufferPush(chunk);
                // Trigger lazy connect if not already in progress. Suppressed
                // while a session restart's drain is pending — the restart owns
                // the close→reconnect, and connecting here would open a second
                // socket alongside the still-draining one.
                if (!this.isConnecting && this.shouldReconnect && !this.reconnectTimer &&
                    !this.sessionRestartInFlight) {
                    this._connectWsGated();
                }
                return;
            }
            this._sendWsAudioChunk(chunk);
        } else {
            // REST mode — accumulate for batch upload
            this.restChunks.push(chunk);
            this.restTotalBytes += chunk.length;
        }
    }

    /**
     * Called by the native Rust SilenceSuppressor on each speech→silence
     * transition (trailing audio has already been flushed to write() first).
     * - WS + no-VAD model: PRIMARY commit trigger (guarded, >=100ms).
     * - WS + server-VAD model: no-op — the server owns turn boundaries.
     * - REST fallback: triggers immediate flush (unchanged).
     */
    public notifySpeechEnded(): void {
        if (!this.isActive) return;
        if (this.mode === 'rest') {
            console.log('[OpenAIStreaming][REST] Speech ended — flushing buffer');
            this._restFlushAndUpload();
            return;
        }
        if (this._isManualCommitModel()) {
            // Push any sub-threshold batched samples first so the commit covers
            // the full utterance tail.
            this._flushPcmAccumulator();
            this._commitIfEligible('speech_ended');
        }
        // Server-VAD models: nothing to do.
    }

    public finalize(): void {
        if (!this.isActive) return;
        if (this.mode === 'rest') {
            console.log('[OpenAIStreaming][REST] Finalize — flushing buffer');
            this._restFlushAndUpload();
            return;
        }
        if (this.ws?.readyState !== WebSocket.OPEN || !this.isSessionReady) return;

        this._flushPcmAccumulator();
        this._commitIfEligible('finalize');
        // Do not flush the coalescer here on server-VAD models — commit triggers
        // server VAD/transcription and speech_stopped will emit one coalesced
        // final; flushing here would duplicate the same text downstream.
        // (No-VAD models get their turn-close synthesized inside the commit
        // path from Task 4 on.)
    }

    // ─── WebSocket Path ───────────────────────────────────────────────────────

    /**
     * BOOT-RACE SUSPENDERS (applySttGatewayRouting's push is the belt): the OneCLI
     * coverage pass (live realtime-WS probe included) resolves seconds after boot, so an
     * instance constructed direct at prewarm time would open its FIRST meeting connect
     * with the (possibly stale) stored key while the gateway answer is still in flight
     * (2026-07-27 Windows fixture QA: 4x 'Incorrect API key' before the push landed).
     * Defer the FIRST connect a bounded time until coverage settles; the ring buffer
     * holds pre-session audio, so no speech is lost. All later connects (backoff
     * reconnects, session restarts, later start() calls) go straight through.
     */
    private _connectWsGated(): void {
        if (
            this.firstConnectGateDone ||
            !this.gatewayCoverageWait ||
            this.isCustomEndpoint ||
            this.gatewayTransport
        ) {
            this.firstConnectGateDone = true;
            this._connectWs();
            return;
        }
        if (this.connectDeferralInFlight) return;
        this.connectDeferralInFlight = true;
        const deferralArmedAt = Date.now();
        console.log(`[OpenAIStreaming] Deferring first connect up to ${STT_GATEWAY_COVERAGE_WAIT_MS}ms for OneCLI gateway coverage...`);
        const proceed = (settled: boolean) => {
            this.connectDeferralInFlight = false;
            this.firstConnectGateDone = true;
            if (!this.isActive || !this.shouldReconnect) return; // stopped during the deferral
            // settled=false covers both "waited the full bound and it never resolved"
            // and "resolved/rejected false immediately" (no wait actually elapsed) —
            // report the real elapsed ms rather than implying a wait always happened.
            const status = settled ? 'settled' : `still unresolved after ${Date.now() - deferralArmedAt}ms deferral`;
            console.log(`[OpenAIStreaming] Gateway coverage ${status} — connecting (${this.gatewayTransport ? 'gateway' : 'direct'})`);
            this._connectWs();
        };
        this.gatewayCoverageWait(STT_GATEWAY_COVERAGE_WAIT_MS).then(proceed, () => proceed(false));
    }

    private _connectWs(): void {
        if (this.isConnecting || !this.shouldReconnect) return;
        this.isConnecting  = true;
        this.isSessionReady = false;
        this.sessionConfigApplied = false;

        // Defensive: ensure no stale timers from a previous connect attempt
        // remain armed against the next socket. _closeWs() should have cleared
        // these, but if _connectWs is ever called without a prior close (e.g.
        // future refactor), we don't want an orphaned 10s timer to kill the
        // new socket out of nowhere.
        this._clearConnectAndSessionTimers();

        const modelCfg: WsModelConfig = WS_MODELS[this.wsModelIndex] ?? WS_MODELS[0];
        this.activeModelCfg = modelCfg;
        console.log(`[OpenAIStreaming] Connecting WebSocket (model=${modelCfg.id}, attempt=${this.reconnectAttempts + 1})...`);

        // streamingStttWsOptions: IPv4-only DNS + 15s handshake cap (dnsHelpers.ts).
        this.ws = new WebSocket(REALTIME_WS_URL, streamingStttWsOptions({
            headers: { Authorization: `Bearer ${this.apiKey}` },
            ...(this.gatewayTransport ? { agent: this.gatewayTransport.agent, ca: this.gatewayTransport.ca } : {}),
        }) as WebSocket.ClientOptions);

        // 10-second connection timeout to prevent hanging on dropped networks
        this.connectionTimeoutTimer = setTimeout(() => {
            console.warn(`[OpenAIStreaming] WebSocket connection timed out after 10s (attempt=${this.reconnectAttempts + 1})`);
            if (this.ws) {
                this.ws.removeAllListeners();
                this.ws.close();
                this.ws = null;
                this.isConnecting = false;
                this._handleWsClose(1006, Buffer.from('Connection Timeout'));
            }
        }, 10_000);

        this.ws.on('open', () => {
            if (this.connectionTimeoutTimer) {
                clearTimeout(this.connectionTimeoutTimer);
                this.connectionTimeoutTimer = null;
            }
            console.log(`[OpenAIStreaming] WebSocket open — sending session config (model=${modelCfg.id})`);
            this.isConnecting      = false;
            this.reconnectAttempts = 0;

            // Start 5-second timeout waiting for session.created from server
            this.sessionSetupTimer = setTimeout(() => {
                console.warn(`[OpenAIStreaming] Server accepted connection but failed to create session within 5s. Forcing disconnect...`);
                // Force a disconnect to trigger the fallback logic. Mirror the
                // connectionTimeoutTimer callback by explicitly clearing
                // isConnecting — _handleWsClose will also clear it, but the
                // symmetry guards against a refactor that breaks one path.
                if (this.ws) {
                    this.ws.removeAllListeners();
                    this.ws.close();
                    this.ws = null;
                    this.isConnecting = false;
                    this._handleWsClose(1008, Buffer.from('Session Setup Timeout'));
                }
            }, 5_000);

            this.ws!.send(JSON.stringify(this._buildSessionUpdatePayload(modelCfg)));
        });

        this.ws.on('message', (raw: WebSocket.Data) => {
            try {
                // WebSocket.Data is `Buffer | ArrayBuffer | Buffer[]`. On fragmented
                // frames `ws` delivers an array of Buffers — calling `.toString()`
                // on the array would yield "buf1,buf2" (Array.prototype.toString),
                // failing JSON.parse silently. Normalize first.
                const text = Array.isArray(raw)
                    ? Buffer.concat(raw).toString('utf8')
                    : Buffer.isBuffer(raw)
                        ? raw.toString('utf8')
                        : raw instanceof ArrayBuffer
                            ? Buffer.from(raw).toString('utf8')
                            : String(raw);
                const msg = JSON.parse(text);
                this._handleWsMessage(msg);
            } catch (err) {
                console.error('[OpenAIStreaming] WS parse error:', err);
            }
        });

        this.ws.on('error', (err: Error) => {
            console.error(`[OpenAIStreaming] WS error: ${err.message}`);
            // The 'close' event will follow, so we handle reconnect there.
        });

        this.ws.on('close', (code: number, reason: Buffer) => {
            this._handleWsClose(code, reason);
        });
    }

    /**
     * Build the GA session.update payload for a ladder entry.
     * - turnDetection:true  → server_vad block (threshold 0.5 / prefix 300ms / silence 1000ms).
     * - turnDetection:false → turn_detection OMITTED entirely (the model rejects it —
     *   live-verified 2026-07-24) plus the best-effort `delay` hint. Never send `prompt`:
     *   gpt-realtime-whisper does not support prompt steering.
     */
    private _buildSessionUpdatePayload(modelCfg: WsModelConfig): Record<string, unknown> {
        // 'auto' key → empty string so the model auto-detects the language
        const lang = (this.languageKey && this.languageKey !== 'auto')
            ? (RECOGNITION_LANGUAGES[this.languageKey]?.iso639 ?? '')
            : '';
        const transcription: { model: string; language?: string; delay?: string } = { model: modelCfg.id };
        if (lang) transcription.language = lang;
        const input: Record<string, unknown> = {
            format: {
                type: 'audio/pcm',
                rate: WS_SAMPLE_RATE,
            },
            transcription,
            noise_reduction: { type: 'near_field' },
        };
        if (modelCfg.turnDetection) {
            input.turn_detection = {
                type:                'server_vad',
                threshold:           0.5,
                prefix_padding_ms:   300,
                // 1000ms reduces micro-turns that fragment one sentence into
                // many word-sized completed events (overlay queue rows).
                silence_duration_ms: 1000,
            };
        } else if (modelCfg.delay) {
            // Best-effort latency hint — not echoed back by session.updated (2026-07-24 spike).
            transcription.delay = modelCfg.delay;
        }
        return {
            type: 'session.update',
            session: {
                type: 'transcription',
                audio: { input },
            },
        };
    }

    private _handleWsClose(code: number, reason: Buffer): void {
        this.isConnecting   = false;
        this.isSessionReady = false;
        // Tear down per-connect timers + keepalive. We deliberately leave
        // `reconnectTimer` alone here — the close path may want to (re-)arm it
        // a few lines down via _scheduleWsReconnect when shouldReconnect=true.
        this._clearKeepAlive();
        this._clearSessionRestart();
        this._clearConnectAndSessionTimers();
        console.log(`[OpenAIStreaming] WS closed (code=${code}, reason=${reason.toString() || 'none'})`);

        if (!this.shouldReconnect) return;

        // Count this as a failure
        this.wsFailures++;

        if (this.wsFailures >= MAX_WS_FAILURES_PER_MODEL) {
            // Advance to next WebSocket model
            this.wsModelIndex++;
            this.wsFailures = 0;

            if (this.wsModelIndex >= WS_MODELS.length) {
                // All WS models exhausted — fall back to REST. Surface this to
                // upstream so main.ts's _consecutiveErrors counter advances on
                // sustained WS-layer outages (DNS/TLS/RST) that otherwise churn
                // silently — without this emit, the user would see no banner and
                // no transcripts, just dead air.
                const msg = 'All WebSocket transcription models failed — falling back to whisper-1 REST';
                console.warn(`[OpenAIStreaming] ${msg}`);
                this.emit('error', new Error(msg));
                this._switchToRest();
            } else {
                const nextModel = WS_MODELS[this.wsModelIndex].id;
                console.warn(`[OpenAIStreaming] Switching to next WebSocket model: ${nextModel}`);
                this.reconnectAttempts = 0;
                this._scheduleWsReconnect();
            }
        } else {
            // Same model, retry with backoff (e.g. transient network error)
            this._scheduleWsReconnect();
        }
    }

    /**
     * Skip the remaining retries for the current model and move to the next
     * ladder rung (or REST when exhausted). Used when the server rejects our
     * session config — retrying an impossible config wastes ~7s per rung.
     */
    private _advanceModelLadder(reason: string): void {
        // removeAllListeners() inside _closeWs ⇒ no 'close' event ⇒ no
        // double-count in _handleWsClose.
        this._closeWs(false);
        this.wsModelIndex++;
        this.wsFailures = 0;
        this.reconnectAttempts = 0;
        if (this.wsModelIndex >= WS_MODELS.length) {
            const msg = `All WebSocket transcription models failed — falling back to whisper-1 REST (${reason})`;
            console.warn(`[OpenAIStreaming] ${msg}`);
            this.emit('error', new Error(msg));
            this._switchToRest();
        } else {
            console.warn(`[OpenAIStreaming] Advancing to next WebSocket model: ${WS_MODELS[this.wsModelIndex].id} (${reason})`);
            this._scheduleWsReconnect();
        }
    }

    private _handleWsMessage(msg: Record<string, any>): void {
        // Late-arrival guard. The ws library can deliver a buffered server frame
        // (e.g. session.created) after we have called stop() but
        // before removeAllListeners() drained. Without this guard, the late
        // frame would set isSessionReady=true and call _startKeepAlive(), leaking
        // a 20s setInterval against a class the caller thinks is shut down.
        if (!this.isActive) return;
        switch (msg.type) {
            case 'session.created':
            case 'transcription_session.created':
                if (this.sessionSetupTimer) {
                    clearTimeout(this.sessionSetupTimer);
                    this.sessionSetupTimer = null;
                }
                console.log('[OpenAIStreaming] Session created — flushing ring buffer');
                this.isSessionReady = true;
                this.wsFailures     = 0; // Reset failures on successful session
                this._startKeepAlive();
                this._flushRingBuffer();
                this._armSessionRestart();
                break;

            case 'conversation.item.input_audio_transcription.delta': {
                if (this._isManualCommitModel()) {
                    const itemId = typeof msg.item_id === 'string' ? msg.item_id : '';
                    // Deltas carry a server-PRE-ASSIGNED item_id and arrive BEFORE the
                    // committed ack that names it — accept deltas for unknown item_ids
                    // (the ack binds them later, see the committed handler). A LATE
                    // delta for an item we already committed must NOT pollute the next
                    // turn's accumulation: its authoritative .completed reconciles
                    // that item's text instead.
                    if (itemId && (this.committedItemFinals.has(itemId) ||
                        this.pendingCommitFinals.some(p => p.itemId === itemId))) {
                        break; // late delta for an already-committed item — drop
                    }
                    if (itemId) this.activeDeltaItemId = itemId;
                }
                const partial = this.turnCoalescer.onDelta(msg.delta ?? '');
                if (partial) {
                    this._emitTranscript(partial, false);
                }
                break;
            }

            case 'conversation.item.input_audio_transcription.completed': {
                const itemId = typeof msg.item_id === 'string' ? msg.item_id : '';
                if (this._isManualCommitModel() && itemId && this.committedItemFinals.has(itemId)) {
                    // Authoritative transcript for an item WE committed. Keyed by
                    // item_id (completed events may arrive out of order).
                    const emittedAtCommit = this.committedItemFinals.get(itemId);
                    this.committedItemFinals.delete(itemId);
                    const transcript = String(msg.transcript ?? '').trim();
                    // Cheap instrumentation — the direct measurement of delta
                    // completeness at commit time that nobody has (docs refuse to
                    // quantify delta lag); the post-merge Windows run collects it.
                    console.log(`[OpenAIStreaming][WS] completed(${itemId}): commitFinalLen=${emittedAtCommit?.length ?? 0} completedLen=${transcript.length}`);
                    if (!emittedAtCommit && transcript) {
                        // Deltas raced the commit — the authoritative transcript IS the final.
                        this._emitTranscript(transcript, true);
                    } else if (emittedAtCommit && transcript && transcript !== emittedAtCommit) {
                        // Docs warn deltas can be truncated/delayed and later text can
                        // correct earlier text. Emit an item_id-keyed UPGRADE of the
                        // commit-time final — exactly once (the map entry was deleted
                        // above), and never through the coalescer (which would bleed
                        // the text into the NEXT turn). Identical text never reaches
                        // here (compared above; FINAL_DEDUPE_MS also suppresses
                        // identical re-emits) — only genuinely differing text upgrades.
                        console.log(`[OpenAIStreaming][WS] Upgrading commit-time final for ${itemId} (authoritative transcript differs)`);
                        this._emitTranscript(transcript, true, itemId);
                    }
                    break;
                }
                const preview = this.turnCoalescer.onCompleted(msg.transcript ?? '');
                if (preview) {
                    this._emitTranscript(preview, false);
                }
                break;
            }

            // Quota observability. OpenAI emits rate_limits.updated each turn
            // with { name, limit, remaining, reset_seconds } per limit type
            // (requests, tokens, ...). Surface a one-shot upstream warning per
            // limit name when remaining/limit drops below 10% — gives the user
            // a soft heads-up before hard 'error' events from the server.
            case 'rate_limits.updated': {
                const limits = Array.isArray(msg.rate_limits) ? msg.rate_limits : [];
                for (const entry of limits) {
                    if (!entry || typeof entry !== 'object') continue;
                    const name = String(entry.name ?? 'unknown');
                    const limit = Number(entry.limit);
                    const remaining = Number(entry.remaining);
                    if (!Number.isFinite(limit) || !Number.isFinite(remaining) || limit <= 0) continue;
                    const ratio = remaining / limit;
                    if (ratio < 0.1 && !this.rateLimitWarned.has(name)) {
                        this.rateLimitWarned.add(name);
                        const resetSec = Number(entry.reset_seconds);
                        console.warn(
                            `[OpenAIStreaming] Rate limit low: ${name} ${remaining}/${limit} ` +
                            `(${(ratio * 100).toFixed(1)}%${Number.isFinite(resetSec) ? `, resets in ${resetSec}s` : ''})`
                        );
                        this.emit('warning', {
                            code: 'rate_limit_low',
                            message: `OpenAI ${name} quota near exhaustion`,
                            name,
                            limit,
                            remaining,
                            resetSeconds: Number.isFinite(resetSec) ? resetSec : undefined,
                        });
                    }
                }
                break;
            }

            // Server's ACK of our session.update — from here on, errors are
            // runtime errors, not config rejections.
            case 'session.updated':
            case 'transcription_session.updated':
                this.sessionConfigApplied = true;
                console.log('[OpenAIStreaming] Session config applied by server');
                break;

            // VAD events emitted by the server. Documented as server_vad-mode-only,
            // but the guarantee is MODEL-conditional (gpt-realtime-whisper rejects VAD
            // outright; other models may default VAD on) — gate on the active model
            // config, not on "we omitted turn_detection".
            case 'input_audio_buffer.speech_started': {
                if (!this.activeModelCfg.turnDetection) break; // model-conditional gate — see comment above
                console.log('[OpenAIStreaming] Server VAD: speech started');
                const orphan = this.turnCoalescer.onSpeechStarted();
                if (orphan) {
                    this._emitTranscript(orphan, true);
                }
                break;
            }
            case 'input_audio_buffer.speech_stopped': {
                if (!this.activeModelCfg.turnDetection) break; // model-conditional gate — see comment above
                console.log('[OpenAIStreaming] Server VAD: speech stopped');
                const finalText = this.turnCoalescer.onSpeechStopped();
                if (finalText) {
                    console.log(`[OpenAIStreaming] Final transcript received`, { length: finalText.length });
                    this._emitTranscript(finalText, true);
                }
                break;
            }
            case 'input_audio_buffer.committed': {
                if (this._isManualCommitModel()) {
                    // Ack of one of OUR commits (no server VAD on this model): bind the
                    // server-named item_id to the final emitted at commit-send time so
                    // the later .completed reconciles out-of-order-safe. Deltas carry a
                    // PRE-ASSIGNED item_id before this ack — the commit→item binding is
                    // established HERE, not assumed at accumulation time. Counter was
                    // already reset at send time — do NOT reset here (audio appended
                    // between our send and this ack belongs to the NEXT item).
                    const itemId = typeof msg.item_id === 'string' ? msg.item_id : '';
                    const pending = this.pendingCommitFinals.length > 0
                        ? this.pendingCommitFinals.shift()!
                        : { itemId: null, text: null };
                    if (pending.itemId && itemId && pending.itemId !== itemId) {
                        console.warn(`[OpenAIStreaming][WS] Commit ack item_id mismatch (expected ${pending.itemId}, got ${itemId}) — pairing resynced from the ack`);
                    }
                    if (itemId) {
                        this.committedItemFinals.set(itemId, pending.text);
                        // Bound the map — .completed normally deletes entries; the cap
                        // protects against items whose .completed never arrives.
                        if (this.committedItemFinals.size > 50) {
                            const oldest = this.committedItemFinals.keys().next().value;
                            if (oldest !== undefined) this.committedItemFinals.delete(oldest);
                        }
                    }
                } else {
                    // Server-VAD auto-commit drained the buffer — reset client accounting.
                    this.msAppendedSinceCommit = 0;
                }
                break;
            }

            case 'error': {
                const rawErrMsg = msg.error?.message ?? JSON.stringify(msg);
                // Defensive scrub: if the server ever echoes back the Authorization
                // header (or any 'Bearer sk-…' string) inside an error body, do not
                // log or propagate the secret. Mirrors the STT key scrubbing posture
                // from the May 24 telemetry change.
                const errMsg = OpenAIStreamingSTT._scrubBearerTokens(rawErrMsg);
                // Gateway-first breadcrumb (2026-07-27 fixture QA): an
                // invalid-key error on the DIRECT path is exactly the
                // stale-stored-key scenario the gateway exists to prevent.
                // One clear line, no auto-retry -- the onStatusChange push
                // (applySttGatewayRouting) re-routes on the next connect.
                if (!this.gatewayTransport && /incorrect api key|invalid.?api.?key|401/i.test(errMsg)) {
                    console.warn('[OpenAIStreaming][WS] Auth error on the direct path with the configured key -- if the OneCLI gateway is active and covers openai, the next gateway status update re-routes this session (gateway-first).');
                }
                // A commit the server REJECTS (e.g. input_audio_buffer_commit_empty)
                // emits NO committed ack — treat it as a NACK and pop the pending
                // FIFO entry, or every later commit→item pairing shifts by one.
                // Recoverable: log-only, no user-facing error emit (an onError here
                // would also hard-fail the fixture-smoke verifier).
                if (this._isManualCommitModel() && msg.error?.code === 'input_audio_buffer_commit_empty') {
                    console.warn(`[OpenAIStreaming][WS] Commit rejected by server (NACK): ${errMsg}`);
                    this.pendingCommitFinals.shift();
                    break;
                }
                // A session.update rejection (config this model will NEVER accept)
                // must advance the ladder immediately instead of burning
                // MAX_WS_FAILURES_PER_MODEL generic retries against a config that
                // can never work. Only classify while our session.update is
                // unacknowledged; transport closes keep the existing retry/backoff.
                // Classify on code+param (plus the known-fatal message), NEVER on
                // error.type alone: session_expired ALSO arrives as
                // type:'invalid_request_error' (GA repro 2026-07-27: the rejection is
                // type:'invalid_request_error', code:'invalid_value',
                // param:'session.audio.input.turn_detection', message "Turn detection
                // is not supported for this transcription model", and NO
                // session.updated ack), and transient codes (server_error,
                // rate_limit_exceeded) must keep the existing retry path.
                const errObj = (msg.error ?? {}) as { type?: string; code?: string; param?: string };
                const FATAL_CONFIG_CODES = ['invalid_value', 'unknown_parameter', 'invalid_model', 'missing_required_parameter'];
                const isConfigRejection = this.mode === 'ws' && !this.sessionConfigApplied &&
                    errObj.code !== 'session_expired' && errObj.code !== 'rate_limit_exceeded' &&
                    (
                        (FATAL_CONFIG_CODES.includes(errObj.code ?? '') &&
                            typeof errObj.param === 'string' && errObj.param.startsWith('session.')) ||
                        /not supported for this transcription model/i.test(errMsg)
                    );
                if (isConfigRejection) {
                    console.warn(`[OpenAIStreaming] Session config rejected — advancing model ladder: ${errMsg}`);
                    this._advanceModelLadder(`config rejected: ${errMsg}`);
                    break;
                }
                // Session expiry may present as repeated in-band errors with the
                // socket left OPEN (community-observed 2024-10: code:'session_expired'
                // once a minute, no WS close) — close-only reconnect logic would
                // silently stall. Restart immediately (idempotent via the in-flight
                // guard); the proactive ~50min timer stays the primary defense. Not
                // surfaced as a user-facing error — the restart IS the handling.
                if (msg.error?.code === 'session_expired') {
                    console.warn('[OpenAIStreaming] Session expired in-band — restarting session now');
                    this._clearSessionRestart();
                    this._performSessionRestart();
                    break;
                }
                console.error(`[OpenAIStreaming] Server error: ${errMsg}`);
                this.emit('error', new Error(errMsg));
                break;
            }

            default:
                // Uncomment for verbose debugging:
                // console.log(`[OpenAIStreaming] Unhandled message type: ${msg.type}`);
                break;
        }
    }

    private _emitTranscript(text: string, isFinal: boolean, upgradeOfItemId?: string): void {
        const trimmed = text.trim();
        if (!trimmed) return;
        if (isFinal) {
            const now = Date.now();
            if (
                trimmed === this.lastFinalEmitText &&
                now - this.lastFinalEmitAt < OpenAIStreamingSTT.FINAL_DEDUPE_MS
            ) {
                return;
            }
            this.lastFinalEmitText = trimmed;
            this.lastFinalEmitAt = now;
        }
        this.emit('transcript', {
            text:       trimmed,
            isFinal,
            confidence: 1.0,
            ...(upgradeOfItemId ? { upgradeOfItemId } : {}),
        });
    }

    private _flushTurnCoalescer(): void {
        const finalText = this.turnCoalescer.flush();
        if (finalText) {
            console.log(`[OpenAIStreaming] Flushed coalesced transcript`, { length: finalText.length });
            this._emitTranscript(finalText, true);
        }
    }

    /**
     * Send ALL accumulated PCM to the server immediately, bypassing the
     * 6000-sample batch threshold. Counts successful appends toward the
     * commit guard. No-op when the accumulator is empty or the socket is
     * not open. Samples whose send throws are NOT counted (the server
     * never received them).
     */
    private _flushPcmAccumulator(): void {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN || this.pcmAccumulatorLen === 0) return;
        const combined = new Int16Array(this.pcmAccumulatorLen);
        let offset = 0;
        for (const arr of this.pcmAccumulator) {
            combined.set(arr, offset);
            offset += arr.length;
        }
        this.pcmAccumulator = [];
        this.pcmAccumulatorLen = 0;
        try {
            this.ws.send(JSON.stringify({
                type:  'input_audio_buffer.append',
                audio: Buffer.from(combined.buffer).toString('base64'),
            }));
        } catch (err) {
            console.warn('[OpenAIStreaming][WS] Append failed:', err);
            return;
        }
        // (samples * 1000) / rate keeps integer sample counts exact (no float drift).
        this.msAppendedSinceCommit += (combined.length * 1000) / WS_SAMPLE_RATE;
        if (this._isManualCommitModel()) {
            if (!this.speechOpenSinceCommit) {
                // First real audio after a commit — open a new coalescer turn.
                this.speechOpenSinceCommit = true;
                const orphan = this.turnCoalescer.onSpeechStarted();
                if (orphan) this._emitTranscript(orphan, true);
            }
            if (this.msAppendedSinceCommit >= FORCE_COMMIT_MS) {
                this._commitIfEligible('force-commit-30s');
            }
        }
    }

    /** True when the active WS ladder entry relies on the client commit engine (no server VAD). */
    private _isManualCommitModel(): boolean {
        return this.mode === 'ws' && !this.activeModelCfg.turnDetection;
    }

    /**
     * Send input_audio_buffer.commit iff >=MIN_COMMIT_MS of real audio was
     * appended since the last commit. Below the threshold the trigger is
     * DROPPED — appended audio stays in the server buffer for the next
     * trigger; nothing is lost. Replaces the old unconditional lifecycle
     * commits, which hard-errored (input_audio_buffer_commit_empty) whenever
     * the buffer held <100ms at session end.
     */
    private _commitIfEligible(reason: string): boolean {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.isSessionReady) return false;
        if (this.msAppendedSinceCommit < MIN_COMMIT_MS) {
            if (this.msAppendedSinceCommit > 0) {
                console.log(`[OpenAIStreaming][WS] Commit skipped (${reason}) — only ~${Math.round(this.msAppendedSinceCommit)}ms appended since last commit`);
            }
            return false;
        }
        try {
            this.ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
            console.log(`[OpenAIStreaming][WS] Committed input buffer (${reason}, ~${Math.round(this.msAppendedSinceCommit)}ms)`);
        } catch (err) {
            console.warn(`[OpenAIStreaming][WS] Commit failed (${reason}):`, err);
            return false;
        }
        this.msAppendedSinceCommit = 0;
        if (this._isManualCommitModel()) {
            // No server speech_stopped exists on this model — close the turn NOW
            // (low latency). The authoritative .completed for this item arrives
            // ~0.4s later and is reconciled via item_id (committed/completed
            // handlers): dropped when identical to what we emitted here, emitted
            // as an item_id-keyed UPGRADE when it differs, emitted as THE final
            // if the coalescer was empty (deltas raced the commit).
            this.speechOpenSinceCommit = false;
            const finalText = this.turnCoalescer.onSpeechStopped();
            this.pendingCommitFinals.push({ itemId: this.activeDeltaItemId, text: finalText });
            this.activeDeltaItemId = null;
            if (finalText) this._emitTranscript(finalText, true);
        }
        return true;
    }

    private _sendWsAudioChunk(pcmChunk: Buffer): void {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

        // Downsample if necessary (e.g. 48kHz → 24kHz for Realtime API)
        const pcm16 = this._resamplePcm16(pcmChunk, WS_SAMPLE_RATE);

        const inputS16 = new Int16Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength / 2);
        
        this.pcmAccumulator.push(inputS16);
        this.pcmAccumulatorLen += inputS16.length;

        if (this.pcmAccumulatorLen >= SEND_THRESHOLD_SAMPLES) {
            this._flushPcmAccumulator();
        }
    }

    private _closeWs(graceful: boolean): void {
        // Tear down ALL pending timers before touching the socket:
        //   - keepAliveTimer: prevent stale-socket sends
        //   - reconnectTimer: prevent a 30s-pending reconnect from firing into a
        //     replacement socket (the phantom-reconnect bug after language change)
        //   - connectionTimeoutTimer / sessionSetupTimer: prevent the next
        //     connect from being killed by a previous connect's timer.
        this._clearTimers();
        if (!this.ws) return;
        // GA transcription intent has no client→server session.close — that event
        // only exists for the translation subresource. Sending it on intent=transcription
        // produces a server `error` (unknown_type) which would bubble as a meeting-end
        // error on every language change. TCP-level close is sufficient.
        if (graceful && this.ws.readyState === WebSocket.OPEN && this.isSessionReady) {
            // Graceful tear-down (language/key change): flush pending PCM and
            // commit — guarded, so a near-empty buffer no longer hard-errors.
            this._flushPcmAccumulator();
            this._commitIfEligible('graceful-close');
        }
        this.ws.removeAllListeners();
        this.ws.close();
        this.ws = null;
        this.isSessionReady = false;
        this.sessionConfigApplied = false;
        this.isConnecting = false; // Allow immediate reconnect (e.g. language change)
        this.pcmAccumulator = [];
        this.pcmAccumulatorLen = 0;
        this.msAppendedSinceCommit = 0; // server buffer died with the socket
        this.speechOpenSinceCommit = false;
        this.activeDeltaItemId = null;
        this.pendingCommitFinals = [];
        this.committedItemFinals.clear(); // events for the dead socket can no longer arrive
        // Timers were already cleared at the top of this method via _clearTimers().
    }

    private _scheduleWsReconnect(): void {
        if (!this.shouldReconnect) return;
        const delay = Math.min(
            RECONNECT_BASE_MS * Math.pow(2, this.reconnectAttempts),
            RECONNECT_MAX_MS,
        );
        this.reconnectAttempts++;
        console.log(`[OpenAIStreaming] WS reconnect in ${delay}ms (attempt ${this.reconnectAttempts})`);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (this.shouldReconnect && this.mode === 'ws') {
                this._connectWs();
            }
        }, delay);
    }

    // ─── Keep-alive ───────────────────────────────────────────────────────────

    /** 8 bytes of PCM silence (4 samples × 2 bytes) — safest keepalive for the Realtime API */
    private static readonly KEEPALIVE_AUDIO_B64 = Buffer.alloc(8).toString('base64');

    /** Strip Bearer / sk-… tokens from any string we might log or propagate upstream.
     *  Case-insensitive: HTTP header names are case-insensitive and lowercased
     *  `bearer …` shows up in JSON-serialized error bodies from some proxies. */
    private static _scrubBearerTokens(s: string): string {
        return s
            .replace(/Bearer\s+[A-Za-z0-9_\-.]+/gi, 'Bearer [REDACTED]')
            .replace(/sk-[A-Za-z0-9_\-]{10,}/gi, 'sk-[REDACTED]');
    }

    private _startKeepAlive(): void {
        this._clearKeepAlive();
        this.keepAliveTimer = setInterval(() => {
            if (this.ws?.readyState === WebSocket.OPEN) {
                try {
                    // Send a minimal silent PCM frame to prevent idle disconnects.
                    // An empty string ('') can be rejected by some API versions; 8 zero-bytes is safe.
                    this.ws.send(JSON.stringify({
                        type:  'input_audio_buffer.append',
                        audio: OpenAIStreamingSTT.KEEPALIVE_AUDIO_B64,
                    }));
                } catch { /* ignore */ }
            }
        }, KEEPALIVE_INTERVAL_MS);
    }

    private _clearKeepAlive(): void {
        if (this.keepAliveTimer) {
            clearInterval(this.keepAliveTimer);
            this.keepAliveTimer = null;
        }
    }

    /** Arm the proactive restart for no-VAD sessions (no-op for server-VAD models). */
    private _armSessionRestart(): void {
        this._clearSessionRestart();
        if (!this._isManualCommitModel()) return;
        this.sessionRestartTimer = setTimeout(() => {
            this.sessionRestartTimer = null;
            this._performSessionRestart();
        }, SESSION_RESTART_MS);
    }

    private _clearSessionRestart(): void {
        if (this.sessionRestartTimer) {
            clearTimeout(this.sessionRestartTimer);
            this.sessionRestartTimer = null;
        }
    }

    /**
     * Proactive restart: commit what we have (guarded), give the in-flight
     * commit a brief drain, then reconnect via the existing paths.
     * isSessionReady is flipped false at drain start — immediately after the
     * final commit — so write() ring-buffers ALL audio arriving during the
     * drain as well as across the close→reconnect gap; the ring buffer is
     * flushed into the new session on session.created. No audio is lost
     * across the restart.
     */
    private _performSessionRestart(): void {
        if (!this.isActive || this.mode !== 'ws') return;
        if (this.sessionRestartInFlight) return; // repeated triggers (e.g. session_expired once a minute) must not stack restarts
        this.sessionRestartInFlight = true;
        console.log('[OpenAIStreaming] Proactive session restart (~50min) — committing and reconnecting');
        this._flushPcmAccumulator();
        this._commitIfEligible('session-restart');
        // Flip NOW, not at close time: with isSessionReady left true during the
        // drain, write() would keep appending to the dying socket AFTER the
        // final commit above — audio that dies uncommitted with the socket at
        // _closeWs(). With the flag down, write() ring-buffers instead (the
        // in-flight guard suppresses write()'s lazy connect so the restart owns
        // the reconnect). Incoming finals for the committed audio still process:
        // the delta/completed/committed handlers don't gate on isSessionReady.
        this.isSessionReady = false;
        setTimeout(() => {
            this.sessionRestartInFlight = false;
            if (!this.isActive || this.mode !== 'ws') return;
            this._closeWs(false);
            this._connectWs();
        }, 1000);
    }

    /** Per-connect timers (10s handshake + 5s session-setup). Cleared in three
     *  places (start of `_connectWs`, after a synthetic close in `_handleWsClose`,
     *  and via `_clearTimers`) — factor so adding a new one means editing once. */
    private _clearConnectAndSessionTimers(): void {
        if (this.connectionTimeoutTimer) {
            clearTimeout(this.connectionTimeoutTimer);
            this.connectionTimeoutTimer = null;
        }
        if (this.sessionSetupTimer) {
            clearTimeout(this.sessionSetupTimer);
            this.sessionSetupTimer = null;
        }
    }

    private _clearTimers(): void {
        this._clearKeepAlive();
        this._clearSessionRestart();
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        this._clearConnectAndSessionTimers();
    }

    // ─── Ring Buffer (pre-buffer during connecting / transitions) ────────────

    private _ringBufferPush(chunk: Buffer): void {
        this.ringBuffer.push(chunk);
        this.ringBufferBytes += chunk.length;

        // Evict oldest chunks when over limit
        let evictedBytesThisCall = 0;
        while (this.ringBufferBytes > MAX_RING_BUFFER_BYTES && this.ringBuffer.length > 0) {
            const evicted = this.ringBuffer.shift()!;
            this.ringBufferBytes -= evicted.length;
            evictedBytesThisCall += evicted.length;
        }

        if (evictedBytesThisCall > 0) {
            this.ringEvictedBytes += evictedBytesThisCall;
            // Log + emit a non-fatal warning once per session so upstream telemetry
            // can surface that leading speech was dropped while waiting for the WS
            // handshake. After the first hit we accumulate silently to avoid log spam.
            if (!this.ringEvictedThisSession) {
                this.ringEvictedThisSession = true;
                console.warn(
                    `[OpenAIStreaming] Ring buffer evicted ${evictedBytesThisCall} bytes ` +
                    `(cap=${MAX_RING_BUFFER_BYTES}). Session not yet ready — leading audio dropped.`
                );
                this.emit('warning', {
                    code: 'ring_buffer_eviction',
                    message: 'Leading audio dropped while waiting for STT session to become ready',
                    droppedBytes: evictedBytesThisCall,
                });
            }
        }
    }

    /** Flush the ring buffer once the session is ready */
    private _flushRingBuffer(): void {
        if (this.ringBuffer.length === 0) return;
        console.log(`[OpenAIStreaming] Flushing ${this.ringBuffer.length} buffered chunks (${this.ringBufferBytes} bytes)`);
        const chunks = this.ringBuffer.splice(0);
        this.ringBufferBytes = 0;
        for (const chunk of chunks) {
            this._sendWsAudioChunk(chunk);
        }
    }

    // ─── REST Fallback Path ───────────────────────────────────────────────────

    /** REST mode is terminal for this STT instance — once we fall back to
     *  whisper-1 REST, we don't try to climb back to WS within the same session.
     *  A user must call `stop()` and `start()` again to retry the WS path. */
    private _switchToRest(): void {
        this.mode = 'rest';
        // _closeWs() now routes through _clearTimers() (R3-1), so we don't
        // need a separate _clearTimers() call here.
        this._closeWs(false);

        // Transfer ring-buffer contents to the REST accumulator so buffered audio isn't lost
        if (this.ringBuffer.length > 0) {
            console.log(`[OpenAIStreaming][REST] Transferring ${this.ringBufferBytes} ring-buffer bytes to REST accumulator`);
            const chunks = this.ringBuffer.splice(0);
            this.ringBufferBytes = 0;
            for (const chunk of chunks) {
                this.restChunks.push(chunk);
                this.restTotalBytes += chunk.length;
            }
        }

        // Start safety-net timer
        this._startRestTimer();
        console.log('[OpenAIStreaming][REST] Switched to whisper-1 REST fallback');
    }

    private _startRestTimer(): void {
        this._stopRestTimer();
        this.restSafetyTimer = setInterval(() => {
            this._restFlushAndUpload();
        }, REST_SAFETY_NET_MS);
    }

    private _stopRestTimer(): void {
        if (this.restSafetyTimer) {
            clearInterval(this.restSafetyTimer);
            this.restSafetyTimer = null;
        }
    }

    private async _restFlushAndUpload(): Promise<void> {
        // Mirror the RestSTT.flushAndUpload guard (Issue 7). Without this, the
        // finally-re-entrancy at line ~970 (`if (this.restFlushPending)
        // this._restFlushAndUpload()`) can fire AFTER stop() has cleared
        // restChunks and the next meeting may already have started — and
        // the trailing in-flight upload would emit 'transcript' into the new
        // session. Same class of bug as RestSTT's leak; gating here closes
        // it on the OpenAI provider too.
        if (!this.isActive) return;

        if (this.restChunks.length === 0 || this.restTotalBytes < REST_MIN_UPLOAD_BYTES) return;
        if (this.restIsUploading) {
            this.restFlushPending = true;
            return;
        }

        // Reset safety-net timer to prevent double-flush
        this._startRestTimer();

        const chunks = this.restChunks.splice(0);
        this.restTotalBytes = 0;

        const rawPcm = Buffer.concat(chunks);

        // Skip silent buffers
        if (this._isSilent(rawPcm)) {
            if (Math.random() < 0.1) {
                console.log(`[OpenAIStreaming][REST] Skipping silent buffer (${rawPcm.length} bytes)`);
            }
            return;
        }

        // Downsample to 16kHz mono before creating WAV (input may be 48kHz)
        const pcm16k = this._resamplePcm16(rawPcm, REST_SAMPLE_RATE);
        const wavBuffer = this._addWavHeader(pcm16k, REST_SAMPLE_RATE);
        this.restIsUploading = true;

        try {
            const transcript = await this._restUpload(wavBuffer);
            if (transcript && transcript.trim().length > 0) {
                console.log(`[OpenAIStreaming][REST] Transcript received`, { length: transcript.trim().length });
                this.emit('transcript', {
                    text:       transcript.trim(),
                    isFinal:    true,
                    confidence: 1.0,
                });
            }
        } catch (err) {
            console.error('[OpenAIStreaming][REST] Upload error:', err);
            this.emit('error', err instanceof Error ? err : new Error(String(err)));
        } finally {
            this.restIsUploading = false;
            if (this.restFlushPending) {
                this.restFlushPending = false;
                this._restFlushAndUpload();
            }
        }
    }

    private async _restUpload(wavBuffer: Buffer): Promise<string> {
        const form = new FormData();
        form.append('file', wavBuffer, {
            filename:    'audio.wav',
            contentType: 'audio/wav',
        });
        form.append('model', 'whisper-1');

        const lang = (this.languageKey && this.languageKey !== 'auto')
            ? (RECOGNITION_LANGUAGES[this.languageKey]?.iso639 ?? '')
            : '';
        if (lang) form.append('language', lang);

        const response = await axios.post(this.restEndpoint, form, {
            headers: {
                Authorization: `Bearer ${this.apiKey}`,
                ...form.getHeaders(),
            },
            timeout: 30_000,
            // OneCLI gateway path: tunnel via the gateway agent (it carries the
            // MITM CA on agent.options.ca — Task 2), so the placeholder key is
            // valid on the REST fallback too. `proxy: false` stops axios's own
            // env-proxy handling from fighting the explicit agent (same rule as
            // Task 10's RestSTT edit). Direct path (no transport): unchanged.
            ...(this.gatewayTransport ? { httpsAgent: this.gatewayTransport.agent as any, proxy: false as const } : {}),
        });

        const data = response.data;
        if (typeof data === 'string') return data;
        return data?.text ?? '';
    }

    // ─── Audio Utilities ──────────────────────────────────────────────────────

    /**
     * Convert raw PCM buffer from the capture pipeline into 16-bit PCM at the given target rate.
     * The pipeline outputs Int16LE PCM, potentially at a higher sample rate (e.g. 48kHz).
     */
    private _resamplePcm16(chunk: Buffer, targetRate: number): Buffer {
        // Safe read from unaligned memory
        const numSamples = chunk.length / 2;
        const inputS16 = new Int16Array(numSamples);
        for (let i = 0; i < numSamples; i++) {
            inputS16[i] = chunk.readInt16LE(i * 2);
        }

        if (this.inputSampleRate === targetRate && this.numChannels === 1) {
            return Buffer.from(inputS16.buffer);
        }

        // Mix down multi-channel to mono first, then downsample
        let monoS16: Int16Array;
        if (this.numChannels > 1) {
            const monoLength = Math.floor(inputS16.length / this.numChannels);
            monoS16 = new Int16Array(monoLength);
            for (let i = 0; i < monoLength; i++) {
                let sum = 0;
                for (let c = 0; c < this.numChannels; c++) {
                    sum += inputS16[i * this.numChannels + c];
                }
                monoS16[i] = Math.round(sum / this.numChannels);
            }
        } else {
            monoS16 = inputS16;
        }

        // Downsample
        if (this.inputSampleRate === targetRate) {
            return Buffer.from(monoS16.buffer);
        }

        const factor       = this.inputSampleRate / targetRate;
        const outputLength = Math.floor(monoS16.length / factor);
        const outputS16    = new Int16Array(outputLength);
        for (let i = 0; i < outputLength; i++) {
            outputS16[i] = monoS16[Math.floor(i * factor)];
        }
        return Buffer.from(outputS16.buffer);
    }

    private _isSilent(pcm: Buffer): boolean {
        let sum   = 0;
        let count = 0;
        const step = 20;
        for (let i = 0; i < pcm.length - 1; i += 2 * step) {
            const sample = pcm.readInt16LE(i);
            sum  += sample * sample;
            count++;
        }
        if (count === 0) return true;
        return Math.sqrt(sum / count) < SILENCE_RMS_THRESHOLD;
    }

    /** Build a WAV file header for mono 16-bit PCM at the given sample rate.
     *  The caller is responsible for passing the correct rate that matches `samples`. */
    private _addWavHeader(samples: Buffer, sampleRate: number): Buffer {
        const buf = Buffer.alloc(44 + samples.length);
        buf.write('RIFF', 0);
        buf.writeUInt32LE(36 + samples.length, 4);
        buf.write('WAVE', 8);
        buf.write('fmt ', 12);
        buf.writeUInt32LE(16, 16);
        buf.writeUInt16LE(1, 20);                                                                   // PCM
        buf.writeUInt16LE(NUM_CHANNELS, 22);
        buf.writeUInt32LE(sampleRate, 24);
        buf.writeUInt32LE(sampleRate * NUM_CHANNELS * (BITS_PER_SAMPLE / 8), 28);
        buf.writeUInt16LE(NUM_CHANNELS * (BITS_PER_SAMPLE / 8), 32);
        buf.writeUInt16LE(BITS_PER_SAMPLE, 34);
        buf.write('data', 36);
        buf.writeUInt32LE(samples.length, 40);
        samples.copy(buf, 44);
        return buf;
    }
}
