// Minimal serial FIFO task queue.
//
// Extracted from whisperWorker.ts's `messageQueue`/`enqueue` so the chaining
// behavior can be unit tested in isolation (mirrors the whisperProgressAggregator.ts
// extraction pattern). See whisperWorker.ts's messageQueue comment for the full
// rationale on why every init/setPrompt/transcribe message must be serialized
// against the shared pipeline instance.
//
// `.then(task, task)` (rather than `.then(task).catch(...)`) means a task is
// invoked as the next link in the chain whether the PREVIOUS task's promise
// resolved or rejected -- one failed/rejected task never permanently stalls
// the queue.
export function createSerialQueue(): { enqueue: (task: () => Promise<void>) => void } {
  let tail: Promise<void> = Promise.resolve();
  return {
    enqueue(task: () => Promise<void>): void {
      tail = tail.then(task, task);
    },
  };
}
