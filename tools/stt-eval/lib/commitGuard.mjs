// Manual endpointing for gpt-realtime-whisper, emulating iago's SYSTEM-AUDIO
// path (native silence_suppression.rs: RMS threshold 30, 600ms hangover, no
// VAD — the right analog for meeting recordings), 30s force-commit ceiling,
// >=100ms-audio guard before any commit, final flush at end of audio.
// APPROXIMATION, not a port: production uses 20ms@16kHz frames, an adaptive
// noise-floor threshold, and suppresses silent frames toward the 30s ceiling
// (and its mic path adds a WebRTC-VAD gate). Documented in README + report.
// Pure logic: the caller appends audio and sends input_audio_buffer.commit
// whenever this returns 'commit'.

export class CommitGuard {
  constructor({
    silenceRmsThreshold = 30,
    hangoverMs = 600,
    forceCommitMs = 30000,
    minCommitMs = 100,
  } = {}) {
    this.silenceRmsThreshold = silenceRmsThreshold;
    this.hangoverMs = hangoverMs;
    this.forceCommitMs = forceCommitMs;
    this.minCommitMs = minCommitMs;
    this.bufferedMs = 0;
    this.silentMs = 0;
    this.speechSinceCommit = false;
  }

  onChunk(chunk, chunkMs) {
    this.bufferedMs += chunkMs;
    if (rms(chunk) < this.silenceRmsThreshold) {
      this.silentMs += chunkMs;
    } else {
      this.silentMs = 0;
      this.speechSinceCommit = true;
    }
    if (this.bufferedMs >= this.forceCommitMs) return this._commit();
    if (
      this.speechSinceCommit &&
      this.silentMs >= this.hangoverMs &&
      this.bufferedMs >= this.minCommitMs
    ) {
      return this._commit();
    }
    return null;
  }

  flush() {
    if (this.bufferedMs >= this.minCommitMs) return this._commit();
    return null;
  }

  _commit() {
    this.bufferedMs = 0;
    this.silentMs = 0;
    this.speechSinceCommit = false;
    return 'commit';
  }
}

function rms(chunk) {
  if (chunk.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < chunk.length; i++) sum += chunk[i] * chunk[i];
  return Math.sqrt(sum / chunk.length);
}
