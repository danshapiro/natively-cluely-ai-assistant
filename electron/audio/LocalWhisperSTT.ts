/**
 * LocalWhisperSTT — local Whisper / Distil-Whisper / Moonshine STT provider.
 *
 * Dual-channel architecture: Iago captures Mic and System Audio as two
 * completely separate native streams. createSTTProvider() instantiates this
 * class TWICE — once per channel. No diarization model is needed; speaker
 * attribution is free from the hardware.
 *
 * STREAMING DESIGN (closes the latency gap with cloud STT):
 *
 *   Cloud STT providers (Deepgram/Soniox/ElevenLabs) emit *interim*
 *   transcripts every 100–300ms while the user is still speaking. Whisper
 *   wasn't designed for streaming — we approximate it with a per-model
 *   profile (see resolveStreamingProfile):
 *
 *   Whisper / Distil-Whisper path (slow, batch-architected models):
 *     - Tick every 1500ms while a segment is open (after 800ms of audio)
 *     - Apply LocalAgreement-2: only commit text where two overlapping
 *       inferences agree (longest common prefix). Stabilizes flicker.
 *     - First interim emit ~1.5–2.5s after speech starts.
 *
 *   Moonshine path (streaming-native, deterministic, ~100ms inference):
 *     - Tick every 750ms after just 400ms of audio
 *     - Skip LA-2 — the model's output is already stable; emit each
 *       cleaned partial directly.
 *     - First interim emit ~400–600ms after speech starts.
 *
 *   When VAD closes the segment (or hits MAX_SEGMENT_MS for a soft commit):
 *     - Run a final pass on the full segment
 *     - Emit { isFinal: true, confidence: 0.9 }
 *     - Reset session state for the next segment
 */

import { EventEmitter } from 'events';
import { resampleToF32 } from './whisper/audioResampler';
import { VadProcessor } from './whisper/vadProcessor';
import { filterHallucination } from './whisper/hallucinationFilter';
import { configureTransformersCache } from './whisper/modelManager';
import { modelPreloader } from './whisper/modelPreloader';
import { buildWorkerInitMessage } from './whisper/inferenceConfig';
import { resolveWhisperWorkerPath } from './whisper/workerPathResolver';
import type { WorkerOutMessage } from './whisper/types';
import { planFinalTaskRecycle } from './whisperRecycleQueue.mjs';
import { workerLifecycleGate } from './whisper/workerLifecycleGate.mjs';
import { graceTerminateWorker, DEFAULT_REAP_GRACE_MS, getLeakedZombieCount, MAX_LEAKED_ZOMBIES } from './whisper/workerReaper.mjs';
import { spawnWhisperWorkerProcess } from './whisper/workerTransport';
import type { WhisperWorkerHandle } from './whisper/workerTransport';

// A final-transcribe task queued for (re)dispatch once a worker is ready.
// `retries` is 0 for a task dispatched for the first time, and > 0 once
// requeued by recycleWorker() after a poisoned-worker timeout (see
// planFinalTaskRecycle / whisperRecycleQueue.mjs).
type PendingFinal = { audio: Float32Array; retries: number };

export class LocalWhisperSTT extends EventEmitter {
    private readonly modelId: string;
    private inputSampleRate = 48000;
    private language = 'auto';
    // Optional context-biasing prompt sent out-of-band to the worker via
    // `setPrompt` messages. The worker tokenizes once and reuses the IDs
    // for every transcribe (see whisperWorker.ts updatePromptCache). 224
    // Whisper-decoder tokens cap is enforced worker-side. No-op for Moonshine.
    private contextPrompt = '';
    private contextPromptSentToWorker = '';
    // Char-length cap to prevent enormous strings from being copied through
    // worker IPC. ~8KB is well above 224 Whisper tokens (~3-4 chars/token).
    private static readonly PROMPT_MAX_CHARS = 8000;

    // ── Latency telemetry ──────────────────────────────────────────────
    // Perceived latency tracking. Two metrics:
    //   firstPartial = ms from VAD opening a segment → first agreed/committed
    //                  prefix emit (LocalAgreement-2 needs two streaming ticks
    //                  to converge, so this is NOT "first inference time").
    //   final        = ms from VAD opening a segment → final transcript emit.
    // Boundary detection uses VadProcessor.currentSegmentId() (monotonic
    // counter) instead of boolean edges on isInSpeech() — boolean edges miss
    // open+close-in-one-push and close+open-in-one-push patterns.
    private trackedSegmentId = 0;
    private segmentOpenedAt = 0;
    private firstPartialEmittedForSegment = 0;
    private firstPartialLatencies: number[] = [];
    private finalLatencies: number[] = [];
    private static readonly LATENCY_WINDOW = 100;
    private static readonly LATENCY_LOG_EVERY = 20;
    // Sanity clamp: any latency outside this range is treated as a tracking
    // bug (e.g. clock issue, missed segment id) and discarded so it can't
    // pollute p95/p99.
    private static readonly LATENCY_MAX_MS = 60_000;
    private latencyLogCounter = 0;
    // Optional channel label ('mic' / 'system') — disambiguates log lines
    // when both LocalWhisperSTT instances run the same model.
    private channelLabel = '';

    // ── [STTTRACE] instrumentation state ──────────────────────────────
    // Dedup flags so trace logs fire only on state TRANSITIONS, never per
    // chunk/tick. Debugging aid for the post-silence-gap transcript-loss
    // investigation; behavior-neutral (log-only, no control-flow changes).
    private writeGuardBlockedLogged = false;
    private lastTickSkipReason: string | null = null;

    // The whisper inference host -- an Electron utilityProcess child (real
    // OS process; see workerTransport.ts for the run-4 process-isolation
    // rationale). Test doubles satisfy the same handle surface.
    private worker: WhisperWorkerHandle | null = null;
    private vad: VadProcessor | null = null;
    private isActive = false;
    private taskCounter = 0;
    private workerReady = false;
    private isDrainingFinals = false;
    // Count of final-transcribe tasks dispatched to the worker (immediately
    // sent OR queued in pendingAudio) that have not yet resolved (no 'result'
    // / 'error' message received). Incremented on EVERY dispatchFinal() call —
    // not just ones that happen to occur after isDrainingFinals flips true —
    // because a slow/CPU-contended worker routinely still has finals in its
    // FIFO queue from earlier in the live session by the time stop() runs.
    // stop() reads this to decide whether the worker must be kept alive to
    // finish draining (see the "trailing transcript loss" bug this fixes:
    // previously only finals dispatched *during* the drain window were
    // counted, so backlog built up while active was silently dropped when
    // beginWorkerTermination's 5s grace timer expired mid-inference).
    private outstandingFinalCount = 0;
    // Pending finals waiting for the worker to become ready. Always finals —
    // streaming partials are never queued (they're best-effort and only fire
    // while a segment is open AND the worker is ready). Each entry tracks its
    // own retry count so a task requeued by recycleWorker() (see below) isn't
    // retried more than once.
    private pendingAudio: PendingFinal[] = [];
    // taskId -> audio/retries for every final dispatched to the CURRENT
    // worker (sent via postMessage, awaiting 'result'/'error'). Removed on
    // resolution. This is what closes the "recycle loses in-flight finals"
    // bug: without it, a task already handed to a worker that gets
    // recycled (see recycleWorker()) had no client-side record and was
    // permanently lost when the dead worker was terminated — the worker's
    // own internal FIFO died with it. recycleWorker() reads this map to
    // decide (via planFinalTaskRecycle, whisperRecycleQueue.mjs) which
    // tasks get one retry against the replacement worker and which must be
    // dropped (with outstandingFinalCount reconciled either way).
    private inFlightFinals: Map<string, { audio: Float32Array; retries: number }> = new Map();

    // Gap-flush: ensures a segment closes even if Rust SilenceSuppressor
    // stops sending audio before VAD's hangover completes.
    private gapFlushTimer: ReturnType<typeof setTimeout> | null = null;
    private static readonly GAP_FLUSH_MS = 400;
    // (The old 5s workerTerminateTimer is gone -- drained workers now go
    // straight to the graceful reaper, which owns all grace/fallback timing.
    // See beginWorkerTermination / graceTerminateWorker.)

    // Worker-poisoning recovery: transformers.js' pipe() can hang past
    // TRANSCRIBE_TIMEOUT_MS and, once it does, the underlying pipeline
    // object appears to stay corrupted -- every subsequent transcribe on
    // that SAME worker also hangs and times out (observed: 4 consecutive
    // 20s timeouts across both channels, tail utterances losing all text).
    // recycleWorker() terminates the poisoned worker and cold-starts a
    // fresh one so later segments have a working pipeline to run against.
    // Capped per session/channel so a systemically broken environment
    // (e.g. no working ONNX backend) doesn't spin up workers forever --
    // past the cap we fall back to the pre-fix timeout-and-drop behavior.
    private workerRecycleCount = 0;
    private static readonly MAX_WORKER_RECYCLES = 3;
    // Grace window a recycled (poisoned) worker gets to exit cooperatively
    // after the reaper's 'shutdown' message before the hard-terminate
    // fallback fires (see graceTerminateWorker / workerReaper.mjs).
    // Instance field (not const) so tests can shrink it.
    private workerReapGraceMs = DEFAULT_REAP_GRACE_MS;
    // Leaked-zombie accessor (workerReaper.mjs) -- instance field so tests
    // can inject a fake count (each compiled test artifact carries its own
    // copy of the reaper's module state). recycleWorker() refuses to spawn
    // a replacement while MAX_LEAKED_ZOMBIES corpses are already leaked:
    // never stack a 4th zombie process, never block on one either.
    private zombieLeakCount: () => number = getLeakedZombieCount;
    // Set while a cold-start spawn is deferred behind the workerLifecycleGate
    // (a hard terminate is mid-flight). dispatchFinal must keep QUEUEING
    // segments into pendingAudio during that window instead of dropping them
    // on the `!this.worker` early-return.
    private pendingSpawn: Promise<unknown> | null = null;

    // Streaming inference loop state.
    // Self-chaining setTimeout (not setInterval) so the delay can adapt at
    // each tick — the worker can be slower than STREAMING_INTERVAL_MS for
    // larger models (whisper-medium ~3-5s, whisper-large ~5-10s); piling up
    // ticks against an in-flight inference just churns the JS event loop.
    private streamingTimer: ReturnType<typeof setTimeout> | null = null;
    // Tuned per model family at construction time (see resolveStreamingProfile).
    private readonly streamingIntervalBaseMs: number;
    private readonly streamingMinAudioMs: number;
    private readonly skipAgreement: boolean;
    private static readonly STREAMING_INTERVAL_MAX_MS = 12000;
    private static readonly MAX_SEGMENT_MS = 14000;       // soft-commit before VAD's 15s hard-flush
    // Backoff: count consecutive ticks where we couldn't dispatch (worker
    // busy or no open segment with enough audio). After 3 in a row, double
    // the next delay; reset to base on a successful dispatch.
    private streamingStallCount = 0;
    private streamingNextDelayMs = 0; // set in constructor from streamingIntervalBaseMs

    // LocalAgreement-2 state. We hold the last partial transcript, and when
    // the next partial arrives we emit the longest common prefix as the
    // "stable" interim. The lastEmittedText is what we've already shown.
    private lastPartialText = '';
    private lastEmittedText = '';
    private streamingTaskInFlight = false;
    private streamingTaskId: string | null = null;

    constructor(modelId: string) {
        super();
        this.modelId = modelId;
        configureTransformersCache();

        // Tune the streaming loop for this specific model's characteristics.
        // Moonshine: ~100ms inference, deterministic single-pass output, no
        // 30s padding. We can poll faster, dispatch on shorter audio, and
        // skip LocalAgreement-2's two-pass stability check (which adds an
        // entire tick of latency).
        // Whisper / Distil-Whisper: ~500ms-5s inference, conservative
        // params, LA-2 needed for stability.
        const profile = LocalWhisperSTT.resolveStreamingProfile(modelId);
        this.streamingIntervalBaseMs = profile.intervalMs;
        this.streamingMinAudioMs = profile.minAudioMs;
        this.skipAgreement = profile.skipAgreement;
        this.streamingNextDelayMs = this.streamingIntervalBaseMs;
        console.log(`[LocalWhisperSTT] streaming profile for ${modelId}: interval=${profile.intervalMs}ms minAudio=${profile.minAudioMs}ms skipAgreement=${profile.skipAgreement}`);
    }

    /**
     * Per-model streaming-loop profile. Faster, more aggressive parameters
     * for streaming-class models (Moonshine) — they finish each pass in
     * <200ms and produce stable output, so we can poll often and emit
     * partials directly without LocalAgreement-2's two-pass confirmation.
     */
    private static resolveStreamingProfile(modelId: string): { intervalMs: number; minAudioMs: number; skipAgreement: boolean } {
        // Loose match — covers `onnx-community/moonshine-*`, `usefulsensors/
        // moonshine-*`, and any future fork that keeps "moonshine" in the
        // path. Falls back to Whisper-safe defaults on no match.
        // TODO: validate the 750/400 numbers against measured first-partial
        // p50 once a Moonshine model is downloaded; expect <600ms.
        if (modelId.toLowerCase().includes('moonshine')) {
            return { intervalMs: 750, minAudioMs: 400, skipAgreement: true };
        }
        return { intervalMs: 1500, minAudioMs: 800, skipAgreement: false };
    }

    setSampleRate(rate: number): void { this.inputSampleRate = rate; }
    setAudioChannelCount(_count: number): void {}
    setRecognitionLanguage(key: string): void { this.language = key || 'auto'; }
    setCredentials(_credPath: string): void {}

    /**
     * Optional human-readable channel label (e.g. 'mic', 'system') for log
     * disambiguation when both LocalWhisperSTT instances use the same model.
     */
    setChannel(label: string): void { this.channelLabel = (label ?? '').trim(); }

    /**
     * Set a context-biasing prompt (proper nouns, jargon, attendee names).
     * Pushed to the worker out-of-band only when the value actually changes.
     * Empty string disables biasing. Worker truncates to 224 Whisper tokens
     * (front of string preserved) and skips entirely for Moonshine. Safe to
     * call mid-stream — the worker applies the new prompt to subsequent
     * transcribes only; the in-flight one continues with the previous cache.
     */
    setContext(prompt: string): void {
        let trimmed = (prompt ?? '').trim();
        if (trimmed.length > LocalWhisperSTT.PROMPT_MAX_CHARS) {
            trimmed = trimmed.slice(0, LocalWhisperSTT.PROMPT_MAX_CHARS);
        }
        this.contextPrompt = trimmed;
        this.maybePushPromptToWorker();
    }

    private maybePushPromptToWorker(): void {
        if (!this.worker || !this.workerReady) return; // pushed in flushPending after ready
        if (this.contextPrompt === this.contextPromptSentToWorker) return;
        this.worker.postMessage({ type: 'setPrompt', prompt: this.contextPrompt });
        this.contextPromptSentToWorker = this.contextPrompt;
    }

    /**
     * [STTTRACE] Concise, always-on trace logging for the post-silence-gap
     * transcript-loss investigation. Log-only — never gates or alters
     * control flow. Uses Date.now() (shared wall clock across the main
     * thread and worker threads) so lines from both channels and the
     * worker can be interleaved and the timeline reconstructed.
     */
    private trace(msg: string): void {
        const ch = this.channelLabel || 'unknown';
        console.log(`[STTTRACE] t=${Date.now()} ch=${ch} ${msg}`);
    }

    start(): void {
        if (this.isActive) return;
        this.isDrainingFinals = false;
        this.outstandingFinalCount = 0;
        this.inFlightFinals.clear();
        this.pendingAudio = [];
        this.isActive = true;
        this.writeGuardBlockedLogged = false;
        this.lastTickSkipReason = null;
        this.workerRecycleCount = 0;
        this.trace('SESSION start');
        this.vad = new VadProcessor(this.channelLabel);
        this.spawnWorker();
        this.startStreamingLoop();
    }

    stop(): void {
        if (!this.isActive) return;
        this.isActive = false;
        this.trace('SESSION stop');

        this.stopStreamingLoop();
        if (this.gapFlushTimer) {
            clearTimeout(this.gapFlushTimer);
            this.gapFlushTimer = null;
        }

        if (this.vad) {
            const segs = this.vad.flush();
            this.vad = null;
            this.isDrainingFinals = true;
            segs.forEach(s => {
                this.trace(`SEGMENT CLOSE reason=stop-flush durationMs=${s.durationMs} samples=${s.samples.length}`);
                this.dispatchFinal(s.samples);
            });
        }

        this.resetAgreementState();

        // Print one final latency summary for the just-ended session, then
        // reset windows so the next start() starts with a clean slate.
        if (this.firstPartialLatencies.length > 0 || this.finalLatencies.length > 0) {
            this.logLatencySummary();
        }
        this.firstPartialLatencies = [];
        this.finalLatencies = [];
        this.segmentOpenedAt = 0;
        this.firstPartialEmittedForSegment = 0;
        this.trackedSegmentId = 0;
        this.latencyLogCounter = 0;

        const w = this.worker;
        if (w) {
            const shouldKeepWorkerForFinals = this.isDrainingFinals && (this.pendingAudio.length > 0 || this.outstandingFinalCount > 0);
            if (shouldKeepWorkerForFinals) return;
            this.beginWorkerTermination(w);
        }
    }

    /**
     * Await completion of any final-transcribe work still outstanding after
     * stop() (queued in pendingAudio or in flight in the worker \u2014 see
     * outstandingFinalCount). Resolves immediately if there's nothing left to
     * drain (the common case: whisper caught up during the meeting, or this
     * instance never started).
     *
     * This closes the "trailing transcript loss" gap one level up from
     * stop()'s own worker-lifetime fix: stop() correctly keeps the worker
     * alive until the backlog clears, but a caller that tears down its
     * session (snapshots the transcript, persists it) immediately after
     * calling stop() \u2014 without awaiting this \u2014 can still finalize before
     * whisper's last 1-2 segments (each 6-15s+ for whisper-small.en) report
     * their 'result'. See main.ts endMeeting()'s STT-drain wait for the call
     * site this exists for.
     *
     * Bounded by maxWaitMs as a safety net so a stuck backlog can't hang the
     * caller forever \u2014 each individual transcribe already self-times-out via
     * whisperWorker's TRANSCRIBE_TIMEOUT_MS, but several queued finals can
     * still exceed a single task's timeout in aggregate.
     */
    public waitForDrain(maxWaitMs: number): Promise<void> {
        if (this.outstandingFinalCount === 0 && this.pendingAudio.length === 0) {
            return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
            let settled = false;
            const onDrained = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve();
            };
            const timer = setTimeout(() => {
                this.removeListener('drained', onDrained);
                onDrained();
            }, maxWaitMs);
            (timer as any).unref?.();
            this.once('drained', onDrained);
        });
    }

    /**
     * Number of final transcript tasks that have not produced a result/error.
     *
     * outstandingFinalCount is incremented before a final is either posted to
     * the worker or placed in pendingAudio, so it already includes both the
     * worker's serial FIFO (queued + in-flight) and the worker-not-ready queue.
     * pendingAudio is therefore a subset, not an additional count. max() keeps
     * this accessor conservative if that invariant is ever violated.
     */
    public getPendingFinalCount(): number {
        return Math.max(this.outstandingFinalCount, this.pendingAudio.length);
    }

    write(chunk: Buffer): void {
        if (!this.isActive || !this.vad) {
            // [STTTRACE] Log once per transition into the blocked state, not
            // per chunk (write() is called every ~20ms).
            if (!this.writeGuardBlockedLogged) {
                this.writeGuardBlockedLogged = true;
                this.trace(`write() BLOCKED isActive=${this.isActive} vad=${!!this.vad}`);
            }
            return;
        }
        if (this.writeGuardBlockedLogged) {
            this.writeGuardBlockedLogged = false;
            this.trace('write() RESUMED processing');
        }
        const f32 = resampleToF32(chunk, this.inputSampleRate);
        const segs = this.vad.push(f32);
        segs.forEach(s => {
            this.trace(`SEGMENT CLOSE reason=vad-hangover durationMs=${s.durationMs} samples=${s.samples.length}`);
            this.dispatchFinal(s.samples);
        });

        // Soft-commit: if a segment has grown past MAX_SEGMENT_MS, force a
        // final pass and start a new (tail-keep) segment. The softCommit
        // bumps the segment id, so the boundary check below picks it up.
        const open = this.vad.peekOpenSegment();
        if (open && open.durationMs >= LocalWhisperSTT.MAX_SEGMENT_MS) {
            const committed = this.vad.softCommit();
            if (committed) {
                this.trace(`SEGMENT CLOSE reason=soft-commit durationMs=${committed.durationMs} samples=${committed.samples.length}`);
                this.dispatchFinal(committed.samples);
            }
        }

        // Telemetry: re-stamp segmentOpenedAt whenever the open VAD segment
        // is a different one than we last tracked. ID-based detection
        // correctly handles open+close-in-one-push (two new segments seen
        // within a single write) and close+open-in-one-push (id rises but
        // isInSpeech stays true).
        if (this.vad.isInSpeech()) {
            const id = this.vad.currentSegmentId();
            if (id !== this.trackedSegmentId) {
                this.trackedSegmentId = id;
                this.segmentOpenedAt = performance.now();
                this.firstPartialEmittedForSegment = 0;
                this.trace(`SEGMENT OPEN segId=${id}`);
            }
        }

        // Reset gap-flush timer.
        if (this.gapFlushTimer) clearTimeout(this.gapFlushTimer);
        this.gapFlushTimer = setTimeout(() => {
            this.gapFlushTimer = null;
            if (this.isActive && this.vad) {
                const pending = this.vad.flush();
                pending.forEach(s => {
                    this.trace(`SEGMENT CLOSE reason=gap-flush-timer durationMs=${s.durationMs} samples=${s.samples.length}`);
                    this.dispatchFinal(s.samples);
                });
            }
        }, LocalWhisperSTT.GAP_FLUSH_MS);
    }

    finalize(): void {
        if (!this.isActive || !this.vad) return;
        const segs = this.vad.flush();
        segs.forEach(s => {
            this.trace(`SEGMENT CLOSE reason=finalize-flush durationMs=${s.durationMs} samples=${s.samples.length}`);
            this.dispatchFinal(s.samples);
        });
    }

    /* ──────────────── Streaming inference loop ──────────────── */

    private startStreamingLoop(): void {
        if (this.streamingTimer) return;
        this.trace('STREAMING_LOOP start');
        this.streamingNextDelayMs = this.streamingIntervalBaseMs;
        this.streamingStallCount = 0;
        this.scheduleNextStreamingTick();
    }

    private scheduleNextStreamingTick(): void {
        if (!this.isActive) return;
        this.streamingTimer = setTimeout(() => {
            this.streamingTimer = null;
            // Wrap tick in try/catch — a throw here (worker disposed mid-post,
            // VAD nulled, etc.) would otherwise leave the chain unscheduled
            // and silently kill all partials for the rest of the session.
            try {
                this.streamingTick();
            } catch (e) {
                console.warn('[LocalWhisperSTT] streamingTick threw, continuing loop:', e);
                // Treat as a stall so the backoff timer kicks in if the
                // throw is persistent (e.g. recurring postMessage error).
                this.recordStreamingStall();
            }
            this.scheduleNextStreamingTick();
        }, this.streamingNextDelayMs);
    }

    private stopStreamingLoop(): void {
        if (this.streamingTimer) {
            clearTimeout(this.streamingTimer);
            this.streamingTimer = null;
        }
        this.trace('STREAMING_LOOP stop');
        this.streamingTaskInFlight = false;
        this.streamingTaskId = null;
        this.streamingStallCount = 0;
        this.streamingNextDelayMs = this.streamingIntervalBaseMs;
    }

    /**
     * [STTTRACE] Log a tick-skip reason, but only on transition (i.e. not
     * every single tick) so a long stretch of e.g. "no-open-segment" while
     * the channel is silent doesn't spam the log.
     */
    private logTickSkip(reason: string): void {
        if (this.lastTickSkipReason === reason) return;
        this.lastTickSkipReason = reason;
        this.trace(`TICK skip reason=${reason}`);
    }

    private streamingTick(): void {
        if (!this.isActive || !this.vad || !this.workerReady || !this.worker) {
            this.logTickSkip(`inactive-or-no-worker(active=${this.isActive},vad=${!!this.vad},workerReady=${this.workerReady})`);
            this.recordStreamingStall();
            return;
        }
        // Cheap early-return: skip the peekOpenSegment allocation when the
        // VAD isn't currently in a speech segment.
        if (!this.vad.isInSpeech()) { this.logTickSkip('no-open-segment'); this.recordStreamingStall(); return; }
        // Don't stack streaming requests — wait for the previous one to finish.
        if (this.streamingTaskInFlight) { this.logTickSkip('task-in-flight'); this.recordStreamingStall(); return; }

        const open = this.vad.peekOpenSegment();
        if (!open || open.durationMs < this.streamingMinAudioMs) {
            this.logTickSkip(`insufficient-audio(${open?.durationMs ?? 0}ms<${this.streamingMinAudioMs}ms)`);
            this.recordStreamingStall();
            return;
        }

        if (this.lastTickSkipReason !== null) {
            this.trace(`TICK resumed (was skipping: ${this.lastTickSkipReason})`);
            this.lastTickSkipReason = null;
        }

        // Successful dispatch — reset backoff to base interval.
        this.streamingStallCount = 0;
        this.streamingNextDelayMs = this.streamingIntervalBaseMs;

        this.streamingTaskInFlight = true;
        const taskId = `s${++this.taskCounter}`;
        this.streamingTaskId = taskId;
        // Slice so the posted view is decoupled from the live VAD buffer;
        // structured clone (utilityProcess IPC) copies it -- no transfer
        // list (MessagePortMain transfers accept only MessagePortMain).
        const copy = open.samples.slice();
        this.worker.postMessage(
            { type: 'transcribe', taskId, audio: copy, language: this.language, streaming: true }
        );
    }

    private recordStreamingStall(): void {
        this.streamingStallCount++;
        // After 3 consecutive stalls, exponentially back off so we stop
        // spinning while the worker is processing a slow model. Reset only
        // happens on a real dispatch.
        if (this.streamingStallCount >= 3) {
            this.streamingNextDelayMs = Math.min(
                LocalWhisperSTT.STREAMING_INTERVAL_MAX_MS,
                this.streamingNextDelayMs * 2
            );
        }
    }

    /**
     * LocalAgreement-2: commit the longest common prefix between the previous
     * partial and this one. The first partial of a segment seeds the
     * baseline (no emit — agreement requires two passes). Subsequent passes
     * emit only the *new* committed text as an interim transcript.
     */
    private handleStreamingPartial(text: string): void {
        this.streamingTaskInFlight = false;
        // Worker just became free → recover from any backoff state so the
        // next dispatch fires at the base interval instead of waiting out
        // the doubled delay scheduled while the worker was busy.
        this.streamingStallCount = 0;
        this.streamingNextDelayMs = this.streamingIntervalBaseMs;

        const cleaned = filterHallucination(text);
        if (!cleaned) return;

        // Streaming-class models (Moonshine) produce stable, deterministic
        // output — emit each partial directly. Skipping LA-2's two-pass
        // confirmation cuts an entire tick of latency (~750ms) off the
        // first-text time. The trade-off is occasional flicker on the last
        // word as the model refines, but partial transcripts already carry
        // confidence=0.7 to signal "may change" to consumers.
        if (this.skipAgreement) {
            // Skip duplicate emits when the model produces identical text
            // for consecutive ticks (stable utterance, no new audio).
            if (cleaned !== this.lastEmittedText) {
                this.lastEmittedText = cleaned;
                this.recordFirstPartialLatencyOnce();
                this.emit('transcript', {
                    text: cleaned.trim(),
                    isFinal: false,
                    confidence: 0.7,
                });
            }
            return;
        }

        // LocalAgreement-2 path (Whisper / Distil-Whisper): need two
        // overlapping passes to converge on a stable committed prefix.
        if (this.lastPartialText === '') {
            this.lastPartialText = cleaned;
            return;
        }

        const agreed = this.longestCommonPrefix(this.lastPartialText, cleaned);
        this.lastPartialText = cleaned;

        if (agreed.length > this.lastEmittedText.length) {
            this.lastEmittedText = agreed;
            this.recordFirstPartialLatencyOnce();
            this.emit('transcript', {
                text: this.lastEmittedText.trim(),
                isFinal: false,
                confidence: 0.7,
            });
        }
    }

    private recordFirstPartialLatencyOnce(): void {
        if (this.segmentOpenedAt > 0 && this.firstPartialEmittedForSegment !== this.trackedSegmentId) {
            const dt = performance.now() - this.segmentOpenedAt;
            if (dt > 0 && dt < LocalWhisperSTT.LATENCY_MAX_MS) {
                this.recordLatency(this.firstPartialLatencies, dt);
            }
            this.firstPartialEmittedForSegment = this.trackedSegmentId;
        }
    }

    /* ──────────────── Latency telemetry helpers ──────────────── */

    private recordLatency(arr: number[], ms: number): void {
        arr.push(ms);
        if (arr.length > LocalWhisperSTT.LATENCY_WINDOW) arr.shift();
        this.latencyLogCounter++;
        if (this.latencyLogCounter >= LocalWhisperSTT.LATENCY_LOG_EVERY) {
            this.latencyLogCounter = 0;
            this.logLatencySummary();
        }
    }

    private percentile(sorted: number[], p: number): number {
        if (sorted.length === 0) return 0;
        const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
        return Math.round(sorted[idx]);
    }

    private logLatencySummary(): void {
        const fp = [...this.firstPartialLatencies].sort((a, b) => a - b);
        const fn = [...this.finalLatencies].sort((a, b) => a - b);
        const fmt = (s: number[]) => s.length === 0
            ? 'n=0'
            : `n=${s.length} p50=${this.percentile(s, 50)}ms p95=${this.percentile(s, 95)}ms p99=${this.percentile(s, 99)}ms`;
        const channelTag = this.channelLabel ? `:${this.channelLabel}` : '';
        console.log(`[LocalWhisperSTT/${this.modelId.split('/').pop()}${channelTag}] latency · first-partial: ${fmt(fp)} · final: ${fmt(fn)}`);
    }

    /** Snapshot for UI / IPC. */
    public getLatencyStats(): { firstPartial: { count: number; p50: number; p95: number; p99: number }; final: { count: number; p50: number; p95: number; p99: number } } {
        const fp = [...this.firstPartialLatencies].sort((a, b) => a - b);
        const fn = [...this.finalLatencies].sort((a, b) => a - b);
        return {
            firstPartial: { count: fp.length, p50: this.percentile(fp, 50), p95: this.percentile(fp, 95), p99: this.percentile(fp, 99) },
            final:        { count: fn.length, p50: this.percentile(fn, 50), p95: this.percentile(fn, 95), p99: this.percentile(fn, 99) },
        };
    }

    private longestCommonPrefix(a: string, b: string): string {
        if (!a || !b) return '';
        const len = Math.min(a.length, b.length);
        let i = 0;
        while (i < len && a[i] === b[i]) i++;
        // Snap back to a word boundary ONLY when we've split mid-word — i.e.
        // both sides of position i are non-whitespace. Without this guard the
        // snap-back walked through the entire prefix and produced ''.
        if (i < a.length && /\S/.test(a[i]) && i > 0 && /\S/.test(a[i - 1])) {
            while (i > 0 && /\S/.test(a[i - 1])) i--;
        }
        return a.slice(0, i);
    }

    private resetAgreementState(): void {
        this.lastPartialText = '';
        this.lastEmittedText = '';
        // Invalidate any in-flight streaming task so its late `partial`
        // response is dropped by the taskId guard below instead of mutating
        // the next segment's agreement baseline.
        this.streamingTaskId = null;
    }

    /* ──────────────── Final segment dispatch ──────────────── */

    private dispatchFinal(audio: Float32Array): void {
        if (!this.worker && !this.pendingSpawn) {
            this.trace(`dispatchFinal EARLY-RETURN reason=no-worker samples=${audio.length}`);
            return;
        }

        // A final pass closes the streaming window — clear agreement state so
        // the next segment starts clean.
        this.resetAgreementState();
        this.streamingTaskInFlight = false;

        // Every final dispatch — whether sent to the worker immediately or
        // queued in pendingAudio until it's ready — represents a transcript
        // that stop()'s drain logic must wait for. Counted unconditionally
        // (not just while isDrainingFinals) because the worker is routinely
        // still working through a FIFO backlog from earlier in the live
        // session by the time stop() is called (whisper-class models can run
        // well behind real-time under CPU contention).
        this.outstandingFinalCount++;

        if (!this.workerReady) {
            const MAX_PENDING = 500;
            if (this.pendingAudio.length < MAX_PENDING) {
                this.pendingAudio.push({ audio: audio.slice(), retries: 0 });
                this.trace(`QUEUE final reason=worker-not-ready queuePos=${this.pendingAudio.length} outstanding=${this.outstandingFinalCount}`);
            } else {
                console.warn('[LocalWhisperSTT] Pending queue full — dropping oldest segment');
                this.pendingAudio.shift();
                this.pendingAudio.push({ audio: audio.slice(), retries: 0 });
                // The dropped segment's task will never be sent, so it will
                // never produce a result/error to decrement the counter.
                this.outstandingFinalCount = Math.max(0, this.outstandingFinalCount - 1);
                this.trace(`QUEUE full - dropped oldest outstanding=${this.outstandingFinalCount}`);
            }
            return;
        }

        this.sendTranscribe(audio, false);
    }

    /**
     * `retries` is 0 for a first-time dispatch and > 0 when recycleWorker()
     * is requeuing a task that survived a dead worker (see
     * planFinalTaskRecycle / whisperRecycleQueue.mjs). Only non-streaming
     * (final) tasks are tracked in inFlightFinals — streaming ticks are
     * best-effort and never requeued.
     */
    private sendTranscribe(audio: Float32Array, streaming: boolean, retries = 0): void {
        if (!this.worker) return;
        const taskId = `${streaming ? 's' : 't'}${++this.taskCounter}`;
        // 16 samples/ms at the VAD/worker's fixed 16kHz sample rate.
        const audioMs = Math.round(audio.length / 16);
        this.trace(`DISPATCH taskId=${taskId} kind=${streaming ? 'streaming-tick' : 'final'} audioMs=${audioMs}${!streaming && retries > 0 ? ` retry=${retries}` : ''}`);
        if (!streaming) {
            this.inFlightFinals.set(taskId, { audio, retries });
        }
        // Structured clone across the utilityProcess boundary copies the
        // Float32Array (transfer lists accept only MessagePortMain, not
        // ArrayBuffers). No explicit copy needed -- the clone happens
        // synchronously at postMessage, and inFlightFinals keeps its own
        // reference for retry-after-recycle.
        this.worker.postMessage(
            { type: 'transcribe', taskId, audio, language: this.language, streaming }
        );
    }

    /* ──────────────── Worker lifecycle ──────────────── */

    private spawnWorker(): void {
        const warm = modelPreloader.takeWarmWorker(this.modelId);
        if (warm) {
            console.log(`[LocalWhisperSTT] Using preloaded warm worker for ${this.modelId}`);
            this.worker = warm;
            this.workerReady = true;
            this.attachWorkerListeners();
            this.flushPending();
            return;
        }
        console.log(`[LocalWhisperSTT] Cold-starting worker for ${this.modelId}`);
        const workerPath = resolveWhisperWorkerPath();
        // Serialize child-process creation against every hard worker kill
        // via the shared workerLifecycleGate (2026-07-19 native-abort fix: a
        // forced kill of a worker mid-DML-inference must never overlap a
        // fresh worker's DML session init on the same GPU). The gate runs
        // the spawn SYNCHRONOUSLY when free -- the overwhelmingly common
        // case -- so this method keeps its synchronous contract; only while
        // a hard kill is actually mid-flight is the spawn deferred.
        let spawnedSync: WhisperWorkerHandle | null = null;
        const spawnPromise = workerLifecycleGate.runExclusive(
            `spawn:whisper[${this.channelLabel || 'unknown'}]`,
            () => {
                const w = spawnWhisperWorkerProcess(workerPath, this.channelLabel || 'unknown');
                spawnedSync = w;
                return w;
            },
        );
        if (spawnedSync) {
            this.adoptColdWorker(spawnedSync);
            return;
        }
        // Deferred path: a hard kill holds the gate. Segments arriving
        // meanwhile queue into pendingAudio (see dispatchFinal's
        // pendingSpawn check) and flush on the new worker's 'ready'.
        this.trace('SPAWN deferred reason=lifecycle-gate-held');
        this.pendingSpawn = spawnPromise;
        spawnPromise.then((w) => {
            const stillWanted = this.pendingSpawn === spawnPromise && this.isActive && !this.worker;
            this.pendingSpawn = null;
            if (!stillWanted) {
                // Session stopped (or another worker appeared) while this
                // spawn waited. The child was just forked and has no ORT
                // session yet (init is only posted on adoption), so a plain
                // OS kill is safe here.
                try { (w as WhisperWorkerHandle).kill(); } catch { /* already dead */ }
                return;
            }
            this.trace('SPAWN completed after gate wait');
            this.adoptColdWorker(w as WhisperWorkerHandle);
        }).catch((err) => {
            if (this.pendingSpawn === spawnPromise) this.pendingSpawn = null;
            console.error('[LocalWhisperSTT] Deferred worker spawn failed:', err);
        });
    }

    private adoptColdWorker(w: WhisperWorkerHandle): void {
        this.worker = w;
        this.attachWorkerListeners();
        this.worker.postMessage(buildWorkerInitMessage(this.modelId));
    }

    private attachWorkerListeners(): void {
        if (!this.worker) return;
        const attachedWorker = this.worker;

        // PROCESS ISOLATION payoff: a native crash inside the worker (DML
        // device-removal, ORT abort) now kills only the CHILD process. The
        // host sees 'exit' and recovers the channel instead of dying with
        // it. Guarded on identity: exits from already-replaced/reaped
        // workers are stale and ignored (their listeners are detached at
        // recycle/termination time as well -- double defense).
        attachedWorker.on('exit', (code: number) => {
            this.handleUnexpectedWorkerExit(attachedWorker, code);
        });

        this.worker.on('message', (msg: WorkerOutMessage) => {
            // [STTTRACE] Log every worker message as received, before any
            // filtering/drop logic runs, so drops can be correlated with
            // what actually arrived from the worker.
            this.trace(`WORKER_MSG type=${msg.type} taskId=${(msg as any).taskId ?? 'n/a'} textLen=${(msg as any).text?.length ?? 0}`);

            if (msg.type === 'ready') {
                this.workerReady = true;
                this.flushPending();
                return;
            }

            // After stop(), allow only the explicitly flushed final segments'
            // outcomes to return during the drain window; partials and
            // unrelated worker messages remain ignored on a torn-down
            // instance. 'error' is included alongside 'result' (not just
            // 'result') because a final can fail (including via a
            // pipe()-timeout that triggers recycleWorker() below) just as
            // easily post-stop as pre-stop -- dropping that message would
            // leave outstandingFinalCount permanently non-zero, hanging
            // stop()'s drain until the 90s waitForDrain cap for a task that
            // will never resolve (the exact accounting-leak this class's
            // recycle-on-timeout path exists to avoid).
            if (!this.isActive && !(this.isDrainingFinals && (msg.type === 'result' || msg.type === 'error'))) {
                this.trace(`DROP taskId=${(msg as any).taskId ?? 'n/a'} reason=inactive-not-draining isActive=${this.isActive} isDrainingFinals=${this.isDrainingFinals}`);
                return;
            }

            if (msg.type === 'partial') {
                // Drop partials whose segment has already been finalized — the
                // agreement baseline is reset on every final dispatch and the
                // taskId is invalidated, so a late partial would otherwise
                // corrupt the next segment.
                if (msg.taskId !== this.streamingTaskId) {
                    this.trace(`DROP taskId=${msg.taskId} reason=stale-partial expectedTaskId=${this.streamingTaskId}`);
                    this.streamingTaskInFlight = false;
                    return;
                }
                this.handleStreamingPartial(msg.text);
            } else if (msg.type === 'result') {
                const text = filterHallucination(msg.text);
                let latencyMs: number | null = null;
                if (text) {
                    if (this.segmentOpenedAt > 0) {
                        const dt = performance.now() - this.segmentOpenedAt;
                        if (dt > 0 && dt < LocalWhisperSTT.LATENCY_MAX_MS) {
                            this.recordLatency(this.finalLatencies, dt);
                            latencyMs = Math.round(dt);
                        }
                    }
                    this.trace(`RESULT taskId=${msg.taskId} latencyMs=${latencyMs ?? 'NA'} textLen=${text.length} -> emit`);
                    this.emit('transcript', { text, isFinal: true, confidence: 0.9 });
                } else {
                    this.trace(`DROP taskId=${msg.taskId} reason=hallucination-or-empty rawTextLen=${msg.text?.length ?? 0}`);
                }
                // Reset segment timer regardless of emit (silent finals also close
                // the segment). Next write() that opens a fresh VAD segment will
                // re-stamp via the segment-id check.
                this.segmentOpenedAt = 0;
                // 'result' messages only ever come from final (non-streaming)
                // transcribes, so this always corresponds to a dispatchFinal
                // increment — decrement unconditionally (not just while
                // isDrainingFinals) so the count stays accurate for whenever
                // stop() eventually runs.
                this.inFlightFinals.delete(msg.taskId);
                this.outstandingFinalCount = Math.max(0, this.outstandingFinalCount - 1);
                if (this.isDrainingFinals && this.outstandingFinalCount === 0 && this.pendingAudio.length === 0 && this.worker) {
                    this.beginWorkerTermination(this.worker);
                }
            } else if (msg.type === 'error') {
                console.error('[LocalWhisperSTT] Worker error:', msg.message);
                this.trace(`WORKER_ERROR taskId=${msg.taskId ?? 'n/a'} message=${msg.message}`);
                // Track whether this error already tore the worker down via the
                // normal drain-completion path, so recycleWorker() below doesn't
                // redundantly terminate/replace a worker we're discarding anyway.
                let workerTornDownByDrain = false;
                const isTimeoutError = msg.message.includes('timed out after');
                const isFinalTask = !!msg.taskId?.startsWith('t');
                // Timeout errors on a final task are handled ENTIRELY by
                // recycleWorker() below -- it re-plans every task still in
                // inFlightFinals, INCLUDING this one (see
                // planFinalTaskRecycle / whisperRecycleQueue.mjs), deciding
                // retry vs. drop with its own outstandingFinalCount
                // reconciliation. Reconciling the count here too would
                // double-count this task.
                if (isFinalTask && !isTimeoutError) {
                    this.inFlightFinals.delete(msg.taskId);
                    this.outstandingFinalCount = Math.max(0, this.outstandingFinalCount - 1);
                    if (this.isDrainingFinals && this.outstandingFinalCount === 0 && this.pendingAudio.length === 0 && this.worker) {
                        this.beginWorkerTermination(this.worker);
                        workerTornDownByDrain = true;
                    }
                }
                // If the failed task was the in-flight streaming one, unblock
                // the loop so the next tick can fire.
                if (msg.taskId && msg.taskId === this.streamingTaskId) {
                    this.streamingTaskInFlight = false;
                    this.streamingTaskId = null;
                    // Worker is free again; reset backoff so next tick is prompt.
                    this.streamingStallCount = 0;
                    this.streamingNextDelayMs = this.streamingIntervalBaseMs;
                }
                if (msg.message.includes('Failed to load model')) {
                    const isOnnxSymbolError = msg.message.includes('Symbol not found')
                        || msg.message.includes('__ZNSt3__18to_charsEPcS0_d')
                        || msg.message.includes('libonnxruntime');
                    this.emit('error', new Error(
                        isOnnxSymbolError
                            ? 'Local Whisper is not supported on macOS 12 (Monterey) or earlier. Please upgrade to macOS 13 Ventura or later, or use a cloud STT provider.'
                            : 'Local Whisper model not found. Please download a model in Settings → Audio.'
                    ));
                }
                // pipe()-timeout errors (see raceWithTimeout in whisperWorker.ts)
                // indicate a poisoned pipeline: the SAME worker keeps hanging on
                // every subsequent transcribe. Recycle it so later segments run
                // against a fresh, working pipeline instead of silently losing
                // text forever (see recycleWorker() for the cap/fallback).
                if (!workerTornDownByDrain && isTimeoutError) {
                    this.recycleWorker(msg.taskId);
                }
            }
        });

        this.worker.on('error', (err) => {
            const isOnnxSymbolError = err.message.includes('Symbol not found')
                || err.message.includes('to_chars')
                || err.message.includes('libonnxruntime');
            if (isOnnxSymbolError) {
                this.emit('error', new Error(
                    'Local Whisper is not supported on macOS 12 (Monterey) or earlier. Please upgrade to macOS 13 Ventura or later, or use a cloud STT provider.'
                ));
            } else {
                this.emit('error', err);
            }
        });
    }

    private flushPending(): void {
        // Push the cached prompt to the worker FIRST so the queued transcribes
        // see the bias on their initial run (worker honors the latest cached
        // prompt for whichever transcribe arrives next).
        this.maybePushPromptToWorker();
        const queued = this.pendingAudio.splice(0);
        queued.forEach(item => this.sendTranscribe(item.audio, false, item.retries));
        if (this.isDrainingFinals && queued.length === 0 && this.outstandingFinalCount === 0 && this.worker) {
            this.beginWorkerTermination(this.worker);
        }
    }

    private beginWorkerTermination(w: WhisperWorkerHandle): void {
        // Every path that reaches here represents "no more outstanding final
        // work" for this instance (either stop() found nothing to drain, or
        // the last queued/in-flight final just resolved/errored). Emit
        // unconditionally so waitForDrain() below always observes the
        // transition, even if nobody happened to be draining.
        this.emit('drained');
        this.worker = null;
        this.workerReady = false;
        this.isDrainingFinals = false;
        this.outstandingFinalCount = 0;
        this.inFlightFinals.clear();
        // Reset the sent-prompt tracker: a future spawnWorker call will get a
        // fresh worker with empty cache, so we must re-push on next ready.
        this.contextPromptSentToWorker = '';
        // Detach ALL of this instance's listeners (including the
        // unexpected-exit handler) -- the reaper owns the worker now.
        w.removeAllListeners('message');
        w.removeAllListeners('error');
        w.removeAllListeners('exit');
        // Drained worker: cooperative shutdown (clean ORT/DML disposal +
        // self-exit); OS-level kill() fallback after grace, serialized
        // against spawns via the lifecycle gate (see workerReaper.mjs).
        graceTerminateWorker(w, {
            label: `whisper[${this.channelLabel || 'unknown'}]-drained`,
            graceMs: this.workerReapGraceMs,
            gate: workerLifecycleGate,
        });
    }

    /**
     * PROCESS ISOLATION payoff (attempt 2, run-4 evidence): a native crash
     * inside the whisper child (DML device-removal, ORT abort -- previously
     * fatal to the whole app under worker_threads) now surfaces here as an
     * unexpected 'exit' on the ACTIVE worker. Recover the channel exactly
     * like a poisoned-worker recycle -- replan the in-flight finals and
     * respawn -- except there is nothing left to reap (the corpse already
     * exited).
     */
    private handleUnexpectedWorkerExit(w: WhisperWorkerHandle, code: number): void {
        if (this.worker !== w) return; // stale exit from a replaced/reaped worker
        console.error(`[LocalWhisperSTT] Worker process exited unexpectedly (code=${code}) -- crash isolated to the child; recovering channel`);
        this.trace(`WORKER_EXIT_UNEXPECTED code=${code}`);
        this.recycleWorker(undefined, { workerAlreadyExited: true });
    }

    /**
     * Recover from a poisoned worker after a pipe()-timeout error. Unlike
     * beginWorkerTermination (which represents "this instance is done and
     * won't need a worker again"), this is "this worker is broken but the
     * session is still live" -- detach it, spawn a replacement, and hand
     * the dead worker to the graceful reaper (graceTerminateWorker /
     * workerReaper.mjs): cooperative 'shutdown' message first, hard
     * terminate() only after a bounded grace window.
     *
     * WHY NOT TERMINATE IMMEDIATELY (2026-07-19 native abort, exit
     * 0xFFFF7003): the timed-out pipe() call is usually STILL executing
     * natively on the dead worker's libuv threadpool (onnxruntime-node
     * DirectML EP) -- the raceWithTimeout only unblocks the FIFO, it cannot
     * cancel the native call. worker_threads' terminate() tears the thread
     * down mid-DML-inference, which aborts the whole process, especially
     * while the replacement worker's DML session init races the teardown on
     * the same GPU device. The reaper + workerLifecycleGate remove both
     * halves of that collision.
     *
     * Any final segments that arrive before the fresh worker reports
     * 'ready' fall through dispatchFinal's existing !workerReady branch
     * into pendingAudio, then get flushed to the NEW worker by
     * flushPending() -- no separate re-dispatch logic needed.
     *
     * Capped at MAX_WORKER_RECYCLES per session/channel: if the environment
     * is systemically broken (e.g. every worker hangs), recycling forever
     * would just churn ~7s model reloads without ever producing text. Past
     * the cap we fall back to the pre-fix behavior (timeout-and-drop on the
     * same worker) so a broken environment fails the same way it always did
     * rather than looping.
     *
     * @param timedOutTaskId The task whose pipe()-timeout triggered this
     *   recycle -- its native call is presumed still unsettled on the dead
     *   worker (crash-validation instrumentation).
     * @param opts.workerAlreadyExited The child process is already gone
     *   (unexpected 'exit' -- an isolated native crash); replan/respawn as
     *   usual but there is no corpse to reap.
     */
    private recycleWorker(timedOutTaskId?: string, opts: { workerAlreadyExited?: boolean } = {}): void {
        if (this.workerRecycleCount >= LocalWhisperSTT.MAX_WORKER_RECYCLES) {
            this.trace(`WORKER_RECYCLE_SKIPPED reason=max-recycles-reached count=${this.workerRecycleCount}`);
            return;
        }
        // Zombie-cap guard: with MAX_LEAKED_ZOMBIES killed-but-never-exited
        // corpses already leaked, refuse to stack another worker process on
        // top (each corpse may still pin GPU/CPU resources). Fall back to
        // the pre-fix timeout-and-drop behavior -- degraded transcription,
        // but the pipeline is never blocked and no 4th corpse is created.
        if (this.zombieLeakCount() >= MAX_LEAKED_ZOMBIES) {
            this.trace(`WORKER_RECYCLE_SKIPPED reason=zombie-cap-reached leaked=${this.zombieLeakCount()}`);
            return;
        }
        this.workerRecycleCount++;
        this.trace(`WORKER_RECYCLE reason=${opts.workerAlreadyExited ? 'unexpected-exit' : 'transcribe-timeout'} count=${this.workerRecycleCount}`);

        const dead = this.worker;
        this.worker = null;
        this.workerReady = false;
        // Any in-flight streaming task on the dead worker will never respond.
        this.streamingTaskInFlight = false;
        this.streamingTaskId = null;
        // Fresh worker gets a fresh (empty) prompt cache -- must re-push on ready.
        this.contextPromptSentToWorker = '';
        if (dead) {
            // Detach ALL of this instance's listeners (including the
            // unexpected-exit handler); the reaper (below) attaches its own
            // private ones. Reaping happens AFTER the replacement spawn so
            // the channel is never worker-less for longer than the spawn
            // itself.
            dead.removeAllListeners('message');
            dead.removeAllListeners('error');
            dead.removeAllListeners('exit');
        }

        // Re-home or drop every final-transcribe task that was already
        // dispatched to the dead worker and will never receive a
        // result/error now that it's gone (see replanInFlightFinals).
        this.replanInFlightFinals();

        if (this.isActive) {
            this.spawnWorker();
        }

        if (dead && !opts.workerAlreadyExited) {
            // Crash-validation instrumentation: the timed-out task's native
            // pipe() is presumed still unsettled on this worker (see the
            // worker-side [WhisperWorker][pipe] SETTLED-AFTER-TIMEOUT line
            // for ground truth).
            this.trace(`WORKER_RECYCLE_REAP graceMs=${this.workerReapGraceMs} unsettledPipeTaskId=${timedOutTaskId ?? 'unknown'}`);
            graceTerminateWorker(dead, {
                label: `whisper[${this.channelLabel || 'unknown'}]-recycle`,
                graceMs: this.workerReapGraceMs,
                gate: workerLifecycleGate,
            });
        }

        if (!this.isActive && this.isDrainingFinals && this.outstandingFinalCount === 0 && this.pendingAudio.length === 0) {
            // Session already stopped (isActive false) and, after
            // replanInFlightFinals reconciled everything, nothing is left
            // outstanding -- no replacement worker will ever be spawned to
            // process a requeue, so let the drain complete now instead of
            // hanging until waitForDrain's cap expires.
            this.isDrainingFinals = false;
            this.emit('drained');
        }
    }

    /**
     * Decide the fate of every final-transcribe task that was already
     * dispatched to the just-terminated worker (tracked in inFlightFinals)
     * and will never receive a result/error now that it's gone -- the
     * "recycle loses in-flight finals" bug. The decision is made PURELY by
     * planFinalTaskRecycle (whisperRecycleQueue.mjs, unit-tested in
     * isolation); this method only applies it:
     *   - toRetry: audio moves back into pendingAudio (flushed to the
     *     replacement worker once it reports 'ready' via the existing
     *     flushPending() path -- no separate re-dispatch machinery needed).
     *   - toDrop: outstandingFinalCount is decremented so stop()'s drain
     *     can still converge instead of waiting forever for a task that
     *     will never resolve.
     */
    private replanInFlightFinals(): void {
        // If no replacement worker will ever be spawned (session already
        // stopped), anything still sitting in pendingAudio from an earlier
        // not-yet-ready window is equally unrecoverable -- nothing will
        // ever flush it. Drop it here too so drain doesn't hang on it.
        if (!this.isActive && this.pendingAudio.length > 0) {
            this.outstandingFinalCount = Math.max(0, this.outstandingFinalCount - this.pendingAudio.length);
            this.pendingAudio = [];
        }

        if (this.inFlightFinals.size === 0) return;

        const tasks = Array.from(this.inFlightFinals.entries()).map(([taskId, entry]) => ({
            taskId,
            audio: entry.audio,
            retries: entry.retries,
        }));
        this.inFlightFinals.clear();

        const { toRetry, toDrop } = planFinalTaskRecycle(tasks, { willRespawnWorker: this.isActive }) as {
            toRetry: Array<{ taskId: string; audio: Float32Array; retries: number }>;
            toDrop: Array<{ taskId: string; audio: Float32Array; retries: number; reason: string }>;
        };

        for (const task of toDrop) {
            this.trace(`WORKER_RECYCLE_DROP taskId=${task.taskId} retries=${task.retries} reason=${task.reason}`);
            this.outstandingFinalCount = Math.max(0, this.outstandingFinalCount - 1);
        }

        if (toRetry.length > 0) {
            // Prepend so retried tasks (dispatched before the recycle) are
            // sent ahead of anything that arrives afterward, preserving
            // original order. In practice pendingAudio is empty here (the
            // worker was ready right up until the timeout), but this stays
            // correct even if that invariant is ever violated.
            this.pendingAudio = [
                ...toRetry.map(t => ({ audio: t.audio, retries: t.retries })),
                ...this.pendingAudio,
            ];
        }
    }
}
