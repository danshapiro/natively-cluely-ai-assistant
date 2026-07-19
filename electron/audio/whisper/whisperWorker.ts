/**
 * Node.js Worker Thread for ASR inference via @huggingface/transformers v3+.
 *
 * Supports two model families:
 *   - Whisper (and Distil-Whisper): batch-architected, 30s windows, slow but
 *     widely supported and multilingual.
 *   - Moonshine: streaming-architected with encoder caching + decoder state
 *     reuse, ~100× lower latency than Whisper Large v3 at comparable WER.
 *     English-only. Models load in 26–60MB quantized.
 *
 * @huggingface/transformers is ESM-only. The electron tsconfig compiles to
 * CommonJS, which means TypeScript rewrites `import()` to `require()`.
 * We bypass this by loading the package through `new Function(...)` so
 * the compiler never sees the import expression and Node.js handles it
 * loaded as a true dynamic ESM import at runtime.
 */
import { parentPort as nodeParentPort } from 'worker_threads';
import { WhisperProgressAggregator } from './whisperProgressAggregator';
import { createSerialQueue } from './serialQueue';
import { raceWithTimeout } from './timeoutRace';
import { resolveTranscribeTimeoutMs } from './transcribeTimeout';
import { resolveOnnxFileName } from './inferenceConfig';
import { createShutdownController } from './whisperShutdown.mjs';

const LANG_MAP: Record<string, string | null> = {
  'auto': null,
  'en-US': 'english',
  'en-GB': 'english',
  'fr-FR': 'french',
  'de-DE': 'german',
  'es-ES': 'spanish',
  'ja-JP': 'japanese',
  'ko-KR': 'korean',
  'zh-CN': 'chinese',
  'zh-TW': 'chinese',
  'pt-BR': 'portuguese',
  'it-IT': 'italian',
  'ru-RU': 'russian',
  'ar': 'arabic',
  'hi-IN': 'hindi',
};

let pipe: any = null;
let loadedModelId = '';

// Tokenized prompt cache — populated by `setPrompt` messages, reused by
// every subsequent transcribe. Cleared on model swap.
//
// The transcribe message handler must remain serial w.r.t. setPrompt so we
// don't read a half-updated cache. Serial delivery is guaranteed by the
// `enqueue`/`messageQueue` FIFO below (see its comment for why that's
// necessary) rather than by caller-side discipline.
let cachedPromptText = '';
let cachedPromptIds: number[] | null = null;

// Moonshine doesn't have Whisper's prompt_ids mechanism. Detect by model id
// so we silently skip the prompt parameter for Moonshine variants.
const isMoonshineModel = (id: string) => /\/moonshine-/i.test(id);

const PROMPT_TOKEN_CAP = 224; // Whisper's prompt window per generation_whisper.js

// transformers.js `pipe()` calls can hang forever without ever resolving OR
// rejecting (observed: silent hang, zero errors logged). Because every
// transcribe is serialized through the `messageQueue` FIFO below (see its
// comment), a single hung pipe() call permanently wedges every subsequent
// transcription for that worker/channel -- silently losing transcript
// segments with no error surfaced anywhere. The steady-state 20s timeout
// (see transcribeTimeout.ts) is >3x the observed p99 (~5.8s) for
// whisper-small.en, so it should never fire on a legitimately
// slow-but-working transcription, only on a genuine hang. The FIRST
// transcribe after this worker starts gets a longer cold-start allowance
// instead (see transcribeCount below) -- session/model warm-up legitimately
// makes it slower than every later call, and misclassifying that as a
// hang triggers LocalWhisperSTT.recycleWorker() on a perfectly healthy
// (just slow-starting) worker (2026-07-19 fixture-smoke, 73% CPU load).
let transcribeCount = 0;

// ── Cooperative shutdown + in-flight pipe tracking ─────────────────────────
// The host-side reaper (workerReaper.mjs) sends {type:'shutdown'} instead of
// force-terminating this thread: worker_threads' terminate() mid-native-DML
// call is the suspected trigger of the 2026-07-19 native abort (0xFFFF7003).
// The controller (whisperShutdown.mjs, pure/unit-tested) decides; this file
// owns the side effects.
const shutdownController = createShutdownController();

// The RAW pipe() promise currently executing (or still executing natively
// after its raceWithTimeout already rejected -- ORT keeps running on the
// libuv threadpool; the race only unblocks the FIFO). Tracked for:
//   (a) instrumentation: START / END / SETTLED-AFTER-TIMEOUT trace lines so
//       a smoke run shows exactly whether a terminate raced a live native
//       call (crash-validation, 2026-07-19 investigation), and
//   (b) shutdown: handleShutdown waits (bounded) for this to settle before
//       disposing the pipeline and exiting.
let activePipe: { taskId: string; startedAt: number; raceTimedOut: boolean } | null = null;
let activePipeSettled: Promise<void> = Promise.resolve();

async function updatePromptCache(promptText: string): Promise<void> {
  const trimmed = (promptText ?? '').trim();
  if (!trimmed) {
    cachedPromptText = '';
    cachedPromptIds = null;
    return;
  }
  if (trimmed === cachedPromptText && cachedPromptIds !== null) return;
  if (!pipe?.tokenizer) return; // model not yet loaded
  if (isMoonshineModel(loadedModelId)) {
    // Skip tokenization entirely for Moonshine — no prompt mechanism.
    cachedPromptText = trimmed;
    cachedPromptIds = null;
    return;
  }
  try {
    // add_special_tokens=false: Whisper inserts <|startofprev|> itself.
    const encoded = await pipe.tokenizer(trimmed, { add_special_tokens: false });
    const raw = encoded?.input_ids?.tolist?.()?.[0] ?? [];
    // Truncate from the END (keep first 224). Session-static biasing prompts
    // typically front-load the most important vocabulary (attendee names,
    // company/project names, glossary terms), so dropping the tail of less
    // important tokens preserves the user's priority order.
    cachedPromptIds = raw.slice(0, PROMPT_TOKEN_CAP).map((n: bigint | number) => {
      const v = Number(n);
      // Whisper vocab is ~50k tokens — well under 2^53 — but if a future
      // model ships sentinel ids with high bits set, fail loud rather than
      // silently bias on a precision-lost token id.
      if (!Number.isSafeInteger(v)) {
        throw new Error(`Token id ${n} exceeds Number.MAX_SAFE_INTEGER — cannot use as prompt_id`);
      }
      return v;
    });
    cachedPromptText = trimmed;
    if (cachedPromptIds.length === 0) {
      console.debug('[WhisperWorker] Prompt tokenized to 0 ids — biasing disabled');
    }
  } catch (e: any) {
    console.warn('[WhisperWorker] Prompt tokenization failed:', e.message);
    cachedPromptText = '';
    cachedPromptIds = null;
  }
}

// English-only checkpoints have NO multilingual decoder. transformers.js
// rejects `language`/`task` generation options for them outright ("Cannot
// specify `task` or `language` for an English-only model"), so the transcribe
// handler below omits BOTH options for these ids (plus any id ending in `.en`
// and Moonshine variants). They can only ever transcribe English.
const ENGLISH_ONLY_MODELS = new Set([
  // Moonshine — English-only by design
  'onnx-community/moonshine-tiny-ONNX',
  'onnx-community/moonshine-base-ONNX',
  // Distil-Whisper — English-only checkpoints
  'distil-whisper/distil-small.en',
  'distil-whisper/distil-medium.en',
  'distil-whisper/distil-large-v2',
  'distil-whisper/distil-large-v3',
  // Whisper .en variants
  'Xenova/whisper-tiny.en',
  'Xenova/whisper-base.en',
  'Xenova/whisper-small.en',
  'Xenova/whisper-medium.en',
]);

// ── Parent transport (PROCESS ISOLATION, attempt 2) ────────────────────────
// This worker is hosted in an Electron utilityProcess (real OS child
// process -- see workerTransport.ts for the run-4 rationale: terminating a
// worker_threads Worker hard-hung in native DML raised an MSVC C++
// exception into the shared main process). Under utilityProcess the parent
// channel is `process.parentPort` (a MessagePortMain whose 'message' events
// deliver a MessageEvent -- payload is event.data, NOT the event itself).
// The worker_threads parentPort is retained as a fallback so compiled-module
// test harnesses (and any legacy path) can still drive this file.
const electronParentPort: any = (process as any).parentPort;
if (!electronParentPort && !nodeParentPort) {
  throw new Error('whisperWorker must run under an Electron utilityProcess (process.parentPort) or a worker_threads Worker');
}

function postToParent(msg: unknown): void {
  if (electronParentPort) electronParentPort.postMessage(msg);
  else nodeParentPort!.postMessage(msg);
}

function onParentMessage(handler: (msg: any) => void): void {
  if (electronParentPort) {
    electronParentPort.on('message', (event: any) => handler(event?.data ?? event));
    // MessagePortMain queues messages until start() -- harmless if the
    // listener registration already started it.
    electronParentPort.start?.();
  } else {
    nodeParentPort!.on('message', handler);
  }
}

// Audio arrives via structured clone across a process boundary (no
// transferables -- utilityProcess transfer lists accept only
// MessagePortMain). Float32Array SHOULD survive the clone intact; this
// guard reconstructs it defensively if the IPC layer ever hands us a plain
// view/buffer instead, and fails loud (error response upstream) rather
// than feeding garbage into the pipeline.
let audioNormalizeWarned = false;
function normalizeAudio(a: any): Float32Array {
  if (a instanceof Float32Array) return a;
  if (!audioNormalizeWarned) {
    audioNormalizeWarned = true;
    console.warn(`[WhisperWorker] transcribe audio arrived as ${a?.constructor?.name ?? typeof a} -- reconstructing Float32Array (structured-clone quirk)`);
  }
  if (a instanceof ArrayBuffer) return new Float32Array(a);
  if (ArrayBuffer.isView(a)) return new Float32Array(a.buffer, a.byteOffset, Math.floor(a.byteLength / 4));
  return Float32Array.from(a ?? []);
}

// Loads @huggingface/transformers via a real dynamic import() at runtime.
// Using new Function prevents TypeScript from rewriting import() → require()
// in the CommonJS output, which would fail because the package is ESM-only.
async function loadTransformers(): Promise<{ pipeline: any; env: any }> {
  return (new Function('return import("@huggingface/transformers")')()) as any;
}

// Serializes every incoming message that touches the shared `pipe` model
// instance (init / setPrompt / transcribe) into a strict FIFO queue.
//
// BUG THIS FIXES: Node's EventEmitter does NOT wait for an async 'message'
// listener to resolve before delivering the next event -- it fires the
// listener and moves on. LocalWhisperSTT.flushPending() drains its entire
// backlog of queued final segments in one synchronous `forEach` the moment
// the worker reports 'ready' (see LocalWhisperSTT.ts flushPending()), and
// VadProcessor can also close more than one segment inside a single
// write() call (see LocalWhisperSTT.write()). Both paths can therefore
// fire several 'transcribe' messages back-to-back with zero delay between
// them. Without serialization here, each one triggered its own concurrent
// `await pipe(msg.audio, opts)` call against the SAME shared pipeline
// object. @huggingface/transformers' ASR pipeline is not safe for
// concurrent/reentrant invocation (it reuses session tensors / KV-cache
// state across calls) -- concurrent calls don't throw, they silently
// hang forever. That is exactly what was observed: dozens of VAD segments
// queued during the ~cold-start of a Whisper worker, all released at once
// on 'ready', all invoking pipe() concurrently, and only the first one (or
// two) ever completing -- with no error ever logged, because the hung
// calls never reject, they just never resolve.
//
// Routing every message through this queue guarantees at most one
// pipe()/tokenizer call is ever in flight, in the order messages arrived,
// which also restores the ordering the `updatePromptCache` comment above
// already assumes ("the transcribe message handler must remain serial
// w.r.t. setPrompt"). See serialQueue.ts for the (unit-tested) queue itself.
const { enqueue } = createSerialQueue();

onParentMessage((msg: any) => {
  if (msg.type === 'init') {
    enqueue(() => handleInit(msg));
  } else if (msg.type === 'setPrompt') {
    enqueue(() => updatePromptCache(msg.prompt));
  } else if (msg.type === 'transcribe') {
    enqueue(() => handleTranscribe(msg));
  } else if (msg.type === 'shutdown') {
    // Flag flips SYNCHRONOUSLY (before the drain handler is enqueued) so
    // every transcribe already sitting in the FIFO behind older work sees
    // it and errors out instead of starting new inference. The drain
    // handler itself is enqueued so it runs only after the in-flight
    // handleTranscribe (if any) has settled its raceWithTimeout.
    shutdownController.markShutdown();
    enqueue(() => handleShutdown());
  }
});

/**
 * Cooperative shutdown drain (host-side counterpart: workerReaper.mjs).
 * By the time this runs, every earlier FIFO entry has settled -- but a
 * transcribe that hit its raceWithTimeout may STILL have its raw pipe()
 * executing natively on the libuv threadpool. Give it a bounded window to
 * settle (terminating the thread mid-native-DML-call is the suspected
 * 2026-07-19 native-abort trigger), then dispose the ORT pipeline cleanly
 * and end this thread ourselves -- so the host's hard-terminate fallback
 * never needs to fire.
 */
async function handleShutdown(): Promise<void> {
  const unsettled = activePipe;
  const waitMs = shutdownController.resolvePipeSettleWaitMs(!!unsettled);
  if (unsettled && waitMs > 0) {
    console.log(`[WhisperWorker][shutdown] waiting up to ${waitMs}ms for unsettled pipe() (taskId=${unsettled.taskId}) before exit`);
    await Promise.race([
      activePipeSettled,
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, waitMs);
        (t as any).unref?.();
      }),
    ]);
  }
  try {
    postToParent({ type: 'shutdown-drained', unsettledPipeTaskId: activePipe?.taskId ?? null });
  } catch { /* host may already be gone -- exit regardless */ }
  try {
    await (pipe as any)?.dispose?.();
  } catch (e: any) {
    console.warn('[WhisperWorker][shutdown] pipeline dispose failed (non-fatal):', e?.message);
  }
  console.log('[WhisperWorker][shutdown] exiting cleanly');
  process.exit(0);
}

async function handleInit(msg: any): Promise<void> {
    // Validate required fields BEFORE entering the try/catch so the error
    // surfaces as a structured `error` postMessage rather than an unhandled
    // worker throw (which would leave the host's workerReady stuck false).
    if (msg.dtype === undefined || msg.dtype === null) {
      postToParent({
        type: 'error',
        message: 'init.dtype is required (use resolveInferenceConfig().dtype)',
      });
      return;
    }
    try {
      const { pipeline, env } = await loadTransformers();

      env.cacheDir = msg.cacheDir;
      env.allowRemoteModels = true;

      // Apply hardware-specific execution providers (CoreML, DirectML, CUDA, CPU)
      const providers: string[] = msg.executionProviders ?? ['cpu'];
      if (env.backends?.onnx) {
        env.backends.onnx.executionProviders = providers;
      }
      // Per-module dtype: required. @huggingface/transformers v3 no longer
      // honors the v2 `quantized: true` flag — must use `dtype` explicitly.
      const dtype: string | Record<string, string> = msg.dtype;
      // Sort entries for deterministic log output across runs.
      const dtypeDesc = typeof dtype === 'string'
        ? dtype
        : 'mixed:' + Object.entries(dtype).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join(',');

      console.log(`[WhisperWorker] Loading ${msg.modelId} | providers=${providers.join(',')} | dtype=${dtypeDesc}`);

      // DIAGNOSTICS (2026-06-13): the model files load fine in isolation (raw ORT +
      // transformers, both in system node), yet the live worker can fail with
      // "Protobuf parsing failed". Log the exact runtime view so the failing GUI run
      // prints precisely WHY — cacheDir, resolved file paths + sizes, ORT backend, and
      // the ORT version transformers actually bound. Cheap, init-only (not per-token).
      try {
        const _fs = require('fs');
        const _path = require('path');
        const _orgName = String(msg.modelId).split('/');
        const _modelDir = _path.join(String(msg.cacheDir), _orgName[0] || '', _orgName[1] || '', 'onnx');
        // resolveOnnxFileName handles BOTH dtype shapes (uniform string or
        // the mixed per-file Record WHISPER_SAFE_DTYPE actually uses on
        // Windows/Linux) and maps to transformers.js's real on-disk suffix
        // (q8 -> `_quantized`, not `_q8`) -- previously this only handled a
        // string dtype, so on the real mixed config it silently statted the
        // unquantized filename and reported a bogus -1 byte count.
        const _encName = resolveOnnxFileName('encoder_model', dtype);
        const _decName = resolveOnnxFileName('decoder_model_merged', dtype);
        const _stat = (p: string) => { try { return _fs.statSync(p).size; } catch { return -1; } };
        let _ortVer = 'unknown';
        try { _ortVer = require('onnxruntime-node/package.json').version; } catch { /* bundled? */ }
        console.log('[WhisperWorker][diag]', JSON.stringify({
          cacheDir: String(msg.cacheDir),
          modelDir: _modelDir,
          modelDirExists: _fs.existsSync(_modelDir),
          encoderFile: _encName, encoderBytes: _stat(_path.join(_modelDir, _encName)),
          decoderFile: _decName, decoderBytes: _stat(_path.join(_modelDir, _decName)),
          providers, dtype: dtypeDesc,
          ortNodeVersion: _ortVer,
          ortBackend: (env.backends?.onnx ? Object.keys(env.backends.onnx) : []),
          execEnv: { execPath: process.execPath, nodeVer: process.version, modules: process.versions.modules, electron: process.versions.electron || 'n/a' },
        }));
      } catch (diagErr: any) {
        console.log('[WhisperWorker][diag] diagnostics failed (non-fatal):', diagErr?.message);
      }

      // HF Transformers fires progress_callback per *file* (encoder, decoder,
      // tokenizer, config…). The raw `data.progress` is per-file 0..100, which
      // makes a model-level bar bounce around (3 → 2 → 100 → 5 → …) as files
      // start, complete, and new ones enter the stream. The byte-weighted
      // aggregation that turns those per-file events into a smooth model-level
      // percentage lives in whisperProgressAggregator.ts (pure + unit-tested);
      // see that file for the full rationale on why count-averaging produced
      // the old "jumps to ~80% then stalls" bug.
      //
      // expectedBytes = catalog download size, the denominator from byte zero.
      // 0 when unknown / lookup failed → the aggregator falls back to observed
      // file totals. The constructor sanitizes any non-finite/negative value.
      const aggregator = new WhisperProgressAggregator(Number(msg.expectedBytes));
      // External-data format: forwarded only when the catalog declares it (for
      // checkpoints whose config.json omits it, e.g. Whisper Large v3 Turbo).
      // When undefined, transformers falls back to the model's own config —
      // preserving prior behaviour for every self-declaring model. Without this
      // the sibling `*.onnx_data` weight file is never fetched and ORT aborts:
      // "filesystem error: in file_size: ... encoder_model.onnx_data".
      const useExternalDataFormat: boolean | Record<string, boolean> | undefined =
        msg.useExternalDataFormat;
      pipe = await pipeline('automatic-speech-recognition', msg.modelId, {
        dtype,
        ...(useExternalDataFormat !== undefined
          ? { use_external_data_format: useExternalDataFormat }
          : {}),
        progress_callback: (data: any) => {
          const { pct } = aggregator.update(data);
          if (pct === null) return;
          postToParent({
            type: 'progress',
            modelId: msg.modelId,
            progress: pct,
          });
        },
      });
      loadedModelId = msg.modelId;
      // New model = stale prompt cache (different tokenizer vocab)
      cachedPromptText = '';
      cachedPromptIds = null;

      postToParent({ type: 'ready' });
    } catch (e: any) {
      // Full failure dump (2026-06-13 diag): the error message alone ("Protobuf
      // parsing failed") doesn't say WHICH file or WHY. Log the full error, stack,
      // and any ORT-specific cause so the failing GUI run is self-diagnosing.
      try {
        console.error('[WhisperWorker][diag] MODEL LOAD FAILED:', {
          modelId: msg.modelId,
          message: e?.message,
          name: e?.name,
          code: e?.code,
          cause: e?.cause ? String(e.cause).slice(0, 300) : undefined,
          stackHead: String(e?.stack || '').split('\n').slice(0, 5).join(' | '),
        });
      } catch { /* noop */ }
      postToParent({
        type: 'error',
        message: `Failed to load model: ${e.message}`,
      });
    }
}

async function handleTranscribe(msg: any): Promise<void> {
    // Never start new inference once a shutdown has been requested -- the
    // whole point of the cooperative-reap path is that the thread winds down
    // with NO native call in flight. Queued transcribes get a terminal
    // 'error' (same shape as any pipe failure) so the host's
    // outstandingFinalCount/inFlightFinals accounting reconciles normally.
    if (shutdownController.isShuttingDown()) {
      postToParent(shutdownController.rejectTranscribe(msg.taskId));
      return;
    }
    if (!pipe) {
      postToParent({ type: 'error', taskId: msg.taskId, message: 'Model not loaded' });
      return;
    }
    try {
      let language: string | null = LANG_MAP[msg.language] ?? null;
      const streaming: boolean = !!msg.streaming;

      // English-only checkpoints (Moonshine, Distil-Whisper, Whisper .en
      // variants) have no multilingual decoder — transformers.js REJECTS any
      // `language`/`task` generation option for them outright ("Cannot
      // specify `task` or `language` for an English-only model"), failing
      // every transcription. Omit both for these models (they can only
      // transcribe English anyway). The `.en` suffix check catches future
      // catalog additions the explicit set misses.
      const englishOnly = ENGLISH_ONLY_MODELS.has(loadedModelId)
        || /\.en$/i.test(loadedModelId)
        || isMoonshineModel(loadedModelId);
      if (englishOnly) {
        language = null;
      }

      // Streaming partial passes use deterministic settings so consecutive
      // overlapping windows are stable enough for LocalAgreement-2 to
      // converge on a committed prefix. Final passes also disable
      // condition_on_previous_text + add Whisper's standard fallback
      // thresholds to suppress repetition loops on long segments.
      const opts: any = streaming
        ? {
            sampling_rate: 16000,
            task: 'transcribe',
            temperature: 0,
            no_speech_threshold: 0.6,
            // Whisper's anti-loop check — drops outputs whose token gzip
            // ratio exceeds 2.4 (typical of "thank you. thank you. thank
            // you..." hallucinations on near-silent windows). Final pass
            // uses the same threshold; streaming should match for
            // consistency in what reaches the user.
            compression_ratio_threshold: 2.4,
            condition_on_previous_text: false,
            return_timestamps: false,
          }
        : {
            sampling_rate: 16000,
            task: 'transcribe',
            condition_on_previous_text: false,
            compression_ratio_threshold: 2.4,
            logprob_threshold: -1.0,
            no_speech_threshold: 0.6,
          };
      if (englishOnly) {
        // `task` must be omitted too — transformers.js rejects it for
        // English-only models just like `language`.
        delete opts.task;
      } else if (language) {
        opts.language = language;
      }

      // Use the pre-tokenized prompt cache populated by setPrompt messages.
      // Skip for Moonshine (cached IDs are null in that case anyway).
      if (cachedPromptIds && cachedPromptIds.length > 0 && !isMoonshineModel(loadedModelId)) {
        opts.prompt_ids = cachedPromptIds;
      }

      // Race pipe() against a timeout so a hung inference call rejects
      // instead of blocking the FIFO forever. onnxruntime-node runs
      // inference on a libuv threadpool, so the worker's event loop -- and
      // the timer inside raceWithTimeout -- stays free even while a native
      // call is stalled. The FIRST transcribe this worker ever processes
      // gets a longer cold-start allowance (session/model warm-up, EP
      // fallback) than every steady-state one after it -- see
      // transcribeTimeout.ts.
      const isFirstTranscribe = transcribeCount === 0;
      transcribeCount++;
      const timeoutMs = resolveTranscribeTimeoutMs(isFirstTranscribe);

      // Instrumentation for the 2026-07-19 native-abort investigation: the
      // raw pipe() keeps executing natively even after raceWithTimeout
      // rejects. START/END/SETTLED-AFTER-TIMEOUT lines make it visible in a
      // smoke-run log exactly when a native call was in flight -- and, on a
      // recycle, whether the reaped worker's inference was still live.
      const startedAt = Date.now();
      // Structured clone across the process boundary -- normalize
      // defensively (see normalizeAudio above).
      const audioPayload = normalizeAudio(msg.audio);
      const audioMs = Math.round((audioPayload.length ?? 0) / 16);
      console.log(`[WhisperWorker][pipe] START taskId=${msg.taskId} kind=${streaming ? 'streaming' : 'final'} audioMs=${audioMs} timeoutMs=${timeoutMs}`);
      const rawPipe: Promise<{ text?: string }> = pipe(audioPayload, opts);
      const pipeState = { taskId: msg.taskId, startedAt, raceTimedOut: false };
      activePipe = pipeState;
      activePipeSettled = Promise.resolve(rawPipe).then(() => 'resolved', () => 'rejected').then((outcome) => {
        if (activePipe === pipeState) activePipe = null;
        const elapsedMs = Date.now() - startedAt;
        if (pipeState.raceTimedOut) {
          console.log(`[WhisperWorker][pipe] SETTLED-AFTER-TIMEOUT taskId=${msg.taskId} outcome=${outcome} elapsedMs=${elapsedMs}`);
        } else {
          console.log(`[WhisperWorker][pipe] END taskId=${msg.taskId} outcome=${outcome} elapsedMs=${elapsedMs}`);
        }
      });

      const result = await raceWithTimeout<{ text?: string }>(
        rawPipe,
        timeoutMs,
        `pipe() timed out after ${timeoutMs}ms`,
      );
      postToParent({
        type: streaming ? 'partial' : 'result',
        taskId: msg.taskId,
        text: result.text ?? '',
      });
    } catch (e: any) {
      // Mark the still-running native call so its eventual settle logs as
      // SETTLED-AFTER-TIMEOUT (the dangerous window for a hard terminate).
      if (activePipe && activePipe.taskId === msg.taskId && String(e?.message ?? '').includes('timed out after')) {
        activePipe.raceTimedOut = true;
      }
      postToParent({
        type: 'error',
        taskId: msg.taskId,
        message: `Transcription failed: ${e.message}`,
      });
    }
}
