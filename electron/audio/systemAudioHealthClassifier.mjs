const DEFAULT_WATCHDOG_MS = 12_000;
const DEFAULT_ZERO_OBSERVATION_MS = 12_000;
const DEFAULT_MEANINGFUL_PEAK_TO_PEAK = 100;
const DEFAULT_INTER_CHUNK_GAP_LOG_MS = 2_000;
// Zero-chunk escalation (2026-07-17 output-picker incident): the initial
// watchdog-tick log at DEFAULT_WATCHDOG_MS is soft and re-arms silently
// forever if chunks never arrive at all -- pre-fix, a capture bound to the
// wrong (or a stale, unplugged) output device produced zero chunks for the
// ENTIRE meeting with nothing beyond one 12s log line. Matches
// MID_SESSION_STALL_MS in main.ts's mid-session heartbeat for consistency.
const DEFAULT_STUCK_ESCALATION_MS = 45_000;

function peakToPeakInt16LE(chunk) {
  if (!Buffer.isBuffer(chunk) || chunk.length < 2) return 0;

  let min = 32767;
  let max = -32768;
  const stride = Math.max(2, (chunk.length >> 5) & ~1);
  for (let i = 0; i + 1 < chunk.length; i += stride) {
    const sample = chunk.readInt16LE(i);
    if (sample < min) min = sample;
    if (sample > max) max = sample;
  }
  return max - min;
}

export class SystemAudioHealthClassifier {
  static supportedEventKinds = Object.freeze([
    'capture-started',
    'capture-stopped',
    'chunk',
    'watchdog-tick',
    'same-device-route-detected',
    'open-failed',
  ]);

  constructor(options = {}) {
    this.watchdogMs = options.watchdogMs ?? DEFAULT_WATCHDOG_MS;
    this.zeroObservationMs = options.zeroObservationMs ?? DEFAULT_ZERO_OBSERVATION_MS;
    this.meaningfulPeakToPeak = options.meaningfulPeakToPeak ?? DEFAULT_MEANINGFUL_PEAK_TO_PEAK;
    this.interChunkGapLogMs = options.interChunkGapLogMs ?? DEFAULT_INTER_CHUNK_GAP_LOG_MS;
    this.stuckEscalationMs = options.stuckEscalationMs ?? DEFAULT_STUCK_ESCALATION_MS;
    // Design docs/designs/audio-device-auto-selection.md Section 5 "Warning
    // semantics": a side that has already produced real (proven) sound may
    // start life already proven -- e.g. a pinned device that was proven in a
    // PREVIOUS session (Task 3.9 persists this per side). Pre-proven skips
    // straight past all pre-first-sound silence monitoring.
    this.initiallyProven = options.proven ?? false;
    this.reset();
  }

  reset() {
    this.startedAtMs = null;
    this.stopped = false;
    this.chunkCount = 0;
    this.firstChunkAtMs = null;
    this.lastChunkAtMs = null;
    this.hasMeaningfulSignal = false;
    // Design Section 5 truth table: a side is PROVEN once it has heard real
    // sound (this session, or a previously-persisted proven flag). Once
    // proven, silence of any kind is never monitored again -- "people mute
    // themselves and meetings go quiet all the time."
    this.proven = this.initiallyProven;
    this.sameDeviceWarningEmitted = false;
    this.noChunkLogEmitted = false;
    this.zeroValuedLogEmitted = false;
    this.zeroValuedWarnEmitted = false;
    this.stuckEscalationEmitted = false;
  }

  handle(event) {
    switch (event.kind) {
      case 'capture-started':
        this.reset();
        this.startedAtMs = event.nowMs;
        return { type: 'none' };
      case 'capture-stopped':
        this.stopped = true;
        return { type: 'none' };
      case 'same-device-route-detected':
        return this.handleSameDeviceRoute(event);
      case 'open-failed':
        return this.handleOpenFailed(event);
      case 'watchdog-tick':
        return this.handleWatchdogTick(event);
      case 'chunk':
        return this.handleChunk(event);
      default:
        return { type: 'none' };
    }
  }

  // Failure to OPEN always warns, proven or not (design Section 5: "Failure
  // to open always warns" -- this covers both the "discovery exhausted"
  // case, where every candidate failed to open, and a pinned/latched device
  // that fails to open). Unlike silence, an open failure is hard evidence,
  // not amplitude-based inference, so proven status is irrelevant here.
  handleOpenFailed(event) {
    return {
      type: 'warn-user',
      reason: 'failed-to-open',
      terminal: true,
      stuck: false,
      message: event.message ?? 'The selected audio device failed to open.',
    };
  }

  handleSameDeviceRoute(event) {
    if (this.sameDeviceWarningEmitted) return { type: 'none' };
    this.sameDeviceWarningEmitted = true;
    return {
      type: 'warn-user',
      reason: 'same-device-input-output',
      device: event.device,
      terminal: false,
      stuck: true,
    };
  }

  handleWatchdogTick(event) {
    if (this.stopped || this.chunkCount > 0) return { type: 'none' };
    const startedAtMs = this.startedAtMs ?? event.nowMs;
    const elapsedMs = event.nowMs - startedAtMs;

    if (!this.noChunkLogEmitted) {
      if (elapsedMs < this.watchdogMs) return { type: 'none' };
      this.noChunkLogEmitted = true;
      return {
        type: 'log',
        level: 'warn',
        reason: 'initial-silence-no-chunks',
        message: `SystemAudioCapture produced 0 chunks in ${Math.round(this.watchdogMs / 1000)}s — treating as initial silence unless another capture health signal fails.`,
      };
    }

    // Re-armed escalation: the soft log above fires once and, pre-fix, never
    // followed up -- a capture that legitimately never produces a single
    // chunk (wrong/stale output device, nothing routed to it) logged one line
    // at watchdogMs and then stayed silent for the rest of the meeting. If
    // we're STILL at zero chunks by stuckEscalationMs, escalate to a user-
    // facing warning and let the caller synthesize an 'error' to trigger the
    // existing capped/mutexed recovery path (see main.ts's handling of this
    // decision for the mirrored synthesis).
    if (this.stuckEscalationEmitted) return { type: 'none' };
    if (elapsedMs < this.stuckEscalationMs) return { type: 'none' };

    this.stuckEscalationEmitted = true;
    return {
      type: 'warn-user',
      reason: 'no-chunks-ever-received',
      terminal: false,
      stuck: true,
      message: `SystemAudioCapture produced 0 chunks in ${Math.round(this.stuckEscalationMs / 1000)}s — likely no remote audio is routed to the selected Output Device. Triggering recovery.`,
    };
  }

  handleChunk(event) {
    if (this.stopped) return { type: 'none' };

    const previousChunkAtMs = this.lastChunkAtMs;
    this.chunkCount++;
    if (this.firstChunkAtMs == null) this.firstChunkAtMs = event.nowMs;
    this.lastChunkAtMs = event.nowMs;

    const peakToPeak = peakToPeakInt16LE(event.chunk);
    if (peakToPeak > this.meaningfulPeakToPeak) {
      this.hasMeaningfulSignal = true;
      // Design Section 5: first real sound PROVES this side. From this
      // point on, silence of any kind is never monitored again.
      this.proven = true;
      return this.maybeInterChunkGapLog(previousChunkAtMs, event.nowMs);
    }

    // Everything below only ever runs pre-first-sound (never-proven). Once
    // proven, this branch is skipped entirely -- no log, no warn -- because
    // a proven device going silent is explicitly not monitored (design
    // Section 5 residual risk: "people mute themselves and meetings go
    // quiet all the time").
    if (this.proven) {
      return this.maybeInterChunkGapLog(previousChunkAtMs, event.nowMs);
    }

    const zeroObservationStartMs = this.firstChunkAtMs ?? event.nowMs;
    if (!this.zeroValuedWarnEmitted && event.nowMs - zeroObservationStartMs >= this.zeroObservationMs) {
      this.zeroValuedWarnEmitted = true;
      this.zeroValuedLogEmitted = true;
      // A device that has NEVER produced real sound must warn -- the
      // "never-proven" hard signal (design Section 5 truth table), distinct
      // from a PROVEN device going quiet, which never warns.
      return {
        type: 'warn-user',
        reason: 'sustained-zero-valued-silence',
        terminal: false,
        stuck: true,
        message: `SystemAudio chunks stayed zero-valued (peak-to-peak <= ${this.meaningfulPeakToPeak}) for ${Math.round(this.zeroObservationMs / 1000)}s — treating as silence unless another capture health signal fails.`,
      };
    }

    return this.maybeInterChunkGapLog(previousChunkAtMs, event.nowMs);
  }

  maybeInterChunkGapLog(previousChunkAtMs, nowMs) {
    if (previousChunkAtMs == null) return { type: 'none' };
    const gapMs = nowMs - previousChunkAtMs;
    if (gapMs <= this.interChunkGapLogMs) return { type: 'none' };
    return {
      type: 'log',
      level: 'warn',
      reason: 'inter-chunk-gap',
      gapMs,
      message: `SystemAudio chunk gap ${gapMs}ms — likely transient route change. Resuming.`,
    };
  }
}

export { peakToPeakInt16LE };
