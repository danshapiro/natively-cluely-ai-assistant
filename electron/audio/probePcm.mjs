/**
 * Convert AudioProbe's take_buffered() PCM (f32 LE bytes, normalized to
 * [-1, 1] -- see native-module/src/microphone.rs's `sample / 32768.0`
 * normalization) into the Int16LE PCM Buffer format the rest of the
 * pipeline writes to STT (wireMicCapture/wireSystemCapture's
 * `chunk.readInt16LE`). Both sides of the seam are 16-bit PCM at the
 * probe's native sample rate; the STT provider's setSampleRate() call
 * (already fired from the real capture's first chunk) is what the pre-roll
 * rides in on.
 */
export function convertProbeSamplesToPcm16(samples) {
  const sampleCount = Math.floor(samples.length / 4);
  const out = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i++) {
    let v = Math.round(samples.readFloatLE(i * 4) * 32768);
    if (v > 32767) v = 32767;
    else if (v < -32768) v = -32768;
    out.writeInt16LE(v, i * 2);
  }
  return out;
}
