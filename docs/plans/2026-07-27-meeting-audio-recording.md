# Debug Meeting-Audio Recording Implementation Plan

> **For agentic workers:** This plan is executed task-by-task by the
> workflow's execute stage: a fresh implementer per task, with a spec +
> quality review after each task. Steps use checkbox (`- [ ]`) syntax
> for tracking.

**Goal:** When the hand-edited `"debugRecordMeetings": true` flag is set in settings.json, record each meeting's audio (the exact bytes handed to `stt.write()`) into per-channel WAV files on disk, with a UI indicator and an "open folder" link, so meetings can be replayed through the STT pipeline as local evals.

**Architecture:** A pure `.mjs` core (`wavRecorderCore.mjs`, WAV header construction/patching + chunk accounting, following the `utteranceCoalescer.mjs` precedent) is wrapped by an I/O class (`MeetingAudioRecorder.ts`) that streams WAV data to disk and patches RIFF/data length fields on stop. `main.ts` gets minimal wiring: a flag + privacy check at meeting start (idempotent against re-entrant starts), a four-line tee at the two per-channel `stt.write()` routing points (live chunks + a rate-gated discovery pre-roll), stop/meta-id at meeting end, and an IPC status broadcast paired with a pull-style status invoke. The renderer overlay shows a status pill with an `[open]` link driven by that broadcast plus a mount-time initial-state pull.

**Tech Stack:** Electron main process (TypeScript, CommonJS via esbuild bundle), pure Node `.mjs` modules with hand-written `.d.mts` typings, `node --test` + `node:assert/strict` unit tests, React 18 + Tailwind renderer.

## Global Constraints

Copied verbatim from the spec — every task's requirements implicitly include these:

- Flag name: `"debugRecordMeetings": true` in settings.json, read via the existing SettingsManager. Checked once at meeting start. **No settings-UI toggle.**
- Two separate **mono** WAVs per meeting: `system.wav` (interviewer/system-audio channel) and `mic.wav` (user/microphone channel). **Not stereo mux.**
- Tap point: the `main.ts` per-channel routing point where chunks are handed to `stt.write()` — exactly the bytes STT hears (post-silence-suppression, post-rate-lock, 16kHz mono s16le), provider-agnostic, single code path. This includes the discovery pre-roll buffers that are also written to STT.
- File layout: `<os.tmpdir()>/iago-recordings/<yyyy-MM-dd-HHmmss>/` containing `system.wav`, `mic.wav`, `meta.json`. meta.json contains: meeting id (added once known), per-channel sample rate, first-chunk wall-clock timestamps per channel. **No retention/rotation logic** — OS owns temp cleanup.
- Lifecycle: recorder starts at meeting start (when flag on), stops at meeting stop. WAV data streamed to disk incrementally; RIFF/data length header fields patched on stop (crash mid-meeting leaves a recoverable file). meta.json updated with meeting id once known.
- UI indicator copy (exact): `● DEBUG: recording audio to disk — [open]`. Shown on the main meeting screen while recording; `[open]` opens the current meeting's recording directory via `shell.openPath()`. Link live from meeting start. Indicator cleared on meeting stop or if recording fails.
- Error handling: recording is **strictly best-effort**. Any failure logs loudly, tears down the recorder, updates the UI note to off, and never interrupts capture or STT.
- Out of scope (YAGNI): settings UI toggle; retention/rotation; encryption; pre-suppression raw audio; stereo mux; auto-pairing recordings with transcripts beyond meeting id in meta.json.
- **Stage-2 adjudicated addition (load-bearing validation, A7):** recording honors the existing fail-secure privacy posture — when `meetingRetention === 'never'` (via SettingsManager) or the meeting's metadata carries `doNotPersist: true` (available at start; the launcher stamps it), the recorder does NOT start, and logs loudly why. Audio is strictly more sensitive than the transcript the existing stop-time persistence gate (`MeetingPersistence.stopMeeting`) protects, so the same posture applies at meeting start.

**Repo/environment constraints:**

- This WSL checkout is **edit-only** (the app builds/runs on Windows per AGENTS.md). Verification here = `node --test electron/audio/__tests__/<file>.test.mjs`, `npm run typecheck:electron`, and `npm run build:electron` (a pure esbuild transpile — cross-platform JS, used by the repo's own `npm test` script; this is NOT the forbidden "build/run the app in WSL").
- The worktree has **no `node_modules`**. One-time setup (needed before `typecheck:electron` / `build:electron`; `node --test` on pure `.mjs` needs nothing):

  ```bash
  cd /home/dan/code/iago/.worktrees/meeting-audio-recording
  [ -e node_modules ] || ln -s ../../node_modules node_modules
  ```

- **Do NOT push.** Commit to the worktree branch only. Runtime verification on Windows (`npm run dist` + manual meeting + `test:fixture-smoke` replay) is a follow-up per the spec, not automated here.
- Do not touch any file not listed in a task. (The main working tree — not this worktree — contains unrelated uncommitted `finalizationGuard.*` / `DeepgramStreamingSTT.ts` work; irrelevant here, just never copy or "fix" it.)
- Repo commit style: conventional commits with scope, e.g. `feat(audio): ...` (see `git log`).
- Repo test conventions: `import { test, describe } from 'node:test'`, `import assert from 'node:assert/strict'`, and **every assertion carries a third-argument message explaining why it matters**.

## Scope Check

Single subsystem (one recorder + its wiring + one indicator), one plan. Tasks 1–2 produce a working, independently testable recorder; Tasks 3–5 wire it into production paths; Task 6 verifies the whole.

## File Structure

| File | Status | Responsibility |
|---|---|---|
| `electron/audio/wavRecorderCore.mjs` | Create | Pure logic: WAV header bytes, header length-field patches, per-channel chunk accounting, recording dir naming, meta.json assembly. No I/O. |
| `electron/audio/wavRecorderCore.d.mts` | Create | Hand-written typings for the above (repo convention). |
| `electron/audio/__tests__/wavRecorderCore.test.mjs` | Create | Pure unit tests (no build step). |
| `electron/audio/MeetingAudioRecorder.ts` | Create | All fs I/O + recorder lifecycle (start/writeChunk/setMeetingId/stop/fail). Imports nothing from `'electron'` so its compiled output is plain-node testable. |
| `electron/audio/__tests__/MeetingAudioRecorder.test.mjs` | Create | Lifecycle test against compiled output; round-trips through `parseWavFile`. |
| `electron/services/SettingsManager.ts` | Modify | Add `debugRecordMeetings?: boolean;` to `AppSettings`. |
| `electron/main.ts` | Modify | Recorder field + privacy-gated, idempotent start hook + stop hook + 4 rate-gated tee lines + pre-roll rate stamp + meta-id stamp + `recording-status` broadcast + directory/status accessors + `os` import. |
| `electron/audio/__tests__/meetingRecorderWiring.test.mjs` | Create | Source-text wiring test (repo precedent: `MicRecoveryUsesCanonicalWiring.test.mjs`). |
| `electron/ipcHandlers.ts` | Modify | `safeHandle('recording-open-folder')` → `shell.openPath`; `safeHandle('recording-get-status')` initial-state pull. |
| `electron/preload.ts` | Modify | `onRecordingStatusChanged` + `recordingOpenFolder` + `recordingGetStatus` (interface + impl). |
| `src/types/electron.d.ts` | Modify | Renderer-facing declarations for the same three members. |
| `electron/audio/__tests__/recordingIpcWiring.test.mjs` | Create | Source-text test for handler/preload/typings. |
| `src/components/IagoInterface.tsx` | Modify | Recording state, IPC listener effect + mount-time initial-state pull, status pill with `[open]` button. |
| `electron/audio/__tests__/recordingIndicatorSource.test.mjs` | Create | Source-text test for the indicator. |

Key load-bearing facts (verified against the worktree at HEAD `172e470`, then re-validated by the Stage-2 load-bearing validation — ledger + validator reports in the workflow logs; line numbers drift as tasks land — always anchor on the quoted code, not the number):

- Tee points: `this.googleSTT?.write(chunk)` at `electron/main.ts:3331` (in `wireSystemCapture`'s `'data'` handler) and `this.googleSTT_User?.write(chunk)` at `main.ts:3536` (in `wireMicCapture`); plus discovery pre-roll writes `this.googleSTT?.write(preroll)` at `main.ts:3328` and `this.googleSTT_User?.write(preroll)` at `main.ts:3432`. **A4 confirmed:** an exhaustive classification of all 91 `googleSTT*` accesses in `main.ts` proved these four sites are the ONLY audio writes into meeting STT — every other access is control-plane (`setSampleRate`, `finalize`, `stop`, `waitForDrain` — read-side, no replay writes) or creation/null checks; aliases never `.write()`.
- `wireSystemCapture`/`wireMicCapture` re-run on reconfigure/recovery/resume — recorder state must live on `AppState`, never in the wiring closures.
- Chunks are raw PCM s16le mono `Buffer`s. **A1 confirmed (now proven, not assumed):** the native layer moves each emitted chunk into an owned napi Buffer (`std::mem::take(&mut self.buffer)` → `Buffer::from(take)`, `native-module/src/lib.rs:115-122`), so no defensive copy is needed — independently of the fact that `fs.writeSync` inside the `'data'` handler completes before anything else runs.
- **Sample-rate integrity (A3 corrected):** `capture.getSampleRate()` returns the canonical **emitted** rate (16000), but constancy is **per capture instance, not per meeting** — HFP auto-switch/recovery/reconfigure recreate the capture, which re-derives its rate. The discovery **pre-roll is at the probe's NATIVE rate (~48kHz) on live hardware** — no resampler exists in the probe path (`native-module/src/microphone.rs:185-245`, `probePcm.mjs`) — while the stream is locked at 16k; only in fixture mode are both genuinely 16k (`main.ts:2255-2257`). Hence Task 3's pre-roll rate gate and Task 2's latch-and-drop guard in `writeChunk`. A rare designed passthrough fallback (native `Resampler::new` failure) emits native-rate for a whole instance — accepted residual **R1** in the ledger. NOTE: feeding the native-rate pre-roll into the 16k-locked STT stream is a **pre-existing product bug (ledger N2, "chipmunked pre-roll")** worth a follow-up outside this plan.
- Meeting lifecycle: `AppState.startMeeting(metadata?)` at `main.ts:5655` (hooks here cover both the IPC and calendar start paths), `AppState.endMeeting()` at `main.ts:5956`. **No meeting id exists at start** — it is minted at stop by `const meetingId = await this.intelligenceManager.stopMeeting();` (`main.ts:6191`, `string | null`). **A13 corrected:** `startMeeting` has **NO re-entrancy guard** (unlike `endMeeting`'s `_endMeetingInFlight`); the calendar-notification path and the `start-meeting` IPC both call it unguarded, and `_meetingGeneration` (`main.ts:5742`) only self-heals the audio pipeline — hence Task 3's idempotent recorder start and Task 2's collision-proof directory creation. Meeting metadata CAN carry `doNotPersist: true` at start — the launcher stamps it when retention is `'never'` (`src/App.tsx:378`, pinned by `RetentionUiReachability.test.mjs:41-46`) — which Task 3's privacy gate consumes (A7).
- Broadcast precedent: `private sendSttStatus(payload: any) { this.sendToMeetingSurfaces('stt-status', payload); }` at `main.ts:1142-1144`; `sendToMeetingSurfaces` (`main.ts:1060-1068`) hits the Launcher + Overlay windows. **A10 corrected:** a one-shot push races renderer load/mount (no `did-finish-load` sync exists anywhere; `sendToWindow` checks only `isDestroyed()`), so the repo's own precedent pairs push with a mount-time pull — `Launcher.tsx:190-202` `getMeetingActive()` + `safeHandle('get-meeting-active')` (`ipcHandlers.ts:427`) — mirrored here by Task 4's `recording-get-status`.
- **A11 confirmed:** SettingsManager round-trips hand-edited unknown keys — `loadSettings` assigns the whole parsed object and `saveSettings` re-serializes it (`SettingsManager.ts:263-266`, `302-306`); only the typed `get()` needs the `AppSettings` key Task 3 adds.
- `shell` is already imported in `main.ts:1` and `ipcHandlers.ts:4`; `ipcHandlers.ts` already imports `os`, `path`, `fs`; **`main.ts` does NOT import `os`** (it does import `path`, line 10).
- `parseWavFile(filePath: string): ParsedWav` is exported from `electron/audio/FixtureCapture.ts:33` and **throws** unless audioFormat=1, mono, 16-bit, 16000Hz. `FixtureCapture.ts` imports nothing from `'electron'`, so its compiled output loads in plain node.
- esbuild (`npm run build:electron`) compiles every `electron/**/*.ts` as an entry point into `dist-electron/electron/...` with `bundle: true`, so `.mjs` imports (with extension, e.g. `from './wavRecorderCore.mjs'`) are inlined.

---

### Task 1: Pure WAV core module (`wavRecorderCore.mjs`)

**Files:**
- Create: `electron/audio/wavRecorderCore.mjs`
- Create: `electron/audio/wavRecorderCore.d.mts`
- Test: `electron/audio/__tests__/wavRecorderCore.test.mjs`

**Interfaces:**
- Consumes: nothing (pure, Node `Buffer` global only).
- Produces (Task 2 relies on these exact signatures):
  - `WAV_HEADER_BYTES: number` (= 44)
  - `buildWavHeader(opts: { sampleRate: number; dataBytes?: number }): Buffer`
  - `buildHeaderPatches(dataBytes: number): { offset: number; value: number }[]`
  - `initChannelState(): ChannelState` where `ChannelState = { bytesWritten: number; sampleRate: number | null; firstChunkAtMs: number | null }`
  - `noteChunk(state: ChannelState, chunkByteLength: number, sampleRate: number, nowMs: number): ChannelState` (pure reducer, returns new state)
  - `formatRecordingDirName(date: Date): string` (local time, `yyyy-MM-dd-HHmmss`)
  - `buildMeta(opts: { meetingId: string | null; channels: { system: ChannelState | null; mic: ChannelState | null } }): RecordingMeta`

- [ ] **Step 1: Write the failing test**

Create `electron/audio/__tests__/wavRecorderCore.test.mjs`:

```js
// Unit coverage for the pure WAV/recording bookkeeping core behind the
// debugRecordMeetings flag (docs/designs/meeting-audio-recording.md).
// Motivation: on 2026-07-27 a Deepgram server-side finalization bug silently
// deleted ~66 words from a meeting transcript, and with no source audio there
// was no way to re-transcribe or build a regression eval. These recordings
// must be byte-compatible with the existing fixture runner, which (via
// parseWavFile in FixtureCapture.ts) accepts ONLY audioFormat=1, mono,
// 16-bit, 16000Hz WAVs -- hence the exact header-field assertions here.
//
// This module holds ONLY pure computation (header bytes, length-field
// patches, chunk accounting, dir naming, meta assembly) -- no fs, no clock.
// MeetingAudioRecorder.ts owns all I/O. Mirrors the utteranceCoalescer.mjs
// precedent: a pure module, tested with no build step.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  WAV_HEADER_BYTES,
  buildWavHeader,
  buildHeaderPatches,
  initChannelState,
  noteChunk,
  formatRecordingDirName,
  buildMeta,
} from '../wavRecorderCore.mjs';

describe('buildWavHeader', () => {
  test('produces the canonical 44-byte PCM16 mono header at 16kHz', () => {
    const h = buildWavHeader({ sampleRate: 16000 });
    assert.equal(h.length, WAV_HEADER_BYTES, 'header must be the canonical 44 bytes -- the layout every other writer in this repo uses and parseWavFile expects');
    assert.equal(h.toString('ascii', 0, 4), 'RIFF', 'missing RIFF magic makes parseWavFile throw "not a valid RIFF/WAVE file"');
    assert.equal(h.readUInt32LE(4), 36, 'riff size with zero data bytes must be 36 (header remainder) -- patched to 36+data on stop');
    assert.equal(h.toString('ascii', 8, 12), 'WAVE', 'WAVE form type is required by the parser');
    assert.equal(h.toString('ascii', 12, 16), 'fmt ', 'fmt chunk id includes the trailing space');
    assert.equal(h.readUInt32LE(16), 16, 'fmt chunk size for plain PCM is 16');
    assert.equal(h.readUInt16LE(20), 1, 'audioFormat must be 1 (plain PCM, never WAVE_FORMAT_EXTENSIBLE) -- parseWavFile rejects anything else');
    assert.equal(h.readUInt16LE(22), 1, 'mono: the design records two SEPARATE mono files, not stereo mux');
    assert.equal(h.readUInt32LE(24), 16000, 'sample rate field must carry the rate the STT stream was locked to');
    assert.equal(h.readUInt32LE(28), 32000, 'byteRate = sampleRate * blockAlign (16000 * 2) for s16le mono');
    assert.equal(h.readUInt16LE(32), 2, 'blockAlign = 1 channel * 16 bits / 8');
    assert.equal(h.readUInt16LE(34), 16, 'bitsPerSample must be 16 (s16le)');
    assert.equal(h.toString('ascii', 36, 40), 'data', 'data chunk id must follow fmt immediately (canonical layout)');
    assert.equal(h.readUInt32LE(40), 0, 'data size starts at 0 and is patched on stop -- a crash leaves a recoverable file');
  });

  test('embeds dataBytes when known up front', () => {
    const h = buildWavHeader({ sampleRate: 16000, dataBytes: 1280 });
    assert.equal(h.readUInt32LE(4), 36 + 1280, 'riff size must be 36 + dataBytes');
    assert.equal(h.readUInt32LE(40), 1280, 'data size must equal dataBytes');
  });

  test('honors a non-16k sample rate (rate comes from the capture, not a constant)', () => {
    const h = buildWavHeader({ sampleRate: 24000 });
    assert.equal(h.readUInt32LE(24), 24000, 'header must record whatever rate the first chunk reported');
    assert.equal(h.readUInt32LE(28), 48000, 'byteRate must track the rate (24000 * 2)');
  });

  test('rejects a non-positive or non-integer sample rate', () => {
    assert.throws(() => buildWavHeader({ sampleRate: 0 }), /invalid sampleRate/, 'a zero rate would produce a silently unplayable file -- fail loudly instead');
    assert.throws(() => buildWavHeader({ sampleRate: 16000.5 }), /invalid sampleRate/, 'fractional rates cannot be represented in the header field');
  });
});

describe('buildHeaderPatches', () => {
  test('returns exactly the two length-field patches at the canonical offsets', () => {
    const patches = buildHeaderPatches(1280);
    assert.deepEqual(
      patches,
      [
        { offset: 4, value: 36 + 1280 },
        { offset: 40, value: 1280 },
      ],
      'stop() must patch riff size (offset 4) and data size (offset 40) -- the only two fields that depend on how much audio was written',
    );
  });

  test('zero data bytes patches back to the initial header values', () => {
    assert.deepEqual(buildHeaderPatches(0), [
      { offset: 4, value: 36 },
      { offset: 40, value: 0 },
    ], 'a meeting with no audio on a channel must still produce a valid empty WAV');
  });
});

describe('chunk accounting', () => {
  test('initChannelState starts empty', () => {
    assert.deepEqual(
      initChannelState(),
      { bytesWritten: 0, sampleRate: null, firstChunkAtMs: null },
      'nulls (not 0/undefined) signal "channel never produced audio" to meta.json',
    );
  });

  test('noteChunk accumulates bytes and latches first-chunk rate + timestamp', () => {
    let s = initChannelState();
    s = noteChunk(s, 640, 16000, 1000);
    s = noteChunk(s, 320, 16000, 1020);
    assert.equal(s.bytesWritten, 960, 'bytesWritten must sum every teed chunk -- it becomes the patched data-size field');
    assert.equal(s.sampleRate, 16000, 'sample rate is recorded per channel for meta.json');
    assert.equal(s.firstChunkAtMs, 1000, 'first-chunk wall-clock timestamp must latch on the FIRST chunk only (meta.json requirement)');
  });

  test('noteChunk is a pure reducer: does not mutate its input', () => {
    const s0 = initChannelState();
    noteChunk(s0, 640, 16000, 1000);
    assert.deepEqual(s0, { bytesWritten: 0, sampleRate: null, firstChunkAtMs: null }, 'pure-module precedent: reducers return new state, callers own the reference');
  });
});

describe('formatRecordingDirName', () => {
  test('formats local time as yyyy-MM-dd-HHmmss with zero padding', () => {
    // Month index 6 = July; local-time constructor avoids TZ flakiness.
    const d = new Date(2026, 6, 5, 9, 3, 7);
    assert.equal(formatRecordingDirName(d), '2026-07-05-090307', 'directory name is the spec-mandated <yyyy-MM-dd-HHmmss> local timestamp');
  });
});

describe('buildMeta', () => {
  test('assembles meeting id, per-channel sample rate, and ISO first-chunk timestamps', () => {
    const system = { bytesWritten: 960, sampleRate: 16000, firstChunkAtMs: 1753628400123 };
    const meta = buildMeta({ meetingId: 'mtg-abc', channels: { system, mic: null } });
    assert.equal(meta.meetingId, 'mtg-abc', 'meeting id pairs the recording with its transcript');
    assert.equal(meta.channels.system.sampleRate, 16000, 'per-channel sample rate is a spec-mandated meta.json field');
    assert.equal(
      meta.channels.system.firstChunkAt,
      new Date(1753628400123).toISOString(),
      'first-chunk timestamps are stored as ISO strings so evals can align the two unsynchronized channels',
    );
    assert.equal(meta.channels.system.bytesWritten, 960, 'byte count lets an eval sanity-check a truncated (crashed) recording');
    assert.equal(meta.channels.mic, null, 'a channel that never produced audio must be null, not a zeroed object');
  });

  test('meeting id is null until persistence mints one at meeting stop', () => {
    const meta = buildMeta({ meetingId: null, channels: { system: null, mic: null } });
    assert.equal(meta.meetingId, null, 'no meeting id exists at meeting START (it is minted at stop by MeetingPersistence) -- meta must be valid without it');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
cd /home/dan/code/iago/.worktrees/meeting-audio-recording
node --test electron/audio/__tests__/wavRecorderCore.test.mjs
```

Expected: FAIL — `Cannot find module '.../electron/audio/wavRecorderCore.mjs'`.

- [ ] **Step 3: Write the implementation**

Create `electron/audio/wavRecorderCore.mjs`:

```js
// Pure WAV/recording bookkeeping logic for the debug meeting-audio recorder
// (docs/designs/meeting-audio-recording.md). Motivation: on 2026-07-27 a
// Deepgram server-side finalization bug silently deleted ~66 words from a
// meeting transcript; with no source audio there was no way to re-transcribe
// or build a regression eval. With debugRecordMeetings on, every meeting
// produces per-channel WAVs that plug directly into the fixture/eval harness
// (IAGO_FIXTURE_MIC / IAGO_FIXTURE_SPEAKER).
//
// THIS MODULE owns ONLY pure computation -- header bytes, header length-field
// patches, per-channel chunk accounting, recording-directory naming, and
// meta.json assembly. MeetingAudioRecorder.ts owns all fs I/O. Mirrors the
// utteranceCoalescer.mjs precedent: a pure module, unit-tested in isolation
// (no build step), imported directly by the TS class and its tests.
//
// Format: the canonical 44-byte RIFF header for PCM16 mono (audioFormat=1),
// the exact layout parseWavFile (FixtureCapture.ts) accepts and the same
// byte offsets used by the repo's one-shot writers (RestSTT.ts,
// OpenAIStreamingSTT.ts, ipcHandlers.ts). The recorder writes the header
// with dataBytes=0 up front and patches offsets 4 and 40 on stop, so a
// crash mid-meeting leaves a recoverable file (all PCM bytes present).

export const WAV_HEADER_BYTES = 44;

/**
 * Build a canonical 44-byte PCM16 mono WAV header.
 * @param {{sampleRate: number, dataBytes?: number}} opts
 * @returns {Buffer}
 */
export function buildWavHeader({ sampleRate, dataBytes = 0 }) {
  if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
    throw new Error(`buildWavHeader: invalid sampleRate ${sampleRate}`);
  }
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); // fmt chunk size (plain PCM)
  header.writeUInt16LE(1, 20); // audioFormat = 1 (PCM)
  header.writeUInt16LE(1, 22); // numChannels = 1 (mono)
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byteRate = sampleRate * blockAlign
  header.writeUInt16LE(2, 32); // blockAlign = 1 channel * 16 bits / 8
  header.writeUInt16LE(16, 34); // bitsPerSample (s16le)
  header.write('data', 36);
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

/**
 * The two length-field patches stop() must apply once total data bytes are
 * known. Pure computation so the offsets/values are unit-testable; the
 * caller performs the positioned writes.
 * @param {number} dataBytes
 * @returns {{offset: number, value: number}[]}
 */
export function buildHeaderPatches(dataBytes) {
  return [
    { offset: 4, value: 36 + dataBytes },
    { offset: 40, value: dataBytes },
  ];
}

/**
 * @typedef {{bytesWritten: number, sampleRate: number | null, firstChunkAtMs: number | null}} ChannelState
 */

/** @returns {ChannelState} */
export function initChannelState() {
  return { bytesWritten: 0, sampleRate: null, firstChunkAtMs: null };
}

/**
 * Account for one written chunk. Returns a NEW state (reducer style);
 * sampleRate and firstChunkAtMs latch on the channel's first chunk only.
 * @param {ChannelState} state
 * @param {number} chunkByteLength
 * @param {number} sampleRate
 * @param {number} nowMs
 * @returns {ChannelState}
 */
export function noteChunk(state, chunkByteLength, sampleRate, nowMs) {
  return {
    bytesWritten: state.bytesWritten + chunkByteLength,
    sampleRate: state.sampleRate ?? sampleRate,
    firstChunkAtMs: state.firstChunkAtMs ?? nowMs,
  };
}

/**
 * Recording directory name, per the design doc: <yyyy-MM-dd-HHmmss> local time.
 * @param {Date} date
 * @returns {string}
 */
export function formatRecordingDirName(date) {
  const p = (n) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}` +
    `-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`
  );
}

/**
 * Assemble the meta.json object: meeting id (null until MeetingPersistence
 * mints one at meeting stop), plus per-channel sample rate and first-chunk
 * wall-clock timestamp (ISO). bytesWritten is included so evals can
 * sanity-check truncated (crashed) recordings.
 * @param {{meetingId: string | null, channels: {system: ChannelState | null, mic: ChannelState | null}}} opts
 */
export function buildMeta({ meetingId, channels }) {
  const channelMeta = (state) =>
    state === null
      ? null
      : {
          sampleRate: state.sampleRate,
          firstChunkAt:
            state.firstChunkAtMs === null ? null : new Date(state.firstChunkAtMs).toISOString(),
          bytesWritten: state.bytesWritten,
        };
  return {
    meetingId,
    channels: {
      system: channelMeta(channels.system),
      mic: channelMeta(channels.mic),
    },
  };
}
```

Create `electron/audio/wavRecorderCore.d.mts`:

```ts
// Type declarations for wavRecorderCore.mjs (pure WAV-header / chunk-accounting
// logic for the debug meeting-audio recorder). Hand-written for the same reason
// utteranceCoalescer.d.mts and systemAudioHealthClassifier.d.mts exist: the
// .mjs's JSDoc types are not otherwise visible to TypeScript call sites
// without unverified `as` casts.

export interface ChannelState {
  bytesWritten: number;
  sampleRate: number | null;
  firstChunkAtMs: number | null;
}

export interface HeaderPatch {
  offset: number;
  value: number;
}

export interface ChannelMeta {
  sampleRate: number | null;
  firstChunkAt: string | null;
  bytesWritten: number;
}

export interface RecordingMeta {
  meetingId: string | null;
  channels: {
    system: ChannelMeta | null;
    mic: ChannelMeta | null;
  };
}

export const WAV_HEADER_BYTES: number;
export function buildWavHeader(opts: { sampleRate: number; dataBytes?: number }): Buffer;
export function buildHeaderPatches(dataBytes: number): HeaderPatch[];
export function initChannelState(): ChannelState;
export function noteChunk(
  state: ChannelState,
  chunkByteLength: number,
  sampleRate: number,
  nowMs: number,
): ChannelState;
export function formatRecordingDirName(date: Date): string;
export function buildMeta(opts: {
  meetingId: string | null;
  channels: { system: ChannelState | null; mic: ChannelState | null };
}): RecordingMeta;
```

- [ ] **Step 4: Run test to verify it passes**

```bash
node --test electron/audio/__tests__/wavRecorderCore.test.mjs
```

Expected: PASS (all tests, 0 failures).

- [ ] **Step 5: Commit**

```bash
cd /home/dan/code/iago/.worktrees/meeting-audio-recording
git add electron/audio/wavRecorderCore.mjs electron/audio/wavRecorderCore.d.mts electron/audio/__tests__/wavRecorderCore.test.mjs
git commit -m "feat(audio): pure WAV header/accounting core for debug meeting recording"
```

---

### Task 2: `MeetingAudioRecorder.ts` — streaming WAV writer + lifecycle

**Files:**
- Create: `electron/audio/MeetingAudioRecorder.ts`
- Test: `electron/audio/__tests__/MeetingAudioRecorder.test.mjs`

**Interfaces:**
- Consumes (from Task 1, exact): `buildWavHeader`, `buildHeaderPatches`, `initChannelState`, `noteChunk`, `formatRecordingDirName`, `buildMeta`, `type ChannelState` from `'./wavRecorderCore.mjs'`.
- Produces (Task 3 relies on these exact signatures):
  - `type RecordingChannel = 'system' | 'mic'`
  - `interface MeetingAudioRecorderOptions { baseDir: string; onFailure?: (err: Error) => void }`
  - `class MeetingAudioRecorder`:
    - `constructor(options: MeetingAudioRecorderOptions)` — no I/O
    - `start(): boolean` — creates `<baseDir>/<yyyy-MM-dd-HHmmss>/` (or `<...>-2` … `<...>-9` on a same-second EEXIST collision — see A13) + initial `meta.json`; returns `false` (after logging + `onFailure`) on error
    - `get directory(): string | null`
    - `get active(): boolean`
    - `writeChunk(channel: RecordingChannel, chunk: Buffer, sampleRate: number): void` — never throws; no-op after stop/failure; latches the channel's rate from its FIRST chunk and DROPS (with one loud log per channel) any later chunk at a different rate (see A3)
    - `setMeetingId(meetingId: string): void` — safe to call after `stop()` (rewrites meta.json)
    - `stop(): void` — patches headers, closes fds, final meta.json; idempotent

- [ ] **Step 1: One-time environment setup for compiled-output tests**

```bash
cd /home/dan/code/iago/.worktrees/meeting-audio-recording
[ -e node_modules ] || ln -s ../../node_modules node_modules
```

Expected: `node_modules` resolves (e.g. `ls node_modules/.bin/tsc` succeeds).

- [ ] **Step 2: Write the failing test**

Create `electron/audio/__tests__/MeetingAudioRecorder.test.mjs`:

```js
// Lifecycle proof for MeetingAudioRecorder (docs/designs/meeting-audio-recording.md):
// start -> write chunks -> stop must yield per-channel WAVs that parse via the
// SAME parseWavFile the fixture runner uses -- proving recordings are drop-in
// eval fixtures (IAGO_FIXTURE_MIC / IAGO_FIXTURE_SPEAKER) with zero conversion.
//
// Flavor B test (mirrors FixtureCapture.test.mjs): imports the esbuild output,
// so it requires `npm run build:electron` first. The repo's own `npm test`
// script runs exactly that before node --test.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distAudio = path.resolve(__dirname, '../../../dist-electron/electron/audio');

// Pure module, imported directly (no build step) -- used to deterministically
// pre-create the directory name start() will compute (collision test below).
import { formatRecordingDirName } from '../wavRecorderCore.mjs';

const recorderMod = await import(path.join(distAudio, 'MeetingAudioRecorder.js'));
const MeetingAudioRecorder =
  recorderMod.MeetingAudioRecorder ?? recorderMod.default?.MeetingAudioRecorder;
const fixtureMod = await import(path.join(distAudio, 'FixtureCapture.js'));
const parseWavFile = fixtureMod.parseWavFile ?? fixtureMod.default?.parseWavFile;

function tmpBaseDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-audio-recorder-test-'));
}

/** PCM16 chunk with every sample = value (distinctive, byte-comparable). */
function pcmChunk(byteLength, value) {
  const buf = Buffer.alloc(byteLength);
  for (let i = 0; i + 1 < byteLength; i += 2) buf.writeInt16LE(value, i);
  return buf;
}

describe('MeetingAudioRecorder', () => {
  test('start -> write chunks -> stop produces fixture-compatible per-channel WAVs', () => {
    const rec = new MeetingAudioRecorder({ baseDir: tmpBaseDir() });
    assert.equal(rec.start(), true, 'start() must succeed against a writable base dir');
    assert.ok(rec.directory, 'directory must exist from meeting start -- the [open] link is live immediately');
    assert.ok(fs.existsSync(rec.directory), 'start() must create the recording directory on disk');

    const sys1 = pcmChunk(640, 1000);
    const sys2 = pcmChunk(640, -2000);
    const mic1 = pcmChunk(320, 3000);
    rec.writeChunk('system', sys1, 16000);
    rec.writeChunk('system', sys2, 16000);
    rec.writeChunk('mic', mic1, 16000);
    rec.stop();

    const sysWav = parseWavFile(path.join(rec.directory, 'system.wav'));
    assert.equal(sysWav.sampleRate, 16000, 'system.wav must be 16kHz mono PCM16 -- parseWavFile throws otherwise, and it is what the fixture runner replays');
    assert.equal(sysWav.data.length, 1280, 'data length must equal the teed bytes exactly -- proves the RIFF/data length fields were patched on stop');
    assert.ok(
      sysWav.data.equals(Buffer.concat([sys1, sys2])),
      'PCM bytes must be byte-identical to what STT heard -- the whole point of the tap point',
    );

    const micWav = parseWavFile(path.join(rec.directory, 'mic.wav'));
    assert.ok(micWav.data.equals(mic1), 'mic channel must be captured independently -- two mono files, never mixed');
    assert.equal(rec.active, false, 'recorder must report inactive after stop');
  });

  test('meta.json carries per-channel sample rate, first-chunk timestamp, and the meeting id once known', () => {
    const rec = new MeetingAudioRecorder({ baseDir: tmpBaseDir() });
    rec.start();

    const initial = JSON.parse(fs.readFileSync(path.join(rec.directory, 'meta.json'), 'utf8'));
    assert.equal(initial.meetingId, null, 'no meeting id exists at meeting start -- meta.json must be written without one');

    rec.writeChunk('system', pcmChunk(640, 7), 16000);
    rec.stop();

    let meta = JSON.parse(fs.readFileSync(path.join(rec.directory, 'meta.json'), 'utf8'));
    assert.equal(meta.channels.system.sampleRate, 16000, 'per-channel sample rate is a spec-mandated meta.json field');
    assert.ok(
      !Number.isNaN(Date.parse(meta.channels.system.firstChunkAt)),
      'first-chunk wall-clock timestamp must be a parseable ISO string',
    );
    assert.equal(meta.channels.mic, null, 'a channel that never produced audio must be null in meta.json');

    // endMeeting learns the meeting id only AFTER the recorder stopped -- the
    // id stamp must work post-stop.
    rec.setMeetingId('mtg-123');
    meta = JSON.parse(fs.readFileSync(path.join(rec.directory, 'meta.json'), 'utf8'));
    assert.equal(meta.meetingId, 'mtg-123', 'setMeetingId after stop() must update meta.json -- persistence mints the id during endMeeting teardown');
  });

  test('writeChunk after stop is a safe no-op', () => {
    const rec = new MeetingAudioRecorder({ baseDir: tmpBaseDir() });
    rec.start();
    rec.writeChunk('system', pcmChunk(640, 1), 16000);
    rec.stop();
    const sizeBefore = fs.statSync(path.join(rec.directory, 'system.wav')).size;
    rec.writeChunk('system', pcmChunk(640, 2), 16000); // dying captures can still emit 'data' during async teardown
    assert.equal(
      fs.statSync(path.join(rec.directory, 'system.wav')).size,
      sizeBefore,
      'chunks emitted by dying captures after stop must not corrupt the finalized WAV',
    );
  });

  test('stop is idempotent', () => {
    const rec = new MeetingAudioRecorder({ baseDir: tmpBaseDir() });
    rec.start();
    rec.writeChunk('mic', pcmChunk(640, 1), 16000);
    rec.stop();
    rec.stop(); // endMeeting has multiple teardown paths -- double stop must not throw or re-patch
    const wav = parseWavFile(path.join(rec.directory, 'mic.wav'));
    assert.equal(wav.data.length, 640, 'double stop must leave the file exactly as the first stop did');
  });

  test('same-second start collision lands in a suffixed dir instead of truncating', () => {
    // startMeeting has NO re-entrancy guard (ledger A13), so two starts can
    // land in the same wall-clock second. Deterministically occupy the
    // name(s) the next start() will compute -- this second AND the next, to
    // survive a second-boundary race between these mkdirs and start().
    const base = tmpBaseDir();
    const now = new Date();
    fs.mkdirSync(path.join(base, formatRecordingDirName(now)));
    fs.mkdirSync(path.join(base, formatRecordingDirName(new Date(now.getTime() + 1000))));
    const rec = new MeetingAudioRecorder({ baseDir: base });
    assert.equal(rec.start(), true, 'an EEXIST collision must be survivable -- startMeeting has no re-entrancy guard, so same-second double starts are reachable');
    assert.match(
      path.basename(rec.directory),
      /-2$/,
      "collision must resolve to the '-2' suffix -- a recursive mkdirSync would silently reuse the existing dir and the channel files' 'w' opens would truncate the first meeting's WAVs",
    );
    rec.writeChunk('system', pcmChunk(640, 9), 16000);
    rec.stop();
    const wav = parseWavFile(path.join(rec.directory, 'system.wav'));
    assert.equal(wav.data.length, 640, 'the suffixed recording must be fully functional end-to-end (header patched, bytes intact)');
  });

  test('a mid-meeting sample-rate change drops the mismatched chunk (latched header integrity)', () => {
    const rec = new MeetingAudioRecorder({ baseDir: tmpBaseDir() });
    rec.start();
    const first = pcmChunk(640, 5);
    rec.writeChunk('system', first, 16000);
    rec.writeChunk('system', pcmChunk(640, 6), 48000); // capture recreated at a different rate (HFP switch / passthrough fallback)
    const after = pcmChunk(640, 7);
    rec.writeChunk('system', after, 16000);
    assert.equal(rec.active, true, 'a rate mismatch is a DROP, not a failure -- the recorder must stay up for correctly-rated chunks (best-effort ethos)');
    rec.stop();
    const wav = parseWavFile(path.join(rec.directory, 'system.wav'));
    assert.equal(wav.sampleRate, 16000, "header must keep the FIRST chunk's latched rate -- a WAV cannot change rate mid-file");
    assert.ok(
      wav.data.equals(Buffer.concat([first, after])),
      'the 48kHz chunk must be DROPPED, not written -- writing it would embed time-distorted audio in a 16k-labeled eval file',
    );
  });

  test('start() failure is loud but contained: returns false and fires onFailure', () => {
    // Occupy the base-dir path with a FILE so mkdirSync must fail.
    const blocker = path.join(tmpBaseDir(), 'not-a-dir');
    fs.writeFileSync(blocker, 'x');
    let failure = null;
    const rec = new MeetingAudioRecorder({
      baseDir: path.join(blocker, 'child'),
      onFailure: (e) => {
        failure = e;
      },
    });
    assert.equal(rec.start(), false, 'recording is strictly best-effort: a failed start must report false, never throw into startMeeting');
    assert.ok(failure instanceof Error, 'onFailure must fire so main.ts can clear the UI indicator');
    rec.writeChunk('system', pcmChunk(64, 1), 16000); // must not throw after failure
    assert.equal(rec.active, false, 'a failed recorder must stay torn down');
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

```bash
npm run build:electron
node --test electron/audio/__tests__/MeetingAudioRecorder.test.mjs
```

Expected: FAIL — `Cannot find module '.../dist-electron/electron/audio/MeetingAudioRecorder.js'` (the module doesn't exist yet, so the build emits nothing for it).

- [ ] **Step 4: Write the implementation**

Create `electron/audio/MeetingAudioRecorder.ts`:

```ts
// Debug meeting-audio recorder (docs/designs/meeting-audio-recording.md).
//
// With "debugRecordMeetings": true in settings.json, streams the exact bytes
// handed to stt.write() into two per-channel mono WAVs (system.wav / mic.wav)
// plus a meta.json, so a meeting can be replayed through the STT pipeline as
// a local eval via IAGO_FIXTURE_MIC / IAGO_FIXTURE_SPEAKER (FixtureRun.ts).
//
// THIS MODULE owns all fs I/O and the recorder lifecycle. All pure logic --
// WAV header construction, length-field patching, per-channel chunk
// accounting, directory naming, meta.json assembly -- lives in
// wavRecorderCore.mjs (unit-tested with no build step), mirroring the
// utteranceCoalescer.mjs / DeepgramStreamingSTT.ts ownership split.
//
// Strictly best-effort: any fs failure logs loudly, tears the recorder down,
// fires onFailure once (so main.ts can clear the UI indicator), and never
// throws into the audio path.
//
// Deliberately imports nothing from 'electron' so the compiled dist-electron
// output stays loadable from plain `node --test`
// (see __tests__/MeetingAudioRecorder.test.mjs).

import * as fs from 'fs';
import * as path from 'path';
import {
  buildWavHeader,
  buildHeaderPatches,
  initChannelState,
  noteChunk,
  formatRecordingDirName,
  buildMeta,
} from './wavRecorderCore.mjs';
import type { ChannelState } from './wavRecorderCore.mjs';

export type RecordingChannel = 'system' | 'mic';

export interface MeetingAudioRecorderOptions {
  /** Parent directory; the recorder creates <baseDir>/<yyyy-MM-dd-HHmmss>/ inside it. */
  baseDir: string;
  /** Fired at most once, after the recorder has torn itself down following an fs failure. */
  onFailure?: (err: Error) => void;
}

interface ChannelFile {
  fd: number;
  state: ChannelState;
}

const CHANNEL_FILENAMES: Record<RecordingChannel, string> = {
  system: 'system.wav',
  mic: 'mic.wav',
};

export class MeetingAudioRecorder {
  private readonly baseDir: string;
  private readonly onFailure?: (err: Error) => void;
  private _directory: string | null = null;
  private channels: Partial<Record<RecordingChannel, ChannelFile>> = {};
  private meetingId: string | null = null;
  private _active = false;
  private failed = false;
  // One loud log per channel when a rate-mismatched chunk is dropped -- the
  // condition persists for a whole capture instance, so per-chunk logging
  // would flood at ~50 lines/s.
  private rateMismatchWarned: Partial<Record<RecordingChannel, boolean>> = {};

  constructor(options: MeetingAudioRecorderOptions) {
    this.baseDir = options.baseDir;
    this.onFailure = options.onFailure;
  }

  public get directory(): string | null {
    return this._directory;
  }

  public get active(): boolean {
    return this._active;
  }

  /**
   * Create the recording directory and initial meta.json. Returns false
   * (after logging + onFailure) on any error -- never throws.
   *
   * Collision-proof directory creation (ledger A13): startMeeting has NO
   * re-entrancy guard, so two starts can land in the same wall-clock second.
   * The timestamp dir is created with a NON-recursive mkdirSync (recursive
   * mode silently "succeeds" on an existing dir, and the channel files'
   * 'w' opens would then truncate the first meeting's WAVs); on EEXIST we
   * retry with a -2 .. -9 suffix, then give up (best-effort ethos).
   */
  public start(): boolean {
    try {
      fs.mkdirSync(this.baseDir, { recursive: true });
      const baseName = formatRecordingDirName(new Date());
      let dir: string | null = null;
      for (let attempt = 1; attempt <= 9; attempt++) {
        const candidate =
          attempt === 1
            ? path.join(this.baseDir, baseName)
            : path.join(this.baseDir, `${baseName}-${attempt}`);
        try {
          fs.mkdirSync(candidate); // non-recursive: throws EEXIST instead of reusing
          dir = candidate;
          break;
        } catch (e: any) {
          if (e?.code !== 'EEXIST') throw e;
          console.warn(
            `[MeetingAudioRecorder] Recording dir already exists (${candidate}) -- retrying with a suffix so the existing recording is never truncated.`,
          );
        }
      }
      if (!dir) {
        throw new Error(
          `all recording dirs ${baseName} .. ${baseName}-9 already exist -- giving up (best-effort)`,
        );
      }
      this._directory = dir;
      this._active = true;
      this.writeMeta();
      console.log(`[MeetingAudioRecorder] Recording meeting audio to ${dir}`);
      return true;
    } catch (e: any) {
      this.fail(e);
      return false;
    }
  }

  /**
   * Append one PCM16 mono chunk (the exact Buffer handed to stt.write()).
   * Lazily opens the channel's WAV -- placeholder header first -- on the
   * channel's first chunk, using that chunk's reported sample rate (the rate
   * is only known once the capture produces audio; mirrors the STT rate-lock).
   * The channel's rate is LATCHED from that first chunk; a later chunk at a
   * different rate (capture recreation on HFP auto-switch/recovery -- ledger
   * A3) is DROPPED with one loud log per channel, because a WAV cannot
   * change rate mid-file and writing it would embed time-distorted audio.
   * Synchronous write, so the caller's Buffer is never retained. Never
   * throws; a no-op once stopped or failed.
   */
  public writeChunk(channel: RecordingChannel, chunk: Buffer, sampleRate: number): void {
    if (!this._active || !this._directory) return;
    try {
      let ch = this.channels[channel];
      if (!ch) {
        // The fd is opened ONCE per channel here and HELD for the whole
        // meeting (writeSync appends to the held fd; stop() patches+closes).
        // Load-bearing (ledger A2/A2a): the sync-write latency verdict
        // (~340x p99 headroom) assumed a held fd -- open-per-chunk would
        // re-pay file-open + AV-scan costs on every ~20ms chunk.
        const fd = fs.openSync(path.join(this._directory, CHANNEL_FILENAMES[channel]), 'w');
        fs.writeSync(fd, buildWavHeader({ sampleRate }));
        ch = { fd, state: initChannelState() };
        this.channels[channel] = ch;
      }
      if (ch.state.sampleRate !== null && sampleRate !== ch.state.sampleRate) {
        if (!this.rateMismatchWarned[channel]) {
          this.rateMismatchWarned[channel] = true;
          console.warn(
            `[MeetingAudioRecorder] Dropping ${channel} chunk at ${sampleRate}Hz -- channel latched at ${ch.state.sampleRate}Hz (mid-meeting capture recreation changed the emitted rate); further drops on this channel are silent.`,
          );
        }
        return;
      }
      fs.writeSync(ch.fd, chunk);
      const hadFirstChunk = ch.state.firstChunkAtMs !== null;
      ch.state = noteChunk(ch.state, chunk.length, sampleRate, Date.now());
      if (!hadFirstChunk) {
        // First chunk on this channel: stamp its wall-clock time + rate into meta.json.
        this.writeMeta();
      }
    } catch (e: any) {
      this.fail(e);
    }
  }

  /**
   * Record the persisted meeting id into meta.json. Safe to call after
   * stop() -- endMeeting only learns the id during background teardown.
   */
  public setMeetingId(meetingId: string): void {
    this.meetingId = meetingId;
    try {
      this.writeMeta();
    } catch (e) {
      console.error('[MeetingAudioRecorder] Failed to update meta.json with meeting id:', e);
    }
  }

  /**
   * Patch the RIFF/data length header fields, close files, and write the
   * final meta.json. Idempotent; never throws.
   */
  public stop(): void {
    if (!this._active) return;
    this._active = false;
    for (const channel of Object.keys(this.channels) as RecordingChannel[]) {
      const ch = this.channels[channel];
      if (!ch) continue;
      try {
        for (const patch of buildHeaderPatches(ch.state.bytesWritten)) {
          const buf = Buffer.alloc(4);
          buf.writeUInt32LE(patch.value, 0);
          fs.writeSync(ch.fd, buf, 0, 4, patch.offset);
        }
      } catch (e) {
        console.error(`[MeetingAudioRecorder] Failed to patch ${channel} WAV header:`, e);
      }
      try {
        fs.closeSync(ch.fd);
      } catch {
        /* already closed */
      }
    }
    try {
      this.writeMeta();
    } catch (e) {
      console.error('[MeetingAudioRecorder] Failed to write final meta.json:', e);
    }
    console.log(`[MeetingAudioRecorder] Recording stopped: ${this._directory}`);
  }

  private writeMeta(): void {
    if (!this._directory) return;
    const meta = buildMeta({
      meetingId: this.meetingId,
      channels: {
        system: this.channels.system?.state ?? null,
        mic: this.channels.mic?.state ?? null,
      },
    });
    fs.writeFileSync(path.join(this._directory, 'meta.json'), JSON.stringify(meta, null, 2));
  }

  /** Loud teardown; fires onFailure at most once. Never throws. */
  private fail(err: Error): void {
    if (this.failed) return;
    this.failed = true;
    this._active = false;
    console.error(
      '[MeetingAudioRecorder] Recording failed -- tearing down (capture/STT unaffected):',
      err,
    );
    for (const ch of Object.values(this.channels)) {
      try {
        if (ch) fs.closeSync(ch.fd);
      } catch {
        /* best-effort */
      }
    }
    try {
      this.onFailure?.(err);
    } catch {
      /* listener errors must not propagate into the audio path */
    }
  }
}
```

- [ ] **Step 5: Rebuild and run the test to verify it passes**

```bash
npm run build:electron
node --test electron/audio/__tests__/MeetingAudioRecorder.test.mjs
```

Expected: PASS (all 7 tests).

- [ ] **Step 6: Typecheck**

```bash
npm run typecheck:electron
```

Expected: exit 0. If any pre-existing errors surface, confirm none mention `MeetingAudioRecorder.ts` or `wavRecorderCore.d.mts`.

- [ ] **Step 7: Commit**

```bash
git add electron/audio/MeetingAudioRecorder.ts electron/audio/__tests__/MeetingAudioRecorder.test.mjs
git commit -m "feat(audio): MeetingAudioRecorder streaming WAV writer with header patching"
```

---

### Task 3: Settings flag + main.ts meeting-lifecycle wiring + tee

**Files:**
- Modify: `electron/services/SettingsManager.ts` (the `AppSettings` interface, near line 100)
- Modify: `electron/main.ts` (imports ~line 10 and ~517; payload interfaces ~468; fields ~1731 and ~1913; broadcast helpers ~1142; `discoveryOpenStt` pre-roll stamp ~2242; `wireSystemCapture` data handler ~3324-3331; `wireMicCapture` data handler ~3418-3536; `startMeeting` ~5742; `endMeeting` ~6089 and ~6191)
- Test: `electron/audio/__tests__/meetingRecorderWiring.test.mjs`

**Interfaces:**
- Consumes (from Task 2, exact): `new MeetingAudioRecorder({ baseDir, onFailure })`, `.start(): boolean`, `.directory: string | null`, `.writeChunk('system' | 'mic', chunk: Buffer, sampleRate: number)`, `.setMeetingId(id: string)`, `.stop()`.
- Produces (Tasks 4-5 rely on these):
  - IPC broadcast channel `'recording-status'` with payload `{ recording: boolean; directory?: string }` sent via `sendToMeetingSurfaces` at meeting start (recording=true, with directory), meeting stop, on recorder failure, and when a stale recorder from a re-entrant start is stopped (recording=false).
  - `AppState.getMeetingRecordingDirectory(): string | null` (public — `ipcHandlers.ts` calls it in Task 4).
  - `AppState.getMeetingRecordingStatus(): { recording: boolean; directory?: string }` (public — the authoritative pull-side state for Task 4's `recording-get-status`).
  - `AppSettings.debugRecordMeetings?: boolean`.
  - Behavior: recorder start is privacy-gated (skipped loudly when `meetingRetention === 'never'` or `metadata?.doNotPersist === true`) and idempotent (a stale recorder from an unguarded re-entrant `startMeeting` is stopped loudly first).

- [ ] **Step 1: Write the failing wiring test**

Create `electron/audio/__tests__/meetingRecorderWiring.test.mjs`:

```js
// Wiring proof (source-text style, precedent: MicRecoveryUsesCanonicalWiring
// .test.mjs) for the debugRecordMeetings tap point. The design's central
// claim is that the recording contains EXACTLY the bytes STT hears -- so the
// tee must sit immediately before every stt.write() call in the per-channel
// routing handlers (live chunks AND discovery pre-roll), and the recorder
// must live on AppState (the wire* closures are re-created several times per
// meeting on reconfigure/recovery/resume).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mainSource = readFileSync(path.resolve(__dirname, '../../../electron/main.ts'), 'utf8');
const settingsSource = readFileSync(
  path.resolve(__dirname, '../../../electron/services/SettingsManager.ts'),
  'utf8',
);

/** Assert `needle` occurs, and within `maxGap` chars BEFORE `anchor`. */
function assertTeeImmediatelyBefore(needle, anchor, label, maxGap = 220) {
  const teeAt = mainSource.indexOf(needle);
  const writeAt = mainSource.indexOf(anchor, teeAt);
  assert.ok(teeAt !== -1, `${label}: tee line missing (${needle})`);
  assert.ok(writeAt !== -1, `${label}: stt write not found after the tee -- tee must come FIRST so recorder sees what STT sees`);
  assert.ok(
    writeAt - teeAt < maxGap,
    `${label}: tee must sit immediately before the stt.write call (gap ${writeAt - teeAt} chars, max ${maxGap}) -- anything between them could diverge the byte streams`,
  );
}

describe('debugRecordMeetings wiring', () => {
  test('AppSettings declares the flag', () => {
    assert.match(
      settingsSource,
      /debugRecordMeetings\?: boolean;/,
      'settings flag must be a typed AppSettings field so get()/set() are type-safe',
    );
  });

  test('startMeeting checks the flag once and starts the recorder', () => {
    assert.ok(
      mainSource.includes(".get('debugRecordMeetings') === true"),
      'flag is opt-in (=== true) and checked at meeting start, per the design',
    );
    assert.ok(
      mainSource.includes('new MeetingAudioRecorder({'),
      'recorder must be constructed in main.ts (AppState), not in a wiring closure',
    );
    assert.ok(
      mainSource.includes("path.join(os.tmpdir(), 'iago-recordings')"),
      'recordings live under <os.tmpdir()>/iago-recordings per the design (OS owns temp cleanup)',
    );
  });

  test('tee sits immediately before all four stt.write sites', () => {
    // Pre-roll tees allow a wider gap: the rate-gate's skip-log else-branch
    // sits between the tee and the write (see the rate-parity test below).
    assertTeeImmediatelyBefore(
      "this.meetingAudioRecorder?.writeChunk('system', preroll",
      'this.googleSTT?.write(preroll)',
      'system pre-roll',
      500,
    );
    assertTeeImmediatelyBefore(
      "this.meetingAudioRecorder?.writeChunk('system', chunk",
      'this.googleSTT?.write(chunk)',
      'system live chunk',
    );
    assertTeeImmediatelyBefore(
      "this.meetingAudioRecorder?.writeChunk('mic', preroll",
      'this.googleSTT_User?.write(preroll)',
      'mic pre-roll',
      500,
    );
    assertTeeImmediatelyBefore(
      "this.meetingAudioRecorder?.writeChunk('mic', chunk",
      'this.googleSTT_User?.write(chunk)',
      'mic live chunk',
    );
  });

  test('pre-roll tee is gated on rate parity with the locked stream', () => {
    const gates = mainSource.split('if (prerollRate === capture.getSampleRate())').length - 1;
    assert.equal(
      gates,
      2,
      "BOTH pre-roll seams (system + mic) must tee only when the pre-roll is at the stream's locked rate -- on live hardware the discovery pre-roll is probe-NATIVE (~48kHz, no resampler in the probe path) and would embed chipmunked audio in a 16k WAV; in fixture mode both are genuinely 16k and the pre-roll IS recorded",
    );
    assert.ok(
      mainSource.includes('this.discoveryPendingPrerollRate[side] ='),
      "discoveryOpenStt must stamp the pre-roll's ACTUAL rate next to the buffered pre-roll so the seams can compare it against capture.getSampleRate()",
    );
  });

  test('startMeeting privacy-gates and never double-starts the recorder', () => {
    assert.ok(
      mainSource.includes(".get('meetingRetention') === 'never'"),
      "recorder start must honor the retention privacy gate -- audio is strictly MORE sensitive than the transcript MeetingPersistence's stop-time gate protects (fail-secure posture, ledger A7)",
    );
    assert.ok(
      mainSource.includes('metadata?.doNotPersist === true'),
      "per-meeting doNotPersist (stamped by the launcher when retention is 'never') must also suppress recording at start",
    );
    const staleAt = mainSource.indexOf('re-entrant startMeeting with a recorder still active');
    const startAt = mainSource.indexOf('new MeetingAudioRecorder({');
    assert.ok(
      staleAt !== -1 && startAt !== -1 && staleAt < startAt,
      'startMeeting has NO re-entrancy guard (unlike endMeeting) -- a stale recorder must be stopped loudly BEFORE a fresh one starts, or calendar/IPC double-starts leak a live recorder (ledger A13)',
    );
  });

  test('endMeeting stops the recorder and stamps the meeting id once known', () => {
    assert.ok(
      mainSource.includes('finishedRecorder.stop()'),
      'recorder must stop at meeting stop (after captures are nulled, so no more chunks can arrive)',
    );
    assert.ok(
      mainSource.includes('finishedRecorder.setMeetingId(meetingId)'),
      'meta.json must gain the meeting id once MeetingPersistence mints it (it does not exist at start)',
    );
  });

  test('recording status is broadcast to meeting surfaces on start, stop, and failure', () => {
    assert.match(
      mainSource,
      /private sendRecordingStatus\(payload: RecordingStatusPayload\): void \{\s*this\.sendToMeetingSurfaces\('recording-status', payload\);/,
      'indicator events ride the same sendToMeetingSurfaces mechanism as stt-status, per the design',
    );
    assert.ok(
      mainSource.includes('this.sendRecordingStatus({ recording: true, directory: recorder.directory'),
      'renderer needs recording=true + directory at meeting start (the [open] link is live immediately)',
    );
    const offCount = mainSource.split('this.sendRecordingStatus({ recording: false })').length - 1;
    assert.ok(
      offCount >= 2,
      `indicator must clear on meeting stop AND on recorder failure (found ${offCount} off-broadcasts, need >= 2)`,
    );
  });

  test('AppState exposes the recording directory and authoritative status for the IPC handlers', () => {
    assert.ok(
      mainSource.includes('public getMeetingRecordingDirectory(): string | null'),
      'ipcHandlers.ts (recording-open-folder) resolves the directory through AppState',
    );
    assert.ok(
      mainSource.includes('public getMeetingRecordingStatus(): RecordingStatusPayload'),
      "ipcHandlers.ts (recording-get-status) pulls authoritative state from AppState -- push+pull, mirroring the Launcher's getMeetingActive precedent (ledger A10)",
    );
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
node --test electron/audio/__tests__/meetingRecorderWiring.test.mjs
```

Expected: FAIL — every test except none (all 8 fail; e.g. "settings flag must be a typed AppSettings field").

- [ ] **Step 3: Add the settings flag**

In `electron/services/SettingsManager.ts`, inside `export interface AppSettings` (add just before the closing `}` of the interface, after the `triggerConfigs?: Record<string, TriggerConfig>;` line):

```ts
    // Debug meeting-audio recording (docs/designs/meeting-audio-recording.md).
    // Hand-edited flag, no settings UI: when true, each meeting's per-channel
    // STT audio is recorded to <os.tmpdir()>/iago-recordings/ for local evals.
    debugRecordMeetings?: boolean;
```

- [ ] **Step 4: Wire main.ts**

All edits to `electron/main.ts`. Anchor on the quoted existing code (line numbers are HEAD-`172e470` references and may drift).

**4a — imports.** After `import path from "path"` (line 10), add:

```ts
import os from "os"
```

Near the other `./audio/` imports (after `import { convertProbeSamplesToPcm16 } from './audio/probePcm.mjs'`, ~line 518), add:

```ts
import { MeetingAudioRecorder } from './audio/MeetingAudioRecorder'
```

**4b — payload interface.** Next to the existing `SttStatusPayload` interface (~line 468-479), add:

```ts
// Debug meeting-audio recording indicator payload (docs/designs/meeting-audio-recording.md).
// Mirrored structurally in preload.ts and src/types/electron.d.ts -- the
// renderer never imports from electron/*.
interface RecordingStatusPayload {
  recording: boolean;
  directory?: string;
}
```

**4c — AppState fields.** Immediately after the STT field declarations (~line 1731-1732):

```ts
  private googleSTT: STTProvider | null = null; // Interviewer
  private googleSTT_User: STTProvider | null = null; // User
```

add:

```ts
  // Debug meeting-audio recorder (docs/designs/meeting-audio-recording.md).
  // Lives on AppState (not the wire* closures) because wireSystemCapture /
  // wireMicCapture are re-created several times per meeting on
  // reconfigure/recovery/resume. _lastRecordingDirectory keeps the
  // open-folder IPC handler working for the rest of the app session.
  private meetingAudioRecorder: MeetingAudioRecorder | null = null;
  private _lastRecordingDirectory: string | null = null;
```

**4c2 — pre-roll rate field.** Immediately after the existing pre-roll buffer field (~line 1913):

```ts
  private discoveryPendingPreroll: Record<Side, Buffer | null> = { mic: null, speaker: null };
```

add:

```ts
  // Debug meeting-audio recording (rate-integrity gate, ledger A3): the rate
  // of the pending pre-roll above -- probe-NATIVE on live hardware (no
  // resampler exists in the probe path), 16000 in discovery-fixture mode,
  // null when unknown. Stamped alongside the buffer in discoveryOpenStt;
  // consumed + cleared together with it by the pre-roll seams in
  // wireSystemCapture/wireMicCapture. (The other sites that null the buffer
  // leave a stale rate behind, which is unreadable: the seams gate on the
  // buffer being non-null.)
  private discoveryPendingPrerollRate: Record<Side, number | null> = { mic: null, speaker: null };
```

**4d — broadcast helper + accessor.** Immediately after `sendSttStatus` (~line 1142-1144):

```ts
  private sendSttStatus(payload: any): void {
    this.sendToMeetingSurfaces('stt-status', payload);
  }
```

add:

```ts
  private sendRecordingStatus(payload: RecordingStatusPayload): void {
    this.sendToMeetingSurfaces('recording-status', payload);
  }

  public getMeetingRecordingDirectory(): string | null {
    return this.meetingAudioRecorder?.directory ?? this._lastRecordingDirectory;
  }

  // Authoritative pull-side counterpart of the 'recording-status' push
  // (ledger A10): a one-shot webContents.send can fire before the overlay's
  // listener exists (boot race, calendar auto-start near boot, window
  // recreation), so the overlay pulls this once on mount -- mirroring the
  // isMeetingActive + safeHandle('get-meeting-active') pairing the Launcher
  // already uses.
  public getMeetingRecordingStatus(): RecordingStatusPayload {
    const recorder = this.meetingAudioRecorder;
    if (recorder?.active && recorder.directory) {
      return { recording: true, directory: recorder.directory };
    }
    return { recording: false };
  }
```

**4e — startMeeting hook.** In `startMeeting`, after this existing block (~line 5742-5744):

```ts
    const meetingGeneration = ++this._meetingGeneration;
    this.isMeetingActive = true;
    this.broadcastMeetingState()
```

insert (before the `if (metadata) {` line):

```ts
    // Debug meeting-audio recording (docs/designs/meeting-audio-recording.md):
    // when the hand-edited settings.json flag is on, tee exactly the bytes
    // STT hears into per-channel WAVs for replay as local evals. Strictly
    // best-effort -- failure must never interrupt capture or STT. Started
    // before the audio-init IIFE below so the very first chunk is teed.
    try {
      // Idempotent start (ledger A13): startMeeting has NO re-entrancy guard
      // (unlike endMeeting's _endMeetingInFlight), and both the calendar
      // notification click and the start-meeting IPC can re-enter it while a
      // meeting is already active. The audio pipeline self-heals via
      // _meetingGeneration; the recorder must not double-start or leak the
      // stale instance -- stop it loudly and start fresh.
      if (this.meetingAudioRecorder) {
        console.warn('[Main] debugRecordMeetings: re-entrant startMeeting with a recorder still active -- stopping the stale recorder before starting fresh.');
        this.meetingAudioRecorder.stop();
        this.meetingAudioRecorder = null;
        this.sendRecordingStatus({ recording: false });
      }
      if (SettingsManager.getInstance().get('debugRecordMeetings') === true) {
        // Privacy gate (ledger A7 -- extends MeetingPersistence.stopMeeting's
        // fail-secure posture to meeting START): when the user asked for no
        // persistence -- globally (meetingRetention 'never') or per-meeting
        // (metadata.doNotPersist, stamped by the launcher at start) -- audio,
        // which is strictly MORE sensitive than the transcript that gate
        // protects, must not hit the disk either. Loud skip-log so a
        // developer expecting a recording knows exactly why there is none.
        const retentionNever = SettingsManager.getInstance().get('meetingRetention') === 'never';
        const doNotPersistMeeting = metadata?.doNotPersist === true;
        if (retentionNever || doNotPersistMeeting) {
          console.warn(
            `[Main] debugRecordMeetings: NOT recording this meeting -- ${retentionNever ? "meetingRetention is 'never'" : 'meeting metadata sets doNotPersist'}, which takes precedence over the debug flag (privacy gate).`,
          );
        } else {
          const recorder = new MeetingAudioRecorder({
            baseDir: path.join(os.tmpdir(), 'iago-recordings'),
            onFailure: () => {
              // Recorder already tore itself down and logged; clear the UI note.
              this.meetingAudioRecorder = null;
              this.sendRecordingStatus({ recording: false });
            },
          });
          if (recorder.start() && recorder.directory) {
            this.meetingAudioRecorder = recorder;
            this._lastRecordingDirectory = recorder.directory;
            this.sendRecordingStatus({ recording: true, directory: recorder.directory });
          }
        }
      }
    } catch (e) {
      console.error('[Main] debugRecordMeetings: failed to start meeting audio recorder:', e);
    }
```

**4f0 — pre-roll rate stamp.** In `discoveryOpenStt`, change (~line 2241-2243):

```ts
        if (probeBuffer?.samples?.length) {
          this.discoveryPendingPreroll[side] = convertProbeSamplesToPcm16(probeBuffer.samples);
        }
```

to:

```ts
        if (probeBuffer?.samples?.length) {
          this.discoveryPendingPreroll[side] = convertProbeSamplesToPcm16(probeBuffer.samples);
          // Debug meeting-audio recording (rate-integrity gate, ledger A3):
          // remember the pre-roll's ACTUAL rate so the tee seams can compare
          // it against the live stream's locked rate. Native probes capture
          // at the device's NATIVE hardware rate (AudioProbe.get_sample_rate;
          // there is no resampler anywhere in the probe path);
          // FixtureAudioProbe exposes no getSampleRate and runs at the
          // canonical 16000 (DISCOVERY_FIXTURE_SAMPLE_RATE,
          // FixtureAudioProbe.ts); anything else is unknown -> null, and the
          // seams then skip the tee rather than guess.
          this.discoveryPendingPrerollRate[side] =
            typeof winningProbe.getSampleRate === 'function'
              ? winningProbe.getSampleRate()
              : isDiscoveryFixtureMode()
                ? 16000
                : null;
        }
```

(`winningProbe` is typed `any` — the probes map is `Map<string, any>` — so the `typeof` feature-check compiles and degrades safely; `isDiscoveryFixtureMode` is already imported and used a few lines below at ~line 2258.)

**4f — system-channel tee.** In `wireSystemCapture`'s `'data'` handler, change the pre-roll seam + live write (~line 3324-3331) from:

```ts
      if (chunkCount === 1 && this.discoveryPendingPreroll.speaker) {
        const preroll = this.discoveryPendingPreroll.speaker;
        this.discoveryPendingPreroll.speaker = null;
        console.log(`${prefix}Prepending discovery pre-roll (${preroll.length}B) to Interviewer STT stream.`);
        this.googleSTT?.write(preroll);
      }

      this.googleSTT?.write(chunk);
```

to:

```ts
      if (chunkCount === 1 && this.discoveryPendingPreroll.speaker) {
        const preroll = this.discoveryPendingPreroll.speaker;
        this.discoveryPendingPreroll.speaker = null;
        const prerollRate = this.discoveryPendingPrerollRate.speaker;
        this.discoveryPendingPrerollRate.speaker = null;
        console.log(`${prefix}Prepending discovery pre-roll (${preroll.length}B) to Interviewer STT stream.`);
        // Debug-recording tee: the pre-roll is part of what STT hears, so it
        // belongs in the WAV -- but ONLY when its rate matches the stream's
        // locked rate (ledger A3). On live hardware the discovery pre-roll is
        // at the probe's NATIVE rate (~48kHz; no resampler exists in the
        // probe path -- microphone.rs, probePcm.mjs) while this stream is
        // locked at capture.getSampleRate() (16k), so recording it would
        // embed ~3x-slow audio in a 16k-labeled WAV. In fixture mode probe
        // and capture are both genuinely 16k, so the pre-roll IS recorded.
        // The skip mirrors a PRE-EXISTING product bug (ledger N2): the
        // native-rate pre-roll is fed to the 16k-locked STT stream today
        // (chipmunked pre-roll) -- follow-up outside this change.
        if (prerollRate === capture.getSampleRate()) {
          this.meetingAudioRecorder?.writeChunk('system', preroll, prerollRate);
        } else if (this.meetingAudioRecorder) {
          console.warn(`${prefix}debugRecordMeetings: NOT recording discovery pre-roll (rate ${prerollRate ?? 'unknown'}Hz != locked ${capture.getSampleRate()}Hz) -- mirrors the pre-existing chipmunked-preroll STT bug.`);
        }
        this.googleSTT?.write(preroll);
      }

      this.meetingAudioRecorder?.writeChunk('system', chunk, capture.getSampleRate());
      this.googleSTT?.write(chunk);
```

**4g — mic-channel tee.** In `wireMicCapture`'s `'data'` handler, apply the mirror change. Pre-roll seam (~line 3418-3424), from:

```ts
      if (chunkCount === 1 && this.discoveryPendingPreroll.mic) {
        const preroll = this.discoveryPendingPreroll.mic;
        this.discoveryPendingPreroll.mic = null;
        console.log(`${prefix}Prepending discovery pre-roll (${preroll.length}B) to User STT stream.`);
        this.googleSTT_User?.write(preroll);
      }
```

to:

```ts
      if (chunkCount === 1 && this.discoveryPendingPreroll.mic) {
        const preroll = this.discoveryPendingPreroll.mic;
        this.discoveryPendingPreroll.mic = null;
        const prerollRate = this.discoveryPendingPrerollRate.mic;
        this.discoveryPendingPrerollRate.mic = null;
        console.log(`${prefix}Prepending discovery pre-roll (${preroll.length}B) to User STT stream.`);
        // Debug-recording tee + rate gate -- mirror of wireSystemCapture's
        // (see that handler's comment for the full rationale).
        if (prerollRate === capture.getSampleRate()) {
          this.meetingAudioRecorder?.writeChunk('mic', preroll, prerollRate);
        } else if (this.meetingAudioRecorder) {
          console.warn(`${prefix}debugRecordMeetings: NOT recording discovery pre-roll (rate ${prerollRate ?? 'unknown'}Hz != locked ${capture.getSampleRate()}Hz) -- mirrors the pre-existing chipmunked-preroll STT bug.`);
        }
        this.googleSTT_User?.write(preroll);
      }
```

and the live write at the end of the handler (~line 3536), from:

```ts
      this.googleSTT_User?.write(chunk);
    });
```

to:

```ts
      this.meetingAudioRecorder?.writeChunk('mic', chunk, capture.getSampleRate());
      this.googleSTT_User?.write(chunk);
    });
```

(There is exactly one `this.googleSTT_User?.write(chunk);` in the file; the pre-roll write uses `preroll`, not `chunk`.)

**4h — endMeeting stop.** In `endMeeting`, after the captures are nulled (~line 6089-6092):

```ts
    const dyingSystemCapture = this.systemAudioCapture;
    const dyingMicrophoneCapture = this.microphoneCapture;
    this.systemAudioCapture = null;
    this.microphoneCapture = null;
```

insert immediately after:

```ts
    // Debug meeting-audio recording: stop now that the captures are detached
    // (writeChunk is a safe no-op for any straggler 'data' events from the
    // dying captures). Keep a handle so meta.json can be stamped with the
    // meeting id once persistence mints it below.
    const finishedRecorder = this.meetingAudioRecorder;
    this.meetingAudioRecorder = null;
    if (finishedRecorder) {
      finishedRecorder.stop();
      this.sendRecordingStatus({ recording: false });
    }
```

(`stop()` is guaranteed never to throw — see Task 2. Placement is load-bearing (ledger A5/R4): this block runs in `endMeeting`'s SYNCHRONOUS teardown — the captures were nulled immediately above and `this.googleSTT?.finalize?.()` runs a few lines below in the SAME tick — so the recording diverges from the STT write stream only by the bounded post-finalize straggler chunks a dying capture can still emit during its async native stop (accepted residual R4). Do not move `recorder.stop()` into the background teardown IIFE: that would capture post-Stop-click, non-meeting audio.)

**4i — meeting-id stamp.** Later in `endMeeting`'s background teardown IIFE, after (~line 6191):

```ts
        const meetingId = await this.intelligenceManager.stopMeeting();
```

insert immediately after:

```ts
        // Debug meeting-audio recording: pair the recording with its
        // transcript. The id is null for <1s meetings or retention 'never'.
        if (meetingId && finishedRecorder) {
          finishedRecorder.setMeetingId(meetingId);
        }
```

(`finishedRecorder` from step 4h is in scope — both blocks live in the same `endMeeting` body; the IIFE closes over it. `setMeetingId` is designed to work after `stop()`.)

- [ ] **Step 5: Run the wiring test to verify it passes**

```bash
node --test electron/audio/__tests__/meetingRecorderWiring.test.mjs
```

Expected: PASS (8 tests).

- [ ] **Step 6: Typecheck + full audio-test sweep**

```bash
npm run typecheck:electron
node --test electron/audio/__tests__/wavRecorderCore.test.mjs electron/audio/__tests__/meetingRecorderWiring.test.mjs
```

Expected: typecheck exit 0 (no errors mentioning main.ts/SettingsManager.ts); both test files PASS.

- [ ] **Step 7: Commit**

```bash
git add electron/services/SettingsManager.ts electron/main.ts electron/audio/__tests__/meetingRecorderWiring.test.mjs
git commit -m "feat(audio): tee meeting audio to disk behind debugRecordMeetings flag"
```

---

### Task 4: IPC surface — open-folder handler, preload bridge, renderer typings

**Files:**
- Modify: `electron/ipcHandlers.ts` (after the `open-log-file` handler, ~line 2491)
- Modify: `electron/preload.ts` (interface block ~line 235; impl blocks ~line 1049 and ~line 1407)
- Modify: `src/types/electron.d.ts` (~line 187)
- Test: `electron/audio/__tests__/recordingIpcWiring.test.mjs`

**Interfaces:**
- Consumes (from Task 3, exact): `appState.getMeetingRecordingDirectory(): string | null`; `appState.getMeetingRecordingStatus(): { recording: boolean; directory?: string }`; broadcast channel `'recording-status'` with payload `{ recording: boolean; directory?: string }`.
- Produces (Task 5 relies on these):
  - `window.electronAPI.onRecordingStatusChanged(callback: (data: { recording: boolean; directory?: string }) => void): () => void`
  - `window.electronAPI.recordingOpenFolder(): Promise<{ success: boolean; error?: string }>`
  - `window.electronAPI.recordingGetStatus(): Promise<{ recording: boolean; directory?: string }>` (initial-state pull — the `get-meeting-active` precedent, ledger A10)
  - IPC invoke channels `'recording-open-folder'` and `'recording-get-status'`.

- [ ] **Step 1: Write the failing test**

Create `electron/audio/__tests__/recordingIpcWiring.test.mjs`:

```js
// Source-text wiring proof for the debug-recording IPC surface: the
// renderer-facing bridge (preload + d.ts) and the main-side open-folder
// handler. Three type sites must stay in sync (preload interface, preload
// impl, src/types/electron.d.ts) -- an existing repo drift between the
// stt-status decl and impl shows how easily they diverge.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');
const preloadSource = readFileSync(path.join(root, 'electron/preload.ts'), 'utf8');
const handlersSource = readFileSync(path.join(root, 'electron/ipcHandlers.ts'), 'utf8');
const dtsSource = readFileSync(path.join(root, 'src/types/electron.d.ts'), 'utf8');

describe('recording IPC wiring', () => {
  test('preload subscribes to recording-status and returns an unsubscribe closure', () => {
    assert.ok(
      preloadSource.includes("ipcRenderer.on('recording-status', subscription)"),
      'the indicator listens on the recording-status broadcast channel',
    );
    const implAt = preloadSource.indexOf("ipcRenderer.on('recording-status', subscription)");
    const removeAt = preloadSource.indexOf(
      "ipcRenderer.removeListener('recording-status', subscription)",
      implAt,
    );
    assert.ok(
      removeAt !== -1 && removeAt - implAt < 300,
      'every on* bridge in preload.ts returns an unsubscribe closure -- React effects return it as cleanup',
    );
  });

  test('preload exposes recordingOpenFolder as an invoke', () => {
    assert.ok(
      preloadSource.includes("recordingOpenFolder: () => ipcRenderer.invoke('recording-open-folder')"),
      'invoke (not send) so the renderer could surface failure; matches the dominant preload convention',
    );
  });

  test('preload declares both members in its local ElectronAPI interface', () => {
    // The interface (before exposeInMainWorld) AND the impl must both carry
    // the members: count occurrences.
    const subs = preloadSource.split('onRecordingStatusChanged').length - 1;
    const opens = preloadSource.split('recordingOpenFolder').length - 1;
    assert.ok(subs >= 2, `onRecordingStatusChanged must appear in interface + impl (found ${subs})`);
    assert.ok(opens >= 2, `recordingOpenFolder must appear in interface + impl (found ${opens})`);
  });

  test('main-side handler opens the recording directory via shell.openPath', () => {
    assert.ok(
      handlersSource.includes("safeHandle('recording-open-folder'"),
      'handler must use safeHandle (idempotent registration), the house convention',
    );
    assert.ok(
      handlersSource.includes('appState.getMeetingRecordingDirectory()'),
      'the directory is resolved through AppState -- the recorder owns the path',
    );
    const handlerAt = handlersSource.indexOf("safeHandle('recording-open-folder'");
    const openPathAt = handlersSource.indexOf('await shell.openPath(', handlerAt);
    assert.ok(
      openPathAt !== -1 && openPathAt - handlerAt < 700,
      'the [open] link is spec-mandated to call shell.openPath on the recording directory',
    );
  });

  test('renderer-facing d.ts declares both members', () => {
    assert.ok(
      dtsSource.includes('onRecordingStatusChanged: (callback: (data: { recording: boolean; directory?: string }) => void) => () => void'),
      'src/types/electron.d.ts is what makes window.electronAPI.* compile in src/ -- payload duplicated structurally (renderer never imports from electron/*)',
    );
    assert.ok(
      dtsSource.includes('recordingOpenFolder: () => Promise<{ success: boolean; error?: string }>'),
      'the invoke result shape must be declared for the renderer',
    );
  });

  test('all three sites expose the initial-state pull (recording-get-status)', () => {
    assert.ok(
      preloadSource.includes("recordingGetStatus: () => ipcRenderer.invoke('recording-get-status')"),
      'the overlay pulls initial state on mount -- a one-shot push can fire before its listener exists (same race the Launcher solves with getMeetingActive)',
    );
    const pulls = preloadSource.split('recordingGetStatus').length - 1;
    assert.ok(pulls >= 2, `recordingGetStatus must appear in preload interface + impl (found ${pulls})`);
    assert.ok(
      handlersSource.includes("safeHandle('recording-get-status'"),
      "main-side pull handler must exist, mirroring the safeHandle('get-meeting-active') precedent",
    );
    assert.ok(
      handlersSource.includes('appState.getMeetingRecordingStatus()'),
      'the pulled status must come from AppState -- the authoritative owner of the recording flag + directory',
    );
    assert.ok(
      dtsSource.includes('recordingGetStatus: () => Promise<{ recording: boolean; directory?: string }>'),
      'renderer-facing d.ts must declare the pull with the exact status-object shape main.ts and preload use',
    );
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
node --test electron/audio/__tests__/recordingIpcWiring.test.mjs
```

Expected: FAIL (all 6 tests).

- [ ] **Step 3: Add the main-side handler**

In `electron/ipcHandlers.ts`, immediately after the `open-log-file` handler (verbatim anchor — it ends with `return { success: false, error: e.message };\n    }\n  });` around line 2491):

```ts
  // Debug meeting-audio recording (docs/designs/meeting-audio-recording.md):
  // the overlay's '[open]' link reveals the current meeting's recording dir.
  safeHandle('recording-open-folder', async () => {
    try {
      const dir = appState.getMeetingRecordingDirectory();
      if (!dir) {
        return { success: false, error: 'no meeting recording directory this session' };
      }
      // shell.openPath resolves an error STRING (empty = success); it does not throw.
      const openError = await shell.openPath(dir);
      if (openError) return { success: false, error: openError };
      return { success: true };
    } catch (e: any) {
      return { success: false, error: e?.message || 'failed to open recording folder' };
    }
  });

  // Pull-side counterpart of the 'recording-status' push (ledger A10),
  // mirroring the safeHandle('get-meeting-active') precedent above: a
  // one-shot webContents.send can fire before the overlay renderer has
  // loaded/mounted its listener (boot race, calendar auto-start near boot,
  // window recreation), so the overlay pulls the authoritative
  // AppState-owned status once on mount.
  safeHandle('recording-get-status', async () => {
    return appState.getMeetingRecordingStatus();
  });
```

- [ ] **Step 4: Add the preload bridge (two edits)**

In `electron/preload.ts`, in the local `interface ElectronAPI`, immediately after the `onSttStatusChanged` declaration block (ends `) => () => void;` ~line 235), add:

```ts
  // Debug meeting-audio recording indicator (docs/designs/meeting-audio-recording.md)
  onRecordingStatusChanged: (
    callback: (data: { recording: boolean; directory?: string }) => void,
  ) => () => void;
  recordingOpenFolder: () => Promise<{ success: boolean; error?: string }>;
  recordingGetStatus: () => Promise<{ recording: boolean; directory?: string }>;
```

In the `contextBridge.exposeInMainWorld('electronAPI', { ... })` object, immediately after the `onSttStatusChanged` implementation (ends `},` ~line 1407), add:

```ts
  // Debug meeting-audio recording indicator (docs/designs/meeting-audio-recording.md)
  onRecordingStatusChanged: (
    callback: (data: { recording: boolean; directory?: string }) => void,
  ) => {
    const subscription = (_: any, data: any) => callback(data);
    ipcRenderer.on('recording-status', subscription);
    return () => {
      ipcRenderer.removeListener('recording-status', subscription);
    };
  },
  recordingOpenFolder: () => ipcRenderer.invoke('recording-open-folder'),
  recordingGetStatus: () => ipcRenderer.invoke('recording-get-status'),
```

- [ ] **Step 5: Add the renderer-facing typings**

In `src/types/electron.d.ts`, immediately after the `onSttStatusChanged` line (~line 187), add (note: this file uses **no trailing semicolons** — match that):

```ts
  // Debug meeting-audio recording indicator
  onRecordingStatusChanged: (callback: (data: { recording: boolean; directory?: string }) => void) => () => void
  recordingOpenFolder: () => Promise<{ success: boolean; error?: string }>
  recordingGetStatus: () => Promise<{ recording: boolean; directory?: string }>
```

- [ ] **Step 6: Run test to verify it passes, then typecheck**

```bash
node --test electron/audio/__tests__/recordingIpcWiring.test.mjs
npm run typecheck:electron
```

Expected: test PASS (6 tests); typecheck exit 0 (no errors mentioning preload.ts / ipcHandlers.ts).

- [ ] **Step 7: Commit**

```bash
git add electron/ipcHandlers.ts electron/preload.ts src/types/electron.d.ts electron/audio/__tests__/recordingIpcWiring.test.mjs
git commit -m "feat(ipc): recording-status broadcast bridge and recording-open-folder handler"
```

---

### Task 5: Renderer indicator in the meeting overlay

**Files:**
- Modify: `src/components/IagoInterface.tsx` (state ~line 687; effects ~line 2811; `hasStatusPill` ~line 5912; pill row ~line 6076)
- Test: `electron/audio/__tests__/recordingIndicatorSource.test.mjs`

**Interfaces:**
- Consumes (from Task 4, exact): `window.electronAPI.onRecordingStatusChanged(cb): () => void`, `window.electronAPI.recordingOpenFolder(): Promise<{ success: boolean; error?: string }>`, and `window.electronAPI.recordingGetStatus(): Promise<{ recording: boolean; directory?: string }>`.
- Produces: the visible indicator — spec copy `● DEBUG: recording audio to disk — [open]` — in the overlay status-pill row, shown while recording, cleared on stop/failure.

- [ ] **Step 1: Write the failing test**

Create `electron/audio/__tests__/recordingIndicatorSource.test.mjs`:

```js
// Source-text proof (precedent: IagoInterfaceEffectDeps.test.mjs) for the
// debug-recording indicator in the meeting overlay. Two renderer pitfalls
// this pins down: (1) IPC listeners registered inside the [isExpanded]
// effect drop events during cleanup -- the listener must be a standalone
// empty-deps effect; (2) the status-pill row is gated by hasStatusPill --
// without extending the gate, the pill would never render on a quiet screen.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const source = readFileSync(
  path.resolve(__dirname, '../../../src/components/IagoInterface.tsx'),
  'utf8',
);

describe('debug recording indicator', () => {
  test('registers a standalone empty-deps listener for recording status', () => {
    const effectAt = source.indexOf('onRecordingStatusChanged');
    assert.ok(effectAt !== -1, 'overlay must subscribe to recording status changes');
    const tail = source.slice(effectAt, effectAt + 800);
    assert.match(
      tail,
      /\}, \[\]\);/,
      'listener must live in its own useEffect with an EMPTY dependency array (same rule as the STT status listener) or events are dropped on re-subscribe',
    );
  });

  test('pulls the authoritative initial state on mount (push+pull, Launcher precedent)', () => {
    const subscribeAt = source.indexOf('onRecordingStatusChanged');
    const pullAt = source.indexOf('recordingGetStatus', subscribeAt);
    assert.ok(
      pullAt !== -1,
      'mount effect must pull recordingGetStatus once -- a one-shot push can fire before this overlay finished loading/mounting (boot race, calendar auto-start, window recreation), leaving the indicator wrong for the whole meeting',
    );
    assert.ok(
      pullAt - subscribeAt < 800,
      'the pull must live in the SAME mount effect as the subscription, AFTER it -- subscribe-then-pull is the race-safe order (the pulled snapshot is never staler than pushes before it; later pushes arrive after and win)',
    );
  });

  test('extends the status-pill row gate', () => {
    assert.match(
      source,
      /const hasStatusPill = [^;]*debugRecording/s,
      'hasStatusPill gates the whole pill row -- without adding debugRecording the note never renders when no other pill is visible',
    );
  });

  test('renders the exact spec copy with an [open] action', () => {
    assert.ok(
      source.includes('● DEBUG: recording audio to disk —'),
      'indicator copy is spec-mandated verbatim',
    );
    assert.ok(source.includes('[open]'), 'the [open] affordance is spec-mandated');
    assert.ok(
      source.includes('recordingOpenFolder'),
      '[open] must call the preload bridge that reveals the recording directory via shell.openPath',
    );
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
node --test electron/audio/__tests__/recordingIndicatorSource.test.mjs
```

Expected: FAIL (all 4 tests).

- [ ] **Step 3: Implement the indicator**

All edits to `src/components/IagoInterface.tsx`.

**3a — state.** Next to the STT status state (after the `sttInterviewerStatus` useState block, ~line 687), add:

```tsx
  // Debug meeting-audio recording indicator (docs/designs/meeting-audio-recording.md):
  // driven purely by the main process's recording-status broadcast.
  const [debugRecording, setDebugRecording] = useState(false);
```

**3b — listener effect.** Immediately after the existing STT status listener effect (the `useEffect` ending `}, []);` at ~line 2811), add:

```tsx
  // Debug meeting-audio recording indicator -- standalone effect for the same
  // reason as the STT status listener above: if registered inside the
  // [isExpanded] effect, events are dropped during cleanup. Defensive
  // optional-chaining: degrades gracefully if the preload is older than the
  // renderer.
  //
  // Subscribe FIRST, then pull the authoritative initial state (push+pull,
  // mirroring the Launcher's getMeetingActive + onMeetingStateChanged
  // precedent): the pulled snapshot is taken when the main-process handler
  // runs, so it is never staler than any push sent before it, and any push
  // sent after it arrives later and wins -- whereas pull-then-subscribe can
  // permanently miss a push that lands in the gap.
  useEffect(() => {
    const unsubscribe = window.electronAPI?.onRecordingStatusChanged?.((data) => {
      setDebugRecording(data.recording);
    });
    window.electronAPI
      ?.recordingGetStatus?.()
      .then((status) => setDebugRecording(status.recording))
      .catch(() => {});
    return unsubscribe;
  }, []);
```

**3c — pill-row gate.** Change (~line 5912):

```tsx
  const hasStatusPill = shouldShowSttSummaryPill || !!pageContext;
```

to:

```tsx
  const hasStatusPill = shouldShowSttSummaryPill || !!pageContext || debugRecording;
```

**3d — the pill.** In the status-pill row, immediately after the `shouldShowSttSummaryPill && (...)` pill block closes (`)}` ~line 6076, inside the same `hasStatusPill && (` row `<div>`), add:

```tsx
                {debugRecording && (
                  <div
                    className={`${statusPillBaseClass} text-amber-600 dark:text-amber-300 border-amber-500/20 bg-amber-500/10`}
                    title="debugRecordMeetings is on (settings.json): this meeting's audio is being written to disk"
                  >
                    <span>● DEBUG: recording audio to disk —</span>
                    <button
                      type="button"
                      aria-label="Open the recording folder"
                      title="Open the recording folder"
                      className="rounded-full px-0.5 opacity-70 hover:opacity-100 underline underline-offset-2 transition-opacity"
                      onClick={() => {
                        void window.electronAPI?.recordingOpenFolder?.();
                      }}
                    >
                      [open]
                    </button>
                  </div>
                )}
```

(The row container already carries `no-drag`, so the button is clickable inside the draggable overlay shell. `statusPillBaseClass` is the shared pill class defined at ~line 5913.)

- [ ] **Step 4: Run test to verify it passes**

```bash
node --test electron/audio/__tests__/recordingIndicatorSource.test.mjs
```

Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add src/components/IagoInterface.tsx electron/audio/__tests__/recordingIndicatorSource.test.mjs
git commit -m "feat(ui): debug recording indicator with open-folder link in meeting overlay"
```

---

### Task 6: Full verification sweep

**Files:**
- No new files; fixes only if something fails (amend into the relevant area with a `fix(...)` commit).

**Interfaces:**
- Consumes: everything above.
- Produces: a green verification record for the reviewer.

- [ ] **Step 1: Rebuild and run every new test together**

```bash
cd /home/dan/code/iago/.worktrees/meeting-audio-recording
npm run build:electron
node --test \
  electron/audio/__tests__/wavRecorderCore.test.mjs \
  electron/audio/__tests__/MeetingAudioRecorder.test.mjs \
  electron/audio/__tests__/meetingRecorderWiring.test.mjs \
  electron/audio/__tests__/recordingIpcWiring.test.mjs \
  electron/audio/__tests__/recordingIndicatorSource.test.mjs
```

Expected: all PASS, 0 failures.

- [ ] **Step 2: Run the pre-existing audio test suite to prove no regressions**

```bash
node --test 'electron/audio/__tests__/*.test.mjs' 2>&1 | tail -5
```

Expected: summary line reports 0 `fail` (pass count in the hundreds). If any pre-existing test fails, first check whether it also fails on the base commit (`git stash` is unnecessary — the worktree's base is `172e470`; a failure that mentions files this plan touched is ours to fix).

- [ ] **Step 3: Typecheck**

```bash
npm run typecheck:electron
```

Expected: exit 0; at minimum, zero errors mentioning any file this plan created or modified.

- [ ] **Step 4: Commit (only if fixes were needed)**

```bash
git status --short   # should be clean; if fixes were made:
git add -A && git commit -m "fix(audio): address verification findings for debug meeting recording"
```

Note for the reviewer: per the spec, runtime verification on Windows (`npm run dist` + a manual meeting with the flag on + `test:fixture-smoke` replay of the produced WAVs) **is a spec-designated follow-up, not automated here** — this WSL checkout is edit-only per AGENTS.md.

---

## Self-Review (performed while writing this plan; re-run after the Stage-2 load-bearing validation updates)

**1. Spec coverage:**
- Flag read via SettingsManager, checked once at meeting start → Task 3 (steps 3, 4e). No settings-UI toggle → nothing added anywhere (verified).
- Two mono WAVs at the `stt.write()` tap point, incl. pre-roll, post-rate-lock rates → Task 3 step 4f/4g (four tee sites, `capture.getSampleRate()`), byte-exactness proven in Task 2 test 1 and pinned by Task 3's ordering assertions. **Deliberate, documented qualification #1 (A3):** the discovery pre-roll is recorded only where its rate is representable in the latched WAV — i.e. in fixture mode, where it is genuinely 16k; on live hardware it arrives at the probe's native rate (~48kHz) and is skipped with a loud log (Task 3 4f0/4f/4g), mirroring the pre-existing chipmunked-preroll STT bug (ledger N2). The spec's pre-roll requirement is honored where representable; recording a mislabeled ~3×-slow segment would corrupt the eval fixture the spec exists to produce.
- File layout + meta.json contents → Task 1 (`formatRecordingDirName`, `buildMeta`), Task 2 (writes + tests), Task 3 4e (`os.tmpdir()/iago-recordings`). No retention logic anywhere (verified). Same-second collisions get a `-2`…`-9` suffix (Task 2) — spec layout preserved in the common case.
- Lifecycle: start at meeting start / stop at meeting stop, streamed incrementally, headers patched on stop, meeting id added once known → Task 2 (implementation + tests), Task 3 4e/4h/4i. Start is idempotent against re-entrant `startMeeting` (A13); stop sits in the synchronous teardown adjacent to `finalize()` (A5/R4). **Deliberate, documented qualification #2 (A7):** recording is skipped — loudly — for `meetingRetention === 'never'` or `doNotPersist` meetings (Global Constraints addition; Task 3 4e + wiring-test needle). The debug flag does not override the user's no-persistence choice.
- UI indicator with exact copy, `sendToMeetingSurfaces` broadcast, `[open]` → `shell.openPath`, live from start, cleared on stop or failure → Task 3 (4b/4d/4e/4h + failure path in `onFailure`), Task 4 (bridge + handler), Task 5 (pill). Push is paired with a mount-time `recordingGetStatus` pull (A10, Launcher `getMeetingActive` precedent) so a boot-race/calendar-auto-start/window-recreate can't leave the indicator wrong for a whole meeting. Overlay is the main meeting screen; the launcher receives but ignores the broadcast (matches existing stt-status behavior).
- Error handling strictly best-effort → Task 2 (`fail()`, never-throw contracts, rate-mismatch chunks dropped rather than thrown, tested), Task 3 (try/catch around start, `onFailure` clears state + UI, loud skip/stale logs).
- Testing strategy: pure-node unit tests → Task 1; lifecycle test via `parseWavFile` (now incl. collision-suffix + rate-drop coverage) → Task 2; Windows runtime verification → explicitly a follow-up **in the spec itself** (restated in Task 6).

**1b. No silent deferrals:** every task lands production behavior; no stubs, mocks, or fake providers anywhere. The two behavior qualifications above are deliberate, adjudicated, loudly logged, and test-pinned — not deferrals. The only non-automated item (Windows runtime run) is scoped out by the spec's own Testing Strategy section, not by this plan. The chipmunked-preroll STT bug (N2) is explicitly a pre-existing product bug left for follow-up outside this plan, not a silent deferral of in-scope work.

**2. Placeholder scan:** no TBD/TODO/"handle edge cases"/"similar to Task N" — every code step shows complete code; both `.mjs` and `.ts` sources are given in full, including the rewritten start hook, dir-creation loop, rate guards, and the pull-side IPC surface.

**3. Type consistency:** `writeChunk(channel, chunk, sampleRate)` signature identical in Task 2 (impl), Task 3 (call sites + wiring-test needles). `RecordingStatusPayload { recording: boolean; directory?: string }` shape identical in main.ts (Task 3: interface, `sendRecordingStatus`, `getMeetingRecordingStatus` return), preload interface/impl (Task 4: `onRecordingStatusChanged` + `recordingGetStatus`), `electron.d.ts` (Task 4: both members), the renderer callback + pull (Task 5), and the verbatim test needles in `recordingIpcWiring.test.mjs` / `recordingIndicatorSource.test.mjs`. `getMeetingRecordingDirectory()` / `getMeetingRecordingStatus()` names identical in Task 3 (definitions + test needles) and Task 4 (handlers + test needles). `discoveryPendingPrerollRate` field name identical in Task 3 4c2/4f0/4f/4g and the wiring-test needle. Channel names `'system'`/`'mic'` and filenames `system.wav`/`mic.wav` consistent across Tasks 1–3 and both test files.

**Load-bearing validation updates (Stage 2):** applied after adjudication of the validator findings (ledger in the workflow logs):
- **C1 (A7):** recorder start privacy-gated on `meetingRetention === 'never'` / `metadata?.doNotPersist === true` with loud skip-log (Task 3 4e), wiring-test needle added, decision recorded in Global Constraints.
- **C2 (A13):** idempotent start hook (stale recorder stopped loudly, Task 3 4e) + collision-proof non-recursive `mkdirSync` with `-2`…`-9` EEXIST suffixes (Task 2) + unit test.
- **C3 (A3):** `writeChunk` latches the first-chunk rate and drops mismatched chunks with one loud log per channel (Task 2 + test); pre-roll teed only on rate parity via the new `discoveryPendingPrerollRate` stamp (Task 3 4c2/4f0/4f/4g + wiring test); Key Facts corrected to per-instance constancy, native-rate pre-roll, R1 residual, and the N2 follow-up note.
- **C4 (A10):** authoritative `getMeetingRecordingStatus()` on AppState (Task 3), `recording-get-status` handler + `recordingGetStatus` bridge/typings (Task 4), subscribe-then-pull mount effect (Task 5), needles extended in both IPC and indicator tests.
- **C5 (A5):** `recorder.stop()` placement in endMeeting's synchronous teardown (same tick as `finalize()`) kept, with the R4 straggler rationale written into Task 3 4h.
- **C6 (A2a):** fd opened once per channel and held for the meeting — already the design; now marked load-bearing in the Task 2 code comment.
- **C7:** Key Facts updated with the A1/A4/A11 confirmations (incl. `lib.rs:115-122` proof), the A3/A7/A10/A13 corrections, `startMeeting`'s missing re-entrancy guard, and `_meetingGeneration` at `main.ts:5742`.
