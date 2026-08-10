# Segment End Timestamps Implementation Plan

> **For agentic workers:** This plan is executed task-by-task by the
> workflow's execute stage: a fresh implementer per task, with a spec +
> quality review after each task. Steps use checkbox (`- [ ]`) syntax
> for tracking.

**Goal:** Every transcript segment carries both a start time AND an end time (epoch ms), derived from the best available per-provider timing source, threaded through the coalescer → main.ts → SessionTracker → SQLite, and consumed by the chunkers and UI where useful.

**Architecture:** The pure `UtteranceCoalescer` gains audio-offset inputs and emits `endedAtMs` on every finalized utterance (word-derived audio duration when the provider supplies offsets, wall-clock of the last text fragment otherwise). Deepgram feeds it per-word `words[].start/end` offsets; ElevenLabs gets a new pure "commit gate" that parses the `*_with_timestamps` message variants already requested via `include_timestamps=true`; every other provider falls back to receipt-time in `main.ts`. Persistence adds a nullable `end_timestamp_ms` column via the existing `PRAGMA user_version` migration chain (v19 → v20). All readers fall back to the start time when no end exists.

**Tech Stack:** Electron (main-process TypeScript + pure `.mjs` modules with hand-written `.d.mts` declarations), better-sqlite3, `node:test` + `node:assert/strict`, esbuild (`npm run build:electron`).

## Global Constraints

- **Repo root (worktree):** `/home/dan/code/iago/.worktrees/segment-end-timestamps` — branch `segment-end-timestamps`. All paths below are relative to this root. Run all commands from this directory.
- **WSL-only verification.** NEVER run `npm install`, `npm run dist`, `npm start`, or `npm run test:fixture-smoke` here (Windows-only per `AGENTS.md`). Allowed and verified working: `npm run typecheck:electron` (~8s), `npx --no-install tsc --noEmit -p tsconfig.json` (renderer, ~12s), `npm run build:electron` (~4s, esbuild — required before any test that imports `dist-electron/`), `node --test <file>`, `npm test`, `npm run test:meeting-notes`.
- **Do not `npm install`** — the worktree has no `node_modules/`; binaries resolve up to `/home/dan/code/iago/node_modules`. That is expected and works.
- **Pre-existing test failures & the full-suite hang (verified 2026-08-09, two identical runs).** Full `npm test` NEVER completes here: `electron/services/__tests__/IntelligenceEngineScreenContext.test.mjs` hangs on every run — always run the suite under `timeout` (all other files finish within ~3 minutes). The suite carries ~147 pre-existing, deterministic leaf-test failures across 26 files — including the 9 audio-suite names (`CurlProviderPayloadValidation`, `LlmStreamAbortController` ×2, `ModelChangedTargeting` ×2, `NativeAbiGuardStartupOrder` ×2, `ReconnectStormCap`, `TokenBatchFlushNoTrailing`), large llm/services prompt suites, and every better-sqlite3-touching file (which fails under plain node; see the runner bullet below). NONE of these are regressions. Task 1 records the exact failing-test NAME set to a baseline file; later tasks re-extract with the same procedure and diff. Any NEW name is a regression; disappearing names are fine.
- **DB tests need the Electron-ABI runner (verified 2026-08-09).** The shared better-sqlite3 native binary is Electron-ABI (`NODE_MODULE_VERSION` 130); plain `node` (127) fails at `new Database()` with `ERR_DLOPEN_FAILED` / "Module did not self-register". Run every better-sqlite3-touching test file with `ELECTRON_RUN_AS_NODE=1 /home/dan/code/iago/node_modules/.bin/electron --test <file>` — absolute path: the worktree has no local `node_modules/`, so `./node_modules/.bin/electron` does not exist (module resolution from test files still walks up correctly; only the runner path needs the absolute form).
- **Naming (fixed, use verbatim):** STT `'transcript'` events carry `endedAtMs?: number` (epoch ms, sibling of the existing `startedAtMs`). In-memory segment objects carry `endTimestamp?: number` (sibling of `timestamp`). The SQLite column is `end_timestamp_ms INTEGER` (nullable).
- **Backward compatibility:** the end time is optional at EVERY layer. Legacy DB rows have `NULL`; every reader must fall back to the start time. Never make `endTimestamp` a required field.
- **`.mjs` files are not type-checked.** Every `.mjs` change MUST update its hand-written sibling `.d.mts` in the same commit, or TypeScript call sites will silently drift.
- **Brittle structural test:** `electron/audio/__tests__/DeepgramUtteranceWiring.test.mjs:39` regex-matches `this.coalescer.handle({\n type: 'result'`. When editing that call in `DeepgramStreamingSTT.ts`, append new fields AFTER `nowMs`, never before `type:`.
- **Do not change LLM prompt formats** (`formatNormalizedSegment`'s `[Ns]` prefix) or the IPC `'native-audio-transcript'` payload/typings — out of scope; end time only needs to be *accessible* to those layers' types where stated below.
- **Commits:** each task ends with a focused commit (message given per task). Never push.

---

## Background: current state (verified 2026-08-09)

- `TranscriptSegment` (`electron/SessionTracker.ts:8-19`) has a single `timestamp: number` (utterance start, epoch ms).
- `UtteranceCoalescer` (`electron/audio/utteranceCoalescer.mjs`) tracks `_lastFragmentAtMs` internally (`:129`) but only emits `startedAtMs` (`:110-115`). Its sole consumer is `DeepgramStreamingSTT.ts` (import at `:12`).
- Deepgram's per-word `words[].start/end` (seconds, relative to the connection's audio stream) are never read for timing — `alt?.words` goes only to `dominantSpeakerIndex()` (`DeepgramStreamingSTT.ts:316`, `:547-561`). There is NO stream-start epoch anchor, and reconnects reset the audio clock — so this plan derives the utterance's **audio duration** (last word end − first word start) and adds it to `startedAtMs`, rather than trying to anchor absolute offsets. (Verified 2026-08-09: SDK 3.13.0 emits the raw server payload untransformed — `ListenLiveClient.js:58-84`; the official schema marks `words[].start/end` as REQUIRED doubles in seconds, present regardless of `diarize`.)
- ElevenLabs connects with `include_timestamps=true` (`electron/audio/ElevenLabsStreamingSTT.ts:232`) but the handler (`:266-342`) reads only `msg.text` and only handles `partial_transcript` / `committed_transcript`. Per the official ElevenLabs Scribe v2 Realtime API spec, `include_timestamps=true` produces `committed_transcript_with_timestamps` / `final_transcript_with_timestamps` messages carrying `words: [{text, start, end, type: 'word'|'spacing'|'audio_event', ...}]` with start/end in **seconds** relative to the audio stream. Today those messages fall into the handler's `default:` branch and are discarded. (Verified 2026-08-09 against the official event reference: the timestamped variant is "Only received when `include_timestamps=true`" and is "Sent after the committed transcript"; the docs are silent on sibling text-identity/timing and the schemas carry no commit ids — which is why Task 3's dedup is structural, not time-based. Also noted: the app's `sample_rate=` URL param is not in the current docs' param list — `audio_format=` is; works today by default-coincidence, see the Task 9 checklist.)
- Local Whisper (`electron/audio/whisper/whisperWorker.ts:480` `return_timestamps: false`) and all other providers (Google, OpenAI, Soniox, Rest) emit no timing at all; `main.ts:2876` falls back to `Date.now()`.
- Persistence: `transcripts` table (`electron/db/DatabaseManager.ts:225-232`) has a single `timestamp_ms INTEGER`. The only writer is `saveMeeting` (`:1351`, insert at `:1362-1365`/`:1403-1416`); the only production reader is `getMeetingDetails` (`:1630`; transcript SELECT at `:1639`, map at `:1652-1656`). Migrations use `PRAGMA user_version` sequential arms; current head is **19** (`:783`); new arms append before `:786`.
- Chunk end times are fake everywhere: `TranscriptChunker.ts:90` uses `Math.max(...segmentStartTimestamps)`; `TranscriptPreprocessor.ts:129,139` sets `CleanedSegment.endMs` to a *start* timestamp.

**Fidelity note (required by spec):** For Deepgram, `endedAtMs = startedAtMs + audio duration` — the absolute value carries the same receipt-latency bias as the existing `startedAtMs`, but the (end − start) span is a true audio duration. For ElevenLabs, `endedAtMs` is the commit-message receipt time (≈ true end + network latency) and `startedAtMs` is back-dated by the word-span duration. For Whisper/Google/OpenAI/Soniox/Rest, `endedAtMs` falls back to `Date.now()` at receipt in `main.ts` = wall-clock at finalization, which overshoots the true end by transcription/finalization latency. These are deliberate, documented approximations.

---

### Task 1: `UtteranceCoalescer` emits `endedAtMs`

**Files:**
- Modify: `electron/audio/utteranceCoalescer.mjs`
- Modify: `electron/audio/utteranceCoalescer.d.mts`
- Test: `electron/audio/__tests__/UtteranceCoalescer.test.mjs` (append tests)

**Interfaces:**
- Consumes: nothing (pure module, no dependencies).
- Produces: `ResultEvent` gains optional `audioStartMs?: number` and `audioEndMs?: number` (provider audio-clock offsets in ms, any monotonic clock consistent within one utterance). `UtteranceOutput` gains required `endedAtMs: number` (epoch ms). Task 2 (Deepgram) passes the offsets and forwards `endedAtMs`; the emitted shape becomes `{ text, confidence, speakerId?, startedAtMs, endedAtMs }`.

**Semantics being implemented:**
- Fallback: `endedAtMs` = the `nowMs` of the last **text-bearing** fragment (`_lastFragmentAtMs`) — "time of last fragment received for the coalesced utterance". Empty flush-signal finals must NOT move it.
- Word-derived: when the utterance's fragments carried audio offsets and the span is valid (`audioEnd > audioStart`), `endedAtMs = startedAtMs + (lastAudioEndMs − firstAudioStartMs)`. An invalid span (e.g. a mid-utterance reconnect reset the provider's audio clock) falls back to `_lastFragmentAtMs`.
- Clamp: `endedAtMs` is never less than `startedAtMs`.

- [ ] **Step 1: Record the pre-existing test baseline**

Run:
```bash
cd /home/dan/code/iago/.worktrees/segment-end-timestamps
npm run build:electron
timeout 420 npm test > /home/dan/code/iago/.worktrees/.the-usual-logs/segment-end-timestamps/test-baseline.log 2>&1 || true
grep -E '^[[:space:]]*not ok' /home/dan/code/iago/.worktrees/.the-usual-logs/segment-end-timestamps/test-baseline.log \
  | sed -E 's/^[[:space:]]*not ok [0-9]+ -? ?//; s/ # .*$//' | sort -u \
  > /home/dan/code/iago/.worktrees/.the-usual-logs/segment-end-timestamps/test-baseline-names.txt
wc -l /home/dan/code/iago/.worktrees/.the-usual-logs/segment-end-timestamps/test-baseline-names.txt
```
Expected: `npm test` does NOT complete on its own — it hangs on the pre-existing `IntelligenceEngineScreenContext.test.mjs` and is killed by `timeout` (exit 124); that is normal, all other files' output lands within ~3 minutes. The extracted name list (~165 lines: ~145 leaf failures plus ~20 suite parents) is the regression baseline: later tasks re-run this exact extraction and diff against `test-baseline-names.txt`. Any NEW failing name is a regression; names disappearing is fine. (Verified 2026-08-09: two consecutive full runs produced byte-identical failing-name sets, so the diff gate is sound.)

- [ ] **Step 2: Write the failing tests**

Append inside the existing `describe('UtteranceCoalescer', () => { ... })` block in `electron/audio/__tests__/UtteranceCoalescer.test.mjs` (style matches the file: deterministic `nowMs`, `BUG:` assert messages):

```js
  // ---- endedAtMs (segment end timestamps, 2026-08-09) ----

  test('utterance endedAtMs falls back to the LAST text fragment\'s nowMs', () => {
    const c = new UtteranceCoalescer();
    c.handle({ type: 'result', text: 'first', isFinal: true, confidence: 1, nowMs: 1000 });
    c.handle({ type: 'result', text: 'second', isFinal: true, confidence: 1, nowMs: 4000 });
    const out = c.handle({ type: 'utteranceEnd', nowMs: 9000 });
    assert.equal(out.utterance.endedAtMs, 4000,
      'BUG: without audio offsets, endedAtMs must be the last TEXT fragment\'s nowMs, not the flush signal\'s time');
  });

  test('an empty speech_final flush fragment does not move endedAtMs', () => {
    const c = new UtteranceCoalescer();
    c.handle({ type: 'result', text: 'hello there', isFinal: true, confidence: 1, nowMs: 1000 });
    const out = c.handle({ type: 'result', text: '', isFinal: true, speechFinal: true, confidence: 1, nowMs: 6000 });
    assert.ok(out.utterance, 'empty speech_final must still flush pending content');
    assert.equal(out.utterance.endedAtMs, 1000,
      'BUG: an empty (textless) flush fragment must not become the end time');
  });

  test('audio offsets produce endedAtMs = startedAtMs + audio duration across fragments', () => {
    const c = new UtteranceCoalescer();
    c.handle({ type: 'result', text: 'first', isFinal: true, confidence: 1, nowMs: 5000, audioStartMs: 1000, audioEndMs: 2500 });
    const out = c.handle({ type: 'result', text: 'second', isFinal: true, speechFinal: true, confidence: 1, nowMs: 8000, audioStartMs: 2600, audioEndMs: 4200 });
    // duration = 4200 - 1000 = 3200; startedAtMs = 5000 (first fragment's nowMs)
    assert.equal(out.utterance.endedAtMs, 8200,
      'BUG: endedAtMs must be startedAtMs + (last word end - first word start) when offsets are available');
  });

  test('fragments without offsets mixed in do not break the audio span', () => {
    const c = new UtteranceCoalescer();
    c.handle({ type: 'result', text: 'a', isFinal: true, confidence: 1, nowMs: 1000, audioStartMs: 100, audioEndMs: 600 });
    c.handle({ type: 'result', text: 'b', isFinal: true, confidence: 1, nowMs: 2000 });
    const out = c.handle({ type: 'result', text: 'c', isFinal: true, speechFinal: true, confidence: 1, nowMs: 3000, audioStartMs: 700, audioEndMs: 1500 });
    // duration = 1500 - 100 = 1400
    assert.equal(out.utterance.endedAtMs, 2400,
      'BUG: offset-less fragments must be skipped by the span tracking, not reset it');
  });

  test('an invalid audio span (clock reset across reconnect) falls back to last fragment time', () => {
    const c = new UtteranceCoalescer();
    c.handle({ type: 'result', text: 'before reconnect', isFinal: true, confidence: 1, nowMs: 1000, audioStartMs: 50000, audioEndMs: 52000 });
    // reconnect: provider audio clock restarted at 0 -> span end < span start
    const out = c.handle({ type: 'result', text: 'after reconnect', isFinal: true, speechFinal: true, confidence: 1, nowMs: 4000, audioStartMs: 100, audioEndMs: 900 });
    assert.equal(out.utterance.endedAtMs, 4000,
      'BUG: a nonsensical audio span (end <= start) must fall back to the last text fragment\'s nowMs');
  });

  test('endedAtMs is never earlier than startedAtMs', () => {
    const c = new UtteranceCoalescer();
    const out = c.handle({ type: 'result', text: 'one shot', isFinal: true, speechFinal: true, confidence: 1, nowMs: 12345 });
    assert.equal(out.utterance.startedAtMs, 12345);
    assert.equal(out.utterance.endedAtMs, 12345,
      'BUG: a single-fragment utterance must have endedAtMs === startedAtMs, never earlier');
  });

  test('audio span state resets between utterances', () => {
    const c = new UtteranceCoalescer();
    c.handle({ type: 'result', text: 'first utt', isFinal: true, speechFinal: true, confidence: 1, nowMs: 1000, audioStartMs: 0, audioEndMs: 5000 });
    const out = c.handle({ type: 'result', text: 'second utt', isFinal: true, speechFinal: true, confidence: 1, nowMs: 20000 });
    assert.equal(out.utterance.endedAtMs, 20000,
      'BUG: the previous utterance\'s audio span must not leak into the next one');
  });
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `node --test electron/audio/__tests__/UtteranceCoalescer.test.mjs`
Expected: FAIL — the 7 new tests fail with `endedAtMs` being `undefined`; the 17 existing tests still pass.

- [ ] **Step 4: Implement in `utteranceCoalescer.mjs`**

Four edits (line numbers from HEAD `8d121b2`):

(a) Update the typedefs at lines 70 and 77:

```js
 * @typedef {{type: 'result', text: string, isFinal: boolean, speechFinal?: boolean, speakerId?: string, confidence?: number, nowMs: number, audioStartMs?: number, audioEndMs?: number}} ResultEvent
```
```js
 * @typedef {{text: string, confidence: number, speakerId?: string, startedAtMs: number, endedAtMs: number}} UtteranceOutput
```

(b) Replace `_resetPending()` (lines 88-99) with:

```js
  _resetPending() {
    /** @type {string[]} */
    this._pendingTexts = [];
    /** @type {number[]} */
    this._pendingConfidences = [];
    /** @type {string | undefined} */
    this._pendingSpeakerId = undefined;
    /** @type {number | undefined} */
    this._pendingStartedAtMs = undefined;
    /** @type {number | undefined} */
    this._lastFragmentAtMs = undefined;
    // Provider audio-clock offsets (ms) covering the pending utterance:
    // first fragment's first-word start, and the max last-word end seen.
    // Optional -- only set when the provider passes word offsets on results.
    /** @type {number | undefined} */
    this._pendingAudioStartMs = undefined;
    /** @type {number | undefined} */
    this._pendingAudioEndMs = undefined;
  }
```

(c) Replace `_takeUtterance()` (lines 105-118) with:

```js
  /** @returns {UtteranceOutput | undefined} */
  _takeUtterance() {
    if (!this._hasPending()) return undefined;
    const text = this._pendingTexts.join(' ');
    const confidence = this._pendingConfidences.reduce((sum, c) => sum + c, 0) / this._pendingConfidences.length;
    const startedAtMs = /** @type {number} */ (this._pendingStartedAtMs);
    // endedAtMs: prefer real audio duration (last word end - first word start,
    // added onto startedAtMs so start and end share the same receipt-latency
    // bias and the span is a true audio duration). Fall back to the last TEXT
    // fragment's receipt time. Guard against a provider audio-clock reset
    // (mid-utterance reconnect) producing a nonsensical span.
    let endedAtMs = /** @type {number} */ (this._lastFragmentAtMs);
    if (
      this._pendingAudioStartMs !== undefined &&
      this._pendingAudioEndMs !== undefined &&
      this._pendingAudioEndMs > this._pendingAudioStartMs
    ) {
      endedAtMs = startedAtMs + (this._pendingAudioEndMs - this._pendingAudioStartMs);
    }
    if (endedAtMs < startedAtMs) endedAtMs = startedAtMs;
    const utterance = {
      text,
      confidence,
      ...(this._pendingSpeakerId !== undefined ? { speakerId: this._pendingSpeakerId } : {}),
      startedAtMs,
      endedAtMs,
    };
    this._resetPending();
    return utterance;
  }
```

(d) Replace `_appendFragment(...)` (lines 120-130) with the version below, and update its call site in `_handleResult` (line 177) from `this._appendFragment(trimmed, confidence, speakerId, nowMs);` to `this._appendFragment(trimmed, confidence, speakerId, nowMs, event.audioStartMs, event.audioEndMs);` — note `_handleResult` destructures `{ text, isFinal, speechFinal, speakerId, confidence, nowMs }` from `event` at line 157 but the `event` parameter itself remains in scope, so `event.audioStartMs` / `event.audioEndMs` work directly.

```js
  _appendFragment(text, confidence, speakerId, nowMs, audioStartMs, audioEndMs) {
    this._pendingTexts.push(text);
    this._pendingConfidences.push(confidence ?? 1.0);
    // Only overwrite the pending speaker when this fragment actually carries
    // one. A fragment with speakerId===undefined (e.g. dominantSpeakerIndex
    // came back undefined for words present in diarize mode) must not erase
    // the speaker already established by an earlier fragment in this buffer.
    this._pendingSpeakerId = speakerId ?? this._pendingSpeakerId;
    if (this._pendingStartedAtMs === undefined) this._pendingStartedAtMs = nowMs;
    this._lastFragmentAtMs = nowMs;
    // Track the audio-clock span across fragments. First usable start wins;
    // end is the LAST usable end seen -- results arrive in audio order, and a
    // value that jumps backwards (provider reconnect reset the audio clock)
    // then trips the span validity guard in _takeUtterance instead of
    // silently keeping a stale pre-reset end.
    if (typeof audioStartMs === 'number' && Number.isFinite(audioStartMs) && this._pendingAudioStartMs === undefined) {
      this._pendingAudioStartMs = audioStartMs;
    }
    if (typeof audioEndMs === 'number' && Number.isFinite(audioEndMs)) {
      this._pendingAudioEndMs = audioEndMs;
    }
  }
```

- [ ] **Step 5: Update `utteranceCoalescer.d.mts` in lockstep**

In `electron/audio/utteranceCoalescer.d.mts`, change `ResultEvent` (lines 7-16) and `UtteranceOutput` (lines 40-45) to:

```ts
export interface ResultEvent {
  type: 'result';
  text: string;
  isFinal: boolean;
  /** Deepgram's real end-of-utterance signal on a result (vs. is_final's arbitrary buffer-boundary signal). */
  speechFinal?: boolean;
  speakerId?: string;
  confidence?: number;
  nowMs: number;
  /** Provider audio-clock offset (ms) of this fragment's first word. Optional; used to derive a real utterance duration. */
  audioStartMs?: number;
  /** Provider audio-clock offset (ms) of this fragment's last word. Optional; used to derive a real utterance duration. */
  audioEndMs?: number;
}
```

```ts
export interface UtteranceOutput {
  text: string;
  confidence: number;
  speakerId?: string;
  startedAtMs: number;
  /**
   * End of the utterance (epoch ms). Word-offset-derived audio duration added
   * to startedAtMs when the provider supplied offsets; otherwise the receipt
   * time of the last text-bearing fragment. Never less than startedAtMs.
   */
  endedAtMs: number;
}
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `node --test electron/audio/__tests__/UtteranceCoalescer.test.mjs`
Expected: PASS — all 24 tests (17 existing + 7 new).

- [ ] **Step 7: Typecheck**

Run: `npm run typecheck:electron`
Expected: exit 0. (Nothing consumes `endedAtMs` yet; this catches `.d.mts` syntax errors.)

- [ ] **Step 8: Commit**

```bash
git add electron/audio/utteranceCoalescer.mjs electron/audio/utteranceCoalescer.d.mts electron/audio/__tests__/UtteranceCoalescer.test.mjs
git commit -m "feat(stt): UtteranceCoalescer emits endedAtMs (audio-span or last-fragment fallback)"
```

---

### Task 2: Deepgram feeds word offsets and forwards `endedAtMs`

**Files:**
- Modify: `electron/audio/DeepgramStreamingSTT.ts`
- Test: `electron/audio/__tests__/DeepgramUtteranceWiring.test.mjs` (append tests)

**Interfaces:**
- Consumes: from Task 1 — `ResultEvent.audioStartMs?/audioEndMs?: number` and `UtteranceOutput.endedAtMs: number` from `./utteranceCoalescer.mjs`.
- Produces: Deepgram's final `'transcript'` event shape becomes `{ text, isFinal: true, confidence, startedAtMs: number, endedAtMs: number, speakerId?: string }`. Task 4 (main.ts) consumes `endedAtMs`.

- [ ] **Step 1: Write the failing structural tests**

`DeepgramUtteranceWiring.test.mjs` asserts against the TS source text (it reads the file, it does not import it). Append at the end of the file:

```js
// ---- segment end timestamps (2026-08-09) ----

test('the transcript handler derives a word-offset span for the coalescer', () => {
  assert.ok(
    /const wordSpan = deepgramWordSpanMs\(alt\?\.words\)/.test(dgSource),
    'BUG: the Transcript handler must extract the words[] audio span (first word start / last word end) and pass it to the coalescer so utterance end times are word-accurate.',
  );
  assert.ok(
    /audioStartMs:\s*wordSpan\.startMs,\s*audioEndMs:\s*wordSpan\.endMs/.test(dgSource),
    'BUG: the word span must reach coalescer.handle() as audioStartMs/audioEndMs.',
  );
});

test('the emitted final transcript event carries endedAtMs from the coalesced utterance', () => {
  assert.ok(
    /endedAtMs:\s*output\.utterance\.endedAtMs/.test(dgSource),
    'BUG: emitCoalescerOutput() must forward output.utterance.endedAtMs on the emitted final \'transcript\' event so downstream consumers can stamp segment end times.',
  );
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test electron/audio/__tests__/DeepgramUtteranceWiring.test.mjs`
Expected: FAIL — the 2 new tests fail; the existing 6 pass.

- [ ] **Step 3: Implement in `DeepgramStreamingSTT.ts`**

Three edits:

(a) Add a module-level helper next to `dominantSpeakerIndex` (after line ~561, same file bottom):

```ts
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
```

(b) In the Transcript handler, immediately after the diarization block (the `let speakerId ... dominantSpeakerIndex(alt?.words)` block ending ~line 318) and before the `this.coalescer.handle({` call, add:

```ts
        // Per-word audio offsets -> utterance end time (see deepgramWordSpanMs).
        // NOTE: when the finalization guard substituted interim text above, these
        // offsets still describe THIS result's words -- timing stays approximately
        // right even though the text came from an earlier interim.
        const wordSpan = deepgramWordSpanMs(alt?.words);
```

Then change the `this.coalescer.handle({ ... })` call (lines 320-328) to (new fields appended AFTER `nowMs` — the wiring test's regex at `:39` requires `type: 'result'` to stay first):

```ts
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
```

(c) Update `emitCoalescerOutput` (lines 519-544): widen the parameter type's `utterance` member and forward the field. Full replacement:

```ts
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
```

- [ ] **Step 4: Run tests and typecheck to verify they pass**

Run:
```bash
npm run typecheck:electron
node --test electron/audio/__tests__/DeepgramUtteranceWiring.test.mjs electron/audio/__tests__/UtteranceCoalescer.test.mjs
```
Expected: typecheck exit 0; all 8 wiring tests + 24 coalescer tests PASS.

- [ ] **Step 5: Commit**

```bash
git add electron/audio/DeepgramStreamingSTT.ts electron/audio/__tests__/DeepgramUtteranceWiring.test.mjs
git commit -m "feat(stt): Deepgram passes word audio offsets to coalescer and emits endedAtMs"
```

---

### Task 3: ElevenLabs parses `*_with_timestamps` messages via a pure commit gate

**Files:**
- Create: `electron/audio/elevenLabsCommitGate.mjs`
- Create: `electron/audio/elevenLabsCommitGate.d.mts`
- Test: `electron/audio/__tests__/ElevenLabsCommitGate.test.mjs`
- Modify: `electron/audio/ElevenLabsStreamingSTT.ts`
- Test: `electron/audio/__tests__/ElevenLabsTimestampWiring.test.mjs` (new, structural)

**Interfaces:**
- Consumes: nothing (new pure module + existing ElevenLabs class).
- Produces: `ElevenLabsCommitGate` class with `handle(event: { kind: 'plain' | 'timestamped', text: string, words?: unknown, nowMs: number }): { emit?: { text: string, startedAtMs?: number, endedAtMs: number } }`, and helper `extractWordSpanMs(words: unknown): { startMs: number, endMs: number } | undefined`. ElevenLabs's final `'transcript'` events gain `endedAtMs: number` and (when words are usable) `startedAtMs: number`. Task 4 consumes both.

**Why a gate (context for the implementer):** the official event reference (verified 2026-08-09) says that with `include_timestamps=true` a `committed_transcript_with_timestamps` message (carrying `words[]`) is sent for each commit, and that it is "Sent after the committed transcript" — i.e. both variants arrive, plain first. The docs are SILENT on whether sibling texts are byte-identical and on the inter-sibling gap, and the schemas carry no commit ids to pair them. The gate's dedup is therefore STRUCTURAL and one-shot, not time-based: a time+text dedup window was considered and REJECTED because genuine repeated utterances ("Yeah." … "Yeah.") can legitimately commit within seconds under documented VAD settings (`vad_silence_threshold_secs: 1.5` in the docs' own examples), so a window silently swallows real speech — while the structural pairing's worst case under contra-documented ordering is a single visible, recoverable duplicate. The gate is robust to all three runtime realities: (1) only plain sent → behaves as today plus receipt-time `endedAtMs`; (2) only timestamped sent → finals now flow (today they are DROPPED into the default branch — this task fixes that latent bug) with word timing; (3) both sent → the first plain emits, its immediately-following timestamped sibling is suppressed exactly once and flips a latch, and from then on the timestamped variant (with timing) is the emitter while plain duplicates are skipped.

- [ ] **Step 1: Write the failing gate tests**

Create `electron/audio/__tests__/ElevenLabsCommitGate.test.mjs`:

```js
// ElevenLabsCommitGate: decides which committed-transcript message emits the
// final 'transcript' event and derives start/end timing from the words[]
// payload that include_timestamps=true provides (Scribe v2 Realtime).
// Robust to the API sending plain committed_transcript, the
// *_with_timestamps variant, or both (sibling pairs). 2026-08-09.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ElevenLabsCommitGate, extractWordSpanMs } from '../elevenLabsCommitGate.mjs';

describe('extractWordSpanMs', () => {
  test('derives the span from word entries, in ms', () => {
    const span = extractWordSpanMs([
      { text: 'hello', start: 0.5, end: 0.9, type: 'word' },
      { text: ' ', start: 0.9, end: 1.0, type: 'spacing' },
      { text: 'world', start: 1.0, end: 1.6, type: 'word' },
    ]);
    assert.deepEqual(span, { startMs: 500, endMs: 1600 },
      'BUG: span must cover first word start to last word end, converted seconds->ms');
  });

  test('ignores non-word entries (spacing, audio_event) for the span edges', () => {
    const span = extractWordSpanMs([
      { text: ' ', start: 0.0, end: 0.4, type: 'spacing' },
      { text: 'hi', start: 0.4, end: 0.8, type: 'word' },
      { text: '(laughter)', start: 0.8, end: 5.0, type: 'audio_event' },
    ]);
    assert.deepEqual(span, { startMs: 400, endMs: 800 },
      'BUG: spacing/audio_event entries must not stretch the utterance span');
  });

  test('returns undefined for unusable input', () => {
    assert.equal(extractWordSpanMs(undefined), undefined);
    assert.equal(extractWordSpanMs([]), undefined);
    assert.equal(extractWordSpanMs([{ text: 'x', type: 'word' }]), undefined, 'no numeric start/end');
    assert.equal(extractWordSpanMs([{ text: 'x', start: 2.0, end: 1.0, type: 'word' }]), undefined, 'end before start');
    assert.equal(extractWordSpanMs('nope'), undefined);
  });
});

describe('ElevenLabsCommitGate', () => {
  test('a plain committed transcript emits with receipt-time endedAtMs and no startedAtMs', () => {
    const g = new ElevenLabsCommitGate();
    const out = g.handle({ kind: 'plain', text: 'hello world', nowMs: 10000 });
    assert.deepEqual(out.emit, { text: 'hello world', endedAtMs: 10000 },
      'BUG: without word timing, the commit receipt time is the end approximation');
  });

  test('a timestamped committed transcript back-dates startedAtMs by the word-span duration', () => {
    const g = new ElevenLabsCommitGate();
    const out = g.handle({
      kind: 'timestamped',
      text: 'hello world',
      words: [
        { text: 'hello', start: 1.0, end: 1.4, type: 'word' },
        { text: 'world', start: 1.5, end: 2.2, type: 'word' },
      ],
      nowMs: 10000,
    });
    // duration = 2200 - 1000 = 1200ms
    assert.deepEqual(out.emit, { text: 'hello world', startedAtMs: 8800, endedAtMs: 10000 },
      'BUG: endedAtMs = receipt time; startedAtMs = receipt time - word-span duration');
  });

  test('a timestamped sibling duplicating a just-emitted plain commit is suppressed', () => {
    const g = new ElevenLabsCommitGate();
    const first = g.handle({ kind: 'plain', text: 'same text', nowMs: 1000 });
    assert.ok(first.emit, 'first plain commit must emit');
    const sibling = g.handle({ kind: 'timestamped', text: 'same text', words: [], nowMs: 1200 });
    assert.equal(sibling.emit, undefined,
      'BUG: the timestamped sibling of an already-emitted plain commit must not double-emit');
  });

  test('after a timestamped message is seen, plain commits are skipped and timestamped ones emit', () => {
    const g = new ElevenLabsCommitGate();
    g.handle({ kind: 'plain', text: 'utterance one', nowMs: 1000 });
    g.handle({ kind: 'timestamped', text: 'utterance one', words: [], nowMs: 1100 }); // flips the latch
    const plain2 = g.handle({ kind: 'plain', text: 'utterance two', nowMs: 5000 });
    assert.equal(plain2.emit, undefined,
      'BUG: once the API is known to send *_with_timestamps, the plain sibling must not emit (its timestamped twin will)');
    const ts2 = g.handle({ kind: 'timestamped', text: 'utterance two', words: [{ text: 'utterance', start: 3.0, end: 3.5, type: 'word' }, { text: 'two', start: 3.6, end: 4.0, type: 'word' }], nowMs: 5100 });
    assert.deepEqual(ts2.emit, { text: 'utterance two', startedAtMs: 4100, endedAtMs: 5100 });
  });

  test('when only timestamped messages are sent, every commit emits with timing', () => {
    const g = new ElevenLabsCommitGate();
    const a = g.handle({ kind: 'timestamped', text: 'first', words: [{ text: 'first', start: 0.0, end: 0.5, type: 'word' }], nowMs: 2000 });
    assert.deepEqual(a.emit, { text: 'first', startedAtMs: 1500, endedAtMs: 2000 });
    const b = g.handle({ kind: 'timestamped', text: 'second', words: [], nowMs: 4000 });
    assert.deepEqual(b.emit, { text: 'second', endedAtMs: 4000 },
      'BUG: unusable words must still emit, with endedAtMs only');
  });

  test('empty or whitespace-only text never emits', () => {
    const g = new ElevenLabsCommitGate();
    assert.equal(g.handle({ kind: 'plain', text: '', nowMs: 1000 }).emit, undefined);
    assert.equal(g.handle({ kind: 'plain', text: '   ', nowMs: 1000 }).emit, undefined);
    assert.equal(g.handle({ kind: 'timestamped', text: '', words: [], nowMs: 1000 }).emit, undefined);
  });

  test('the sibling dedup is one-shot: a second identical timestamped commit is a genuine repeat and emits', () => {
    const g = new ElevenLabsCommitGate();
    g.handle({ kind: 'plain', text: 'okay', nowMs: 1000 });
    const sibling = g.handle({ kind: 'timestamped', text: 'okay', words: [], nowMs: 1200 });
    assert.equal(sibling.emit, undefined, 'the plain commit\'s timestamped twin is suppressed once');
    const repeat = g.handle({ kind: 'timestamped', text: 'okay', words: [], nowMs: 2500 });
    assert.ok(repeat.emit,
      'BUG: dedup must be structural and one-shot -- an identical genuine repeat (even seconds later) is REAL speech and must emit');
  });

  test('when the timestamped variant arrives FIRST, it emits and its plain twin is skipped by the latch', () => {
    const g = new ElevenLabsCommitGate();
    const ts = g.handle({ kind: 'timestamped', text: 'hello there', words: [], nowMs: 1000 });
    assert.ok(ts.emit, 'a timestamped commit always carries the emission');
    const plain = g.handle({ kind: 'plain', text: 'hello there', nowMs: 1100 });
    assert.equal(plain.emit, undefined,
      'BUG: once a timestamped variant has been seen, the plain sibling must never double-emit');
  });
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test electron/audio/__tests__/ElevenLabsCommitGate.test.mjs`
Expected: FAIL — `Cannot find module '../elevenLabsCommitGate.mjs'`.

- [ ] **Step 3: Implement the gate module**

Create `electron/audio/elevenLabsCommitGate.mjs`:

```js
// Pure decision logic for ElevenLabs Scribe v2 Realtime committed-transcript
// messages (same "pure .mjs, unit-tested in isolation" pattern as
// utteranceCoalescer.mjs). With include_timestamps=true the API sends
// committed_transcript_with_timestamps messages carrying per-word timing
// (words[]: {text, start, end, type}, start/end in SECONDS relative to the
// audio stream), documented as "Sent after the committed transcript" -- so
// both variants normally arrive, plain first. This gate makes exactly ONE
// emit decision per commit across all three runtime realities (plain-only,
// timestamped-only, both):
//   - Until a timestamped message has been seen, plain commits emit.
//   - Once one HAS been seen (latch), plain commits are skipped -- their
//     timestamped twin carries the emission (and the timing).
//   - A timestamped message is suppressed as a sibling duplicate ONLY when
//     the immediately-preceding EMITTED message was a plain commit with
//     identical text whose sibling slot is unconsumed (one-shot, structural).
//     Deliberately NOT time-based: docs give no sibling-gap bound, and a
//     text+time window silently swallows genuine repeated utterances
//     ("Yeah." ... "Yeah." can legitimately commit within seconds under
//     documented VAD settings). Worst case for the structural rule under
//     contra-documented ordering is one visible duplicate -- recoverable,
//     unlike silent speech loss.
// Timing semantics: endedAtMs = commit receipt time (the commit fires right
// after speech ends, so receipt ~= true end + network latency); startedAtMs =
// receipt time minus the word-span duration, when words are usable. Both
// carry the same latency bias, so the span is a true audio duration.

/**
 * Extract the utterance's audio span from a words[] payload, in ms.
 * Entries with type 'spacing'/'audio_event' are ignored; entries without a
 * type are accepted (defensive against payload drift).
 * @param {unknown} words
 * @returns {{startMs: number, endMs: number} | undefined}
 */
export function extractWordSpanMs(words) {
  if (!Array.isArray(words) || words.length === 0) return undefined;
  let startS;
  let endS;
  for (const w of words) {
    if (!w || typeof w !== 'object') continue;
    const type = /** @type {any} */ (w).type;
    if (type !== undefined && type !== 'word') continue;
    const s = /** @type {any} */ (w).start;
    const e = /** @type {any} */ (w).end;
    if (typeof s === 'number' && Number.isFinite(s)) startS = startS === undefined ? s : Math.min(startS, s);
    if (typeof e === 'number' && Number.isFinite(e)) endS = endS === undefined ? e : Math.max(endS, e);
  }
  if (startS === undefined || endS === undefined || endS < startS) return undefined;
  return { startMs: Math.round(startS * 1000), endMs: Math.round(endS * 1000) };
}

export class ElevenLabsCommitGate {
  constructor() {
    this._timestampedSeen = false;
    /** @type {{text: string, kind: 'plain' | 'timestamped', siblingConsumed: boolean} | undefined} */
    this._lastEmit = undefined;
  }

  /**
   * @param {{kind: 'plain' | 'timestamped', text: string, words?: unknown, nowMs: number}} event
   * @returns {{emit?: {text: string, startedAtMs?: number, endedAtMs: number}}}
   */
  handle(event) {
    const text = typeof event.text === 'string' ? event.text.trim() : '';
    if (text.length === 0) return {};
    if (event.kind === 'timestamped') {
      this._timestampedSeen = true;
      // One-shot structural sibling dedup: suppress ONLY the timestamped twin
      // of the immediately-preceding emitted PLAIN commit (docs: the
      // timestamped variant is sent after the plain one). Never suppress a
      // second timestamped message -- identical text again is a genuine
      // repeat utterance, not a sibling.
      if (
        this._lastEmit !== undefined &&
        this._lastEmit.kind === 'plain' &&
        !this._lastEmit.siblingConsumed &&
        this._lastEmit.text === text
      ) {
        this._lastEmit.siblingConsumed = true;
        return {};
      }
      return { emit: this._buildEmit(text, 'timestamped', event.words, event.nowMs) };
    }
    // kind === 'plain': once the API is known to send timestamped variants,
    // the timestamped twin carries the emission.
    if (this._timestampedSeen) return {};
    return { emit: this._buildEmit(text, 'plain', undefined, event.nowMs) };
  }

  _buildEmit(text, kind, words, nowMs) {
    this._lastEmit = { text, kind, siblingConsumed: false };
    const span = extractWordSpanMs(words);
    if (span && span.endMs > span.startMs) {
      return { text, startedAtMs: nowMs - (span.endMs - span.startMs), endedAtMs: nowMs };
    }
    return { text, endedAtMs: nowMs };
  }
}
```

Create `electron/audio/elevenLabsCommitGate.d.mts`:

```ts
// Type declarations for elevenLabsCommitGate.mjs (pure committed-transcript
// emit-decision logic for ElevenLabs Scribe v2 Realtime). Hand-written for
// the same reason utteranceCoalescer.d.mts exists: the .mjs's JSDoc types are
// not otherwise visible to TypeScript call sites.

export interface CommitGateEvent {
  kind: 'plain' | 'timestamped';
  text: string;
  /** The raw words[] payload from a *_with_timestamps message, if any. */
  words?: unknown;
  nowMs: number;
}

export interface CommitGateEmit {
  text: string;
  /** Receipt time minus the word-span duration; only set when words were usable. */
  startedAtMs?: number;
  /** Commit receipt time (epoch ms) — the end-of-utterance approximation. */
  endedAtMs: number;
}

export interface CommitGateOutput {
  emit?: CommitGateEmit;
}

export function extractWordSpanMs(words: unknown): { startMs: number; endMs: number } | undefined;

export class ElevenLabsCommitGate {
  constructor();
  handle(event: CommitGateEvent): CommitGateOutput;
}
```

- [ ] **Step 4: Run gate tests to verify they pass**

Run: `node --test electron/audio/__tests__/ElevenLabsCommitGate.test.mjs`
Expected: PASS — all 11 tests.

- [ ] **Step 5: Write the failing wiring test**

Create `electron/audio/__tests__/ElevenLabsTimestampWiring.test.mjs` (source-regex structural style, precedent: `DeepgramUtteranceWiring.test.mjs`):

```js
// Structural guards: ElevenLabsStreamingSTT must route committed transcripts
// (plain AND *_with_timestamps variants) through ElevenLabsCommitGate and
// forward the gate's timing on the emitted final 'transcript' event.
// Source-regex assertions (the .ts is read, not imported) -- precedent:
// DeepgramUtteranceWiring.test.mjs. 2026-08-09.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const elPath = path.resolve(__dirname, '../../../electron/audio/ElevenLabsStreamingSTT.ts');
const elSource = readFileSync(elPath, 'utf8');

test('the commit gate module is imported', () => {
  assert.ok(
    /import \{ ElevenLabsCommitGate \} from '\.\/elevenLabsCommitGate\.mjs';/.test(elSource),
    'BUG: ElevenLabsStreamingSTT must use the pure ElevenLabsCommitGate for commit emit decisions.',
  );
});

test('both committed message variants are handled', () => {
  assert.ok(
    /case 'committed_transcript':/.test(elSource) && /case 'committed_transcript_with_timestamps':/.test(elSource),
    'BUG: with include_timestamps=true the API can send committed_transcript_with_timestamps; dropping it into the default branch loses finals and their timing.',
  );
});

test('the gate is re-created per connection', () => {
  assert.ok(
    /this\.commitGate = new ElevenLabsCommitGate\(\);/.test(elSource),
    'BUG: the gate\'s latch/dedup state must reset on each connect() so a reconnect cannot strand the plain-vs-timestamped decision.',
  );
});

test('the emitted final transcript event carries the gate timing', () => {
  assert.ok(
    /endedAtMs:\s*decision\.emit\.endedAtMs/.test(elSource),
    'BUG: the final transcript emit must forward endedAtMs from the gate decision.',
  );
  assert.ok(
    /startedAtMs:\s*decision\.emit\.startedAtMs/.test(elSource),
    'BUG: the final transcript emit must forward startedAtMs (when present) from the gate decision.',
  );
});
```

Run: `node --test electron/audio/__tests__/ElevenLabsTimestampWiring.test.mjs`
Expected: FAIL — all 4 tests.

- [ ] **Step 6: Wire the gate into `ElevenLabsStreamingSTT.ts`**

Three edits:

(a) Add the import after the existing imports (lines 1-7):

```ts
import { ElevenLabsCommitGate } from './elevenLabsCommitGate.mjs';
```

(b) Add a field alongside the other private fields (near `private debugMessageCount = 0;` at line ~38):

```ts
    // Commit emit decisions + word-timestamp timing (include_timestamps=true).
    // Re-created per connection in connect() so latch/dedup state never spans
    // a reconnect.
    private commitGate = new ElevenLabsCommitGate();
```

and in `connect()` (lines 224-247), right after `this.isSessionReady = false;`, add:

```ts
        this.commitGate = new ElevenLabsCommitGate();
```

(c) In the message handler's `switch (msgType)` (lines 279-337), replace the existing `case 'committed_transcript':` block:

```ts
                    case 'committed_transcript':
                        if (msg.text) {
                            this.emit('transcript', {
                                text: msg.text,
                                isFinal: true,
                                confidence: 1.0
                            });
                        }
                        break;
```

with:

```ts
                    case 'committed_transcript':
                    case 'committed_transcript_with_timestamps': {
                        // include_timestamps=true (connect URL) makes the API send the
                        // *_with_timestamps variant carrying words[] ({text, start, end,
                        // type}, seconds relative to the audio stream) -- possibly as a
                        // sibling of the plain message. The gate makes one emit decision
                        // per commit and derives start/end timing from the words when
                        // usable; endedAtMs falls back to receipt time (the commit fires
                        // right after speech ends).
                        const decision = this.commitGate.handle({
                            kind: msgType === 'committed_transcript_with_timestamps' ? 'timestamped' : 'plain',
                            text: typeof msg.text === 'string' ? msg.text : '',
                            words: msg.words,
                            nowMs: Date.now(),
                        });
                        if (decision.emit) {
                            this.emit('transcript', {
                                text: decision.emit.text,
                                isFinal: true,
                                confidence: 1.0,
                                ...(decision.emit.startedAtMs !== undefined ? { startedAtMs: decision.emit.startedAtMs } : {}),
                                endedAtMs: decision.emit.endedAtMs,
                            });
                        }
                        break;
                    }
```

Leave `partial_transcript` and all other cases untouched. Do NOT add handling for `final_transcript` / `final_transcript_with_timestamps` — those are a separate message family the app has never consumed, and emitting them would duplicate committed content.

- [ ] **Step 7: Run tests and typecheck to verify they pass**

Run:
```bash
npm run typecheck:electron
node --test electron/audio/__tests__/ElevenLabsTimestampWiring.test.mjs electron/audio/__tests__/ElevenLabsCommitGate.test.mjs
```
Expected: typecheck exit 0; all 15 tests PASS.

- [ ] **Step 8: Commit**

```bash
git add electron/audio/elevenLabsCommitGate.mjs electron/audio/elevenLabsCommitGate.d.mts electron/audio/ElevenLabsStreamingSTT.ts electron/audio/__tests__/ElevenLabsCommitGate.test.mjs electron/audio/__tests__/ElevenLabsTimestampWiring.test.mjs
git commit -m "feat(stt): ElevenLabs parses committed_transcript_with_timestamps for segment timing"
```

---

### Task 4: `TranscriptSegment.endTimestamp` + main.ts stamping

**Files:**
- Modify: `electron/SessionTracker.ts:8-19`
- Modify: `electron/main.ts:2848` and `:2865-2879`
- Test: `electron/audio/__tests__/TranscriptEndTimestampWiring.test.mjs` (new, structural)

**Interfaces:**
- Consumes: `endedAtMs?: number` on `'transcript'` events (Tasks 2-3).
- Produces: `TranscriptSegment` gains `endTimestamp?: number`; `main.ts` stamps `endTimestamp: segment.endedAtMs ?? Date.now()` on the ONE durable segment it builds. The segment object flows through `IntelligenceManager.handleTranscript` → `IntelligenceEngine` → `SessionTracker.fullTranscript` unchanged (those layers pass/spread the typed object; no edits needed there — `SpeakerLabelService.applyLabels` spreads `{...seg}` so the new field survives relabeling automatically). Tasks 5-8 consume `endTimestamp`.

**Fallback semantics (spec-required):** for providers that emit no `endedAtMs` (LocalWhisper, Google, OpenAI, Soniox, Rest), `Date.now()` at receipt IS "wall-clock at finalization" — the spec's sanctioned approximation. For Whisper it overshoots the true end by the transcription latency; that fidelity difference is documented in the comment below and in the verification checklist (Task 9). No provider-side Whisper change is needed (the worker's `return_timestamps: false` stays — enabling it would require widening three worker contracts for no better fidelity than the VAD-close fallback).

- [ ] **Step 1: Write the failing structural test**

Create `electron/audio/__tests__/TranscriptEndTimestampWiring.test.mjs`:

```js
// Structural guards for segment end-timestamp stamping: TranscriptSegment
// carries endTimestamp and main.ts stamps it from the provider's endedAtMs
// with a receipt-time fallback (= wall-clock at finalization for providers
// without timing). Source-regex assertions -- precedent:
// DeepgramUtteranceWiring.test.mjs. 2026-08-09.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(path.resolve(__dirname, rel), 'utf8');
const stSource = read('../../../electron/SessionTracker.ts');
const mainSource = read('../../../electron/main.ts');

test('TranscriptSegment declares an optional endTimestamp', () => {
  assert.ok(
    /endTimestamp\?: number;/.test(stSource),
    'BUG: TranscriptSegment must carry endTimestamp?: number so end times survive to persistence.',
  );
});

test('the stt transcript listener type accepts endedAtMs', () => {
  assert.ok(
    /startedAtMs\?: number, endedAtMs\?: number/.test(mainSource),
    'BUG: the stt.on(\'transcript\') listener type must include endedAtMs?: number.',
  );
});

test('main.ts stamps endTimestamp from endedAtMs with a receipt-time fallback', () => {
  assert.ok(
    /endTimestamp:\s*segment\.endedAtMs \?\? Date\.now\(\)/.test(mainSource),
    'BUG: the durable segment must be stamped endTimestamp: segment.endedAtMs ?? Date.now() (receipt time = wall-clock at finalization is the sanctioned fallback for providers without timing).',
  );
});
```

Run: `node --test electron/audio/__tests__/TranscriptEndTimestampWiring.test.mjs`
Expected: FAIL — all 3 tests.

- [ ] **Step 2: Add the field to `TranscriptSegment`**

In `electron/SessionTracker.ts`, change the interface (lines 8-19) to:

```ts
export interface TranscriptSegment {
    marker?: string;
    speaker: string;
    // Optional canonical speaker id from provider diarization (e.g. "speaker_2"). Only set on
    // the remote/system channel when diarization is enabled; the mic channel is always "me".
    // Additive — summary normalization reads it when present, everything else ignores it.
    speakerId?: string;
    text: string;
    timestamp: number;
    // End of the utterance (epoch ms). Stamped in main.ts from the provider's
    // endedAtMs (Deepgram: word-offset audio duration; ElevenLabs: commit
    // receipt minus word span) with a Date.now()-at-receipt fallback (=
    // wall-clock at finalization) for providers without timing (Whisper,
    // Google, OpenAI, Soniox, Rest — for those it overshoots the true end by
    // the finalization latency). Optional: segments loaded from legacy DB rows
    // have none; consumers must fall back to `timestamp`.
    endTimestamp?: number;
    final: boolean;
    confidence?: number;
}
```

- [ ] **Step 3: Stamp it in `main.ts`**

(a) Change the listener signature (line 2848) from:

```ts
    stt.on('transcript', (segment: { text: string, isFinal: boolean, confidence: number, speakerId?: string, startedAtMs?: number }) => {
```

to:

```ts
    stt.on('transcript', (segment: { text: string, isFinal: boolean, confidence: number, speakerId?: string, startedAtMs?: number, endedAtMs?: number }) => {
```

(b) Change the stamping block (lines 2865-2879) from:

```ts
      // Utterance coalescing (2026-07-20): a coalesced final carries startedAtMs
      // (the nowMs of its FIRST fragment) so the persisted transcript row is
      // stamped with when the speaker actually started the utterance, not when
      // this (possibly seconds-later, post-coalescing) event happened to arrive.
      // Below, the RAG feed and the throttled UI display payload deliberately
      // keep Date.now() (receipt-time) instead -- only this durable transcript
      // row uses the utterance's start time.
      this.intelligenceManager.handleTranscript({
        speaker: speaker,
        ...(segment.speakerId ? { speakerId: segment.speakerId } : {}),
        text: segment.text,
        timestamp: segment.startedAtMs ?? Date.now(),
        final: segment.isFinal,
        confidence: segment.confidence
      });
```

to:

```ts
      // Utterance coalescing (2026-07-20): a coalesced final carries startedAtMs
      // (the nowMs of its FIRST fragment) so the persisted transcript row is
      // stamped with when the speaker actually started the utterance, not when
      // this (possibly seconds-later, post-coalescing) event happened to arrive.
      // Segment end timestamps (2026-08-09): endedAtMs is the provider's best
      // end-of-utterance estimate (Deepgram word offsets / ElevenLabs word
      // timestamps); providers without timing fall back to Date.now() at
      // receipt = wall-clock at finalization (overshoots the true end by the
      // finalization latency — documented fidelity difference).
      // Below, the RAG live feed and the throttled UI display payload
      // deliberately keep Date.now() (receipt-time) instead -- only this
      // durable transcript row uses the utterance's own times.
      this.intelligenceManager.handleTranscript({
        speaker: speaker,
        ...(segment.speakerId ? { speakerId: segment.speakerId } : {}),
        text: segment.text,
        timestamp: segment.startedAtMs ?? Date.now(),
        endTimestamp: segment.endedAtMs ?? Date.now(),
        final: segment.isFinal,
        confidence: segment.confidence
      });
```

Leave the fixture recorder, RAG live feed, and display payload blocks below unchanged (the RAG live feed's JIT chunks are replaced by post-meeting reprocessing — Task 6 gives the durable path real ends).

- [ ] **Step 4: Run tests and typecheck to verify they pass**

Run:
```bash
npm run typecheck:electron
node --test electron/audio/__tests__/TranscriptEndTimestampWiring.test.mjs
```
Expected: typecheck exit 0; all 3 tests PASS.

- [ ] **Step 5: Commit**

```bash
git add electron/SessionTracker.ts electron/main.ts electron/audio/__tests__/TranscriptEndTimestampWiring.test.mjs
git commit -m "feat(transcript): TranscriptSegment.endTimestamp stamped from provider endedAtMs"
```

---

### Task 5: SQLite migration v20 + persistence round-trip

**Files:**
- Modify: `electron/db/DatabaseManager.ts` (`:47-51` type, migration arm before `:786`, insert `:1362-1365` + `:1403-1416`, read map `:1652-1656`)
- Modify: `electron/services/__tests__/SaveMeetingIdempotency.test.mjs` (hand-mirrored schema + re-implemented insert)
- Modify: `electron/services/__tests__/ModeDataSafetyMigration.test.mjs` (post-migration `userVersion` pins at `:412`, `:465`)
- Test: `electron/services/__tests__/TranscriptEndTimestampPersistence.test.mjs` (new)

**Interfaces:**
- Consumes: `TranscriptSegment.endTimestamp?: number` on `meeting.transcript` segments (Task 4; `MeetingPersistence` snapshots `session.getFullTranscript()` and passes segments through untouched, so no `MeetingPersistence.ts` edits are needed).
- Produces: `transcripts.end_timestamp_ms INTEGER` (nullable) column; `Meeting.transcript` rows read back with `endTimestamp?: number` (absent when the column is NULL). Tasks 6-8 consume the read shape.

- [ ] **Step 1: Write the failing persistence test**

Create `electron/services/__tests__/TranscriptEndTimestampPersistence.test.mjs` (pattern: real `runMigrations()` on a temp file DB via `Object.create(DatabaseManager.prototype)` — precedent `electron/rag/__tests__/EmbeddingMigrationLive.test.mjs`; imports COMPILED output, so `npm run build:electron` must run first):

```js
// Segment end timestamps (2026-08-09): the v19 -> v20 migration adds a
// nullable transcripts.end_timestamp_ms column; saveMeeting persists
// segment.endTimestamp; getMeetingDetails maps it back as endTimestamp and
// omits it for legacy NULL rows. Runs the REAL DatabaseManager methods
// (compiled dist-electron) against a temp file DB -- precedent:
// electron/rag/__tests__/EmbeddingMigrationLive.test.mjs.
// Requires `npm run build:electron` first.
// RUNNER (verified 2026-08-09): the shared better-sqlite3 native binary is
// Electron-ABI (NODE_MODULE_VERSION 130); plain `node` (127) fails at
// `new Database()`. Run this file with
//   ELECTRON_RUN_AS_NODE=1 /home/dan/code/iago/node_modules/.bin/electron --test <file>
// Under plain node (e.g. the full `npm test` sweep) the suite self-skips
// below instead of adding new failure names to the baseline.
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dmPath = path.resolve(__dirname, '../../../dist-electron/electron/db/DatabaseManager.js');
const { DatabaseManager } = await import(pathToFileURL(dmPath).href);

function newDM(db) {
  const dm = Object.create(DatabaseManager.prototype);
  dm.db = db;
  dm.ensuredDims = new Set();
  return dm;
}

function tmpDbFile() {
  return path.join(os.tmpdir(), `endts_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2)}.db`);
}

function cleanup(file) {
  for (const ext of ['', '-wal', '-shm']) { try { fs.unlinkSync(file + ext); } catch { /* ignore */ } }
}

// Self-skip under a runner whose ABI cannot load the native module (plain
// node): keeps the npm-test failing-name baseline unchanged. The import above
// succeeds either way (the native binding loads lazily at construction).
const sqliteAvailable = (() => {
  try { new Database(':memory:').close(); return true; } catch { return false; }
})();

describe('transcripts.end_timestamp_ms migration + round-trip', { skip: sqliteAvailable ? false : 'better-sqlite3 needs the Electron-ABI runner (see header)' }, () => {
  let file, db;
  beforeEach(() => {
    file = tmpDbFile();
    db = new Database(file);
    db.pragma('journal_mode = WAL');
  });
  afterEach(() => { try { db.close(); } catch { /* noop */ } cleanup(file); });

  test('fresh DB migrates to >= 20 with the end_timestamp_ms column present', () => {
    newDM(db).runMigrations();
    assert.ok(db.pragma('user_version', { simple: true }) >= 20,
      'BUG: migration chain must reach v20');
    const cols = db.prepare("PRAGMA table_info(transcripts)").all().map(c => c.name);
    assert.ok(cols.includes('end_timestamp_ms'),
      'BUG: transcripts must gain the nullable end_timestamp_ms column');
  });

  test('a legacy v19 DB migrates in place; existing rows keep NULL end', () => {
    // Minimal v19-shaped slice: transcripts without the end column.
    db.exec(`
      CREATE TABLE meetings ( id TEXT PRIMARY KEY, title TEXT, start_time INTEGER, duration_ms INTEGER,
        summary_json TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP );
      CREATE TABLE transcripts ( id INTEGER PRIMARY KEY AUTOINCREMENT, meeting_id TEXT,
        speaker TEXT, content TEXT, timestamp_ms INTEGER );
    `);
    db.prepare("INSERT INTO transcripts (meeting_id, speaker, content, timestamp_ms) VALUES (?,?,?,?)")
      .run('m1', 'user', 'legacy row', 1111);
    db.pragma('user_version = 19');
    newDM(db).runMigrations();
    assert.ok(db.pragma('user_version', { simple: true }) >= 20);
    const row = db.prepare('SELECT * FROM transcripts WHERE meeting_id = ?').get('m1');
    assert.equal(row.content, 'legacy row', 'BUG: migration must not touch existing row data');
    assert.equal(row.end_timestamp_ms, null, 'BUG: legacy rows must read back NULL end');
  });

  test('a failed ALTER leaves user_version at 19 so the migration retries next startup', () => {
    // No transcripts table at all -> the ALTER fails for a NON-duplicate
    // reason (the arm's catch swallows it, same as it would a transient
    // SQLITE_BUSY). The arm must then refuse to advance the version: a
    // swallowed failure that advanced anyway would make every subsequent
    // saveMeeting throw (the INSERT names end_timestamp_ms explicitly).
    db.exec(`
      CREATE TABLE meetings ( id TEXT PRIMARY KEY, title TEXT, start_time INTEGER, duration_ms INTEGER,
        summary_json TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP );
    `);
    db.pragma('user_version = 19');
    assert.throws(() => newDM(db).runMigrations(), /end_timestamp_ms/,
      'BUG: the v20 arm must fail loudly when the column is still missing after the ALTER');
    assert.equal(db.pragma('user_version', { simple: true }), 19,
      'BUG: user_version must NOT advance past a failed ALTER');
  });

  test('saveMeeting/getMeetingDetails round-trips endTimestamp and omits it when absent', () => {
    const dm = newDM(db);
    dm.runMigrations();
    const meeting = {
      id: 'meet_endts_1',
      title: 'End timestamp round trip',
      transcript: [
        { speaker: 'user', text: 'has an end', timestamp: 1000, endTimestamp: 4200 },
        { speaker: 'interviewer', text: 'no end here', timestamp: 5000 },
      ],
    };
    dm.saveMeeting(meeting, 1000, 60000);
    const details = dm.getMeetingDetails('meet_endts_1');
    assert.ok(details, 'meeting must be readable back');
    const rows = details.transcript;
    assert.equal(rows.length, 2);
    assert.equal(rows[0].timestamp, 1000);
    assert.equal(rows[0].endTimestamp, 4200,
      'BUG: a persisted endTimestamp must survive the save/read round trip');
    assert.equal(rows[1].timestamp, 5000);
    assert.equal(rows[1].endTimestamp, undefined,
      'BUG: rows without an end must read back WITHOUT endTimestamp (fallback is the consumer\'s job)');
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run:
```bash
npm run build:electron
ELECTRON_RUN_AS_NODE=1 /home/dan/code/iago/node_modules/.bin/electron --test electron/services/__tests__/TranscriptEndTimestampPersistence.test.mjs
```
Expected: FAIL — the fresh-DB test (`user_version` stays 19 / column missing), the ALTER-guard test (nothing throws yet), and the round-trip test all fail; the legacy-v19 test also fails (version does not reach 20).
(Verified 2026-08-09: plain `node --test` can NEVER load better-sqlite3 here — the shared binary is Electron-ABI 130 vs node's 127, and `./node_modules/.bin/electron` does not exist in the worktree. Always use the absolute-path Electron runner above for this file, `SaveMeetingIdempotency.test.mjs`, and `ModeDataSafetyMigration.test.mjs`.)

- [ ] **Step 3: Implement in `DatabaseManager.ts`**

Four edits:

(a) The in-memory row type (lines 47-51) becomes:

```ts
    transcript?: Array<{
        speaker: string;
        text: string;
        timestamp: number;
        // End of utterance (epoch ms). Optional: legacy rows have none (NULL
        // column); readers fall back to `timestamp`.
        endTimestamp?: number;
    }>;
```

(b) Append the migration arm immediately BEFORE `console.log('[DatabaseManager] Migrations completed.');` (line 786), after the v19 arm (pattern: v16→17 at `:727-732`):

```ts
        // Version 19 → 20: Per-segment END timestamps. Transcript rows now carry
        // both a start (timestamp_ms) and an end (end_timestamp_ms) so consumers
        // (chunkers, evidence, UI ranges) can use real utterance spans instead of
        // approximating ends from the next row's start. Nullable: legacy rows
        // keep NULL and every reader falls back to the start timestamp.
        //
        // Unlike earlier swallow-and-advance arms, this one VERIFIES the column
        // before advancing: the catch below also swallows transient failures
        // (SQLITE_BUSY, I/O errors — demonstrated 2026-08-09), and advancing
        // without the column would make every subsequent saveMeeting throw
        // (its INSERT names end_timestamp_ms explicitly). Failing loudly here
        // leaves user_version at 19 so the migration retries next startup.
        if (version < 20) {
            console.log('[DatabaseManager] Applying migration v19 → v20: Add transcripts.end_timestamp_ms column');
            try { this.db.exec("ALTER TABLE transcripts ADD COLUMN end_timestamp_ms INTEGER"); } catch (e) { /* duplicate column (re-run) — any other failure is caught by the check below */ }
            const hasEndColumn = (this.db.prepare("PRAGMA table_info(transcripts)").all() as Array<{ name: string }>)
                .some(col => col.name === 'end_timestamp_ms');
            if (!hasEndColumn) {
                throw new Error('[DatabaseManager] v19 → v20 migration failed: transcripts.end_timestamp_ms is still missing after ALTER TABLE (transient SQLite error?). user_version left at 19 so the migration retries on next startup.');
            }
            this.db.pragma('user_version = 20');
        }
```

(c) The insert (lines 1362-1365 and the loop at 1403-1416) becomes:

```ts
        const insertTranscript = this.db.prepare(`
            INSERT INTO transcripts (meeting_id, speaker, content, timestamp_ms, end_timestamp_ms)
            VALUES (?, ?, ?, ?, ?)
        `);
```

```ts
            // 2. Insert Transcript
            // Clear any prior child rows for this meeting first so re-saving the
            // same meeting id (placeholder → final) does not duplicate them.
            deleteTranscripts.run(meeting.id);
            if (meeting.transcript) {
                for (const segment of meeting.transcript) {
                    insertTranscript.run(
                        meeting.id,
                        segment.speaker,
                        segment.text,
                        segment.timestamp,
                        typeof segment.endTimestamp === 'number' ? segment.endTimestamp : null
                    );
                }
            }
```

(d) The read map in `getMeetingDetails` (lines 1652-1656) becomes:

```ts
        const transcript = transcriptRows.map(row => ({
            speaker: row.speaker,
            text: row.content,
            timestamp: row.timestamp_ms,
            ...(typeof row.end_timestamp_ms === 'number' ? { endTimestamp: row.end_timestamp_ms } : {})
        }));
```

- [ ] **Step 4: Update the lockstep tests (idempotency mirror + version pins)**

`electron/services/__tests__/SaveMeetingIdempotency.test.mjs` mirrors the production schema and re-implements `saveMeeting` verbatim (header says it must be kept in lockstep). Three edits across two files:

(a) In `makeSchema(db)` (lines ~31-63), the transcripts table becomes:

```js
    CREATE TABLE transcripts ( id INTEGER PRIMARY KEY AUTOINCREMENT, meeting_id TEXT,
      speaker TEXT, content TEXT, timestamp_ms INTEGER, end_timestamp_ms INTEGER );
```

(b) In the file's local `saveMeeting` re-implementation (lines ~67-106), mirror production exactly: the `INSERT INTO transcripts` statement gains `end_timestamp_ms` and a fifth `?`, and its `.run(...)` gains `typeof segment.endTimestamp === 'number' ? segment.endTimestamp : null` as the fifth argument — copy the production statement and loop from Step 3(c) verbatim (adjusted for the local variable names in that file).

(c) `electron/services/__tests__/ModeDataSafetyMigration.test.mjs` pins the POST-migration version and will break at v20 (verified 2026-08-09; the file passes 2/2 under the Electron runner today): change the assertions at `:412` (`assert.equal(after.userVersion, 19);`) and `:465` (`assert.equal(after.userVersion, 19, ...)`) to expect `20`. Leave the `:262` fixture `PRAGMA user_version = 19;` alone — it seeds a legacy DB, which is exactly what the new arm should migrate. Do NOT touch `electron/rag/__tests__/EmbeddingMigrationLive.test.mjs`: its `:160`/`:197` pins of `16` already fail on HEAD — pre-existing failures outside the npm-test baseline (`electron/rag/` is not in the `npm test` globs), identity-stable at v20 and out of scope for this plan.

- [ ] **Step 5: Run tests to verify they pass**

Run:
```bash
npm run build:electron
ELECTRON_RUN_AS_NODE=1 /home/dan/code/iago/node_modules/.bin/electron --test electron/services/__tests__/TranscriptEndTimestampPersistence.test.mjs electron/services/__tests__/SaveMeetingIdempotency.test.mjs electron/services/__tests__/ModeDataSafetyMigration.test.mjs
npm run typecheck:electron
```
Expected: all tests PASS under the Electron runner; typecheck exit 0.

- [ ] **Step 6: Commit**

```bash
git add electron/db/DatabaseManager.ts electron/services/__tests__/SaveMeetingIdempotency.test.mjs electron/services/__tests__/ModeDataSafetyMigration.test.mjs electron/services/__tests__/TranscriptEndTimestampPersistence.test.mjs
git commit -m "feat(db): transcripts.end_timestamp_ms column (v20 migration) + endTimestamp round-trip"
```

---

### Task 6: RAG pipeline uses real segment ends

**Files:**
- Modify: `electron/rag/TranscriptPreprocessor.ts` (`RawSegment` type `:5-9`, `mergeConsecutiveSpeakerSegments` `:119-153`)
- Modify: `electron/rag/RAGManager.ts:392-396` (reprocess mapping)
- Modify: `electron/main.ts:6453-6457` (post-meeting RAG mapping in `processCompletedMeetingForRAG`)
- Test: `electron/rag/__tests__/TranscriptPreprocessorEndMs.test.mjs` (new)

**Interfaces:**
- Consumes: `endTimestamp?: number` on DB-read transcript rows (Task 5).
- Produces: `RawSegment` gains `endTimestamp?: number`; `CleanedSegment.endMs` becomes the real utterance end when available (fallback: the segment's own start, exactly as before). `SemanticChunker` (`endMs: segments[last].endMs`) and `VectorStore.saveChunks` (binds `chunk.endMs` into `chunks.end_timestamp_ms`) then persist real chunk end times with NO changes — this is how the spec's "chunker's end_timestamp_ms should use real segment end times" lands in the `chunks` table. The RAG *live* feed (`main.ts:2888-2894`) deliberately stays receipt-time-only: its JIT chunks are replaced by this post-meeting path (`RAGManager.ts:306-308` documents that), so the durable chunks always get real ends.

- [ ] **Step 1: Write the failing test**

Create `electron/rag/__tests__/TranscriptPreprocessorEndMs.test.mjs` (imports compiled output; rag tests are NOT in any npm script — run the file explicitly):

```js
// Segment end timestamps (2026-08-09): CleanedSegment.endMs must be the real
// utterance end when the source row carries endTimestamp, falling back to the
// old behavior (a start timestamp) for legacy rows. Imports the COMPILED
// module -- run `npm run build:electron` first.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const modPath = path.resolve(__dirname, '../../../dist-electron/electron/rag/TranscriptPreprocessor.js');
const { preprocessTranscript } = await import(pathToFileURL(modPath).href);

describe('CleanedSegment endMs derivation', () => {
  // The pipeline may further clean/split the merged segments downstream of
  // mergeConsecutiveSpeakerSegments, so assert on the MAX endMs across the
  // output (which is what reaches SemanticChunker/chunks.end_timestamp_ms)
  // rather than on an exact segment count.
  const maxEnd = (segs) => Math.max(...segs.map(s => s.endMs));

  test('merged same-speaker segments end at the last segment\'s real endTimestamp', () => {
    const out = preprocessTranscript([
      { speaker: 'interviewer', text: 'We reviewed the quarterly budget numbers together.', timestamp: 1000, endTimestamp: 3000 },
      { speaker: 'interviewer', text: 'Then we assigned owners for every open item.', timestamp: 4000, endTimestamp: 7500 },
    ]);
    assert.ok(out.length >= 1, 'expected at least one cleaned segment');
    assert.equal(maxEnd(out), 7500,
      'BUG: endMs must be the real utterance end, not the last segment\'s start');
  });

  test('legacy rows without endTimestamp keep the old start-based endMs', () => {
    const out = preprocessTranscript([
      { speaker: 'interviewer', text: 'We reviewed the quarterly budget numbers together.', timestamp: 1000 },
      { speaker: 'interviewer', text: 'Then we assigned owners for every open item.', timestamp: 4000 },
    ]);
    assert.ok(out.length >= 1);
    assert.equal(maxEnd(out), 4000,
      'BUG: without end data, endMs must remain the last segment\'s start (unchanged legacy behavior)');
  });

  test('an endTimestamp earlier than the start is ignored', () => {
    const out = preprocessTranscript([
      { speaker: 'user', text: 'A defensive check against corrupted timing rows.', timestamp: 9000, endTimestamp: 100 },
    ]);
    assert.ok(out.length >= 1);
    assert.equal(maxEnd(out), 9000,
      'BUG: a nonsensical end (before the start) must fall back to the start');
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run:
```bash
npm run build:electron && node --test electron/rag/__tests__/TranscriptPreprocessorEndMs.test.mjs
```
Expected: FAIL — first test fails with `endMs` 4000 instead of 7500.

- [ ] **Step 3: Implement in `TranscriptPreprocessor.ts`**

(a) The `RawSegment` interface (lines 5-9) becomes:

```ts
export interface RawSegment {
    speaker: string;
    text: string;
    timestamp: number;  // ms
    // True utterance end (epoch ms) when the source row carries one.
    // Optional: legacy rows and providers without timing fall back to
    // `timestamp` (the pre-end-timestamp behavior).
    endTimestamp?: number;
}
```

(b) Add a helper above `mergeConsecutiveSpeakerSegments` (line ~115) and rework the function (lines 119-153) to:

```ts
/** A segment's end: its real utterance end when sane, else its start. */
function segmentEndMs(seg: RawSegment): number {
    return typeof seg.endTimestamp === 'number' && seg.endTimestamp >= seg.timestamp
        ? seg.endTimestamp
        : seg.timestamp;
}

/**
 * Merge consecutive segments from the same speaker
 * This reduces fragmentation from real-time transcription
 */
function mergeConsecutiveSpeakerSegments(
    segments: RawSegment[]
): { speaker: string; text: string; startMs: number; endMs: number }[] {
    if (segments.length === 0) return [];

    const merged: { speaker: string; text: string; startMs: number; endMs: number }[] = [];
    let current = {
        speaker: segments[0].speaker,
        text: segments[0].text,
        startMs: segments[0].timestamp,
        endMs: segmentEndMs(segments[0])
    };

    for (let i = 1; i < segments.length; i++) {
        const seg = segments[i];
        // Gap between the previous segment's END and this one's START. With
        // real end timestamps this is a true silence gap; for legacy rows it
        // degenerates to the old start-to-start distance.
        const gap = seg.timestamp - current.endMs;

        // Merge if same speaker and gap < 5 seconds
        if (seg.speaker === current.speaker && gap < 5000) {
            current.text += ' ' + seg.text;
            current.endMs = Math.max(current.endMs, segmentEndMs(seg));
        } else {
            merged.push(current);
            current = {
                speaker: seg.speaker,
                text: seg.text,
                startMs: seg.timestamp,
                endMs: segmentEndMs(seg)
            };
        }
    }

    merged.push(current);
    return merged;
}
```

- [ ] **Step 4: Thread `endTimestamp` into both RAG entry points**

(a) `electron/rag/RAGManager.ts` — the `reprocessMeeting` mapping (lines 392-396) becomes:

```ts
            // Convert to RawSegment format
            const segments = meeting.transcript.map((t: any) => ({
                speaker: t.speaker,
                text: t.text,
                timestamp: t.timestamp,
                ...(typeof t.endTimestamp === 'number' ? { endTimestamp: t.endTimestamp } : {})
            }));
```

(b) `electron/main.ts` — the `processCompletedMeetingForRAG` mapping (lines 6453-6457) becomes:

```ts
        const segments = meeting.transcript.map(t => ({
          speaker: t.speaker,
          text: t.text,
          timestamp: t.timestamp,
          ...(typeof t.endTimestamp === 'number' ? { endTimestamp: t.endTimestamp } : {})
        }));
```

- [ ] **Step 5: Run tests and typecheck to verify they pass**

Run:
```bash
npm run build:electron
node --test electron/rag/__tests__/TranscriptPreprocessorEndMs.test.mjs
npm run typecheck:electron
```
Expected: all 3 tests PASS; typecheck exit 0.

- [ ] **Step 6: Commit**

```bash
git add electron/rag/TranscriptPreprocessor.ts electron/rag/RAGManager.ts electron/main.ts electron/rag/__tests__/TranscriptPreprocessorEndMs.test.mjs
git commit -m "feat(rag): CleanedSegment.endMs uses real segment end timestamps (chunks.end_timestamp_ms becomes real)"
```

---

### Task 7: Notes pipeline — normalizer threads ends, chunker uses them

**Files:**
- Modify: `electron/services/meeting/types.ts` (`NormalizedTranscriptSegment`, lines 20-28)
- Modify: `electron/services/meeting/TranscriptNormalizer.ts` (`RawTranscriptSegment` `:3-9`, `normalize()` push `:93-101`)
- Modify: `electron/services/meeting/TranscriptChunker.ts` (`buildChunk` `:88-103`)
- Test: `electron/services/meeting/__tests__/TranscriptChunkerEndMs.test.mjs` (new)

**Interfaces:**
- Consumes: `TranscriptSegment.endTimestamp` (Task 4) — `MeetingContextAssembler` passes `TranscriptSegment[]` straight into `TranscriptNormalizer.normalize()` (structural typing), so no assembler edits are needed.
- Produces: `NormalizedTranscriptSegment` gains `endTimestamp?: number`; `TranscriptChunk.timeRange.endMs` becomes `max(real segment ends, falling back per-segment to start)` instead of `max(starts)`. `MeetingSummaryReducer` reads `timeRange.startMs` only — unaffected.
- Explicitly NOT changed: `formatNormalizedSegment` keeps its `[Ns]` start-only prefix — the LLM prompt format and the evidence-ref round trip (`EvidenceRef.timestampMs` is LLM-authored) stay untouched. The end time is *accessible* on the normalized type for those layers, which is what the spec requires ("where useful").

- [ ] **Step 1: Write the failing test**

Create `electron/services/meeting/__tests__/TranscriptChunkerEndMs.test.mjs` (loader pattern precedent: `MeetingNotesV3.test.mjs:6-8`; requires `npm run build:electron`):

```js
// Segment end timestamps (2026-08-09): the notes-path chunker's
// timeRange.endMs must use real segment end times when available instead of
// the last segment's start. Loads COMPILED modules from dist-electron --
// run `npm run build:electron` first.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const base = path.resolve(__dirname, '../../../../dist-electron/electron/services/meeting');
const load = (name) => import(pathToFileURL(path.join(base, name)).href);
const { TranscriptNormalizer } = await load('TranscriptNormalizer.js');
const { TranscriptChunker } = await load('TranscriptChunker.js');

const CHUNKER_OPTS = { chunkTargetTokens: 200, overlapTargetTokens: 40, shortTranscriptThresholdTokens: 100 };

describe('TranscriptNormalizer endTimestamp threading', () => {
  test('normalize preserves a sane endTimestamp on the segment', () => {
    const normalized = new TranscriptNormalizer().normalize([
      { speaker: 'interviewer', text: 'We agreed to ship the migration next week.', timestamp: 1000, endTimestamp: 4000 },
    ]);
    assert.equal(normalized.segments.length, 1);
    assert.equal(normalized.segments[0].timestamp, 1000);
    assert.equal(normalized.segments[0].endTimestamp, 4000,
      'BUG: normalize() must carry endTimestamp through to NormalizedTranscriptSegment');
  });

  test('normalize drops a nonsensical endTimestamp (before the start)', () => {
    const normalized = new TranscriptNormalizer().normalize([
      { speaker: 'interviewer', text: 'Defensive check against corrupted timing rows.', timestamp: 9000, endTimestamp: 5 },
    ]);
    assert.equal(normalized.segments[0].endTimestamp, undefined,
      'BUG: an end before the start must be discarded, leaving consumers on the start fallback');
  });
});

describe('TranscriptChunker timeRange endMs', () => {
  test('chunk endMs is the max real segment end, not the last start', () => {
    const normalized = new TranscriptNormalizer().normalize([
      { speaker: 'interviewer', text: 'First we walked through the incident timeline in detail.', timestamp: 1000, endTimestamp: 6000 },
      { speaker: 'user', text: 'Then I presented the remediation proposal to the group.', timestamp: 7000, endTimestamp: 12500 },
    ]);
    const chunks = new TranscriptChunker(CHUNKER_OPTS).chunk(normalized);
    assert.ok(chunks.length >= 1, 'expected at least one chunk');
    const lastRange = chunks[chunks.length - 1].timeRange;
    assert.equal(lastRange.startMs, 1000);
    assert.equal(lastRange.endMs, 12500,
      'BUG: timeRange.endMs must be the real end of the last segment, not its start');
  });

  test('segments without ends keep the old start-based endMs', () => {
    const normalized = new TranscriptNormalizer().normalize([
      { speaker: 'interviewer', text: 'First we walked through the incident timeline in detail.', timestamp: 1000 },
      { speaker: 'user', text: 'Then I presented the remediation proposal to the group.', timestamp: 7000 },
    ]);
    const chunks = new TranscriptChunker(CHUNKER_OPTS).chunk(normalized);
    const lastRange = chunks[chunks.length - 1].timeRange;
    assert.equal(lastRange.endMs, 7000,
      'BUG: legacy behavior (endMs = max start) must be preserved when no ends exist');
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run:
```bash
npm run build:electron && node --test electron/services/meeting/__tests__/TranscriptChunkerEndMs.test.mjs
```
Expected: FAIL — the threading test fails (`endTimestamp` undefined) and the endMs test gets 7000 instead of 12500.

- [ ] **Step 3: Implement**

(a) `electron/services/meeting/types.ts` — `NormalizedTranscriptSegment` (lines 20-28) becomes:

```ts
export interface NormalizedTranscriptSegment {
  segmentId: string;
  speaker: string;
  speakerId?: string;
  text: string;
  timestamp: number;
  // True utterance end (epoch ms) when the raw segment carried one. Optional:
  // absent for legacy rows; consumers fall back to `timestamp`.
  endTimestamp?: number;
  uncertainSpeaker?: boolean;
  originalIndex: number;
}
```

(b) `electron/services/meeting/TranscriptNormalizer.ts` — `RawTranscriptSegment` (lines 3-9) becomes:

```ts
export interface RawTranscriptSegment {
  speaker?: string;
  speakerId?: string;
  text?: string;
  timestamp?: number;
  /** True utterance end (epoch ms); optional, legacy rows have none. */
  endTimestamp?: number;
  segmentId?: string;
}
```

and in `normalize()`, after the `timestamp` coercion line (`:81`), add:

```ts
      const endTimestamp = typeof raw?.endTimestamp === 'number' && Number.isFinite(raw.endTimestamp) && raw.endTimestamp >= timestamp
        ? raw.endTimestamp
        : undefined;
```

then in the `normalized.push({ ... })` (lines 93-101), add the field after `timestamp,`:

```ts
      normalized.push({
        segmentId: raw?.segmentId || `seg_${i}`,
        speaker,
        speakerId,
        text,
        timestamp,
        ...(endTimestamp !== undefined ? { endTimestamp } : {}),
        uncertainSpeaker,
        originalIndex: i,
      });
```

(c) `electron/services/meeting/TranscriptChunker.ts` — `buildChunk` (lines 88-103) becomes:

```ts
  private buildChunk(chunkIndex: number, segments: NormalizedTranscriptSegment[], overlapFromPrevious: boolean): TranscriptChunk {
    const text = segments.map(formatNormalizedSegment).join('\n');
    const timestamps = segments.map(s => s.timestamp).filter(t => typeof t === 'number' && t > 0);
    // Chunk end: max of real segment END times, each falling back to that
    // segment's start when no end is known. Before end timestamps existed this
    // was the last segment's START, understating the range by the final
    // utterance's duration.
    const endTimestamps = segments
      .map(s => (typeof s.endTimestamp === 'number' && s.endTimestamp > 0 ? s.endTimestamp : s.timestamp))
      .filter(t => typeof t === 'number' && t > 0);
    return {
      chunkIndex,
      segments,
      text,
      charCount: text.length,
      tokenEstimate: tokenEstimate(text),
      overlapFromPrevious,
      timeRange: {
        ...(timestamps.length && endTimestamps.length ? { startMs: Math.min(...timestamps), endMs: Math.max(...endTimestamps) } : {}),
      },
      segmentIds: segments.map(s => s.segmentId),
    };
  }
```

- [ ] **Step 4: Run tests and typecheck to verify they pass**

Run:
```bash
npm run build:electron
node --test electron/services/meeting/__tests__/TranscriptChunkerEndMs.test.mjs
npm run test:meeting-notes
npm run typecheck:electron
```
Expected: the 4 new tests PASS; the meeting-notes suite passes (no regressions vs. Task 1 baseline); typecheck exit 0.

- [ ] **Step 5: Commit**

```bash
git add electron/services/meeting/types.ts electron/services/meeting/TranscriptNormalizer.ts electron/services/meeting/TranscriptChunker.ts electron/services/meeting/__tests__/TranscriptChunkerEndMs.test.mjs
git commit -m "feat(notes): thread endTimestamp through normalizer; chunk timeRange uses real ends"
```

---

### Task 8: UI access — MeetingDetails rows + display grouping ranges

**Files:**
- Modify: `src/components/MeetingDetails.tsx` (row type `:185-189`; grouping maps at `:419-424` and `:1319-1325`)
- Modify: `src/lib/transcriptGrouping.mjs`
- Modify: `src/lib/transcriptGrouping.d.mts` (hand-written sibling — lockstep with the `.mjs` per Global Constraints)
- Test: `src/lib/__tests__/transcriptGrouping.test.mjs` (append tests)

**Interfaces:**
- Consumes: `endTimestamp?: number` on transcript rows returned by the `get-meeting-details` IPC (Task 5's read map; the IPC handler passes the `Meeting` object through unchanged).
- Produces: the renderer's `Meeting.transcript` row type mirrors the electron side (`endTimestamp?: number`); `TranscriptGroupEntry` in the hand-written `transcriptGrouping.d.mts` gains the matching `endTimestamp?: number`; `groupTranscriptEntries` block `endTimestamp` becomes the real end of the block's last row (fallback: that row's start — exactly today's value), making `findNearestBlockIndex`'s range matching genuinely range-correct for evidence "jump to transcript".
- Explicitly NOT changed: `meetingStartMs` (min of starts — still correct), the rendered timestamp label (block start), the `'native-audio-transcript'` live IPC payload/typings (its sole consumer reads no timestamps).

- [ ] **Step 1: Write the failing tests**

Append to `src/lib/__tests__/transcriptGrouping.test.mjs`:

```js
// ---- real per-row end timestamps (2026-08-09) ----

test('a block\'s endTimestamp uses the last row\'s real endTimestamp when present', () => {
  const entries = [
    { speaker: 'Speaker 1', text: 'Hello', timestamp: 1000, endTimestamp: 2500 },
    { speaker: 'Speaker 1', text: 'world', timestamp: 3000, endTimestamp: 7000 },
  ];
  const out = groupTranscriptEntries(entries);
  assert.equal(out.length, 1);
  assert.equal(out[0].timestamp, 1000);
  assert.equal(out[0].endTimestamp, 7000,
    'BUG: with real ends, the block range must extend to the last row\'s END, not its start');
});

test('rows without endTimestamp keep the legacy start-based block end', () => {
  const entries = [
    { speaker: 'Speaker 1', text: 'Hello', timestamp: 1000 },
    { speaker: 'Speaker 1', text: 'world', timestamp: 3000 },
  ];
  const out = groupTranscriptEntries(entries);
  assert.equal(out[0].endTimestamp, 3000,
    'BUG: legacy rows must group exactly as before (block end = last row start)');
});

test('the merge gap is measured from the previous row\'s END when it has one', () => {
  const entries = [
    { speaker: 'Speaker 1', text: 'a long turn', timestamp: 0, endTimestamp: 10000 },
    { speaker: 'Speaker 1', text: 'continues', timestamp: 10000 + GROUP_GAP_MS },
  ];
  const out = groupTranscriptEntries(entries);
  assert.equal(out.length, 1,
    'BUG: a row starting GROUP_GAP_MS after the previous row\'s real END is the same train of thought; measuring from the previous START would wrongly split it');
});

test('an endTimestamp earlier than the row start is ignored', () => {
  const entries = [
    { speaker: 'Speaker 1', text: 'corrupt end', timestamp: 5000, endTimestamp: 10 },
  ];
  const out = groupTranscriptEntries(entries);
  assert.equal(out[0].endTimestamp, 5000,
    'BUG: a nonsensical end (before the start) must fall back to the start');
});

test('findNearestBlockIndex treats a timestamp inside the real end-extended range as an exact match', () => {
  const blocks = groupTranscriptEntries([
    { speaker: 'Speaker 1', text: 'long block', timestamp: 0, endTimestamp: 20000 },
    { speaker: 'Speaker 2', text: 'next block', timestamp: 21000 },
  ]);
  assert.equal(findNearestBlockIndex(blocks, 19000), 0,
    'BUG: 19000 lies inside block 0\'s real range [0, 20000] and must match it exactly, even though it is numerically nearer to block 1\'s start');
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test src/lib/__tests__/transcriptGrouping.test.mjs`
Expected: FAIL — the endTimestamp/gap/range tests fail; existing tests pass.

- [ ] **Step 3: Implement in `transcriptGrouping.mjs`**

Update the `groupTranscriptEntries` JSDoc `@param` to `{{speaker: unknown, text: string, timestamp: number, endTimestamp?: number}[]} entries` and replace the loop body (lines 38-49) with:

```js
  for (const entry of entries) {
    const text = typeof entry.text === 'string' ? entry.text.trim() : '';
    if (text.length === 0) continue; // skip empty/whitespace-only rows entirely

    // A row's end: its real utterance end when sane (segment end timestamps,
    // 2026-08-09), else its start -- which is exactly the legacy behavior.
    const entryEnd = typeof entry.endTimestamp === 'number' && entry.endTimestamp >= entry.timestamp
      ? entry.endTimestamp
      : entry.timestamp;

    const last = blocks[blocks.length - 1];
    const withinGap = last !== undefined && (entry.timestamp - last.lastTimestamp) <= groupGapMs;
    if (last !== undefined && last.speaker === entry.speaker && withinGap) {
      last.texts.push(text);
      last.lastTimestamp = Math.max(last.lastTimestamp, entryEnd);
    } else {
      blocks.push({ speaker: entry.speaker, timestamp: entry.timestamp, texts: [text], lastTimestamp: entryEnd });
    }
  }
```

(The trailing `return blocks.map(...)` already emits `endTimestamp: block.lastTimestamp` — unchanged.)

In the same commit, update the hand-written sibling `src/lib/transcriptGrouping.d.mts` (Global Constraint: every `.mjs` change updates its `.d.mts` in lockstep). `TranscriptGroupEntry` (lines 3-7) becomes:

```ts
export interface TranscriptGroupEntry<S = string> {
  speaker: S;
  text: string;
  timestamp: number;
  /** End of utterance (epoch ms); absent on legacy rows. */
  endTimestamp?: number;
}
```

(`TranscriptGroupBlock` already declares `endTimestamp: number` on the output side, and `findNearestBlockIndex` already accepts `{ timestamp, endTimestamp }` blocks — both unchanged.)

- [ ] **Step 4: Implement in `MeetingDetails.tsx`**

(a) The row type (lines 185-189) becomes:

```tsx
    transcript?: Array<{
        speaker: string;
        text: string;
        timestamp: number;
        // End of utterance (epoch ms); absent on legacy rows. Mirrors the
        // electron-side Meeting.transcript row type (DatabaseManager.ts) —
        // the boundary is synced by hand.
        endTimestamp?: number;
    }>;
```

(b) The transcript-tab grouping map (lines 1319-1325) becomes:

```tsx
                                        const groupedBlocks = groupTranscriptEntries(
                                            filteredTranscript.map(entry => ({
                                                speaker: resolveSpeakerName(entry.speaker),
                                                text: entry.text,
                                                timestamp: entry.timestamp,
                                                ...(typeof entry.endTimestamp === 'number' ? { endTimestamp: entry.endTimestamp } : {}),
                                            })),
                                        );
```

(c) The copy-path grouping map (lines 419-424) becomes:

```tsx
            const groupedForCopy = groupTranscriptEntries(
                meeting.transcript.map(t => ({
                    speaker: resolveSpeakerName(t.speaker),
                    text: t.text,
                    timestamp: t.timestamp,
                    ...(typeof t.endTimestamp === 'number' ? { endTimestamp: t.endTimestamp } : {}),
                })),
            );
```

- [ ] **Step 5: Run tests and typechecks to verify they pass**

Run:
```bash
node --test src/lib/__tests__/transcriptGrouping.test.mjs
npx --no-install tsc --noEmit -p tsconfig.json
npm run typecheck:electron
```
Expected: all grouping tests PASS (existing + 5 new); both typechecks exit 0.

- [ ] **Step 6: Commit**

```bash
git add src/lib/transcriptGrouping.mjs src/lib/transcriptGrouping.d.mts src/lib/__tests__/transcriptGrouping.test.mjs src/components/MeetingDetails.tsx
git commit -m "feat(ui): transcript rows carry endTimestamp; display grouping uses real block ranges"
```

---

### Task 9: Full verification sweep + Windows handoff checklist

**Files:**
- Create: `docs/plans/verification/2026-08-09-segment-end-timestamps.md`

**Interfaces:**
- Consumes: everything above.
- Produces: a clean full-suite run in WSL and the dated manual checklist (repo convention: `docs/plans/verification/`) covering what only the user's Windows build can prove.

- [ ] **Step 1: Run the complete WSL verification sweep**

Run:
```bash
cd /home/dan/code/iago/.worktrees/segment-end-timestamps
npm run typecheck:electron
npx --no-install tsc --noEmit -p tsconfig.json
npm run build:electron
timeout 420 npm test > /home/dan/code/iago/.worktrees/.the-usual-logs/segment-end-timestamps/test-final.log 2>&1 || true
grep -E '^[[:space:]]*not ok' /home/dan/code/iago/.worktrees/.the-usual-logs/segment-end-timestamps/test-final.log \
  | sed -E 's/^[[:space:]]*not ok [0-9]+ -? ?//; s/ # .*$//' | sort -u \
  > /home/dan/code/iago/.worktrees/.the-usual-logs/segment-end-timestamps/test-final-names.txt
diff /home/dan/code/iago/.worktrees/.the-usual-logs/segment-end-timestamps/test-baseline-names.txt \
     /home/dan/code/iago/.worktrees/.the-usual-logs/segment-end-timestamps/test-final-names.txt
npm run test:meeting-notes 2>&1 | tail -10
ELECTRON_RUN_AS_NODE=1 /home/dan/code/iago/node_modules/.bin/electron --test electron/services/__tests__/TranscriptEndTimestampPersistence.test.mjs electron/services/__tests__/SaveMeetingIdempotency.test.mjs electron/services/__tests__/ModeDataSafetyMigration.test.mjs
node --test electron/rag/__tests__/TranscriptPreprocessorEndMs.test.mjs
node --test src/lib/__tests__/transcriptGrouping.test.mjs
```
Expected: both typechecks exit 0. The `npm test` run is killed by `timeout` (exit 124) — expected: the suite always hangs on the pre-existing `IntelligenceEngineScreenContext.test.mjs` (see Global Constraints). The `diff` must show NO `>` lines (a name only in the final run = a regression — fix it before proceeding; `<` lines, i.e. baseline failures that disappeared, are fine). The three DB test files pass under the Electron runner; all remaining runs fully green. Do not rationalize new failures away.

- [ ] **Step 2: Write the Windows verification checklist**

Create `docs/plans/verification/2026-08-09-segment-end-timestamps.md`:

```markdown
# Verification checklist: segment end timestamps (2026-08-09)

WSL-side verification already done on branch `segment-end-timestamps`
(typecheck electron + renderer, build:electron, full node:test sweep diffed
clean against the recorded pre-existing-failure baseline — the suite's ~147
pre-existing failures and its known hang are unchanged; DB suites green under
the Electron-ABI runner). The items below can only be proven on the Windows
build — run them there.

## Windows build

- [ ] Sync the build checkout, `npm install`, `npm run dist` (per AGENTS.md).
- [ ] Stale-native-binary pitfall: confirm
      `node_modules/better-sqlite3/build/Release/better_sqlite3.node` is not
      shadowing the Electron-ABI prebuilt (AGENTS.md known pitfall) — a stale
      binary makes the DB silently no-op, which would mask the migration.

## Fixture smoke (audio → STT → persistence pipeline)

- [ ] `npm run test:fixture-smoke` passes.
- [ ] After a fixture (or real) meeting, inspect the DB
      (`%APPDATA%/<app>/…` userData sqlite file):
      `SELECT timestamp_ms, end_timestamp_ms, content FROM transcripts ORDER BY id DESC LIMIT 10;`
      Expect: `end_timestamp_ms` non-NULL on new rows, `>= timestamp_ms`, and
      for Deepgram utterances the span should look like a plausible speech
      duration (roughly text length / speaking rate), not 0 and not minutes.
- [ ] Startup log shows
      `[DatabaseManager] Applying migration v19 → v20: Add transcripts.end_timestamp_ms column`
      exactly once on the first run against an existing DB, and old meetings
      still open fine in Meeting Details (legacy rows have NULL end — nothing
      breaks, UI falls back to start times).

## ElevenLabs live check (needs an ElevenLabs key; optional but recommended)

- [ ] With ElevenLabs selected, watch the console for
      `[ElevenLabsStreaming] RAW[n]:` lines — confirm whether
      `committed_transcript_with_timestamps` messages arrive alongside or
      instead of plain `committed_transcript`. NOTE: RAW logging caps at the
      first 10 WS messages (`ElevenLabsStreamingSTT.ts:269-272`), so speak
      IMMEDIATELY after connecting (or temporarily raise the cap) — a commit
      arriving after 10 partials would be invisible and could fake a "never
      arrives" conclusion.
- [ ] Confirm finals still appear exactly once each (no duplicates, none
      missing) and new DB rows get end timestamps. (The commit gate's sibling
      dedup assumes plain/timestamped sibling texts are identical — a
      duplicate here would falsify that residual assumption; report it.)
- [ ] Param hygiene note: the connect URL passes `sample_rate=`, which is NOT
      in the current docs' URL-param list (`audio_format=` is; default
      pcm_16000). Audio works today by default-coincidence — while watching
      the RAW logs, confirm commits arrive; consider a follow-up migrating to
      `audio_format=` if ElevenLabs tightens param validation.

## Fidelity expectations (documented approximations — not bugs)

- Deepgram: start & end share the same receipt-latency bias; (end − start) is
  a true word-derived audio duration.
- ElevenLabs: end = commit receipt time; start back-dated by the word span.
- Whisper/Google/OpenAI/Soniox/Rest: end = wall-clock at finalization
  (receipt time in main.ts) — overshoots the true end by the provider's
  finalization latency. Rows are still ordered and end >= start.
```

- [ ] **Step 3: Commit**

```bash
git add docs/plans/verification/2026-08-09-segment-end-timestamps.md
git commit -m "docs: Windows verification checklist for segment end timestamps"
```

---

## Spec coverage map (self-review record)

| Spec requirement | Covering task(s) | Production proof |
|---|---|---|
| Deepgram end from last word's `end` offset | 1, 2 | Coalescer audio-span tests + Deepgram wiring tests; Windows fixture smoke checks real spans in DB rows |
| ElevenLabs: parse include_timestamps data if usable | 3 | Gate unit tests (11) + wiring structural tests; live-check item in the Windows checklist |
| Whisper / no-timing providers: wall-clock-at-finalization fallback + fidelity note | 4 | `endedAtMs ?? Date.now()` stamp + structural test; fidelity documented in code comment, plan, and checklist |
| Thread end through coalescer, TranscriptSegment, main.ts, persistence | 1, 2, 4, 5 | Unit + structural tests; DB round-trip test |
| `end_timestamp_ms` column via existing migration pattern; legacy rows nullable, no backfill | 5 | Real-`runMigrations()` migration test incl. legacy-v19 row staying NULL |
| Reads updated: SessionTracker, RAG chunker min/max, MeetingSummaryV3 evidence, TranscriptNormalizer, MeetingDetails UI | 4, 5, 6, 7, 8 | Round-trip, preprocessor, chunker, grouping tests. SessionTracker carries the field on `fullTranscript` (pass-through, no reader change needed); MeetingSummaryV3 evidence timestamps are LLM-authored — the normalized segments it summarizes now *carry* `endTimestamp` (Task 7) which is the "accessible where useful" bar; the chunks table's `end_timestamp_ms` becomes real via Task 6 |
| Backward compatibility: absent end never breaks anything | all | Optional at every layer + explicit legacy-fallback tests in Tasks 5, 6, 7, 8 |
| No building/running the app in WSL | Global Constraints, every task's commands | Only tsc/esbuild/node:test used; Windows items handed off via checklist |
