# STT gpt-realtime-whisper Implementation Plan

> **For agentic workers:** This plan is executed task-by-task by the
> workflow's execute stage: a fresh implementer per task, with a spec +
> quality review after each task. Steps use checkbox (`- [ ]`) syntax
> for tracking.

**Goal:** Make `gpt-realtime-whisper` (OpenAI's recommended streaming transcription model) the primary WebSocket STT model in `OpenAIStreamingSTT`, driven by a client-side commit engine (the model rejects server VAD), while keeping the existing `gpt-4o-transcribe` → `gpt-4o-mini-transcribe` → whisper-1 REST ladder as fallback.

**Architecture:** `WS_MODELS` becomes a per-model config table (`turnDetection` flag + `delay` hint). The `session.update` payload builder branches per model: no-VAD models omit `turn_detection` entirely and send `delay:'low'`. A commit engine tracks milliseconds of real audio appended since the last commit (keepalive excluded) and sends `input_audio_buffer.commit` on the native-VAD `notifySpeechEnded()` trigger (≥100ms guard) or a 30s force-commit; commits synthesize the turn coalescer's `onSpeechStopped()` so finals emit immediately, with per-`item_id` bookkeeping (deltas carry a server-pre-assigned `item_id` BEFORE the `committed` ack; commit-scoped errors NACK the pending pairing) to reconcile out-of-order `.completed` events — a differing authoritative `.completed` upgrades the commit-time final. Config-rejection errors (classified by error `code`+`param`, never `type` alone) advance the model ladder immediately; no-VAD sessions proactively restart at ~50 minutes and on in-band `session_expired` errors. Everything else (ladder retries, REST fallback, ring buffer, gateway transport, keepalive) is reused unchanged.

**Tech Stack:** TypeScript (Electron main process), `ws` package, Node built-in test runner (`node --test`, `*.test.mjs` under `__tests__/`), esbuild via `npm run build:electron`, `tsc --noEmit` via `npm run typecheck:electron`.

## Global Constraints

- WSL editing worktree: `/home/dan/code/iago/.worktrees/stt-gpt-realtime-whisper` (branch `stt-gpt-realtime-whisper`). ALLOWED: `npm install`, `npm run build:electron`, `node --test` (targeted files + the SUITE REGRESSION PROTOCOL below), `npm run typecheck:electron`, `npx tsc`. FORBIDDEN: `npm run dist`, `npm start`, anything that launches the app, and plain `npm test` (it never terminates in WSL).
- SUITE REGRESSION PROTOCOL (run wherever a task says so):
  ```bash
  npm run build:electron
  files=$(find electron/services/__tests__ -name '*.test.mjs' ! -name 'IntelligenceEngineScreenContext.test.mjs' | sort)
  node --test $files 'electron/llm/__tests__/**/*.test.mjs' 'electron/llm/codeVerification/__tests__/**/*.test.mjs' 'electron/audio/__tests__/**/*.test.mjs' 'electron/update/**/*.test.mjs' > /tmp/sweep.tap 2>&1 || true
  grep -E '^ *not ok' /tmp/sweep.tap | sed -E 's/^ *not ok [0-9]+ - //' | sort > /tmp/sweep-failures.txt
  comm -13 /tmp/test-baseline-failures.txt /tmp/sweep-failures.txt   # PASS criterion: empty (no NEW failing names)
  node --test --test-force-exit electron/services/__tests__/IntelligenceEngineScreenContext.test.mjs   # excluded file alone; expect pass
  ```
  PASS = the `comm` output is empty AND the excluded file passes. The all-depth `grep -E '^ *not ok'` is deliberate: `node --test` nests subtests, and a top-level-only grep would miss a NEW failing subtest inside an already-failing file — use the SAME extraction for the baseline and every sweep so the names compare. The full sweep takes ~30s (measured 2026-07-27), so re-running it per task is cheap. Never use `--test-force-exit` on the full sweep (it nondeterministically drops whole files' TAP output — false-green risk). The baseline `/tmp/test-baseline-failures.txt` is captured in Task 1 (and re-captured after the Task 1 test fix — see Task 1).
- LANDMINE (resolved in Task 1, first): `electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs` asserts the OLD beta wire format (`transcription_session.update`, `input_audio_format: 'pcm16'`) and forbids `type: 'session.update'` — but the CURRENT source sends the GA shape and the live API accepts it (spike-verified 2026-07-24/27). The live-verified GA source shape is authoritative; Task 1 fixes the stale test, never the working source. The file fails exactly FOUR stale tests at HEAD (validated by direct run 2026-07-27); the fifth originally-suspected test (`_connectWs() clears stale connectionTimeoutTimer before re-arming`) exists and PASSES — leave it alone.
- All file:line anchors in this plan were verified 2026-07-27 at HEAD `4c7a57a` — they may drift; re-verify each anchor with a read before editing. (The worktree HEAD is now `9f8c981`, a docs-only plan commit atop `4c7a57a`; source anchors unaffected.)
- LIVE-VERIFIED protocol facts (2026-07-24 and 2026-07-27, real API, incl. via the OneCLI gateway) — treat as ground truth: (1) `session.update` with `session:{type:'transcription',audio:{input:{format:{type:'audio/pcm',rate:24000},transcription:{model:'gpt-realtime-whisper',language:'en',delay:'low'},noise_reduction:{type:'near_field'}}}}` and turn_detection OMITTED is accepted; sending `turn_detection` is rejected ("Turn detection is not supported for this transcription model"). (2) `delay` sent but NOT echoed back in `session.updated` — best-effort only; enum `minimal|low|medium|high|xhigh`. (3) Without commit: continuous `...transcription.delta` events, NO spontaneous `.completed`. (4) `input_audio_buffer.commit` → `input_audio_buffer.committed` (with `item_id`) → `.completed` ~0.4s later with full transcript. Manual commit is the ONLY finalization path. (5) Empty commit → hard error `input_audio_buffer_commit_empty` ("buffer too small. Expected at least 100ms of audio"); keepalive's 8 zero-bytes do NOT count as real audio. (6) The gateway transport (placeholder Bearer + agent + CA, `OpenAIStreamingSTT.ts:397-400`) works for this model — do not touch the WS construction. (7) `gpt-realtime-whisper`: `prompt` NOT supported (never send), `language` ISO-639-1 supported, 16k context / 2k max output per item, no diarization. (8) 60-minute session cap documented for realtime conversation sessions, unconfirmed for transcription — treat as real.
- OneCLI gateway compatibility: construct the WS exactly as the current code does post-`e745404` (`streamingStttWsOptions` + `{agent, ca}` spread at `OpenAIStreamingSTT.ts:397-400`); the transport wiring is orthogonal and must keep working for both model modes. The documented stale-transport limitation (gateway dies mid-meeting) stays as-is.
- No settings UI changes; the ladder stays internal. `IAGO_FIXTURE_STT='openai'` must exercise the new path — but NOT via a shell-set env var: `scripts/fixture-smoke.ps1:18` declares a `[string]$Stt = "local-whisper"` param and `:55`/`:160` unconditionally set `$env:IAGO_FIXTURE_STT = $Stt` before spawning the app, so a shell-set `IAGO_FIXTURE_STT=openai` is CLOBBERED and never reaches it. The correct invocation is `npm run test:fixture-smoke -- -Stt openai` (verified 2026-07-27; chain: package.json → fixture-smoke.ps1 `-Stt` → FixtureRun.ts:127-135 → the `openai` provider branch at `main.ts:2701`, which constructs `OpenAIStreamingSTT`; no code change needed, verified via checklist in Task 8).
- OUT OF SCOPE: `gpt-4o-transcribe-diarize`, other STT providers, Google STT, the REST whisper-1 shape, `src/config/stt.constants.ts` provider-registry restructuring, OneCLI service internals.
- Live-network tests: opt-in/manual only — NO automated live tests in this plan. The end-to-end production proof is the user's post-merge Windows run: build + install + `npm run test:fixture-smoke`, including a run with `-Stt openai` (real audio through the new path). Task 8's manual checklist documents exactly that; the spec assigns its execution to the user post-merge.
- When adding a new `*.test.mjs` file, also run `node --test electron/services/__tests__/TestDiscovery.test.mjs` (after `npm run build:electron` if it needs dist) — it guards test-discovery counts; if it pins numbers, update it per its own instructions in the same commit.
- Every test that triggers `session.created` / `transcription_session.created` handling must clear `keepAliveTimer` (and, from Task 6 on, `sessionRestartTimer`) before the process can exit — real timers keep the Node event loop alive and hang the suite. Use the `trackStt()` + `after()` teardown idiom shown in each task.
- Conventional commits with the Amplifier co-author trailer on every commit:
  ```
  🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

  Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
  ```
- No scratch files committed. README.md untouched; the only docs touched are `docs/katas/2026-07-26-stt-gpt-realtime-whisper.md`, the new manual checklist, and this plan.
- GITIGNORE TRAP: `.gitignore:372` ignores `docs/` wholesale, yet plan/kata/checklist docs are deliberately tracked (see `git ls-files docs/`). Adding a NEW file under `docs/` requires `git add -f <file>` (already-tracked files stage normally). Task 8's two doc adds need `-f`.

## Load-bearing validation (2026-07-27)

All load-bearing assumptions in this plan were validated before execution. Two were FALSIFIED and are fixed in this revision: the fixture-smoke invocation (a shell-set `IAGO_FIXTURE_STT` is clobbered by the harness — use `npm run test:fixture-smoke -- -Stt openai`) and the Task 1 landmine (4 stale tests, not 5, plus the all-depth `not ok` grep protocol). Five were accepted with hedges now baked into the tasks: item_id-keyed delta accumulation + commit-error NACK (Task 4), `.completed` upgrade + delta-completeness instrumentation (Tasks 4/8), in-band `session_expired` restart trigger (Task 6), model-gated server-VAD handlers (Task 4), and adversarial coalescer interleaving tests (Task 4). Full evidence ledger: `/home/dan/code/iago/.worktrees/.the-usual-logs/stt-gpt-realtime-whisper/load-bearing-ledger.md`.

## File Structure

| File | Change | Responsibility |
| --- | --- | --- |
| `electron/audio/OpenAIStreamingSTT.ts` | modify | All behavior: model config table, per-model `session.update` builder, commit engine, coalescer re-keying, ladder advance on config rejection, session restart. (~1113 lines today; already the established home for all WS STT logic — no split, follow existing structure.) |
| `electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs` | modify | Task 1: reconcile stale beta-shape assertions with the live-verified GA source. Task 3: lifecycle commit tests become guarded-commit tests. |
| `electron/audio/__tests__/OpenAISessionUpdatePayload.test.mjs` | create | Per-model `session.update` payload shapes + ladder-order guard. |
| `electron/audio/__tests__/OpenAIManualCommitEngine.test.mjs` | create | Commit engine: notifySpeechEnded trigger, 100ms guard drop, 30s force-commit, coalescer re-keying, item_id bookkeeping, `.completed` upgrade path, commit-error NACK, model-gated VAD events, adversarial interleavings, end-to-end no-VAD flow. |
| `electron/audio/__tests__/OpenAILadderConfigRejection.test.mjs` | create | Ladder-advance-on-config-rejection classification. |
| `electron/audio/__tests__/OpenAISessionRestart.test.mjs` | create | Proactive ~50min session restart arming/behavior. |
| `electron/main.ts` | modify (comment/log only) | Update the `openai` branch comment (`:2702`) to name the new ladder. No wiring changes. |
| `docs/katas/2026-07-26-stt-gpt-realtime-whisper.md` | modify | Add a `**Status**:` line (new-but-idiom-consistent convention — see Task 8). |
| `docs/plans/verification/2026-07-27-stt-gpt-realtime-whisper-manual-checklist.md` | create | Windows manual QA checklist (one-checklist-per-plan directory convention). |

Key existing anchors (re-verify before editing): `WS_MODELS` `:40`, `MAX_WS_FAILURES_PER_MODEL` `:44`, constructor `:150-162`, `stop()` commit block `:254-278`, `write()` `:303-322`, `notifySpeechEnded()` `:329-336`, `finalize()` `:338-377`, `_connectWs()` `:381-502` (model resolution `:393`, WS construction `:397-400`, session.update `:439-471`), `_handleWsClose` `:504-544`, `_handleWsMessage` `:546-663` (delta `:567`, completed `:575`, session.updated `:619`, speech_started `:625`, speech_stopped `:633`, committed `:642`, error `:646`), `_emitTranscript` `:665-684`, `_sendWsAudioChunk` `:694-729`, `_closeWs` `:731-777`, `_scheduleWsReconnect` `:779-793`, keepalive `:798`/`:809-823`, `_clearTimers` `:846-853`, `_switchToRest` `:905-925`.

---

### Task 1: Baseline capture + reconcile the OpenAIRealtimeGAProtocol test landmine

**Files:**
- Modify: `electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs`
- (No production source changes in this task.)

**Interfaces:**
- Consumes: current `electron/audio/OpenAIStreamingSTT.ts` GA source shape (payload at `:448-471`, `session.created` handler at `:553-565`, `_clearConnectAndSessionTimers()` call at `:391` with helper body at `:835-844`).
- Produces: a green `OpenAIRealtimeGAProtocol.test.mjs` and a trustworthy `/tmp/test-baseline-failures.txt` for all later tasks. Later tasks rely on the file's existing helpers `makeStubWs()`, `makeReadySTT()`, `trackStt()`, and the `after()` teardown.

- [ ] **Step 1: Install deps and build**

```bash
cd /home/dan/code/iago/.worktrees/stt-gpt-realtime-whisper
git branch --show-current   # must print: stt-gpt-realtime-whisper
ls node_modules >/dev/null 2>&1 || npm install
npm run build:electron
```
Expected: build completes, `dist-electron/electron/audio/OpenAIStreamingSTT.js` exists.

- [ ] **Step 2: Capture the raw pre-existing failure baseline (pre-fix)**

```bash
files=$(find electron/services/__tests__ -name '*.test.mjs' ! -name 'IntelligenceEngineScreenContext.test.mjs' | sort)
node --test $files 'electron/llm/__tests__/**/*.test.mjs' 'electron/llm/codeVerification/__tests__/**/*.test.mjs' 'electron/audio/__tests__/**/*.test.mjs' 'electron/update/**/*.test.mjs' > /tmp/test-baseline.tap 2>&1 || true
grep -E '^ *not ok' /tmp/test-baseline.tap | sed -E 's/^ *not ok [0-9]+ - //' | sort > /tmp/test-baseline-failures.txt
wc -l /tmp/test-baseline-failures.txt   # expect ~120 top-level / ~340 all-depth names (this command extracts all depths); the exact value IS the baseline (two consecutive sweeps measured identical 2026-07-27)
```

- [ ] **Step 3: Run the landmine file alone and confirm the known failures**

```bash
node --test electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs
```
Expected FAILING (4 tests): `sends transcription_session.update not session.update`; `uses GA input_audio_format field not beta audio.input.format`; `does not fall through session.created to transcription_session.created handler`; `inbound session.created (general-intent event) is inert on transcription session`. (The previously-suspected fifth test, `_connectWs() clears stale connectionTimeoutTimer before re-arming`, exists and PASSES at HEAD — validated by direct run 2026-07-27; do not touch it.) If the actual failure set differs, STOP and re-read the source before proceeding — do not build on an ununderstood baseline.

- [ ] **Step 4: Fix the four stale tests to match the live-verified GA source**

In `electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs`:

(4a) Replace the test at ~`:102-105` (`sends transcription_session.update not session.update`) with:

```javascript
    test('sends GA session.update (transcription session type), not beta transcription_session.update', () => {
        // Live-verified 2026-07-24/27: the GA endpoint accepts session.update with
        // session.type:'transcription' and nested audio.input.*; the old beta
        // transcription_session.update shape is history.
        assert.match(source, /type: 'session\.update'/);
        assert.doesNotMatch(source, /type: 'transcription_session\.update'/);
    });
```

(4b) Replace the test at ~`:107-110` (`uses GA input_audio_format field...`) with:

```javascript
    test('uses GA nested audio.input.format shape, not beta flat input_audio_format', () => {
        // GA payload: session.audio.input.format = { type: 'audio/pcm', rate: WS_SAMPLE_RATE }
        assert.match(source, /format:\s*\{\s*type:\s*'audio\/pcm',\s*rate:\s*WS_SAMPLE_RATE,?\s*\}/);
        assert.doesNotMatch(source, /input_audio_format/);
    });
```

(4c) Replace the test at ~`:131-143` (`does not fall through session.created...`) with:

```javascript
    test('session.created and transcription_session.created share one ready-handler (GA + legacy alias)', () => {
        const block = source.match(
            /case 'session\.created':\s*\n\s*case 'transcription_session\.created':[\s\S]*?break;/
        );
        assert.ok(block, "expected session.created to fall through to transcription_session.created in one ready-handler");
        assert.match(block[0], /this\.isSessionReady\s*=\s*true/);
        assert.match(block[0], /_startKeepAlive/);
    });
```

(4d) Replace the behavioral test at ~`:227-250` (`inbound session.created (general-intent event) is inert...`) with a GA-positive test (keep the existing `transcription_session.created DOES set isSessionReady (positive control)` test as-is):

```javascript
    test('inbound session.created marks the session ready and flushes the ring buffer (GA)', () => {
        const ws = makeStubWs();
        const stt = trackStt(new OpenAIStreamingSTT('sk-test-key'));
        stt.isActive = true;
        stt.shouldReconnect = false;
        stt.mode = 'ws';
        stt.isSessionReady = false;
        stt.ws = ws;
        const marker = Buffer.alloc(1024);
        stt.ringBuffer = [marker];
        stt.ringBufferBytes = marker.length;

        stt._handleWsMessage({ type: 'session.created' });

        assert.strictEqual(stt.isSessionReady, true, 'GA session.created must flip isSessionReady');
        assert.notStrictEqual(stt.keepAliveTimer, null, 'session.created must start keep-alive');
        assert.strictEqual(stt.ringBuffer.length, 0, 'session.created must flush the ring buffer');
        clearInterval(stt.keepAliveTimer);
        stt.keepAliveTimer = null;
    });
```
(Read `_flushRingBuffer` `:890-898` first; if it does not empty `ringBuffer`/reset `ringBufferBytes`, adjust the two ring-buffer assertions to what it actually does.)

(The `_connectWs() clears stale connectionTimeoutTimer before re-arming` test needs NO edit — it already passes at HEAD, validated by direct run 2026-07-27.)

- [ ] **Step 5: Run the file to verify it passes**

```bash
node --test electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs
```
Expected: PASS (all tests in the file).

- [ ] **Step 6: Run the SUITE REGRESSION PROTOCOL, then re-capture the baseline post-fix**

Run the protocol (Global Constraints). Expected: `comm -13` output contains no NEW names (names may only DISAPPEAR vs. the Step 2 baseline — the 4 fixed ones plus their now-green parent suite lines). Then re-capture so later tasks compare against the healthy baseline:

```bash
cp /tmp/sweep-failures.txt /tmp/test-baseline-failures.txt
wc -l /tmp/test-baseline-failures.txt   # approximate: the Step 2 count minus the landmine file's fixed names (~118 top-level / ~335 all-depth)
```

- [ ] **Step 7: Commit**

```bash
git add electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs
git commit -m "test(stt): reconcile GA-protocol test with live-verified session.update wire format

The source moved to the GA session.update nested-audio.input shape in 9fa8ce1
(live-verified against the real API 2026-07-24/27) but the test still asserted
the beta transcription_session.update shape. Fix the four stale assertions;
the working source is authoritative.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 2: Per-model config table + `session.update` payload builder

**Files:**
- Modify: `electron/audio/OpenAIStreamingSTT.ts` (`:39-44`, `:141` area for new field, `:393-394`, `:439-471`)
- Test: `electron/audio/__tests__/OpenAISessionUpdatePayload.test.mjs` (create)

**Interfaces:**
- Consumes: existing `RECOGNITION_LANGUAGES`, `WS_SAMPLE_RATE`, `this.languageKey`, `this.wsModelIndex`.
- Produces (later tasks depend on these EXACT names):
  - `interface WsModelConfig { id: string; turnDetection: boolean; delay?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' }`
  - `const WS_MODELS: readonly WsModelConfig[]` (this task keeps entries `gpt-4o-transcribe`, `gpt-4o-mini-transcribe`, both `turnDetection: true` — `gpt-realtime-whisper` is prepended in Task 7 so the software stays fully working after every task)
  - field `private activeModelCfg: WsModelConfig` (set in `_connectWs`; tests set it directly)
  - method `private _buildSessionUpdatePayload(modelCfg: WsModelConfig): Record<string, unknown>`

- [ ] **Step 1: Write the failing test**

Create `electron/audio/__tests__/OpenAISessionUpdatePayload.test.mjs`:

```javascript
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const compiledPath = path.resolve(__dirname, '../../../dist-electron/electron/audio/OpenAIStreamingSTT.js');
if (!fs.existsSync(compiledPath)) {
    throw new Error(
        `Compiled file not found: ${compiledPath}\n` +
        `Run 'npm run build:electron' before this test suite.`
    );
}
const { OpenAIStreamingSTT } = await import(pathToFileURL(compiledPath).href);

const VAD_MODEL = { id: 'gpt-4o-transcribe', turnDetection: true };
const NOVAD_MODEL = { id: 'gpt-realtime-whisper', turnDetection: false, delay: 'low' };

describe('per-model session.update payloads', () => {
    test('server-VAD model keeps the server_vad turn_detection block and sends no delay', () => {
        const stt = new OpenAIStreamingSTT('sk-test-key');
        const payload = stt._buildSessionUpdatePayload(VAD_MODEL);
        assert.strictEqual(payload.type, 'session.update');
        assert.strictEqual(payload.session.type, 'transcription');
        const input = payload.session.audio.input;
        assert.deepStrictEqual(input.format, { type: 'audio/pcm', rate: 24000 });
        assert.strictEqual(input.transcription.model, 'gpt-4o-transcribe');
        assert.deepStrictEqual(input.turn_detection, {
            type: 'server_vad', threshold: 0.5, prefix_padding_ms: 300, silence_duration_ms: 1000,
        });
        assert.strictEqual(input.transcription.delay, undefined,
            'BUG: delay is a no-VAD-model hint; VAD models must not send it');
    });

    test('no-VAD model omits turn_detection entirely, sends the delay hint, never sends prompt', () => {
        const stt = new OpenAIStreamingSTT('sk-test-key');
        const payload = stt._buildSessionUpdatePayload(NOVAD_MODEL);
        const input = payload.session.audio.input;
        assert.strictEqual(input.transcription.model, 'gpt-realtime-whisper');
        assert.ok(!('turn_detection' in input),
            'BUG: gpt-realtime-whisper rejects turn_detection ("Turn detection is not supported for this transcription model", live-verified 2026-07-24) — the key must be ABSENT, not null');
        assert.strictEqual(input.transcription.delay, 'low');
        assert.deepStrictEqual(input.noise_reduction, { type: 'near_field' });
        assert.doesNotMatch(JSON.stringify(payload), /"prompt"/,
            'BUG: gpt-realtime-whisper does not support prompt steering — never send it');
    });

    test('language key threads into transcription.language for both modes', () => {
        const stt = new OpenAIStreamingSTT('sk-test-key');
        stt.languageKey = 'en';
        assert.strictEqual(
            stt._buildSessionUpdatePayload(NOVAD_MODEL).session.audio.input.transcription.language, 'en');
        assert.strictEqual(
            stt._buildSessionUpdatePayload(VAD_MODEL).session.audio.input.transcription.language, 'en');
    });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
npm run build:electron && node --test electron/audio/__tests__/OpenAISessionUpdatePayload.test.mjs
```
Expected: FAIL — `stt._buildSessionUpdatePayload is not a function`.

- [ ] **Step 3: Implement the config table, `activeModelCfg`, and the builder**

In `electron/audio/OpenAIStreamingSTT.ts`:

(3a) Replace `:39-41` (the `WS_MODELS` const + `WsModel` type) with:

```ts
/** Per-model WebSocket session configuration.
 *  turnDetection:true  → server_vad drives turn boundaries (existing behavior).
 *  turnDetection:false → the model REJECTS turn_detection (live-verified 2026-07-24:
 *                        "Turn detection is not supported for this transcription model");
 *                        the client commit engine drives finalization instead. */
interface WsModelConfig {
    id: string;
    turnDetection: boolean;
    /** Transcription delay hint for no-VAD models (docs enum: minimal|low|medium|high|xhigh).
     *  Best-effort: the live spike (2026-07-24) sent 'low' but session.updated did NOT echo
     *  it back — unverified whether the server applies it. */
    delay?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
}

/** WebSocket model priority order */
const WS_MODELS: readonly WsModelConfig[] = [
    { id: 'gpt-4o-transcribe', turnDetection: true },
    { id: 'gpt-4o-mini-transcribe', turnDetection: true },
];
```

Then fix every use of the removed `WsModel` type and every place that treated `WS_MODELS[i]` as a string (compiler finds them; known sites):
- `:393`: `const model: WsModel = WS_MODELS[this.wsModelIndex] ?? WS_MODELS[0];` →
  ```ts
        const modelCfg: WsModelConfig = WS_MODELS[this.wsModelIndex] ?? WS_MODELS[0];
        this.activeModelCfg = modelCfg;
  ```
  and the log line below it: `model=${model}` → `model=${modelCfg.id}`.
- `:530-531` (`_handleWsClose` model-advance branch): `const nextModel = WS_MODELS[this.wsModelIndex];` → `const nextModel = WS_MODELS[this.wsModelIndex].id;` (log string unchanged).

(3b) Add the field next to `turnCoalescer` (`:141` area):

```ts
    /** Ladder entry for the current/most-recent WS connection (set in _connectWs).
     *  Tests set this directly to exercise per-model behavior. */
    private activeModelCfg: WsModelConfig = WS_MODELS[0];
```

(3c) Replace the inline lang/transcription/payload block in the `open` handler (`:439-471`) — everything from the `// Configure the transcription session` comment through the `}));` that closes the `this.ws!.send(JSON.stringify({ type: 'session.update', ... }))` — with:

```ts
            this.ws!.send(JSON.stringify(this._buildSessionUpdatePayload(modelCfg)));
```

(3d) Add the builder method (place it right after `_connectWs`, before `_handleWsClose`):

```ts
    /**
     * Build the GA session.update payload for a ladder entry.
     * - turnDetection:true  → server_vad block (threshold 0.5 / prefix 300ms / silence 1000ms).
     * - turnDetection:false → turn_detection OMITTED entirely (the model rejects it —
     *   live-verified 2026-07-24) plus the best-effort `delay` hint. Never send `prompt`:
     *   gpt-realtime-whisper does not support prompt steering.
     */
    private _buildSessionUpdatePayload(modelCfg: WsModelConfig): Record<string, unknown> {
        // 'auto' key → empty string so the model auto-detects the language
        const lang = (this.languageKey && this.languageKey !== 'auto')
            ? (RECOGNITION_LANGUAGES[this.languageKey]?.iso639 ?? '')
            : '';
        const transcription: { model: string; language?: string; delay?: string } = { model: modelCfg.id };
        if (lang) transcription.language = lang;
        const input: Record<string, unknown> = {
            format: {
                type: 'audio/pcm',
                rate: WS_SAMPLE_RATE,
            },
            transcription,
            noise_reduction: { type: 'near_field' },
        };
        if (modelCfg.turnDetection) {
            input.turn_detection = {
                type:                'server_vad',
                threshold:           0.5,
                prefix_padding_ms:   300,
                // 1000ms reduces micro-turns that fragment one sentence into
                // many word-sized completed events (overlay queue rows).
                silence_duration_ms: 1000,
            };
        } else if (modelCfg.delay) {
            // Best-effort latency hint — not echoed back by session.updated (2026-07-24 spike).
            transcription.delay = modelCfg.delay;
        }
        return {
            type: 'session.update',
            session: {
                type: 'transcription',
                audio: { input },
            },
        };
    }
```

- [ ] **Step 4: Typecheck, build, run tests**

```bash
npm run typecheck:electron
npm run build:electron
node --test electron/audio/__tests__/OpenAISessionUpdatePayload.test.mjs
node --test electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs
node --test electron/audio/__tests__/OneCLISttWs.test.mjs
node --test electron/services/__tests__/TestDiscovery.test.mjs
```
Expected: typecheck clean; all four test files PASS. (The GA-protocol wire-format regexes from Task 1 still match: the builder keeps the literal `type: 'session.update'` and the `format: { type: 'audio/pcm', rate: WS_SAMPLE_RATE, }` shape; the gateway WS construction at `:397-400` is untouched so `OneCLISttWs` passes. If `TestDiscovery` pins file counts, update it per its instructions.)

- [ ] **Step 5: Run the SUITE REGRESSION PROTOCOL**

Expected: `comm` output empty.

- [ ] **Step 6: Commit**

```bash
git add electron/audio/OpenAIStreamingSTT.ts electron/audio/__tests__/OpenAISessionUpdatePayload.test.mjs
git commit -m "refactor(stt): per-model WS config table + session.update payload builder

WS_MODELS becomes a WsModelConfig table (turnDetection flag + delay hint) and
the session.update payload moves into _buildSessionUpdatePayload(), branching
per model: no-VAD models omit turn_detection entirely and send delay. Ladder
order unchanged in this commit.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```
(Include `electron/services/__tests__/TestDiscovery.test.mjs` in the commit if it needed a count update.)

---

### Task 3: Commit-guard accounting (≥100ms, keepalive excluded) + guarded lifecycle commits

**Files:**
- Modify: `electron/audio/OpenAIStreamingSTT.ts` (`:44` area constants, `:107-108` area field, `stop()` `:254-278`, `finalize()` `:338-377`, `_sendWsAudioChunk` `:694-729`, `_closeWs` `:731-777`, `committed` case `:642`)
- Modify: `electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs` (the `lifecycle — unconditional commit` describe block becomes guarded-commit tests)

**Interfaces:**
- Consumes: Task 2's `WsModelConfig` / `activeModelCfg` (not yet branched on here — the guard applies to ALL WS models; it also fixes the pre-existing `input_audio_buffer_commit_empty` errors at session end for the VAD rungs).
- Produces (Task 4/6 depend on these EXACT names):
  - `const MIN_COMMIT_MS = 100;`
  - field `private msAppendedSinceCommit = 0;`
  - `private _flushPcmAccumulator(): void` — sends ALL accumulated PCM as one append (bypasses the 6000-sample batch threshold), counts successful appends into `msAppendedSinceCommit`, no-op when empty/socket closed, does NOT count samples whose send threw.
  - `private _commitIfEligible(reason: string): boolean` — sends `input_audio_buffer.commit` iff socket open + session ready + `msAppendedSinceCommit >= MIN_COMMIT_MS`; resets the counter to 0 on success; returns whether a commit was sent. Below threshold: drops the trigger (audio stays in the server buffer for the next trigger).

- [ ] **Step 1: Rewrite the lifecycle tests to the new guarded semantics (failing first)**

In `electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs`, replace the entire `describe('lifecycle — unconditional commit', ...)` block with:

```javascript
describe('lifecycle — guarded commit (>=100ms appended since last commit)', () => {
    test('stop() does NOT commit when nothing was appended since the last commit', () => {
        const ws = makeStubWs();
        const stt = makeReadySTT({ stubWs: ws, pcmSamples: 0 });
        stt.stop();
        const types = ws.sent.map(m => m.type);
        assert.ok(!types.includes('input_audio_buffer.commit'),
            'BUG: empty commits hard-error server-side (input_audio_buffer_commit_empty: "buffer too small. Expected at least 100ms of audio")');
        assert.ok(!types.includes('input_audio_buffer.append'),
            'should NOT append when accumulator empty');
    });

    test('finalize() does NOT commit below the 100ms threshold (1200 samples = 50ms @24kHz)', () => {
        const ws = makeStubWs();
        const stt = makeReadySTT({ stubWs: ws, pcmSamples: 1200 });
        stt.finalize();
        const types = ws.sent.map(m => m.type);
        assert.ok(types.includes('input_audio_buffer.append'), 'trailing audio still appends');
        assert.ok(!types.includes('input_audio_buffer.commit'),
            'BUG: committing <100ms hard-errors — drop the trigger, the audio stays buffered');
    });

    test('stop() appends THEN commits when >=100ms accumulated (4800 samples = 200ms)', () => {
        const ws = makeStubWs();
        const stt = makeReadySTT({ stubWs: ws, pcmSamples: 4800 });
        stt.stop();
        const types = ws.sent.map(m => m.type);
        const appendIdx = types.indexOf('input_audio_buffer.append');
        const commitIdx = types.indexOf('input_audio_buffer.commit');
        assert.notStrictEqual(appendIdx, -1, 'expected an append');
        assert.notStrictEqual(commitIdx, -1, 'expected a commit');
        assert.ok(appendIdx < commitIdx, 'append must precede commit');
    });

    test('finalize() appends THEN commits when >=100ms accumulated', () => {
        const ws = makeStubWs();
        const stt = makeReadySTT({ stubWs: ws, pcmSamples: 4800 });
        stt.finalize();
        const types = ws.sent.map(m => m.type);
        const appendIdx = types.indexOf('input_audio_buffer.append');
        const commitIdx = types.indexOf('input_audio_buffer.commit');
        assert.notStrictEqual(appendIdx, -1);
        assert.notStrictEqual(commitIdx, -1);
        assert.ok(appendIdx < commitIdx);
    });

    test('stop() still commits earlier server-buffered audio when the trailing append throws (data-loss prevention)', () => {
        const ws = makeStubWs({ throwOnType: 'input_audio_buffer.append' });
        const stt = makeReadySTT({ stubWs: ws, pcmSamples: 1200 });
        stt.msAppendedSinceCommit = 5000; // earlier audio already appended to the server
        stt.stop();
        const types = ws.sent.map(m => m.type);
        assert.ok(types.includes('input_audio_buffer.commit'),
            'commit must fire for earlier appended audio even if the trailing append throws');
        assert.ok(!types.includes('input_audio_buffer.append'),
            'thrown append should not appear in sent log');
    });

    test('samples whose append throws are NOT counted toward the guard', () => {
        const ws = makeStubWs({ throwOnType: 'input_audio_buffer.append' });
        const stt = makeReadySTT({ stubWs: ws, pcmSamples: 4800 });
        stt.finalize();
        const types = ws.sent.map(m => m.type);
        assert.ok(!types.includes('input_audio_buffer.commit'),
            'the server never received the audio — commit must be skipped');
    });

    test('server-VAD auto-commit resets the client accounting (committed event)', () => {
        const ws = makeStubWs();
        const stt = makeReadySTT({ stubWs: ws, pcmSamples: 0 });
        // Pin a server-VAD model explicitly: after Task 7 the ladder default
        // (WS_MODELS[0]) becomes the no-VAD gpt-realtime-whisper, whose committed
        // handling is different (item_id bookkeeping, Task 4).
        stt.activeModelCfg = { id: 'gpt-4o-transcribe', turnDetection: true };
        stt.msAppendedSinceCommit = 5000;
        stt._handleWsMessage({ type: 'input_audio_buffer.committed', item_id: 'item_x' });
        assert.strictEqual(stt.msAppendedSinceCommit, 0,
            'BUG: server VAD commits without a client message — the guard must not overcount');
    });

    test('keepalive frames never count toward or trigger commits (source shape)', () => {
        const block = source.match(/private _startKeepAlive\(\)[\s\S]*?\n    \}/);
        assert.ok(block, 'expected _startKeepAlive to exist');
        assert.doesNotMatch(block[0], /msAppendedSinceCommit|_flushPcmAccumulator|_commitIfEligible/,
            'BUG: the 8-zero-byte keepalive is not real audio — it must not touch commit accounting');
    });
});
```

ALSO in the same file, update the pre-existing test `_closeWs(graceful=true) flushes pcm + commit before closing` (in the separate `describe('lifecycle — close behavior')` block, `:663-672`). It currently seeds `pcmSamples: 800` (~33ms @24kHz) and asserts a commit is sent — under the new guard that commit is correctly suppressed, so the test would fail from Step 3 onward. Change the seed to clear the threshold and make the intent explicit:

```javascript
    test('_closeWs(graceful=true) flushes pcm + commit before closing', () => {
        const ws = makeStubWs();
        // 4800 samples = 200ms @24kHz — clears the >=100ms commit guard, so the
        // graceful-close commit still fires. Sub-threshold suppression is covered
        // by the guarded-commit describe block above.
        const stt = makeReadySTT({ stubWs: ws, pcmSamples: 4800 });
        stt._closeWs(true);
        const types = ws.sent.map(m => m.type);
        assert.ok(types.includes('input_audio_buffer.append'),
            'graceful close should flush pending pcm');
        assert.ok(types.includes('input_audio_buffer.commit'),
            'graceful close should commit before tearing down');
    });
```

(This test passes both before the guard exists — the old code commits unconditionally — and after; the failing-first signal for Task 3 comes from the guarded-commit describe block, not this edit.)

- [ ] **Step 2: Run to verify the new tests fail**

```bash
npm run build:electron && node --test electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs
```
Expected: FAIL — the no-commit tests fail (source still commits unconditionally) and `msAppendedSinceCommit` is undefined behavior.

- [ ] **Step 3: Implement the guard**

In `electron/audio/OpenAIStreamingSTT.ts`:

(3a) Add a constant after `MAX_WS_FAILURES_PER_MODEL` (`:44`):

```ts
/** Minimum appended real audio before a commit is legal — the server hard-errors
 *  below this (input_audio_buffer_commit_empty: "buffer too small. Expected at
 *  least 100ms of audio"; live-verified 2026-07-24). */
const MIN_COMMIT_MS = 100;
```

(3b) Add a field next to `pcmAccumulatorLen` (`:108`):

```ts
    // ── Client commit-engine accounting ────────────────────────────────────
    // Milliseconds of REAL audio appended to the server input buffer since the
    // last commit (client-side, from 24kHz samples actually sent). Keepalive
    // zero-byte frames are deliberately EXCLUDED — they must never trigger or
    // count toward a commit.
    private msAppendedSinceCommit = 0;
```

(3c) Add the two helpers (place after `_flushTurnCoalescer`, before `_sendWsAudioChunk`):

```ts
    /**
     * Send ALL accumulated PCM to the server immediately, bypassing the
     * 6000-sample batch threshold. Counts successful appends toward the
     * commit guard. No-op when the accumulator is empty or the socket is
     * not open. Samples whose send throws are NOT counted (the server
     * never received them).
     */
    private _flushPcmAccumulator(): void {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN || this.pcmAccumulatorLen === 0) return;
        const combined = new Int16Array(this.pcmAccumulatorLen);
        let offset = 0;
        for (const arr of this.pcmAccumulator) {
            combined.set(arr, offset);
            offset += arr.length;
        }
        this.pcmAccumulator = [];
        this.pcmAccumulatorLen = 0;
        try {
            this.ws.send(JSON.stringify({
                type:  'input_audio_buffer.append',
                audio: Buffer.from(combined.buffer).toString('base64'),
            }));
        } catch (err) {
            console.warn('[OpenAIStreaming][WS] Append failed:', err);
            return;
        }
        // (samples * 1000) / rate keeps integer sample counts exact (no float drift).
        this.msAppendedSinceCommit += (combined.length * 1000) / WS_SAMPLE_RATE;
    }

    /**
     * Send input_audio_buffer.commit iff >=MIN_COMMIT_MS of real audio was
     * appended since the last commit. Below the threshold the trigger is
     * DROPPED — appended audio stays in the server buffer for the next
     * trigger; nothing is lost. Replaces the old unconditional lifecycle
     * commits, which hard-errored (input_audio_buffer_commit_empty) whenever
     * the buffer held <100ms at session end.
     */
    private _commitIfEligible(reason: string): boolean {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.isSessionReady) return false;
        if (this.msAppendedSinceCommit < MIN_COMMIT_MS) {
            if (this.msAppendedSinceCommit > 0) {
                console.log(`[OpenAIStreaming][WS] Commit skipped (${reason}) — only ~${Math.round(this.msAppendedSinceCommit)}ms appended since last commit`);
            }
            return false;
        }
        try {
            this.ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
            console.log(`[OpenAIStreaming][WS] Committed input buffer (${reason}, ~${Math.round(this.msAppendedSinceCommit)}ms)`);
        } catch (err) {
            console.warn(`[OpenAIStreaming][WS] Commit failed (${reason}):`, err);
            return false;
        }
        this.msAppendedSinceCommit = 0;
        return true;
    }
```

(3d) Replace the append+commit block inside `stop()` (`:254-278` — the whole `if (this.mode === 'ws' && this.ws?.readyState === WebSocket.OPEN && this.isSessionReady) { ...append try... ...commit try... }`) with:

```ts
        if (this.mode === 'ws' && this.ws?.readyState === WebSocket.OPEN &&
            this.isSessionReady) {
            this._flushPcmAccumulator();
            this._commitIfEligible('stop');
        }
```

(3e) In `finalize()` (`:338-377`), replace everything after the `if (this.ws?.readyState !== WebSocket.OPEN || !this.isSessionReady) return;` guard with:

```ts
        this._flushPcmAccumulator();
        this._commitIfEligible('finalize');
        // Do not flush the coalescer here on server-VAD models — commit triggers
        // server VAD/transcription and speech_stopped will emit one coalesced
        // final; flushing here would duplicate the same text downstream.
        // (No-VAD models get their turn-close synthesized inside the commit
        // path from Task 4 on.)
```

(3f) In `_closeWs()` (`:731-777`), replace the graceful append+commit block (the whole `if (graceful && ...) { ... }`) with:

```ts
        if (graceful && this.ws.readyState === WebSocket.OPEN && this.isSessionReady) {
            // Graceful tear-down (language/key change): flush pending PCM and
            // commit — guarded, so a near-empty buffer no longer hard-errors.
            this._flushPcmAccumulator();
            this._commitIfEligible('graceful-close');
        }
```
and in the common tail (where `pcmAccumulator`/`pcmAccumulatorLen` are reset, `:969-970`) add:

```ts
        this.msAppendedSinceCommit = 0; // server buffer died with the socket
```

(3g) In `_sendWsAudioChunk()` (`:694-729`), replace the `if (this.pcmAccumulatorLen >= SEND_THRESHOLD_SAMPLES) { ... }` body (the combine/reset/send block) with a call to the shared helper:

```ts
        if (this.pcmAccumulatorLen >= SEND_THRESHOLD_SAMPLES) {
            this._flushPcmAccumulator();
        }
```

(3h) In `_handleWsMessage`, replace the `case 'input_audio_buffer.committed':` body (`:642-644`) with:

```ts
            case 'input_audio_buffer.committed':
                // Server drained the input buffer (server-VAD auto-commit, or the
                // ack of our own commit) — reset client accounting so lifecycle
                // guards don't overcount audio the server already took.
                this.msAppendedSinceCommit = 0;
                break;
```

- [ ] **Step 4: Typecheck, build, run tests**

```bash
npm run typecheck:electron && npm run build:electron
node --test electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs
node --test electron/audio/__tests__/OpenAISessionUpdatePayload.test.mjs
```
Expected: PASS.

- [ ] **Step 5: Run the SUITE REGRESSION PROTOCOL**

Expected: `comm` output empty.

- [ ] **Step 6: Commit**

```bash
git add electron/audio/OpenAIStreamingSTT.ts electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs
git commit -m "feat(stt): guarded commit engine accounting (>=100ms real audio, keepalive excluded)

Track ms of real audio appended since the last commit; lifecycle commits at
stop/finalize/graceful-close now go through _commitIfEligible, eliminating the
input_audio_buffer_commit_empty hard errors at session end. Keepalive frames
never count. Groundwork for the gpt-realtime-whisper client commit engine.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 4: Client-driven commit turn handling for no-VAD models

**Files:**
- Modify: `electron/audio/OpenAIStreamingSTT.ts` (constants `:44` area, fields, `notifySpeechEnded()` `:329-336`, `start()` `:210-238` resets, `_flushPcmAccumulator`, `_commitIfEligible`, `committed` case, `delta` case `:567-573`, `completed` case `:575-580`, `speech_started`/`speech_stopped` cases `:625-641`, `error` case `:646` area, `_emitTranscript` `:665-684`, `_closeWs` tail)
- Test: `electron/audio/__tests__/OpenAIManualCommitEngine.test.mjs` (create)

**Interfaces:**
- Consumes: Task 2 `activeModelCfg: WsModelConfig`; Task 3 `MIN_COMMIT_MS`, `msAppendedSinceCommit`, `_flushPcmAccumulator()`, `_commitIfEligible(reason)`; existing `turnCoalescer` API (`onSpeechStarted(): string|null`, `onDelta`, `onCompleted`, `onSpeechStopped(): string|null`), `_emitTranscript(text, isFinal)` (extended in this task with an optional `upgradeOfItemId` param).
- Produces (Task 6/7 depend on these EXACT names):
  - `const FORCE_COMMIT_MS = 30_000;`
  - `private _isManualCommitModel(): boolean` — `this.mode === 'ws' && !this.activeModelCfg.turnDetection`
  - fields `private speechOpenSinceCommit = false;`, `private activeDeltaItemId: string | null = null;`, `private pendingCommitFinals: Array<{ itemId: string | null; text: string | null }> = [];`, `private committedItemFinals = new Map<string, string | null>();`
  - `_emitTranscript(text, isFinal, upgradeOfItemId?)` — optional third param; when set, the emitted transcript event carries `upgradeOfItemId` (an item_id-keyed correction/upgrade of the commit-time final, never a brand-new turn)

- [ ] **Step 1: Write the failing tests**

Create `electron/audio/__tests__/OpenAIManualCommitEngine.test.mjs`:

```javascript
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const compiledPath = path.resolve(__dirname, '../../../dist-electron/electron/audio/OpenAIStreamingSTT.js');
if (!fs.existsSync(compiledPath)) {
    throw new Error(
        `Compiled file not found: ${compiledPath}\n` +
        `Run 'npm run build:electron' before this test suite.`
    );
}
const { OpenAIStreamingSTT } = await import(pathToFileURL(compiledPath).href);

const WS_OPEN = 1;

function makeStubWs() {
    const sent = [];
    return {
        readyState: WS_OPEN,
        sent,
        send(payload) {
            let parsed = null;
            try { parsed = JSON.parse(payload); } catch { /* not JSON */ }
            sent.push(parsed ?? { raw: payload });
        },
        on() {},
        removeAllListeners() {},
        close() { this.readyState = 3; },
    };
}

const _liveSttInstances = [];
function trackStt(stt) { _liveSttInstances.push(stt); return stt; }
after(() => {
    for (const stt of _liveSttInstances) {
        try { if (stt.keepAliveTimer) { clearInterval(stt.keepAliveTimer); stt.keepAliveTimer = null; } } catch { /* noop */ }
        try { if (stt.reconnectTimer) { clearTimeout(stt.reconnectTimer); stt.reconnectTimer = null; } } catch { /* noop */ }
        try { if (stt.sessionRestartTimer) { clearTimeout(stt.sessionRestartTimer); stt.sessionRestartTimer = null; } } catch { /* noop */ }
        try { stt.shouldReconnect = false; stt.isActive = false; } catch { /* noop */ }
        try { stt._closeWs?.(false); } catch { /* noop */ }
    }
});

/** Ready STT pinned to the no-VAD (manual commit) model. */
function makeManualModeSTT(ws) {
    const stt = trackStt(new OpenAIStreamingSTT('sk-test-key'));
    stt.isActive = true;
    stt.shouldReconnect = false;
    stt.mode = 'ws';
    stt.isSessionReady = true;
    stt.ws = ws;
    stt.activeModelCfg = { id: 'gpt-realtime-whisper', turnDetection: false, delay: 'low' };
    return stt;
}

function appendSamples(stt, samples) {
    stt.pcmAccumulator = [new Int16Array(samples)];
    stt.pcmAccumulatorLen = samples;
    stt._flushPcmAccumulator();
}

describe('manual commit engine (no-VAD models)', () => {
    test('notifySpeechEnded commits when >=100ms of real audio was appended', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        appendSamples(stt, 6000); // 250ms @24kHz
        stt.notifySpeechEnded();
        const types = ws.sent.map(m => m.type);
        assert.ok(types.includes('input_audio_buffer.commit'),
            'native speech_ended is the primary commit trigger for no-VAD models');
    });

    test('notifySpeechEnded DROPS the trigger under 100ms — audio stays counted for the next trigger', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        appendSamples(stt, 1200); // 50ms
        stt.notifySpeechEnded();
        const types = ws.sent.map(m => m.type);
        assert.ok(!types.includes('input_audio_buffer.commit'),
            'BUG: committing <100ms hard-errors (input_audio_buffer_commit_empty)');
        assert.strictEqual(stt.msAppendedSinceCommit, 50,
            'sub-threshold audio must stay counted — nothing is lost');
    });

    test('commit synthesizes the coalesced final immediately (onSpeechStopped)', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        const finals = [];
        stt.on('transcript', t => { if (t.isFinal) finals.push(t.text); });
        appendSamples(stt, 6000);
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', delta: 'hello world' });
        stt.notifySpeechEnded();
        assert.deepStrictEqual(finals, ['hello world'],
            'no server speech_stopped exists on this model — commit must close the turn');
    });

    test('first real append after a commit re-opens the turn (onSpeechStarted orphan flush)', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        const finals = [];
        stt.on('transcript', t => { if (t.isFinal) finals.push(t.text); });
        stt.turnCoalescer.onDelta('stale tail');
        stt.speechOpenSinceCommit = false;
        appendSamples(stt, 2400);
        assert.deepStrictEqual(finals, ['stale tail'], 'orphaned prior-turn text must flush as final');
        assert.strictEqual(stt.speechOpenSinceCommit, true);
    });

    test('force-commit fires at the next append once uncommitted audio exceeds ~30s', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        stt.msAppendedSinceCommit = 29_900;
        appendSamples(stt, 6000); // pushes past 30_000
        const types = ws.sent.map(m => m.type);
        assert.ok(types.includes('input_audio_buffer.commit'),
            'BUG: unbounded items risk the 16k-context/2k-output per-item ceiling and unbounded row latency');
        assert.strictEqual(stt.msAppendedSinceCommit, 0);
    });

    test('completed reconciliation is item_id-keyed even out of order: identical text deduped, differing text upgrades exactly once', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        const finals = [];
        stt.on('transcript', t => { if (t.isFinal) finals.push({ text: t.text, up: t.upgradeOfItemId ?? null }); });
        // Utterance A (deltas carry the server-PRE-ASSIGNED item_id before any ack)
        appendSamples(stt, 6000);
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_A', delta: 'first turn' });
        stt.notifySpeechEnded();
        // Utterance B
        appendSamples(stt, 6000);
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_B', delta: 'second turn' });
        stt.notifySpeechEnded();
        // Acks arrive in commit order...
        stt._handleWsMessage({ type: 'input_audio_buffer.committed', item_id: 'item_A' });
        stt._handleWsMessage({ type: 'input_audio_buffer.committed', item_id: 'item_B' });
        // ...but completed events arrive OUT OF ORDER (documented API caveat).
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_B', transcript: 'second turn (authoritative)' });
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_A', transcript: 'first turn' });
        assert.deepStrictEqual(finals, [
            { text: 'first turn', up: null },
            { text: 'second turn', up: null },
            { text: 'second turn (authoritative)', up: 'item_B' },
        ], 'identical completed is dropped (per-item compare; FINAL_DEDUPE_MS also suppresses identical re-emits); differing completed upgrades the SAME item exactly once, never a brand-new turn');
    });

    test('completed is the fallback final when the commit closed an empty coalescer (deltas raced)', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        const finals = [];
        stt.on('transcript', t => { if (t.isFinal) finals.push(t.text); });
        appendSamples(stt, 6000);
        stt.notifySpeechEnded(); // no deltas arrived yet → onSpeechStopped() === null
        assert.deepStrictEqual(finals, []);
        stt._handleWsMessage({ type: 'input_audio_buffer.committed', item_id: 'item_C' });
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_C', transcript: 'late authoritative text' });
        assert.deepStrictEqual(finals, ['late authoritative text'],
            'the authoritative transcript must not be lost when deltas raced the commit');
    });

    test('server-VAD mode is untouched: notifySpeechEnded stays a WS no-op and completed stays interim', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        stt.activeModelCfg = { id: 'gpt-4o-transcribe', turnDetection: true };
        stt.msAppendedSinceCommit = 5000;
        stt.notifySpeechEnded();
        assert.ok(!ws.sent.map(m => m.type).includes('input_audio_buffer.commit'),
            'server VAD owns turn boundaries on this model');
        const interims = [];
        stt.on('transcript', t => { if (!t.isFinal) interims.push(t.text); });
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_z', transcript: 'vad segment' });
        assert.deepStrictEqual(interims, ['vad segment'],
            'VAD-mode completed events remain interim (final comes from speech_stopped)');
    });

    test('end-to-end no-VAD flow: appends → deltas → speech_ended → committed → completed, one final per utterance (+ upgrade)', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        const finals = [];
        const interims = [];
        stt.on('transcript', t => (t.isFinal ? finals : interims).push({ text: t.text, up: t.upgradeOfItemId ?? null }));

        appendSamples(stt, 6000);
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_1', delta: 'hello' });
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_1', delta: ' there' });
        assert.deepStrictEqual(interims.map(i => i.text), ['hello', 'hello there']);

        stt.notifySpeechEnded();
        assert.deepStrictEqual(finals, [{ text: 'hello there', up: null }]);

        stt._handleWsMessage({ type: 'input_audio_buffer.committed', item_id: 'item_1' });
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_1', transcript: 'hello there.' });
        assert.deepStrictEqual(finals, [
            { text: 'hello there', up: null },
            { text: 'hello there.', up: 'item_1' },
        ], 'a DIFFERING authoritative completed upgrades the commit-time final (item_id-keyed), never a brand-new turn');

        appendSamples(stt, 6000);
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_2', delta: 'second utterance' });
        stt.notifySpeechEnded();
        assert.deepStrictEqual(finals.at(-1), { text: 'second utterance', up: null });

        const commits = ws.sent.map(m => m.type).filter(t => t === 'input_audio_buffer.commit');
        assert.strictEqual(commits.length, 2, 'exactly one commit per utterance');
    });

    test('late deltas for an already-committed item do not pollute the next turn (item_id-keyed accumulation)', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        const finals = [];
        stt.on('transcript', t => { if (t.isFinal) finals.push(t.text); });
        appendSamples(stt, 6000);
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_A', delta: 'first turn' });
        stt.notifySpeechEnded();
        assert.deepStrictEqual(finals, ['first turn']);
        // LATE delta for item_A: transcription continues ~0.4s after the commit,
        // so stragglers can arrive before AND after the committed ack.
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_A', delta: ' (late tail)' });
        stt._handleWsMessage({ type: 'input_audio_buffer.committed', item_id: 'item_A' });
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_A', delta: ' (later tail)' });
        appendSamples(stt, 6000);
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_B', delta: 'second turn' });
        stt.notifySpeechEnded();
        assert.deepStrictEqual(finals, ['first turn', 'second turn'],
            'BUG: a late delta for a committed item must not leak stale text into the next turn — its .completed reconciles that item instead');
    });

    test('an ineligible sub-100ms commit attempt leaves the turn open without corrupting bookkeeping', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        const finals = [];
        stt.on('transcript', t => { if (t.isFinal) finals.push(t.text); });
        appendSamples(stt, 1200); // 50ms — below MIN_COMMIT_MS
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_A', delta: 'short' });
        stt.notifySpeechEnded(); // trigger dropped
        assert.deepStrictEqual(finals, [], 'no commit → the turn must not close');
        assert.strictEqual(stt.pendingCommitFinals.length, 0, 'a dropped trigger must not enqueue a pending-commit entry');
        assert.strictEqual(stt.speechOpenSinceCommit, true, 'the turn stays open');
        // More audio makes the next trigger eligible; the whole utterance emits as ONE final.
        appendSamples(stt, 6000);
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_A', delta: ' utterance' });
        stt.notifySpeechEnded();
        assert.deepStrictEqual(finals, ['short utterance']);
        assert.strictEqual(stt.pendingCommitFinals.length, 1, 'exactly one pending entry for the one commit actually sent');
    });

    test('deltas for a not-yet-committed (unknown) item_id are accepted and bound at the committed ack', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        const finals = [];
        stt.on('transcript', t => { if (t.isFinal) finals.push(t.text); });
        appendSamples(stt, 6000);
        // The server PRE-assigns item_ids: deltas name an item no committed ack has named yet.
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_new', delta: 'pre-ack text' });
        stt.notifySpeechEnded();
        assert.deepStrictEqual(finals, ['pre-ack text'], 'deltas for unknown item_ids must be accepted, not dropped');
        stt._handleWsMessage({ type: 'input_audio_buffer.committed', item_id: 'item_new' });
        assert.strictEqual(stt.committedItemFinals.get('item_new'), 'pre-ack text',
            'the commit→item binding is established at the ack, not assumed at accumulation time');
    });

    test('a commit-scoped error (input_audio_buffer_commit_empty) NACKs the pending FIFO entry', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        // Commit 1 gets rejected server-side (emits error, NO committed ack).
        appendSamples(stt, 6000);
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_A', delta: 'rejected turn' });
        stt.notifySpeechEnded();
        stt._handleWsMessage({ type: 'error', error: { type: 'invalid_request_error', code: 'input_audio_buffer_commit_empty', message: 'buffer too small. Expected at least 100ms of audio.' } });
        // Commit 2 succeeds; its ack must pair with commit 2's final, not commit 1's.
        appendSamples(stt, 6000);
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_B', delta: 'good turn' });
        stt.notifySpeechEnded();
        stt._handleWsMessage({ type: 'input_audio_buffer.committed', item_id: 'item_B' });
        assert.strictEqual(stt.committedItemFinals.get('item_B'), 'good turn',
            'BUG: a rejected commit emits NO committed ack — without a NACK pop, every later commit→item pairing shifts by one');
        assert.strictEqual(stt.pendingCommitFinals.length, 0);
    });

    test('stray server VAD events are inert on no-VAD models (model-conditional gate)', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        const finals = [];
        stt.on('transcript', t => { if (t.isFinal) finals.push(t.text); });
        appendSamples(stt, 6000);
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_A', delta: 'mid-utterance' });
        // speech_started/speech_stopped are documented as server_vad-mode-only, but
        // the guarantee is MODEL-conditional — a stray event must not close the open turn.
        stt._handleWsMessage({ type: 'input_audio_buffer.speech_stopped' });
        stt._handleWsMessage({ type: 'input_audio_buffer.speech_started' });
        assert.deepStrictEqual(finals, [], 'stray VAD events must not close the turn on a no-VAD model');
        stt.notifySpeechEnded();
        assert.deepStrictEqual(finals, ['mid-utterance'], 'the commit engine still owns the turn boundary');
    });
});
```

- [ ] **Step 2: Run to verify failure**

```bash
npm run build:electron && node --test electron/audio/__tests__/OpenAIManualCommitEngine.test.mjs
```
Expected: FAIL (no commits sent from `notifySpeechEnded`, `speechOpenSinceCommit` undefined, completed still emits interim in manual mode, no `upgradeOfItemId` on transcript events, stray VAD events still close the turn, etc.).

- [ ] **Step 3: Implement**

In `electron/audio/OpenAIStreamingSTT.ts`:

(3a) Constant after `MIN_COMMIT_MS`:

```ts
/** Force a commit once this much uncommitted audio has been appended — bounds the
 *  per-item size (16k-token context / 2k-token output ceiling) and transcript-row
 *  latency when local VAD never fires (e.g. music / constant noise). */
const FORCE_COMMIT_MS = 30_000;
```

(3b) Fields after `msAppendedSinceCommit`:

```ts
    /** Has the coalescer been opened (onSpeechStarted) since the last commit? (no-VAD models) */
    private speechOpenSinceCommit = false;
    /** Server-PRE-ASSIGNED item_id observed on deltas for the CURRENT (not yet
     *  committed) buffer — deltas arrive BEFORE the committed ack that names
     *  their item (guide-verified 2026-07-27). Bound to the commit at ack time. */
    private activeDeltaItemId: string | null = null;
    /** One entry per commit SENT, awaiting its input_audio_buffer.committed ack,
     *  FIFO (acks arrive in commit order). itemId = the pre-assigned id seen on
     *  deltas (null when none carried one); text = the final emitted at commit
     *  time (null = none emitted). A commit the server REJECTS emits an error
     *  instead of an ack — the error handler NACK-pops the entry (see 3l). */
    private pendingCommitFinals: Array<{ itemId: string | null; text: string | null }> = [];
    /** item_id → final text emitted at commit time (null = none emitted).
     *  `.completed` events may arrive OUT OF ORDER across commits — always keyed
     *  by item_id, never by arrival order (documented API caveat). */
    private committedItemFinals = new Map<string, string | null>();
```

(3c) Helper (place next to `_commitIfEligible`):

```ts
    /** True when the active WS ladder entry relies on the client commit engine (no server VAD). */
    private _isManualCommitModel(): boolean {
        return this.mode === 'ws' && !this.activeModelCfg.turnDetection;
    }
```

(3d) In `_flushPcmAccumulator()`, after the `this.msAppendedSinceCommit += ...` line, add:

```ts
        if (this._isManualCommitModel()) {
            if (!this.speechOpenSinceCommit) {
                // First real audio after a commit — open a new coalescer turn.
                this.speechOpenSinceCommit = true;
                const orphan = this.turnCoalescer.onSpeechStarted();
                if (orphan) this._emitTranscript(orphan, true);
            }
            if (this.msAppendedSinceCommit >= FORCE_COMMIT_MS) {
                this._commitIfEligible('force-commit-30s');
            }
        }
```

(3e) In `_commitIfEligible()`, after `this.msAppendedSinceCommit = 0;`, add:

```ts
        if (this._isManualCommitModel()) {
            // No server speech_stopped exists on this model — close the turn NOW
            // (low latency). The authoritative .completed for this item arrives
            // ~0.4s later and is reconciled via item_id (committed/completed
            // handlers): dropped when identical to what we emitted here, emitted
            // as an item_id-keyed UPGRADE when it differs, emitted as THE final
            // if the coalescer was empty (deltas raced the commit).
            this.speechOpenSinceCommit = false;
            const finalText = this.turnCoalescer.onSpeechStopped();
            this.pendingCommitFinals.push({ itemId: this.activeDeltaItemId, text: finalText });
            this.activeDeltaItemId = null;
            if (finalText) this._emitTranscript(finalText, true);
        }
```

(3f) Replace `notifySpeechEnded()` (`:329-336`, including its doc comment) with:

```ts
    /**
     * Called by the native Rust SilenceSuppressor on each speech→silence
     * transition (trailing audio has already been flushed to write() first).
     * - WS + no-VAD model: PRIMARY commit trigger (guarded, >=100ms).
     * - WS + server-VAD model: no-op — the server owns turn boundaries.
     * - REST fallback: triggers immediate flush (unchanged).
     */
    public notifySpeechEnded(): void {
        if (!this.isActive) return;
        if (this.mode === 'rest') {
            console.log('[OpenAIStreaming][REST] Speech ended — flushing buffer');
            this._restFlushAndUpload();
            return;
        }
        if (this._isManualCommitModel()) {
            // Push any sub-threshold batched samples first so the commit covers
            // the full utterance tail.
            this._flushPcmAccumulator();
            this._commitIfEligible('speech_ended');
        }
        // Server-VAD models: nothing to do.
    }
```

(3g) Replace the `case 'input_audio_buffer.committed':` body (Task 3 version) with:

```ts
            case 'input_audio_buffer.committed': {
                if (this._isManualCommitModel()) {
                    // Ack of one of OUR commits (no server VAD on this model): bind the
                    // server-named item_id to the final emitted at commit-send time so
                    // the later .completed reconciles out-of-order-safe. Deltas carry a
                    // PRE-ASSIGNED item_id before this ack — the commit→item binding is
                    // established HERE, not assumed at accumulation time. Counter was
                    // already reset at send time — do NOT reset here (audio appended
                    // between our send and this ack belongs to the NEXT item).
                    const itemId = typeof msg.item_id === 'string' ? msg.item_id : '';
                    const pending = this.pendingCommitFinals.length > 0
                        ? this.pendingCommitFinals.shift()!
                        : { itemId: null, text: null };
                    if (pending.itemId && itemId && pending.itemId !== itemId) {
                        console.warn(`[OpenAIStreaming][WS] Commit ack item_id mismatch (expected ${pending.itemId}, got ${itemId}) — pairing resynced from the ack`);
                    }
                    if (itemId) {
                        this.committedItemFinals.set(itemId, pending.text);
                        // Bound the map — .completed normally deletes entries; the cap
                        // protects against items whose .completed never arrives.
                        if (this.committedItemFinals.size > 50) {
                            const oldest = this.committedItemFinals.keys().next().value;
                            if (oldest !== undefined) this.committedItemFinals.delete(oldest);
                        }
                    }
                } else {
                    // Server-VAD auto-commit drained the buffer — reset client accounting.
                    this.msAppendedSinceCommit = 0;
                }
                break;
            }
```

(3h) Replace the `case 'conversation.item.input_audio_transcription.delta':` body (`:567-573`) with:

```ts
            case 'conversation.item.input_audio_transcription.delta': {
                if (this._isManualCommitModel()) {
                    const itemId = typeof msg.item_id === 'string' ? msg.item_id : '';
                    // Deltas carry a server-PRE-ASSIGNED item_id and arrive BEFORE the
                    // committed ack that names it — accept deltas for unknown item_ids
                    // (the ack binds them later, see 3g). A LATE delta for an item we
                    // already committed must NOT pollute the next turn's accumulation:
                    // its authoritative .completed reconciles that item's text instead.
                    if (itemId && (this.committedItemFinals.has(itemId) ||
                        this.pendingCommitFinals.some(p => p.itemId === itemId))) {
                        break; // late delta for an already-committed item — drop
                    }
                    if (itemId) this.activeDeltaItemId = itemId;
                }
                const partial = this.turnCoalescer.onDelta(msg.delta ?? '');
                if (partial) {
                    this._emitTranscript(partial, false);
                }
                break;
            }
```

(3i) Replace the `case 'conversation.item.input_audio_transcription.completed':` body (`:575-580`) with:

```ts
            case 'conversation.item.input_audio_transcription.completed': {
                const itemId = typeof msg.item_id === 'string' ? msg.item_id : '';
                if (this._isManualCommitModel() && itemId && this.committedItemFinals.has(itemId)) {
                    // Authoritative transcript for an item WE committed. Keyed by
                    // item_id (completed events may arrive out of order).
                    const emittedAtCommit = this.committedItemFinals.get(itemId);
                    this.committedItemFinals.delete(itemId);
                    const transcript = String(msg.transcript ?? '').trim();
                    // Cheap instrumentation — the direct measurement of delta
                    // completeness at commit time that nobody has (docs refuse to
                    // quantify delta lag); the post-merge Windows run collects it.
                    console.log(`[OpenAIStreaming][WS] completed(${itemId}): commitFinalLen=${emittedAtCommit?.length ?? 0} completedLen=${transcript.length}`);
                    if (!emittedAtCommit && transcript) {
                        // Deltas raced the commit — the authoritative transcript IS the final.
                        this._emitTranscript(transcript, true);
                    } else if (emittedAtCommit && transcript && transcript !== emittedAtCommit) {
                        // Docs warn deltas can be truncated/delayed and later text can
                        // correct earlier text. Emit an item_id-keyed UPGRADE of the
                        // commit-time final — exactly once (the map entry was deleted
                        // above), and never through the coalescer (which would bleed
                        // the text into the NEXT turn). Identical text never reaches
                        // here (compared above; FINAL_DEDUPE_MS also suppresses
                        // identical re-emits) — only genuinely differing text upgrades.
                        console.log(`[OpenAIStreaming][WS] Upgrading commit-time final for ${itemId} (authoritative transcript differs)`);
                        this._emitTranscript(transcript, true, itemId);
                    }
                    break;
                }
                const preview = this.turnCoalescer.onCompleted(msg.transcript ?? '');
                if (preview) {
                    this._emitTranscript(preview, false);
                }
                break;
            }
```

(3j) Extend `_emitTranscript` (`:665-684`) with the optional upgrade key — signature `private _emitTranscript(text: string, isFinal: boolean, upgradeOfItemId?: string): void` — and spread the field into the emitted event:

```ts
        this.emit('transcript', {
            text:       trimmed,
            isFinal,
            confidence: 1.0,
            ...(upgradeOfItemId ? { upgradeOfItemId } : {}),
        });
```
(The dedupe block above the emit stays unchanged. Existing consumers in `main.ts` ignore the extra field — an upgrade renders as a corrected follow-up final today; the key lets consumers/tests coalesce it onto the same turn.)

(3k) Gate the server-VAD event handlers per model config. In the `input_audio_buffer.speech_started` case (`:625`) and the `input_audio_buffer.speech_stopped` case (`:633`), add as the FIRST line of each case body:

```ts
                if (!this.activeModelCfg.turnDetection) break; // model-conditional gate — see comment below
```
and update the shared comment above the two cases to:

```ts
            // VAD events emitted by the server. Documented as server_vad-mode-only,
            // but the guarantee is MODEL-conditional (gpt-realtime-whisper rejects VAD
            // outright; other models may default VAD on) — gate on the active model
            // config, not on "we omitted turn_detection".
```

(3l) In the `case 'error':` body (`:646-656`), directly after the `const errMsg = ...` line, add the commit-NACK guard:

```ts
                // A commit the server REJECTS (e.g. input_audio_buffer_commit_empty)
                // emits NO committed ack — treat it as a NACK and pop the pending
                // FIFO entry, or every later commit→item pairing shifts by one.
                // Recoverable: log-only, no user-facing error emit (an onError here
                // would also hard-fail the fixture-smoke verifier).
                if (this._isManualCommitModel() && msg.error?.code === 'input_audio_buffer_commit_empty') {
                    console.warn(`[OpenAIStreaming][WS] Commit rejected by server (NACK): ${errMsg}`);
                    this.pendingCommitFinals.shift();
                    break;
                }
```

(3m) Reset the new state alongside existing resets:
- In `start()` (`:210-238`), next to `this.turnCoalescer.reset();` (`:226`), add:
  ```ts
        this.msAppendedSinceCommit = 0;
        this.speechOpenSinceCommit = false;
        this.activeDeltaItemId = null;
        this.pendingCommitFinals = [];
        this.committedItemFinals.clear();
  ```
- In `_closeWs()`'s common tail (next to the Task 3 `msAppendedSinceCommit = 0`), add:
  ```ts
        this.speechOpenSinceCommit = false;
        this.activeDeltaItemId = null;
        this.pendingCommitFinals = [];
        this.committedItemFinals.clear(); // events for the dead socket can no longer arrive
  ```

- [ ] **Step 4: Typecheck, build, run tests**

```bash
npm run typecheck:electron && npm run build:electron
node --test electron/audio/__tests__/OpenAIManualCommitEngine.test.mjs
node --test electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs
node --test electron/audio/__tests__/openaiTranscriptTurnCoalescer.test.mjs
node --test electron/services/__tests__/TestDiscovery.test.mjs
```
Expected: all PASS.

- [ ] **Step 5: Run the SUITE REGRESSION PROTOCOL**

Expected: `comm` output empty.

- [ ] **Step 6: Commit**

```bash
git add electron/audio/OpenAIStreamingSTT.ts electron/audio/__tests__/OpenAIManualCommitEngine.test.mjs
git commit -m "feat(stt): client-driven commit turn handling for no-VAD transcription models

notifySpeechEnded (native Rust VAD, already wired on both channels) becomes the
primary commit trigger; 30s force-commit bounds item size. Commits synthesize
the coalescer turn-close so finals emit immediately; deltas are keyed by their
server-pre-assigned item_id (bound to the commit at the committed ack), late
deltas for committed items are dropped, commit-scoped errors NACK the pending
FIFO, and the authoritative .completed is reconciled per item_id
(out-of-order-safe): identical text deduped, differing text emitted as an
item_id-keyed upgrade, fallback final when deltas raced the commit. Server-VAD
event handlers are gated per model config; server-VAD rungs unchanged.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```
(Include `TestDiscovery.test.mjs` if it needed a count update.)

---

### Task 5: Advance the model ladder immediately on session-config rejection

**Files:**
- Modify: `electron/audio/OpenAIStreamingSTT.ts` (field, `session.updated` case `:619-622`, `error` case `:646-656`, new `_advanceModelLadder`, `_connectWs` reset `:384` area, `_closeWs` tail)
- Test: `electron/audio/__tests__/OpenAILadderConfigRejection.test.mjs` (create)

**Interfaces:**
- Consumes: Task 2 `WS_MODELS` (config objects with `.id`), existing `_closeWs(false)`, `_scheduleWsReconnect()`, `_switchToRest()`, `_scrubBearerTokens`.
- Produces:
  - field `private sessionConfigApplied = false;` (true on `session.updated`/`transcription_session.updated`; false in `_connectWs` and `_closeWs`)
  - `private _advanceModelLadder(reason: string): void`

- [ ] **Step 1: Write the failing tests**

Create `electron/audio/__tests__/OpenAILadderConfigRejection.test.mjs`:

```javascript
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const compiledPath = path.resolve(__dirname, '../../../dist-electron/electron/audio/OpenAIStreamingSTT.js');
if (!fs.existsSync(compiledPath)) {
    throw new Error(
        `Compiled file not found: ${compiledPath}\n` +
        `Run 'npm run build:electron' before this test suite.`
    );
}
const { OpenAIStreamingSTT } = await import(pathToFileURL(compiledPath).href);

const WS_OPEN = 1;
function makeStubWs() {
    const sent = [];
    return {
        readyState: WS_OPEN, sent,
        send(payload) { try { sent.push(JSON.parse(payload)); } catch { sent.push({ raw: payload }); } },
        on() {}, removeAllListeners() {}, close() { this.readyState = 3; },
    };
}
const _live = [];
function trackStt(stt) { _live.push(stt); return stt; }
after(() => {
    for (const stt of _live) {
        try { if (stt.keepAliveTimer) clearInterval(stt.keepAliveTimer); stt.keepAliveTimer = null; } catch { /* noop */ }
        try { if (stt.reconnectTimer) clearTimeout(stt.reconnectTimer); stt.reconnectTimer = null; } catch { /* noop */ }
        try { if (stt.sessionRestartTimer) clearTimeout(stt.sessionRestartTimer); stt.sessionRestartTimer = null; } catch { /* noop */ }
        try { stt.shouldReconnect = false; stt.isActive = false; stt._closeWs?.(false); } catch { /* noop */ }
    }
});

function makeConnectingSTT() {
    const ws = makeStubWs();
    const stt = trackStt(new OpenAIStreamingSTT('sk-test-key'));
    stt.isActive = true;
    stt.shouldReconnect = true;
    stt.mode = 'ws';
    stt.isSessionReady = true;      // session.created arrived...
    stt.sessionConfigApplied = false; // ...but session.updated has NOT
    stt.ws = ws;
    stt.wsModelIndex = 0;
    return { stt, ws };
}

// Exact GA rejection shape (community repro 2026-05, forum 1380937; matches our
// live-verified message): the error arrives with NO session.updated ack.
const REJECTION = { type: 'error', error: {
    type: 'invalid_request_error',
    code: 'invalid_value',
    message: 'Turn detection is not supported for this transcription model.',
    param: 'session.audio.input.turn_detection',
} };

describe('ladder advance on session-config rejection', () => {
    test('config rejection before session.updated advances the ladder immediately, without an error emit', () => {
        const { stt } = makeConnectingSTT();
        let reconnects = 0;
        stt._scheduleWsReconnect = () => { reconnects++; };
        const errors = [];
        stt.on('error', e => errors.push(e));

        stt._handleWsMessage(REJECTION);

        assert.strictEqual(stt.wsModelIndex, 1,
            'BUG: burning MAX_WS_FAILURES_PER_MODEL retries against a config that can never work adds ~7s dead air per rung');
        assert.strictEqual(stt.wsFailures, 0);
        assert.strictEqual(reconnects, 1);
        assert.strictEqual(errors.length, 0,
            'a rejection with rungs left is handled silently — no user-facing banner');
        assert.strictEqual(stt.ws, null, 'the rejected socket must be closed');
    });

    test('the same error AFTER session.updated is a normal runtime error (no ladder advance)', () => {
        const { stt } = makeConnectingSTT();
        stt._handleWsMessage({ type: 'session.updated' });
        assert.strictEqual(stt.sessionConfigApplied, true);
        let reconnects = 0;
        stt._scheduleWsReconnect = () => { reconnects++; };
        const errors = [];
        stt.on('error', e => errors.push(e));

        stt._handleWsMessage(REJECTION);

        assert.strictEqual(stt.wsModelIndex, 0);
        assert.strictEqual(reconnects, 0);
        assert.strictEqual(errors.length, 1, 'post-config errors keep the existing emit path');
    });

    test('a transient pre-config error (rate_limit_exceeded) does not advance the ladder', () => {
        const { stt } = makeConnectingSTT();
        let reconnects = 0;
        stt._scheduleWsReconnect = () => { reconnects++; };
        const errors = [];
        stt.on('error', e => errors.push(e));

        stt._handleWsMessage({ type: 'error', error: { code: 'rate_limit_exceeded', message: 'Rate limit exceeded, retry later' } });

        assert.strictEqual(stt.wsModelIndex, 0, 'transient errors keep the existing retry/backoff path');
        assert.strictEqual(reconnects, 0);
        assert.strictEqual(errors.length, 1);
    });

    test('session_expired (ALSO type invalid_request_error) never advances the ladder', () => {
        const { stt } = makeConnectingSTT();
        let reconnects = 0;
        stt._scheduleWsReconnect = () => { reconnects++; };
        stt.on('error', () => { /* swallow — the emit path is not under test here */ });
        // Task 6 wires code:'session_expired' → _performSessionRestart(); stub it
        // so this test never opens a real socket once that wiring lands.
        stt._performSessionRestart = () => {};

        stt._handleWsMessage({ type: 'error', error: {
            type: 'invalid_request_error', code: 'session_expired',
            message: 'Your session hit the maximum duration of 60 minutes.', param: null,
        } });

        assert.strictEqual(stt.wsModelIndex, 0,
            'BUG: classifying on error.type alone would burn a ladder rung at the 60-min mark — session_expired shares type invalid_request_error with config rejections');
        assert.strictEqual(reconnects, 0);
    });

    test('rejection on the last rung falls back to REST and surfaces an error', () => {
        const { stt } = makeConnectingSTT();
        stt.wsModelIndex = 1; // highest valid ladder index — Task 7 grows WS_MODELS to 3 entries and updates this to 2
        let switched = false;
        stt._switchToRest = () => { switched = true; };
        const errors = [];
        stt.on('error', e => errors.push(e));

        stt._handleWsMessage(REJECTION);

        assert.ok(switched, 'exhausted ladder must fall back to whisper-1 REST');
        assert.strictEqual(errors.length, 1, 'exhaustion must surface upstream (banner/consecutive-error counter)');
    });
});
```
- [ ] **Step 2: Run to verify failure**

```bash
npm run build:electron && node --test electron/audio/__tests__/OpenAILadderConfigRejection.test.mjs
```
Expected: FAIL (`sessionConfigApplied` undefined semantics, no ladder advance, error emitted on rejection).

- [ ] **Step 3: Implement**

In `electron/audio/OpenAIStreamingSTT.ts`:

(3a) Field next to `isSessionReady` (`:104`):

```ts
    /** True once the server ACKed our session.update (session.updated). Errors that
     *  arrive BEFORE this and match config-rejection wording advance the ladder. */
    private sessionConfigApplied = false;
```

(3b) In `_connectWs()` next to `this.isSessionReady = false;` (`:384`), add `this.sessionConfigApplied = false;`. In `_closeWs()`'s common tail (next to `this.isSessionReady = false;` `:772`), add `this.sessionConfigApplied = false;`.

(3c) In the `session.updated` case (`:619-622`):

```ts
            case 'session.updated':
            case 'transcription_session.updated':
                this.sessionConfigApplied = true;
                console.log('[OpenAIStreaming] Session config applied by server');
                break;
```

(3d) In the `error` case (`:646-656`), after the Task 4 commit-NACK block (which follows the `const errMsg = ...` line) and before the `console.error`, add:

```ts
                // A session.update rejection (config this model will NEVER accept)
                // must advance the ladder immediately instead of burning
                // MAX_WS_FAILURES_PER_MODEL generic retries against a config that
                // can never work. Only classify while our session.update is
                // unacknowledged; transport closes keep the existing retry/backoff.
                // Classify on code+param (plus the known-fatal message), NEVER on
                // error.type alone: session_expired ALSO arrives as
                // type:'invalid_request_error' (GA repro 2026-07-27: the rejection is
                // type:'invalid_request_error', code:'invalid_value',
                // param:'session.audio.input.turn_detection', message "Turn detection
                // is not supported for this transcription model", and NO
                // session.updated ack), and transient codes (server_error,
                // rate_limit_exceeded) must keep the existing retry path.
                const errObj = (msg.error ?? {}) as { type?: string; code?: string; param?: string };
                const FATAL_CONFIG_CODES = ['invalid_value', 'unknown_parameter', 'invalid_model', 'missing_required_parameter'];
                const isConfigRejection = this.mode === 'ws' && !this.sessionConfigApplied &&
                    errObj.code !== 'session_expired' && errObj.code !== 'rate_limit_exceeded' &&
                    (
                        (FATAL_CONFIG_CODES.includes(errObj.code ?? '') &&
                            typeof errObj.param === 'string' && errObj.param.startsWith('session.')) ||
                        /not supported for this transcription model/i.test(errMsg)
                    );
                if (isConfigRejection) {
                    console.warn(`[OpenAIStreaming] Session config rejected — advancing model ladder: ${errMsg}`);
                    this._advanceModelLadder(`config rejected: ${errMsg}`);
                    break;
                }
```

(3e) Add the method (place after `_handleWsClose`):

```ts
    /**
     * Skip the remaining retries for the current model and move to the next
     * ladder rung (or REST when exhausted). Used when the server rejects our
     * session config — retrying an impossible config wastes ~7s per rung.
     */
    private _advanceModelLadder(reason: string): void {
        // removeAllListeners() inside _closeWs ⇒ no 'close' event ⇒ no
        // double-count in _handleWsClose.
        this._closeWs(false);
        this.wsModelIndex++;
        this.wsFailures = 0;
        this.reconnectAttempts = 0;
        if (this.wsModelIndex >= WS_MODELS.length) {
            const msg = `All WebSocket transcription models failed — falling back to whisper-1 REST (${reason})`;
            console.warn(`[OpenAIStreaming] ${msg}`);
            this.emit('error', new Error(msg));
            this._switchToRest();
        } else {
            console.warn(`[OpenAIStreaming] Advancing to next WebSocket model: ${WS_MODELS[this.wsModelIndex].id} (${reason})`);
            this._scheduleWsReconnect();
        }
    }
```

- [ ] **Step 4: Typecheck, build, run tests**

```bash
npm run typecheck:electron && npm run build:electron
node --test electron/audio/__tests__/OpenAILadderConfigRejection.test.mjs
node --test electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs
node --test electron/services/__tests__/TestDiscovery.test.mjs
```
Expected: PASS.

- [ ] **Step 5: Run the SUITE REGRESSION PROTOCOL**

Expected: `comm` output empty.

- [ ] **Step 6: Commit**

```bash
git add electron/audio/OpenAIStreamingSTT.ts electron/audio/__tests__/OpenAILadderConfigRejection.test.mjs
git commit -m "feat(stt): advance the WS model ladder immediately on session-config rejection

A server error whose code+param identify a fatal session-config rejection
(never error.type alone — session_expired shares invalid_request_error) that
arrives before the session.updated ack closes the socket and moves straight to
the next rung (or REST when exhausted) instead of burning 3 generic retries.
Transient codes and transport closes keep the existing retry/backoff.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 6: Proactive ~50-minute session restart for no-VAD sessions

**Files:**
- Modify: `electron/audio/OpenAIStreamingSTT.ts` (constant, fields, `session.created` case `:553-565`, `error` case (in-band `session_expired` trigger), `_handleWsClose` `:504-511`, `_clearTimers` `:846-853`, new methods)
- Modify: `electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs` (extend the `after()` teardown with `sessionRestartTimer`)
- Test: `electron/audio/__tests__/OpenAISessionRestart.test.mjs` (create)

**Interfaces:**
- Consumes: Task 3 `_flushPcmAccumulator()`/`_commitIfEligible()`, Task 4 `_isManualCommitModel()`, existing `_closeWs(false)`, `_connectWs()`, ring-buffer behavior of `write()` (audio buffered while `isSessionReady === false` — no audio lost across the gap).
- Produces:
  - `const SESSION_RESTART_MS = 50 * 60_000;`
  - fields `private sessionRestartTimer: NodeJS.Timeout | null = null;`, `private sessionRestartInFlight = false;`
  - `private _armSessionRestart(): void`, `private _clearSessionRestart(): void`, `private _performSessionRestart(): void` (idempotent while a restart is in flight)
  - in-band `error {code:'session_expired'}` → immediate `_performSessionRestart()` (expiry may present as repeated in-band errors with the socket left OPEN — community-observed; close-only reconnect logic would silently stall). The proactive ~50min timer stays the primary defense.

- [ ] **Step 1: Write the failing tests**

Create `electron/audio/__tests__/OpenAISessionRestart.test.mjs`:

```javascript
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const compiledPath = path.resolve(__dirname, '../../../dist-electron/electron/audio/OpenAIStreamingSTT.js');
if (!fs.existsSync(compiledPath)) {
    throw new Error(
        `Compiled file not found: ${compiledPath}\n` +
        `Run 'npm run build:electron' before this test suite.`
    );
}
const { OpenAIStreamingSTT } = await import(pathToFileURL(compiledPath).href);

const WS_OPEN = 1;
function makeStubWs() {
    const sent = [];
    return {
        readyState: WS_OPEN, sent,
        send(payload) { try { sent.push(JSON.parse(payload)); } catch { sent.push({ raw: payload }); } },
        on() {}, removeAllListeners() {}, close() { this.readyState = 3; },
    };
}
const _live = [];
function trackStt(stt) { _live.push(stt); return stt; }
after(() => {
    for (const stt of _live) {
        try { if (stt.keepAliveTimer) clearInterval(stt.keepAliveTimer); stt.keepAliveTimer = null; } catch { /* noop */ }
        try { if (stt.reconnectTimer) clearTimeout(stt.reconnectTimer); stt.reconnectTimer = null; } catch { /* noop */ }
        try { if (stt.sessionRestartTimer) clearTimeout(stt.sessionRestartTimer); stt.sessionRestartTimer = null; } catch { /* noop */ }
        try { stt.shouldReconnect = false; stt.isActive = false; stt._closeWs?.(false); } catch { /* noop */ }
    }
});

function makeManualModeSTT(ws) {
    const stt = trackStt(new OpenAIStreamingSTT('sk-test-key'));
    stt.isActive = true;
    stt.shouldReconnect = true;
    stt.mode = 'ws';
    stt.isSessionReady = true;
    stt.ws = ws;
    stt.activeModelCfg = { id: 'gpt-realtime-whisper', turnDetection: false, delay: 'low' };
    return stt;
}

describe('proactive session restart (~50min, no-VAD sessions)', () => {
    test('session.created arms the restart timer for no-VAD models', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        stt.isSessionReady = false;
        stt._handleWsMessage({ type: 'session.created' });
        assert.notStrictEqual(stt.sessionRestartTimer, null,
            'the 60-min realtime session cap (unconfirmed for transcription — treated as real) needs a proactive restart');
        clearTimeout(stt.sessionRestartTimer); stt.sessionRestartTimer = null;
        clearInterval(stt.keepAliveTimer); stt.keepAliveTimer = null;
    });

    test('session.created does NOT arm the restart timer for server-VAD models', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        stt.activeModelCfg = { id: 'gpt-4o-transcribe', turnDetection: true };
        stt.isSessionReady = false;
        stt._handleWsMessage({ type: 'session.created' });
        assert.strictEqual(stt.sessionRestartTimer, null);
        clearInterval(stt.keepAliveTimer); stt.keepAliveTimer = null;
    });

    test('_closeWs clears the restart timer', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        stt.sessionRestartTimer = setTimeout(() => { throw new Error('restart fired after close!'); }, 100_000);
        stt._closeWs(false);
        assert.strictEqual(stt.sessionRestartTimer, null);
    });

    test('_performSessionRestart commits pending audio then reconnects via the existing paths', async () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        stt.msAppendedSinceCommit = 5000;
        let reconnected = false;
        stt._connectWs = () => { reconnected = true; };

        stt._performSessionRestart();

        assert.ok(ws.sent.map(m => m.type).includes('input_audio_buffer.commit'),
            'pending audio (>=100ms) must be committed before the restart');
        assert.strictEqual(reconnected, false, 'brief drain before reconnecting');
        await sleep(1300);
        assert.ok(reconnected, 'must reconnect after the drain');
        assert.strictEqual(stt.ws, null, 'old socket must be closed');
    });

    test('_performSessionRestart with <100ms pending drops the commit but still reconnects', async () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        stt.msAppendedSinceCommit = 40;
        let reconnected = false;
        stt._connectWs = () => { reconnected = true; };

        stt._performSessionRestart();

        assert.ok(!ws.sent.map(m => m.type).includes('input_audio_buffer.commit'));
        await sleep(1300);
        assert.ok(reconnected);
    });

    test('in-band session_expired error triggers an immediate restart (socket may stay OPEN)', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        let restarts = 0;
        stt._performSessionRestart = () => { restarts++; };
        const errors = [];
        stt.on('error', e => errors.push(e));

        stt._handleWsMessage({ type: 'error', error: {
            type: 'invalid_request_error', code: 'session_expired',
            message: 'Your session hit the maximum duration of 60 minutes.', param: null,
        } });

        assert.strictEqual(restarts, 1,
            'BUG: expiry can present as repeated in-band errors with the WS left open (community-observed) — close-only reconnect logic would silently stall');
        assert.strictEqual(errors.length, 0,
            'expiry is handled by restarting, not surfaced as a user-facing error every minute');
    });

    test('repeated restart triggers do not stack (in-flight guard)', async () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        let reconnects = 0;
        stt._connectWs = () => { reconnects++; };

        stt._performSessionRestart();
        stt._performSessionRestart(); // e.g. the server repeats session_expired once a minute

        await sleep(1300);
        assert.strictEqual(reconnects, 1, 'restart must be idempotent while one is in flight');
    });
});
```

- [ ] **Step 2: Run to verify failure**

```bash
npm run build:electron && node --test electron/audio/__tests__/OpenAISessionRestart.test.mjs
```
Expected: FAIL (`sessionRestartTimer` never set, `_performSessionRestart` not a function, `session_expired` errors not handled).

- [ ] **Step 3: Implement**

In `electron/audio/OpenAIStreamingSTT.ts`:

(3a) Constant after `FORCE_COMMIT_MS`:

```ts
/** Proactive reconnect margin under the 60-minute realtime session cap. The cap is
 *  documented for conversation sessions and UNCONFIRMED for transcription sessions —
 *  treated as real; restarting at 50min costs one cheap reconnect per hour. */
const SESSION_RESTART_MS = 50 * 60_000;
```

(3b) Fields next to `keepAliveTimer` (`:101`):

```ts
    private sessionRestartTimer: NodeJS.Timeout | null = null;
    /** True while a restart's close→reconnect drain is pending — repeated
     *  triggers (e.g. the server repeating session_expired once a minute)
     *  must not stack restarts. */
    private sessionRestartInFlight = false;
```

(3c) Methods (place next to `_startKeepAlive`/`_clearKeepAlive`):

```ts
    /** Arm the proactive restart for no-VAD sessions (no-op for server-VAD models). */
    private _armSessionRestart(): void {
        this._clearSessionRestart();
        if (!this._isManualCommitModel()) return;
        this.sessionRestartTimer = setTimeout(() => {
            this.sessionRestartTimer = null;
            this._performSessionRestart();
        }, SESSION_RESTART_MS);
    }

    private _clearSessionRestart(): void {
        if (this.sessionRestartTimer) {
            clearTimeout(this.sessionRestartTimer);
            this.sessionRestartTimer = null;
        }
    }

    /**
     * Proactive restart: commit what we have (guarded), give the in-flight
     * commit a brief drain, then reconnect via the existing paths. write()
     * ring-buffers audio while isSessionReady=false, so no audio is lost
     * across the gap.
     */
    private _performSessionRestart(): void {
        if (!this.isActive || this.mode !== 'ws') return;
        if (this.sessionRestartInFlight) return; // repeated triggers (e.g. session_expired once a minute) must not stack restarts
        this.sessionRestartInFlight = true;
        console.log('[OpenAIStreaming] Proactive session restart (~50min) — committing and reconnecting');
        this._flushPcmAccumulator();
        this._commitIfEligible('session-restart');
        setTimeout(() => {
            this.sessionRestartInFlight = false;
            if (!this.isActive || this.mode !== 'ws') return;
            this._closeWs(false);
            this._connectWs();
        }, 1000);
    }
```

(3d) In the `session.created` case (`:553-565`), after `this._flushRingBuffer();`, add:

```ts
                this._armSessionRestart();
```

(3e) Add `this._clearSessionRestart();` in BOTH: `_handleWsClose` (next to `this._clearKeepAlive();` at `:510`) and `_clearTimers()` (`:846-853`, alongside the other clears — read the method body first and match its style). `_closeWs` calls `_clearTimers()` at its top, so it is covered.

(3f) In the `case 'error':` body, after the Task 5 config-rejection block and before the generic `console.error`/`emit('error')`, add the in-band expiry trigger:

```ts
                // Session expiry may present as repeated in-band errors with the
                // socket left OPEN (community-observed 2024-10: code:'session_expired'
                // once a minute, no WS close) — close-only reconnect logic would
                // silently stall. Restart immediately (idempotent via the in-flight
                // guard); the proactive ~50min timer stays the primary defense. Not
                // surfaced as a user-facing error — the restart IS the handling.
                if (msg.error?.code === 'session_expired') {
                    console.warn('[OpenAIStreaming] Session expired in-band — restarting session now');
                    this._clearSessionRestart();
                    this._performSessionRestart();
                    break;
                }
```

(3g) In `electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs`, extend the `after()` teardown (at ~`:96-104`) with one more line alongside the keepAlive/reconnect clears:

```javascript
        try { if (stt.sessionRestartTimer) { clearTimeout(stt.sessionRestartTimer); stt.sessionRestartTimer = null; } } catch { /* noop */ }
```

- [ ] **Step 4: Typecheck, build, run tests**

```bash
npm run typecheck:electron && npm run build:electron
node --test electron/audio/__tests__/OpenAISessionRestart.test.mjs
node --test electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs
node --test electron/services/__tests__/TestDiscovery.test.mjs
```
Expected: PASS.

- [ ] **Step 5: Run the SUITE REGRESSION PROTOCOL**

Expected: `comm` output empty AND the sweep terminates (a leaked 50-min timer would hang it — that is itself a regression signal).

- [ ] **Step 6: Commit**

```bash
git add electron/audio/OpenAIStreamingSTT.ts electron/audio/__tests__/OpenAISessionRestart.test.mjs electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs
git commit -m "feat(stt): proactive ~50min session restart for no-VAD transcription sessions

Commit pending audio (guarded), drain briefly, then reconnect through the
existing _closeWs/_connectWs machinery; the ring buffer carries audio across
the gap. Guards against the documented 60-min realtime session cap. In-band
error {code:'session_expired'} triggers the same restart immediately (expiry
can present with the socket left open — close-only logic would stall).

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 7: Make gpt-realtime-whisper the primary model (ladder flip)

**Files:**
- Modify: `electron/audio/OpenAIStreamingSTT.ts` (`WS_MODELS` table, constructor log `:160`)
- Modify: `electron/main.ts:2702` (comment only)
- Modify: `electron/audio/__tests__/OpenAISessionUpdatePayload.test.mjs` (add ladder-order guard)
- Modify: `electron/audio/__tests__/OpenAILadderConfigRejection.test.mjs` (last-rung index 1 → 2)
- Modify: `electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs` (three exhaustion-priming tests: last-rung index 1 → 2)

**Interfaces:**
- Consumes: everything from Tasks 2-6 (the no-VAD machinery must be complete BEFORE this flip — this is the activation task).
- Produces: `WS_MODELS[0] === { id: 'gpt-realtime-whisper', turnDetection: false, delay: 'low' }`; ladder length 3.

- [ ] **Step 1: Add the failing ladder-order test**

Append to `electron/audio/__tests__/OpenAISessionUpdatePayload.test.mjs` (inside the existing `describe` or top-level, matching the file's style):

```javascript
test('ladder order: gpt-realtime-whisper first (no-VAD + delay low), gpt-4o rungs keep server VAD', () => {
    const source = fs.readFileSync(
        path.resolve(__dirname, '../../audio/OpenAIStreamingSTT.ts'), 'utf8');
    const grw = source.indexOf("id: 'gpt-realtime-whisper'");
    const g4o = source.indexOf("id: 'gpt-4o-transcribe'");
    const g4om = source.indexOf("id: 'gpt-4o-mini-transcribe'");
    assert.ok(grw !== -1, 'gpt-realtime-whisper must be in the ladder');
    assert.ok(g4o !== -1 && g4om !== -1, 'gpt-4o fallback rungs must remain');
    assert.ok(grw < g4o && g4o < g4om,
        'BUG: ladder priority must be gpt-realtime-whisper → gpt-4o-transcribe → gpt-4o-mini-transcribe');
    assert.match(source, /id: 'gpt-realtime-whisper', turnDetection: false, delay: 'low'/);
    assert.match(source, /id: 'gpt-4o-transcribe', turnDetection: true/);
});
```

- [ ] **Step 2: Run to verify it fails**

```bash
node --test electron/audio/__tests__/OpenAISessionUpdatePayload.test.mjs
```
Expected: FAIL — `gpt-realtime-whisper must be in the ladder` (no rebuild needed; this test reads TS source).

- [ ] **Step 3: Flip the ladder and update strings**

(3a) In `electron/audio/OpenAIStreamingSTT.ts`, the `WS_MODELS` table becomes:

```ts
/** WebSocket model priority order */
const WS_MODELS: readonly WsModelConfig[] = [
    // OpenAI's recommended streaming transcription model (GA). Rejects
    // turn_detection — the client commit engine drives finalization.
    { id: 'gpt-realtime-whisper', turnDetection: false, delay: 'low' },
    { id: 'gpt-4o-transcribe', turnDetection: true },
    { id: 'gpt-4o-mini-transcribe', turnDetection: true },
];
```

(3b) Constructor log (`:160`):

```ts
            console.log('[OpenAIStreaming] Initialized — WebSocket priority (gpt-realtime-whisper → gpt-4o-transcribe → gpt-4o-mini-transcribe → whisper-1 REST)');
```

(3c) `electron/main.ts:2702` — update the branch comment only:

```ts
      // OpenAI: WebSocket Realtime (gpt-realtime-whisper → gpt-4o-transcribe → gpt-4o-mini-transcribe) with whisper-1 REST fallback.
```

(3d) In `electron/audio/__tests__/OpenAILadderConfigRejection.test.mjs`, the last-rung test: `stt.wsModelIndex = 1;` → `stt.wsModelIndex = 2;` (ladder is now 3 entries).

(3e) In `electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs`, three existing tests prime exhaustion with `stt.wsModelIndex = 1; stt.wsFailures = 2;` — i.e. "last rung, one failure short" — which is only correct while `WS_MODELS.length === 2`. With the 3-entry ladder, index 1 is no longer the last rung: `_handleWsClose` would take the advance-to-next-model branch, arm a REAL 1s `reconnectTimer` whose callback calls the real `_connectWs()` (live WSS to api.openai.com from a unit test), and the `mode === 'rest'` / ring-buffer-transfer assertions would fail. In ALL THREE tests, change `stt.wsModelIndex = 1;` → `stt.wsModelIndex = 2;` and update the adjacent prose comments ("WS_MODELS has 2 entries; index 1 is the last" → "WS_MODELS has 3 entries; index 2 is the last"):

- `emits error when all WS models exhaust before REST fallback` (`:363-386`, priming at `:375-376`)
- `stop() clears restSafetyTimer when STT is in REST mode` (`:488-507`, priming at `:495-496`)
- `WS exhaustion transfers ring-buffer bytes to REST accumulator` (`:617-649`, priming at `:631-632`)

(These are the only `wsModelIndex` assignments in the file — verify with `grep -n 'wsModelIndex' electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs`, expected exactly 3 hits. Note the earlier tasks' edits may have shifted these line numbers; locate by test name.)

- [ ] **Step 4: Typecheck, build, run the full STT-related test set**

```bash
npm run typecheck:electron && npm run build:electron
node --test electron/audio/__tests__/OpenAISessionUpdatePayload.test.mjs \
  electron/audio/__tests__/OpenAIManualCommitEngine.test.mjs \
  electron/audio/__tests__/OpenAILadderConfigRejection.test.mjs \
  electron/audio/__tests__/OpenAISessionRestart.test.mjs \
  electron/audio/__tests__/OneCLISttWs.test.mjs \
  electron/audio/__tests__/openaiTranscriptTurnCoalescer.test.mjs \
  electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs
```
Expected: PASS. Watch specifically that the process EXITS — the GA-protocol positive-control test (`transcription_session.created DOES set isSessionReady`) now runs with the default `activeModelCfg` = grw (manual mode) and therefore arms `sessionRestartTimer`; the Task 6 teardown must reap it. If the run hangs, the leak is in a test that triggers `session.created` without the teardown clearing `sessionRestartTimer` — fix the test's cleanup, not the source.

- [ ] **Step 5: Run the SUITE REGRESSION PROTOCOL**

Expected: `comm` output empty; sweep terminates.

- [ ] **Step 6: Commit**

```bash
git add electron/audio/OpenAIStreamingSTT.ts electron/main.ts electron/audio/__tests__/OpenAISessionUpdatePayload.test.mjs electron/audio/__tests__/OpenAILadderConfigRejection.test.mjs electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs
git commit -m "feat(stt): make gpt-realtime-whisper the primary streaming STT model

Ladder: gpt-realtime-whisper (client commit engine, delay=low) →
gpt-4o-transcribe → gpt-4o-mini-transcribe → whisper-1 REST. Gateway
transport, retries, and REST fallback machinery unchanged.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 8: Kata status, Windows manual QA checklist, final regression

**Files:**
- Modify: `docs/katas/2026-07-26-stt-gpt-realtime-whisper.md` (lines 3-4 area)
- Create: `docs/plans/verification/2026-07-27-stt-gpt-realtime-whisper-manual-checklist.md`

**Interfaces:**
- Consumes: the shipped behavior from Tasks 1-7 (log strings referenced below must match the implemented ones: `Connecting WebSocket (model=gpt-realtime-whisper`, `Committed input buffer (speech_ended`, `Advancing to next WebSocket model:`, `Proactive session restart (~50min)`, `commitFinalLen=` (per-commit delta-completeness instrumentation), `[STT] OpenAI streaming STT routed via OneCLI gateway`).
- Produces: docs only.

- [ ] **Step 1: Update the kata**

NOTE: no kata in the repo has a Status field (verified 2026-07-27 across all 10 files — the only convention is `**Filed**:`/`**Severity**:` bold-label lines). Adding `**Status**:` extends that idiom; this is a deliberate, minimal new convention adopted by this plan.

In `docs/katas/2026-07-26-stt-gpt-realtime-whisper.md`, insert directly after line 4 (`**Severity**: ...`):

```markdown
**Status**: RESOLVED 2026-07-27 — implemented per docs/plans/2026-07-27-stt-gpt-realtime-whisper.md (gpt-realtime-whisper primary with client commit engine; gpt-4o ladder + whisper-1 REST retained as fallback)
```

- [ ] **Step 2: Create the Windows manual QA checklist**

Create `docs/plans/verification/2026-07-27-stt-gpt-realtime-whisper-manual-checklist.md` (format matches the directory's convention: H1 → preamble paragraph → flat one-line `- [ ]` items → `> Known limit` blockquotes):

```markdown
# STT gpt-realtime-whisper — Manual Checklist (Windows build)

Build per AGENTS.md (commit in WSL → fetch/reset `%TEMP%\iago-build` → `npm run dist` → install; re-check the better-sqlite3/keytar `build/Release` stale-binary pitfall after every `dist` before fixture-smoke). PRECONDITION: a stored OpenAI STT key with quota, or the OneCLI gateway active in WSL. For the DEFAULT run only, explicitly clear any stale key first: `Remove-Item Env:OPENAI_API_KEY -ErrorAction SilentlyContinue`. First run the default `npm run test:fixture-smoke` (deepgram path must be unaffected), then run `npm run test:fixture-smoke -- -Stt openai` to exercise the new gpt-realtime-whisper path end-to-end with real audio. The openai run REQUIRES `OPENAI_API_KEY` set in the shell (`FixtureRun.ts:163` seeds the stored key from it into the fresh fixture userData) — set the real key before that run. Do NOT use `$env:IAGO_FIXTURE_STT='openai'` — `fixture-smoke.ps1` (`:18`/`:55`/`:160`) clobbers the env var with its `-Stt` param (default `local-whisper`); only the `-- -Stt openai` argument reaches the app.

- [ ] EARLY — Fixture smoke (openai): `npm run test:fixture-smoke -- -Stt openai` — run passes; the run JSONL's `run_start` line shows `resolvedSttProvider: 'openai'` (positive proof the openai branch actually ran); the app log shows `Connecting WebSocket (model=gpt-realtime-whisper` and at least one `Committed input buffer (speech_ended` line; transcript rows appear for the fixture speech.
- [ ] Live meeting finals: start a meeting with STT provider `openai`, speak several sentences with natural pauses — a final transcript row appears shortly after each pause with sensible segment boundaries (one row per utterance, not one word per row), and no row stays interim forever.
- [ ] Domain-terms QA: gpt-realtime-whisper does not support prompt/vocabulary steering — during the live meeting, verify domain terms, proper nouns, and numbers transcribe acceptably.
- [ ] System-channel commit cadence: with real remote speech on the SYSTEM channel, a boundary commit lands ~1-2s after the remote speaker stops (`Committed input buffer (speech_ended` on that channel); after long silences boundaries still occur — if system-channel finals only ever arrive via `force-commit-30s`, the loopback backend may stop delivering frames during silence (investigate). Continuous music/screen-share audio riding the 30s force-commit is acceptable.
- [ ] No empty-commit errors: after ending the meeting, the log contains no `input_audio_buffer_commit_empty` / "buffer too small" server errors (including at meeting end).
- [ ] Fallback ladder (if feasible): in a throwaway local build, change the first `WS_MODELS` entry's id to `gpt-realtime-whisper-bogus` and start a meeting — the log shows the ladder advancing (config-rejection fast path `Advancing to next WebSocket model: gpt-4o-transcribe`, or the 3-failure walk) and transcription continues via server VAD; discard the build afterwards.
- [ ] Gateway routing unaffected: with the OneCLI gateway active and no stored OpenAI key, an `openai`-provider meeting still transcribes and the log shows `[STT] OpenAI streaming STT routed via OneCLI gateway`.
- [ ] Long meeting (optional, ~55 min): the log shows `Proactive session restart (~50min)` once and transcription continues afterwards without losing audio.

> Note — verify-run.mjs hard-fails on ANY `stage:'stt'` error line. If the openai smoke fails ONLY on stage:'stt' errors while transcripts look fine, a recoverable WS→REST fallback surfaced an error via onError — investigate the error path rather than assuming the STT path is broken.
> Known limit — delay hint is best-effort: `delay:'low'` is sent but the server did not echo it back in session.updated (live-verified 2026-07-24); latency tuning may be a server-side no-op.
> Known limit — finals are delta-derived, then upgraded: finals emit at commit time from accumulated deltas for low latency; the authoritative `.completed` transcript (~0.4s later) is compared per item_id — identical text is dropped (deduped), DIFFERING text re-emits as an item_id-keyed upgrade final (`upgradeOfItemId` on the transcript event; today's UI renders it as a corrected follow-up row), and it becomes THE final when no deltas arrived before the commit. Collect the per-commit `commitFinalLen=`/`completedLen=` log lines from this run — they are the direct measurement of delta completeness.
> Known limit — cost & quality gate: ~$0.017/min per session (~3x gpt-4o-transcribe; ~$2/hr for two channels) — accepted. Quality regression does NOT trigger the ladder (it advances only on connection/config failure), so this checklist IS the quality gate; reverting to gpt-4o-transcribe-primary is a one-line WS_MODELS reorder.
> Known limit — utterance tails under 100ms at meeting end are dropped rather than committed (the server hard-rejects sub-100ms commits); at most a syllable.
> Known limit (pre-existing) — mid-meeting gateway death leaves the streaming-STT session on the stale transport until the meeting/STT session restarts (see the 2026-07-27 onecli-gateway checklist).
```

- [ ] **Step 3: Final verification pass**

```bash
npm run typecheck:electron
npm run build:electron
```
Then run the SUITE REGRESSION PROTOCOL one last time. Expected: typecheck clean, `comm` output empty, excluded file passes. Also confirm no scratch files: `git status --short` shows only the two doc files.

- [ ] **Step 4: Commit**

```bash
# -f is REQUIRED: .gitignore ignores docs/ wholesale (the tracked plan/kata docs
# were force-added historically). Plain `git add` refuses the new (untracked,
# ignored) checklist and exits 1, silently dropping it from the commit.
git add -f docs/katas/2026-07-26-stt-gpt-realtime-whisper.md docs/plans/verification/2026-07-27-stt-gpt-realtime-whisper-manual-checklist.md
git commit -m "docs(stt): resolve gpt-realtime-whisper kata + Windows manual QA checklist

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

## Spec-coverage map (self-review record)

| Spec requirement | Covering task |
| --- | --- |
| Per-model config table (grw no-VAD + delay 'low'; 4o rungs server_vad; ladder/failure/REST machinery unchanged) | Tasks 2, 7 |
| session.update branches: omit turn_detection for no-VAD, include delay, never send prompt | Task 2 |
| Commit engine: notifySpeechEnded primary trigger, ≥100ms guard, drop-not-lose under threshold | Tasks 3, 4 |
| 30s bounded force-commit at next append | Task 4 |
| Client-side ms accounting from samples sent; keepalive excluded | Task 3 |
| Lifecycle commits (stop/finalize/_closeWs) guarded | Task 3 |
| Coalescer re-keying: synthetic onSpeechStopped after commit, onSpeechStarted on first append; item_id keying from the first (pre-ack) delta, bound at the committed ack, out-of-order-safe; commit-error NACK; differing `.completed` upgrades the commit-time final (+ delta-completeness instrumentation); VAD path coexists | Task 4 |
| Server-VAD event handlers gated per model config (inert on no-VAD models) | Task 4 |
| Ladder-advance-immediately on session.update rejection (classified by error code+param, never type alone; session_expired/transients excluded); transport closes keep retry/backoff | Task 5 |
| Proactive ~50min restart reusing existing reconnect/ring-buffer machinery + in-band session_expired restart trigger (idempotent) | Task 6 |
| Keepalive unchanged, never triggers/counts commits | Task 3 (+ source-shape test) |
| OneCLI gateway compat (WS construction untouched, both modes) | Guarded by untouched `:397-400` + `OneCLISttWs.test.mjs` in Tasks 2/7 |
| No settings UI; ladder internal; the fixture openai path is exercised via `npm run test:fixture-smoke -- -Stt openai` (a shell-set IAGO_FIXTURE_STT is clobbered by the harness) | Global constraint + Task 8 checklist item |
| Landmine resolved first; exclude-and-baseline test protocol | Task 1 + Global Constraints |
| Unit tests: commit-guard accounting / coalescer re-keying / per-model payloads / ladder-advance | Tasks 3, 4, 2, 5 |
| Kata status + Windows manual QA checklist (incl. fallback-sim + openai meeting) | Task 8 |
| Live-network tests opt-in/manual only; end-to-end proof = user's post-merge Windows fixture-smoke with `-Stt openai` | Global Constraints + Task 8 checklist (spec assigns execution to the user post-merge) |
| Conventional commits + Amplifier trailer; no scratch files | Every task |
