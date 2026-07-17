// Races a promise-returning operation against a timeout, guaranteeing the
// returned promise SETTLES within `timeoutMs` regardless of whether the
// underlying operation ever resolves or rejects on its own.
//
// Extracted from whisperWorker.ts's handleTranscribe so it can be unit
// tested without a live @huggingface/transformers import or a worker thread
// (mirrors the whisperProgressAggregator.ts extraction pattern).
//
// THE BUG THIS FIXES: @huggingface/transformers' ASR `pipe()` calls can hang
// forever -- never resolving, never rejecting, no error ever thrown. Every
// transcribe message in whisperWorker.ts is serialized through a strict FIFO
// (see serialQueue.ts / the messageQueue comment in whisperWorker.ts), so a
// single hung pipe() call permanently wedges every subsequent transcription
// for that worker/channel. Wrapping the operation in this race means the
// caller's `await` always settles -- with a timeout error if the operation
// never would have -- so the FIFO can advance to the next queued task.
export async function raceWithTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<T> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
  });
  try {
    return await Promise.race([operation, timeout]);
  } finally {
    clearTimeout(timeoutHandle);
  }
}
