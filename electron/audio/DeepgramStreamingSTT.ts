/**
 * DeepgramStreamingSTT - SDK-based streaming Speech-to-Text using Deepgram Nova-3
 *
 * Uses @deepgram/sdk v3 (listen.live) instead of raw WebSocket.
 * Implements the same EventEmitter interface as GoogleSTT:
 *   Events: 'transcript' ({ text, isFinal, confidence }), 'error' (Error)
 *   Methods: start(), stop(), write(chunk), setSampleRate(), setAudioChannelCount()
 */

import { EventEmitter } from 'events';
import { RECOGNITION_LANGUAGES } from '../config/languages';
import { UtteranceCoalescer, DEFAULT_UTTERANCE_TIMEOUT_MS } from './utteranceCoalescer.mjs';
import { FinalizationGuard } from './finalizationGuard.mjs';

const RECONNECT_BASE_DELAY_MS = 1000;
const RECONNECT_MAX_DELAY_MS = 30000;
const RECONNECT_MAX_ATTEMPTS = 10;
const KEEPALIVE_INTERVAL_MS = 8000;
// Host tick cadence for the finalize watchdog (the guard itself decides at
// DEFAULT_FINALIZE_WATCHDOG_MS; ticking at 2.5s bounds detection latency to
// ~10-12.5s into a stall). See finalizationGuard.mjs for the full rationale.
const FINALIZE_WATCHDOG_TICK_MS = 2500;

export class DeepgramStreamingSTT extends EventEmitter {
    private apiKey: string;
    private channel: string; // 'system' | 'mic' | 'unknown' -- disambiguates concurrent streams in logs
    private live: any = null;
    private isActive = false;
    private shouldReconnect = false;
    private isOpen = false; // tracks whether SDK connection is in OPEN state

    private sampleRate = 16000;
    private numChannels = 1;
    private languageCode = 'en';

    private reconnectAttempts = 0;
    private reconnectTimer: NodeJS.Timeout | null = null;
    // 5s post-connect timer that resets reconnectAttempts so a clean
    // session doesn't inherit the prior session's backoff counter. The
    // setTimeout used to be untracked — its handle was thrown away —
    // which meant stop() could not cancel it. If stop()/restart fired
    // within the 5s window, the orphan timer would fire on the NEXT
    // session and clobber its reconnectAttempts to 0, defeating the
    // exponential backoff cap on a rapid-reconnect storm.
    private stabilityTimer: NodeJS.Timeout | null = null;
    private keepAliveInterval: NodeJS.Timeout | null = null;
    private buffer: Buffer[] = [];
    private isConnecting = false;
    // Opt-in provider diarization (#3). When on, Deepgram returns a per-word `speaker`
    // index; we surface it as a canonical speakerId on the transcript event so multiple
    // remote speakers can be distinguished. Default OFF — must never destabilize the
    // realtime path for users who don't enable it.
    private diarize = false;

    // ─── Fail-loud diagnostics (30s summaries) ────────────────────────────
    // Lets one real meeting distinguish: audio sent but no finals (server VAD
    // dropping it) vs nothing sent (client gate/capture) vs frequent
    // reconnects (network/server instability). Mirrors the diagnostics that
    // used to live in the (now-removed) managed relay provider so this, the
    // new default, has the same operator visibility.
    private chunksSent = 0;
    // finalsCount now counts EMITTED (coalesced) utterances -- the actual
    // transcript rows produced -- not raw is_final buffer-boundary fragments.
    // rawFinalsCount preserves the old raw-fragment count for diagnosing the
    // provider's own finalization cadence independent of our coalescing.
    private finalsCount = 0;
    private rawFinalsCount = 0;
    private partialsCount = 0;
    private lastFinalAt = 0;
    private closeEventCount = 0;
    private summaryTimer: NodeJS.Timeout | null = null;
    private readonly SUMMARY_INTERVAL_MS = 30_000;

    // Utterance coalescing (2026-07-20 transcript-quality fix): buffers
    // is_final fragments (Deepgram's arbitrary ~3-5s buffer-boundary finals)
    // until a REAL end-of-utterance signal arrives (speech_final on a
    // result, the UtteranceEnd event, a speaker change, or -- as a last
    // resort -- this safety timeout). See utteranceCoalescer.mjs for the
    // full design rationale.
    private coalescer: UtteranceCoalescer = new UtteranceCoalescer();
    private utteranceTimeoutTimer: NodeJS.Timeout | null = null;

    // Finalization guard (2026-07-27 silent-transcript-deletion fix): Deepgram
    // can stall its is_final stream for 30s+ while interims keep growing, then
    // re-decode the window and emit a final that silently drops most of it
    // (~66 words lost in the incident meeting). Layer 1: force finalize() when
    // finals stall while interims grow. Layer 2: when a final is drastically
    // shorter than the window's own longest interim, substitute the interim
    // text. See finalizationGuard.mjs for the full design rationale.
    private finalizationGuard: FinalizationGuard = new FinalizationGuard();
    private finalizeWatchdogTimer: NodeJS.Timeout | null = null;

    constructor(apiKey: string, channel: string = 'unknown') {
        super();
        this.apiKey = apiKey;
        this.channel = channel;
    }

    private summaryLine(): string {
        const lastFinalAge = this.lastFinalAt ? `${Math.round((Date.now() - this.lastFinalAt) / 1000)}s ago` : 'never';
        return `sent=${this.chunksSent} finals=${this.finalsCount} rawFinals=${this.rawFinalsCount} partials=${this.partialsCount} lastFinalAge=${lastFinalAge} closes=${this.closeEventCount}`;
    }

    private startSummaryTimer(): void {
        if (this.summaryTimer) return;
        this.summaryTimer = setInterval(() => {
            console.log(`[DeepgramSTT:${this.channel}] 30s summary: ${this.summaryLine()}`);
        }, this.SUMMARY_INTERVAL_MS);
    }

    private stopSummaryTimer(): void {
        if (this.summaryTimer) {
            clearInterval(this.summaryTimer);
            this.summaryTimer = null;
        }
    }

    /** Enable/disable provider diarization. Restarts the stream if active (it's a connect param). */
    public setDiarization(enabled: boolean): void {
        if (this.diarize === enabled) return;
        this.diarize = enabled;
        console.log(`[DeepgramStreaming] Diarization ${enabled ? 'enabled' : 'disabled'}`);
        if (this.isActive) this.restartStream();
    }

    public setSampleRate(rate: number): void {
        if (this.sampleRate === rate) return;
        this.sampleRate = rate;
        console.log(`[DeepgramStreaming] Sample rate set to ${rate}`);
        if (this.isActive) this.restartStream();
    }

    public setAudioChannelCount(count: number): void {
        if (this.numChannels === count) return;
        this.numChannels = count;
        console.log(`[DeepgramStreaming] Channel count set to ${count}`);
        if (this.isActive) this.restartStream();
    }

    public setRecognitionLanguage(key: string): void {
        if (key === 'auto') {
            if (this.languageCode === 'multi') return;
            this.languageCode = 'multi';
            console.log('[DeepgramStreaming] Language set to multilingual (multi)');
            if (this.isActive) this.restartStream();
            return;
        }
        const config = RECOGNITION_LANGUAGES[key];
        if (config && this.languageCode !== config.iso639) {
            this.languageCode = config.iso639;
            console.log(`[DeepgramStreaming] Language set to ${this.languageCode}`);
            if (this.isActive) this.restartStream();
        }
    }

    public setCredentials(_path: string): void { }

    private restartStream(): void {
        console.log('[DeepgramStreaming] Restarting due to config change...');
        this.stop();
        this.start();
    }

    public start(): void {
        if (this.isActive) return;
        this.isActive = true;
        this.shouldReconnect = true;
        this.reconnectAttempts = 0;
        this.chunksSent = 0;
        this.finalsCount = 0;
        this.rawFinalsCount = 0;
        this.partialsCount = 0;
        this.lastFinalAt = 0;
        this.closeEventCount = 0;
        // Fresh coalescer per session -- no residual pending buffer/speaker
        // state should ever leak from a prior session into a new one.
        this.coalescer = new UtteranceCoalescer();
        // Fresh guard per session for the same reason -- no stale maxInterim/
        // stall-window state may leak across sessions.
        this.finalizationGuard = new FinalizationGuard();
        this.clearUtteranceTimeout();
        this.startSummaryTimer();
        this.connect();
    }

    public stop(): void {
        // Flush any trailing coalesced utterance BEFORE tearing anything else
        // down, so the speaker's last sentence of the meeting is never lost
        // just because no speech_final/UtteranceEnd arrived before Stop.
        this.flushPendingUtterance();

        this.shouldReconnect = false;
        this.clearTimers();
        this.stopSummaryTimer();

        if (this.live) {
            try {
                this.live.requestClose();
            } catch {
                // ignore errors during shutdown
            }
            this.live = null;
        }

        this.isActive = false;
        this.isConnecting = false;
        this.isOpen = false;
        this.buffer = [];
        console.log(`[DeepgramStreaming:${this.channel}] Stopped. Session summary: ${this.summaryLine()}`);
    }

    public finalize(): void {
        if (!this.isActive || !this.isOpen || !this.live) return;
        try {
            this.live.finalize();
            console.log('[DeepgramStreaming] Sent Finalize to flush server buffer');
        } catch (err: any) {
            console.error('[DeepgramStreaming] Finalize failed:', err?.message);
        }
    }

    public write(chunk: Buffer): void {
        if (!this.isActive) return;

        if (!this.isOpen) {
            this.buffer.push(chunk);
            if (this.buffer.length > 500) this.buffer.shift();

            if (!this.isConnecting && this.shouldReconnect && !this.reconnectTimer) {
                this.connect();
            }
            return;
        }

        try {
            this.live.send(chunk);
            this.chunksSent++;
        } catch (err: any) {
            console.error('[DeepgramStreaming] Send error:', err?.message);
        }
    }

    private connect(): void {
        if (this.isConnecting) return;
        this.isConnecting = true;

        console.log(`[DeepgramStreaming] Connecting (rate=${this.sampleRate}, ch=${this.numChannels}, lang=${this.languageCode})...`);

        try {
            const { createClient, LiveTranscriptionEvents } = require('@deepgram/sdk');

            const deepgram = createClient(this.apiKey);

            this.live = deepgram.listen.live({
                model: 'nova-3',
                language: this.languageCode,
                smart_format: true,
                interim_results: true,
                encoding: 'linear16',
                sample_rate: this.sampleRate,
                channels: this.numChannels,
                endpointing: 300,
                utterance_end_ms: 1000,
                vad_events: true,
                // Opt-in: ask Deepgram to tag each word with a speaker index.
                ...(this.diarize ? { diarize: true } : {}),
            });

            this.live.on(LiveTranscriptionEvents.Open, () => {
                this.isConnecting = false;
                this.isOpen = true;
                console.log('[DeepgramStreaming] Connected');

                // Register Transcript inside Open per SDK README pattern
                this.live.on(LiveTranscriptionEvents.Transcript, (data: any) => {
                    try {
                        const alt = data.channel?.alternatives?.[0];
                        // Default to '' (not undefined) -- an empty-but-final fragment with
                        // speech_final=true must still reach the coalescer so it can flush
                        // whatever real content is already pending. The old `if (!transcript)
                        // return;` guard here silently ate that flush signal.
                        const transcript: string = alt?.transcript ?? '';
                        const isFinal = data.is_final ?? false;
                        // The REAL end-of-utterance signal (vs is_final's arbitrary ~3-5s
                        // buffer-boundary finalization). Deepgram populates this on results
                        // once its endpointing logic detects a genuine pause.
                        const speechFinal = data.speech_final ?? false;
                        console.log(`[DeepgramStreaming] Transcript event`, { final: isFinal, speechFinal, length: transcript.length });
                        if (isFinal) {
                            this.rawFinalsCount++;
                        } else {
                            this.partialsCount++;
                        }

                        // Finalization guard, layer 2 (final-shrink recovery): if this
                        // is_final demonstrably dropped content that this window's own
                        // interims contained (server-side re-decode splice), feed the
                        // longest interim to the coalescer instead. Lower polish, but
                        // complete -- silently losing ~66 words is strictly worse.
                        let effectiveTranscript = transcript;
                        const guardDecision = this.finalizationGuard.handle({
                            type: isFinal ? 'final' : 'interim',
                            text: transcript,
                            nowMs: Date.now(),
                        });
                        if (guardDecision.substituteText !== undefined) {
                            console.error(`[DeepgramSTT:${this.channel}] FINAL_SHRINK: final=${transcript.trim().length} chars, maxInterim=${guardDecision.substituteText.length} chars — recovering interim text`);
                            effectiveTranscript = guardDecision.substituteText;
                        }
                        // Opt-in diarization: derive the dominant speaker index across the words
                        // in this result and surface it as a canonical id (speaker_<n+1>). Only
                        // emitted when diarize is on AND a numeric speaker index is present, so
                        // the default payload shape is byte-for-byte unchanged for everyone else.
                        let speakerId: string | undefined;
                        if (this.diarize) {
                            const idx = dominantSpeakerIndex(alt?.words);
                            if (idx !== undefined) speakerId = `speaker_${idx + 1}`;
                        }

                        // Per-word audio offsets -> utterance end time (see deepgramWordSpanMs).
                        // NOTE: when the finalization guard substituted interim text above, these
                        // offsets still describe THIS result's words -- timing stays approximately
                        // right even though the text came from an earlier interim.
                        const wordSpan = deepgramWordSpanMs(alt?.words);

                        const output = this.coalescer.handle({
                            type: 'result',
                            text: effectiveTranscript,
                            isFinal,
                            speechFinal,
                            confidence: alt?.confidence ?? 1.0,
                            ...(speakerId ? { speakerId } : {}),
                            nowMs: Date.now(),
                            ...(wordSpan ? { audioStartMs: wordSpan.startMs, audioEndMs: wordSpan.endMs } : {}),
                        });
                        this.emitCoalescerOutput(output);

                        if (isFinal && !output.utterance) {
                            // Fragment buffered, waiting for a real end-of-utterance signal.
                            // Arm the safety timeout so a speaker trailing off without a
                            // speech_final/UtteranceEnd ever arriving doesn't strand it forever.
                            this.armUtteranceTimeout();
                        }
                    } catch (err) {
                        console.error('[DeepgramStreaming] Parse error:', err);
                    }
                });

                // UtteranceEnd fires from Deepgram's endpointing/utterance_end_ms logic
                // independent of is_final/speech_final on Transcript results -- the other
                // half of the real end-of-utterance signal this fix wires up.
                this.live.on(LiveTranscriptionEvents.UtteranceEnd, (_data: any) => {
                    try {
                        const output = this.coalescer.handle({ type: 'utteranceEnd', nowMs: Date.now() });
                        this.emitCoalescerOutput(output);
                    } catch (err) {
                        console.error('[DeepgramStreaming] UtteranceEnd handling error:', err);
                    }
                });

                // Flush buffered audio
                const buffered = this.buffer.splice(0);
                for (const chunk of buffered) {
                    try { this.live?.send(chunk); } catch { }
                }
                if (buffered.length > 0) {
                    console.log(`[DeepgramStreaming] Flushed ${buffered.length} buffered chunks`);
                }

                // SDK keepAlive() every 8s prevents idle timeout (per Deepgram docs)
                this.keepAliveInterval = setInterval(() => {
                    if (this.isOpen) {
                        try { this.live?.keepAlive(); } catch { }
                    }
                }, KEEPALIVE_INTERVAL_MS);

                // Finalization guard, layer 1 (finalize watchdog): tick the pure
                // guard; if finals have stalled >10s while non-empty interims keep
                // arriving, force the server to flush/finalize its buffer while its
                // hypothesis still contains the words. The guard rate-limits to one
                // forced finalize per stalled window (re-armed by the next is_final),
                // and idle silence (no pending interims) never triggers it.
                if (this.finalizeWatchdogTimer) clearInterval(this.finalizeWatchdogTimer);
                this.finalizeWatchdogTimer = setInterval(() => {
                    const decision = this.finalizationGuard.handle({ type: 'timeoutTick', nowMs: Date.now() });
                    if (decision.forceFinalize) {
                        console.error(`[DeepgramSTT:${this.channel}] FINALIZE_WATCHDOG: no is_final for ${Math.round((decision.stalledForMs ?? 0) / 1000)}s while interims growing — forcing finalize`);
                        this.finalize();
                    }
                }, FINALIZE_WATCHDOG_TICK_MS);
                this.finalizeWatchdogTimer.unref?.();

                // Reset backoff only after 5s of stable connection.
                // Tracked on this.stabilityTimer so stop()/clearTimers() can
                // cancel it; otherwise the orphan would fire inside the next
                // session and reset reconnectAttempts mid-backoff.
                if (this.stabilityTimer) clearTimeout(this.stabilityTimer);
                this.stabilityTimer = setTimeout(() => {
                    this.stabilityTimer = null;
                    if (this.isOpen) this.reconnectAttempts = 0;
                }, 5000);
            });

            this.live.on(LiveTranscriptionEvents.Error, (err: any) => {
                console.error('[DeepgramStreaming] Error:', err);
                // Connection is torn down here -- flush any trailing coalesced
                // utterance before it becomes unreachable (no more Transcript/
                // UtteranceEnd events will ever arrive on this dead connection).
                this.flushPendingUtterance();
                this.emit('error', err instanceof Error ? err : new Error(String(err)));
            });

            this.live.on(LiveTranscriptionEvents.Close, (event: any) => {
                const code = event?.code ?? 'unknown';
                const reason = event?.reason || '(empty)';
                this.closeEventCount++;
                console.log(`[DeepgramStreaming:${this.channel}] Closed (code=${code}, reason=${reason}). Session summary: ${this.summaryLine()}`);

                // Same reasoning as the Error handler above: this connection can
                // never deliver another speech_final/UtteranceEnd, so flush now
                // rather than stranding a trailing fragment across a reconnect.
                this.flushPendingUtterance();

                this.isOpen = false;
                this.isConnecting = false;
                this.clearTimers();

                if (this.shouldReconnect && code !== 1000) {
                    this.scheduleReconnect();
                }
            });

        } catch (err: any) {
            console.error('[DeepgramStreaming] Initialization error:', err?.message);
            this.isConnecting = false;
            if (this.shouldReconnect) this.scheduleReconnect();
        }
    }

    private scheduleReconnect(): void {
        if (!this.shouldReconnect) return;

        // Discard stale buffered audio — replaying seconds-old audio on reconnect
        // overwhelms Deepgram's real-time endpoint and causes EPIPE storms.
        this.buffer = [];

        if (this.reconnectAttempts >= RECONNECT_MAX_ATTEMPTS) {
            console.error(`[DeepgramStreaming] Max reconnect attempts reached — giving up`);
            this.emit('error', new Error('DeepgramStreamingSTT: max reconnect attempts exceeded'));
            return;
        }

        const delay = Math.min(
            RECONNECT_BASE_DELAY_MS * Math.pow(2, this.reconnectAttempts),
            RECONNECT_MAX_DELAY_MS
        );
        this.reconnectAttempts++;

        console.log(`[DeepgramStreaming] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts}/${RECONNECT_MAX_ATTEMPTS})...`);

        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (this.shouldReconnect) this.connect();
        }, delay);
    }

    private clearTimers(): void {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.stabilityTimer) {
            clearTimeout(this.stabilityTimer);
            this.stabilityTimer = null;
        }
        if (this.keepAliveInterval) {
            clearInterval(this.keepAliveInterval);
            this.keepAliveInterval = null;
        }
        if (this.finalizeWatchdogTimer) {
            clearInterval(this.finalizeWatchdogTimer);
            this.finalizeWatchdogTimer = null;
        }
        this.clearUtteranceTimeout();
    }

    // ─── Utterance coalescing helpers ──────────────────────────────────────

    /** Cancel the pending-utterance safety timeout, if armed. */
    private clearUtteranceTimeout(): void {
        if (this.utteranceTimeoutTimer) {
            clearTimeout(this.utteranceTimeoutTimer);
            this.utteranceTimeoutTimer = null;
        }
    }

    /**
     * (Re-)arm the safety timeout: if no new is_final fragment resets this
     * clock within DEFAULT_UTTERANCE_TIMEOUT_MS, whatever is buffered gets
     * flushed as-is. Called after every is_final fragment that the coalescer
     * buffered without emitting (i.e. no speech_final/speaker-change flush
     * happened for it). unref()'d so this timer alone never keeps the
     * process alive.
     */
    private armUtteranceTimeout(): void {
        this.clearUtteranceTimeout();
        this.utteranceTimeoutTimer = setTimeout(() => {
            this.utteranceTimeoutTimer = null;
            const output = this.coalescer.handle({ type: 'timeoutTick', nowMs: Date.now() });
            this.emitCoalescerOutput(output);
        }, DEFAULT_UTTERANCE_TIMEOUT_MS);
        this.utteranceTimeoutTimer.unref?.();
    }

    /**
     * Unconditionally flush whatever the coalescer has pending (safe no-op
     * if nothing is buffered). Used on every path that tears down the
     * connection (stop(), Error, Close) so a trailing utterance is never
     * silently lost just because no speech_final/UtteranceEnd arrived first.
     */
    private flushPendingUtterance(): void {
        const output = this.coalescer.handle({ type: 'flushHard' });
        this.emitCoalescerOutput(output);
    }

    /** Emit whatever the coalescer decided to produce for this call, if anything. */
    private emitCoalescerOutput(output: {
        partial?: { text: string; confidence: number; speakerId?: string };
        utterance?: { text: string; confidence: number; speakerId?: string; startedAtMs: number; endedAtMs: number };
    }): void {
        if (output.partial) {
            this.emit('transcript', {
                text: output.partial.text,
                isFinal: false,
                confidence: output.partial.confidence,
                ...(output.partial.speakerId ? { speakerId: output.partial.speakerId } : {}),
            });
        }
        if (output.utterance) {
            this.finalsCount++;
            this.lastFinalAt = Date.now();
            this.clearUtteranceTimeout();
            this.emit('transcript', {
                text: output.utterance.text,
                isFinal: true,
                confidence: output.utterance.confidence,
                startedAtMs: output.utterance.startedAtMs,
                endedAtMs: output.utterance.endedAtMs,
                ...(output.utterance.speakerId ? { speakerId: output.utterance.speakerId } : {}),
            });
        }
    }
}

// Pick the most-frequent speaker index across a Deepgram result's words. Deepgram emits a
// per-word integer `speaker` when diarize=true. Returns undefined when no numeric index is
// present (diarization off, or pre-diarization SDK shape) so the caller omits speakerId.
function dominantSpeakerIndex(words: any): number | undefined {
    if (!Array.isArray(words) || words.length === 0) return undefined;
    const counts = new Map<number, number>();
    for (const w of words) {
        const s = w?.speaker;
        if (typeof s === 'number' && Number.isFinite(s) && s >= 0) counts.set(s, (counts.get(s) || 0) + 1);
    }
    if (counts.size === 0) return undefined;
    let best = -1; let bestCount = -1;
    for (const [idx, c] of counts) if (c > bestCount) { best = idx; bestCount = c; }
    return best >= 0 ? best : undefined;
}

// Audio-clock span (ms offsets from the connection's audio stream start)
// covered by a Deepgram result's words[]. Deepgram word start/end are seconds
// relative to the stream; we only ever use the DIFFERENCE between spans (the
// coalescer turns it into a duration added to startedAtMs), so no epoch anchor
// is needed and reconnect clock resets are handled by the coalescer's span
// validity guard. Returns undefined when no usable numeric offsets exist.
function deepgramWordSpanMs(words: any): { startMs: number; endMs: number } | undefined {
    if (!Array.isArray(words) || words.length === 0) return undefined;
    const first = words[0]?.start;
    const last = words[words.length - 1]?.end;
    if (typeof first !== 'number' || !Number.isFinite(first)) return undefined;
    if (typeof last !== 'number' || !Number.isFinite(last)) return undefined;
    if (last < first) return undefined;
    return { startMs: Math.round(first * 1000), endMs: Math.round(last * 1000) };
}
