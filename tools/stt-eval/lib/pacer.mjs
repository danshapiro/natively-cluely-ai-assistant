// Paced PCM streaming. pace 1.0 = real time (honest latency numbers);
// pace > 1 = faster than real time (latency numbers then flagged in the report).

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function streamPcm(pcm, { rate, pace = 1.0, chunkMs = 100, onChunk }) {
  const bytesPerChunk = Math.round((rate * chunkMs) / 1000) * 2;
  const start = Date.now();
  let audioMs = 0;
  for (let off = 0; off < pcm.length; off += bytesPerChunk) {
    const target = start + audioMs / pace;
    const wait = target - Date.now();
    if (wait > 1) await sleep(wait);
    await onChunk(pcm.subarray(off, Math.min(off + bytesPerChunk, pcm.length)), audioMs);
    audioMs += chunkMs;
  }
}
