# Repair & Land `stt-gateway-boot-race` Implementation Plan

> **For agentic workers:** This plan is executed task-by-task by the
> workflow's execute stage: a fresh implementer per task, with a spec +
> quality review after each task. Steps use checkbox (`- [ ]`) syntax
> for tracking.

**Goal:** Repair the existing `stt-gateway-boot-race` branch (fix its setter-bypass defect, amputate its unsafe async-construction half, add a user-visible error for the keyless no-coverage corner) and land it on `main` after the Windows fixture-smoke gate passes with zero STT errors.

**Architecture:** The branch's safe half is kept: `OneCLIGatewayService.awaitCoverage(timeoutMs)` (bounded, never-starts-a-pass bridge over the boot coverage pass) plus the gated, ring-buffer-covered first-connect deferral in `OpenAIStreamingSTT` (`_connectWsGated`). The unsafe half — `async createSTTProvider` with a construction-time coverage probe — is reverted wholesale (only 2 of 6 awaited call sites re-validated their slot after the await; a reconfigure during the wait could clobber a started provider). The deferral hook is instead armed **synchronously** via a new `OneCLIGatewayService.isCoverageSettled()` probe. The two live setters (`setRecognitionLanguage`, `setApiKey`) are routed through the gate so a mid-deferral setter can no longer open an ungated stale-key socket that the deferral then duplicates. The corner the amputation gives up (keyless boot + no gateway coverage → silently-dead GoogleSTT fallback) gets a user-facing banner driven off the coverage answer resolving (or its bounded wait expiring) — never synchronously at boot — cleared when a key is saved.

**Tech Stack:** Electron main process (TypeScript → `dist-electron` via esbuild `npm run build:electron`), `node:test` + `node:assert/strict` `.mjs` suites (behavioral tests import compiled JS from `dist-electron`; `main.ts` wiring is pinned by source-text regex — house convention), React/TSX renderer, Windows-only PowerShell fixture-smoke harness.

## Global Constraints

- Work exclusively in the worktree **`/home/dan/code/iago/.worktrees/stt-boot-race-repair`** (branch `stt-boot-race-repair`). Every command below assumes `cd /home/dan/code/iago/.worktrees/stt-boot-race-repair` first (Task 10 is the sole exception and says so).
- **NEVER run plain `npm test`** — validated: it never terminates in WSL (`IntelligenceEngineScreenContext.test.mjs` leaves open handles). Run suites with `node --test <globs>` as shown.
- **FORBIDDEN in WSL: `npm run dist`, `npm start`.** The app builds/runs on Windows only (`AGENTS.md`).
- Never pass `--test-force-exit` to a multi-file sweep (false-green risk). It is allowed only for the single-file run of `electron/services/__tests__/IntelligenceEngineScreenContext.test.mjs` alone.
- Behavioral tests import **compiled** JS: run `npm run build:electron` after every `electron/**/*.ts` change and before any `node --test` run.
- SUITE REGRESSION PROTOCOL: only **NEW** failing top-level test names count (compare against the baselines captured in Task 1; `main` carries pre-existing failures, including 9 in `electron/audio/__tests__`). Baselines live in the durable dir `/home/dan/code/iago/.worktrees/.the-usual-logs/stt-boot-race-repair/baselines/` — never `/tmp` (tasks run in separate sessions; ledger A10).
- The deferral bound stays **3000 ms** via the single exported constant `STT_GATEWAY_COVERAGE_WAIT_MS` (`electron/audio/OpenAIStreamingSTT.ts`). `ONECLI_PLACEHOLDER_KEY` stays `'onecli-managed'`.
- **No log line may interpolate key material** (`apiKey`, `Bearer` tokens) — enforced by the behavioral guard in Task 5.
- Do NOT touch `electron/audio/DeepgramStreamingSTT.ts` or `finalizationGuard.*`.
- `AppState.applySttGatewayRouting()`'s body and the semantics of its `onStatusChange` subscription must remain unchanged (Task 6 adds one call *after* it inside the same callback; the method itself is untouched).
- `electron/main.ts` / `ipcHandlers.ts` / `preload.ts` / `IagoInterface.tsx` line numbers cited below are **current `main` (`d8db3e5`) numbers** — after Task 1's rebase they will be within a few lines. Always locate edits by the quoted anchor text, never by line number alone.
- The mandatory pre-merge gate is `npm run test:fixture-smoke -- -Stt openai`, run **on Windows** (from WSL via `powershell.exe` against `%TEMP%\iago-build`). Landing criterion: zero `stage:'stt'` error lines in the run JSONL. Merge to `main` ONLY on a clean pass.
- **Do not push to any remote.** Do not delete the `stt-gateway-boot-race` branch or its worktree `.worktrees/stt-gateway-boot-race` — the user cleans up after verifying. The primary checkout `/home/dan/code/iago` has an uncommitted local edit to `AGENTS.md`; never touch, stage, or commit it.
- Conventional commits; every commit message ends with the repo's Amplifier trailer block:

  ```
  🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

  Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
  ```

---

## Background (what you are repairing — read once)

- **The bug (real, still on `main`):** at boot `prewarmSttProviders()` (main.ts:3862) constructs the STT providers before the OneCLI gateway's coverage pass resolves. `createSTTProvider` (main.ts:2718, synchronous) therefore decides the transport with a stale answer: with a stored (possibly stale) key it connects direct and burns auth attempts (`4x Incorrect API key` in fixture QA); with no key it permanently installs a keyless `GoogleSTT` fallback that `applySttGatewayRouting()` (main.ts:3822) can never rescue (GoogleSTT has no `setGatewayTransport`; the push filters it out).
- **The branch under repair** (`stt-gateway-boot-race`, HEAD `7d97c31`, 7 commits over merge-base `f7dd929`) adds: `awaitCoverage(timeoutMs)` to `OneCLIGatewayService` (commit `1125579` — keep), a gated bounded first-connect deferral + ring buffer in `OpenAIStreamingSTT` (commit `d8df88a` — keep), and an async `createSTTProvider` with a construction-time coverage probe (commit `7d7222f` — **revert**, Task 2).
- **Council findings driving this repair:** (1) `setRecognitionLanguage` (IPC-reachable) and `setApiKey` bypass `_connectWsGated` and can open an ungated stale-key socket mid-deferral, after which the deferral's `proceed()` opens a **second** live socket (`_connectWs` never closes a predecessor — its own comment says so); (2) the async half's epoch/slot guard covers only the 2 prewarm call sites out of 6, so a reconfigure during the wait can silently kill a whole meeting's transcripts; (3) the keyless no-coverage corner needs a user-visible error instead of a silent dead fallback.
- The rebase onto `main` has exactly **one** trivial conflict (adjacent private-field inserts in `electron/main.ts` after `googleSTT_User`), empirically confirmed with `git merge-tree` — and re-confirmed 2026-08-09 by a full sandbox replay (ledger A1/A2: rebase 14e2b94→d8db3e5 stops exactly once, the scripted resolution continues clean, and Task 2's revert leaves `electron/main.ts` and both test files blob-identical to main). If either ref has moved since, re-validate before relying on the scripted resolution.

---

## File Structure

| File | Change (task) | Responsibility |
|---|---|---|
| `electron/main.ts` | Task 2 (revert to main's sync construction), Task 3 (arm deferral hook synchronously), Task 6 (banner state + evaluator + one-shot arming) | STT orchestration: construction, prewarm, gateway push, banner decision |
| `electron/services/OneCLIGatewayService.ts` | Task 3 | `isCoverageSettled()` — synchronous companion to the kept `awaitCoverage()` |
| `electron/audio/OpenAIStreamingSTT.ts` | Task 4 | Route setter-triggered reconnects through `_connectWsGated` |
| `electron/ipcHandlers.ts` | Task 6 | Apply key (serialized reconfigure) + re-evaluate banner on key save; `get-stt-openai-key-missing` pull handler |
| `electron/preload.ts` | Task 6 | `onSttOpenAiKeyMissing` / `getSttOpenAiKeyMissing` bridge |
| `src/types/electron.d.ts` | Task 7 | Renderer-side API declarations |
| `src/components/IagoInterface.tsx` | Task 7 | The banner UI (pull-on-mount + push subscription, dismissable) |
| `electron/audio/__tests__/SttSyncConstructionGuard.test.mjs` | **Create** Task 2, extend Task 3 | Source-text guards: construction stays synchronous; deferral hook is armed |
| `electron/audio/__tests__/OneCLISttBootDeferral.test.mjs` | Extend Task 4, modify Task 5 | Behavioral deferral suite (kept); + setter-interleaving tests; GUARD #10 replaced behaviorally |
| `electron/services/__tests__/OneCLIGatewayService.test.mjs` | Extend Task 3 | Behavioral `isCoverageSettled` tests |
| `electron/services/__tests__/SttOpenAiKeyMissingBanner.test.mjs` | **Create** Task 6 | Main-process banner wiring pins |
| `electron/audio/__tests__/SttOpenAiKeyMissingBannerUi.test.mjs` | **Create** Task 7 | Renderer banner wiring pins |
| `electron/audio/__tests__/WarningBannerNeutralGlass.test.mjs` | Modify Task 7 | Exact-count pins updated for the third warning banner (surfaces 2→3, buttons 3→4) |
| `docs/plans/verification/2026-07-27-stt-openai-gateway-first-manual-checklist.md` | Task 2 | Align gate wording with the amputated design |
| `docs/plans/2026-07-27-stt-gateway-boot-race.md` | Task 2 | Status note pointing at this repair plan (kept otherwise — historical record) |

Files reverted back to main's version by Task 2 (no further edits): `electron/audio/__tests__/OneCLISttLateBinding.test.mjs`, `electron/services/__tests__/AuditFixesSourceGuards.test.mjs`.

---

### Task 1: Rebase the branch onto current `main`

**Files:**
- Modify: `electron/main.ts` (conflict resolution only — one region)

**Interfaces:**
- Consumes: branch `stt-boot-race-repair` (this plan's doc commits on top of `7d97c31`), local branch `main` (`d8db3e5`).
- Produces: the branch rebased onto `main`; durable baseline failure lists at `/home/dan/code/iago/.worktrees/.the-usual-logs/stt-boot-race-repair/baselines/audio-baseline-failures.txt` and `.../services-baseline-failures.txt` (ledger A10: never `/tmp` — it does not survive across per-task sessions) that Task 8 uses for the NEW-failures-only comparison.

- [ ] **Step 1: Confirm starting state**

```bash
cd /home/dan/code/iago/.worktrees/stt-boot-race-repair
git status --short          # expect: empty (clean tree)
git log --oneline -6        # expect: one or more plan-doc commits (docs(plan)/docs: ...) on top, then 7d97c31, then 7d7222f directly beneath them
```

- [ ] **Step 2: Rebase onto main**

```bash
git rebase main
```

Expected: stops once with `CONFLICT (content): Merge conflict in electron/main.ts` while applying `fix(stt): coverage probe before STT transport choice, ...`.

- [ ] **Step 3: Resolve the single conflict — keep BOTH sides**

The conflicted region is the private-field block right after `private googleSTT_User: STTProvider | null = null; // User`. `main` inserted the debug meeting-audio-recorder fields; the branch inserted `sttBuildEpoch`. Resolve to (order: main's fields first, then the branch's):

```ts
  private googleSTT_User: STTProvider | null = null; // User
  // Debug meeting-audio recorder (docs/designs/meeting-audio-recording.md).
  // ... (keep main's full comment block exactly as it appears in the conflict)
  private meetingAudioRecorder: MeetingAudioRecorder | null = null;
  private _lastRecordingDirectory: string | null = null;
  /** Bumped whenever the STT provider configuration is rebuilt; prewarm discards builds that crossed an epoch (stale-provider guard). */
  private sttBuildEpoch = 0;
```

(Keep main's comment lines verbatim from the conflict body — do not retype them. `sttBuildEpoch` is deleted again by Task 2's revert; keeping it here keeps the rebase faithful.)

```bash
git add electron/main.ts
GIT_EDITOR=true git rebase --continue
```

Expected final line: `Successfully rebased and updated refs/heads/stt-boot-race-repair.` If any OTHER file conflicts, HALT and report — the one-conflict expectation came from `git merge-tree` and a second conflict means `main` moved.

- [ ] **Step 4: Gate the rebase (typecheck + build + targeted tests)**

```bash
npm run typecheck:electron        # expect: clean exit 0
npm run build:electron            # expect: exit 0
node --test electron/audio/__tests__/OneCLISttBootDeferral.test.mjs
# expect: # tests 10 / # pass 10 / # fail 0
node --test electron/services/__tests__/OneCLIGatewayService.test.mjs
# expect: all pass
```

- [ ] **Step 5: Capture regression baselines (used by Task 8)**

```bash
# Durable baseline location (ledger A10): /tmp does NOT survive across sessions and
# each task runs with a fresh implementer. Never write baselines to /tmp.
BASE=/home/dan/code/iago/.worktrees/.the-usual-logs/stt-boot-race-repair/baselines
mkdir -p "$BASE"
node --test 'electron/audio/__tests__/**/*.test.mjs' > "$BASE/audio-baseline.tap" 2>&1 || true
grep '^not ok' "$BASE/audio-baseline.tap" | sed 's/^not ok [0-9]* - //' | sort > "$BASE/audio-baseline-failures.txt"
wc -l "$BASE/audio-baseline-failures.txt"    # expect: 9 (the 9 pre-existing audio failures; none in OpenAI-STT suites)

files=$(find electron/services/__tests__ -name '*.test.mjs' ! -name 'IntelligenceEngineScreenContext.test.mjs' | sort)
node --test $files > "$BASE/services-baseline.tap" 2>&1 || true
grep '^not ok' "$BASE/services-baseline.tap" | sed 's/^not ok [0-9]* - //' | sort > "$BASE/services-baseline-failures.txt"
```

No commit in this task (the rebase rewrote history; there is nothing new to commit).

---

### Task 2: Amputate the async-construction half (revert the orchestration commit)

Reverts commit `fix(stt): coverage probe before STT transport choice, bounded wait for keyless fallback, guarded prewarm` in full: `createSTTProvider` returns to main's synchronous form, the construction-time probe / keyless 3s wait / epoch-guarded prewarm disappear, and the two test files it touched return to main's versions (this also deletes the branch's three whitespace-exact source-regex tests in `OneCLISttLateBinding.test.mjs` — intended). A new standing guard test encodes council interleaving (ii): *a reconfigure during a construction wait must never clobber a started provider* — which holds trivially when construction is synchronous, so the guard pins synchrony itself.

**Files:**
- Create: `electron/audio/__tests__/SttSyncConstructionGuard.test.mjs`
- Modify: `electron/main.ts` (via `git revert`), `electron/audio/__tests__/OneCLISttLateBinding.test.mjs` (via revert), `electron/services/__tests__/AuditFixesSourceGuards.test.mjs` (via revert)
- Modify: `docs/plans/verification/2026-07-27-stt-openai-gateway-first-manual-checklist.md`, `docs/plans/2026-07-27-stt-gateway-boot-race.md`

**Interfaces:**
- Consumes: the rebased branch from Task 1.
- Produces: `electron/main.ts` byte-identical to `main`'s version; `private createSTTProvider(speaker: 'interviewer' | 'user'): STTProvider | null` (synchronous — Task 3 edits this method; Tasks 3 and 6 rely on `oneCliGw`, `isDefaultSttEndpoint`, `apiKey`, `baseUrl`, `sttGatewayTransport` locals existing in its openai branch exactly as on main).

- [ ] **Step 1: Write the failing guard test**

Create `electron/audio/__tests__/SttSyncConstructionGuard.test.mjs`:

```js
// Amputation guard (docs/plans/2026-08-09-stt-boot-race-repair.md): STT provider
// construction must stay SYNCHRONOUS. The reverted branch made createSTTProvider
// async (awaited gateway coverage); only 2 of its 6 call sites re-validated the
// slot/epoch after the await, so a reconfigure landing during the wait could
// overwrite a STARTED provider with a never-started stale build -> silent
// transcript death for a whole meeting. This encodes the council's
// interleaving (ii) as a standing regression guard.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mainSrc = fs.readFileSync(path.resolve(__dirname, '../../main.ts'), 'utf8');

describe('STT construction stays synchronous (boot-race amputation guard)', () => {
    test('createSTTProvider is synchronous', () => {
        assert.match(
            mainSrc,
            /private createSTTProvider\(speaker: 'interviewer' \| 'user'\): STTProvider \| null \{/,
            'createSTTProvider must keep its synchronous signature'
        );
        assert.doesNotMatch(
            mainSrc,
            /async createSTTProvider\(/,
            'async construction is forbidden: a reconfigure during an await can clobber a started provider'
        );
    });

    test('no call site awaits construction', () => {
        assert.doesNotMatch(
            mainSrc,
            /await this\.createSTTProvider\(/,
            'no call site may await construction (4 of 6 sites had no post-await slot/epoch guard)'
        );
    });

    test('prewarm is synchronous', () => {
        assert.match(
            mainSrc,
            /public prewarmSttProviders\(\): void \{/,
            'prewarmSttProviders must stay synchronous'
        );
    });
});
```

- [ ] **Step 2: Run it — must FAIL (the async half is still present)**

```bash
cd /home/dan/code/iago/.worktrees/stt-boot-race-repair
node --test electron/audio/__tests__/SttSyncConstructionGuard.test.mjs
```

Expected: 3 tests, **3 fail** (`private async createSTTProvider(` and `await this.createSTTProvider(` exist; prewarm is `async`).

- [ ] **Step 3: Revert the orchestration commit**

```bash
SHA=$(git log --oneline main..HEAD | grep 'coverage probe before STT transport choice' | awk '{print $1}')
echo "$SHA"                      # expect: one short SHA
git revert --no-edit "$SHA"
git commit --amend -m "revert(stt): amputate the async-createSTTProvider half (coverage probe before transport choice)

Reverts the rebased 'fix(stt): coverage probe before STT transport choice,
bounded wait for keyless fallback, guarded prewarm' commit in full. Council
BREAK #2: the epoch/slot guard covered only 2 of 6 awaited call sites, so a
reconfigure during the coverage wait could overwrite a STARTED provider with
a never-started stale one — silent transcript death for a whole meeting.
The safe half (awaitCoverage bridge + gated first-connect deferral) is kept
and re-armed synchronously in the next commit.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

Expected: clean revert (the untracked guard test does not interfere), amended into one conventional-commit revert. If the revert conflicts, HALT and report.

- [ ] **Step 4: Verify the amputation is exact and the guard passes**

```bash
git diff main HEAD -- electron/main.ts | head -5    # expect: EMPTY output (byte-identical to main)
npm run typecheck:electron                          # expect: clean
npm run build:electron
node --test electron/audio/__tests__/SttSyncConstructionGuard.test.mjs   # expect: 3 pass
```

- [ ] **Step 5: Run the suites the revert touched (now back at main's versions)**

```bash
node --test electron/audio/__tests__/OneCLISttLateBinding.test.mjs \
            electron/audio/__tests__/OneCLISttWs.test.mjs \
            electron/audio/__tests__/OneCLISttBootDeferral.test.mjs \
            electron/services/__tests__/AuditFixesSourceGuards.test.mjs
```

Expected: all pass (main.ts is main's again; `OneCLISttBootDeferral` tests inject the hook directly into the constructor, so they pass even though nothing arms it in production yet — Task 3 restores that).

- [ ] **Step 6: Align the two docs with the amputated design**

In `docs/plans/verification/2026-07-27-stt-openai-gateway-first-manual-checklist.md`, the EARLY criterion line contains this phrase:

```
belt (coverage push) + suspenders (bounded <=3s coverage wait before the keyless fallback decision and before the first connect)
```

Replace that phrase (only it — keep the rest of the line intact) with:

```
belt (coverage push) + suspenders (bounded <=3s first-connect deferral inside OpenAIStreamingSTT; keyless boots with no coverage surface the key-missing banner instead of a construction-time wait)
```

In `docs/plans/2026-07-27-stt-gateway-boot-race.md`, insert directly under the `# ` title line:

```markdown
> **Status (2026-08-09):** landed in repaired form. The construction-time coverage
> probe / async `createSTTProvider` half was amputated (unguarded await windows could
> clobber a started provider); the `awaitCoverage` bridge and the gated first-connect
> deferral were kept and re-armed synchronously. See
> `docs/plans/2026-08-09-stt-boot-race-repair.md` for the repair.
```

- [ ] **Step 7: Commit**

```bash
git add electron/audio/__tests__/SttSyncConstructionGuard.test.mjs \
        docs/plans/verification/2026-07-27-stt-openai-gateway-first-manual-checklist.md \
        docs/plans/2026-07-27-stt-gateway-boot-race.md
git commit -m "test(stt): guard synchronous STT construction; align docs with the amputated design

The revert in the previous commit removed the async createSTTProvider half
(council BREAK #2: 4 of 6 awaited call sites had no post-await slot/epoch
guard). This pins construction synchrony as a standing regression guard and
updates the checklist/plan wording to the repaired design.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 3: Re-arm the first-connect deferral synchronously (`isCoverageSettled`)

Without the (reverted) construction-time probe, nothing arms the deferral hook — the kept `_connectWsGated` machinery would be dead code and the boot race would still reproduce. Arm it with a **synchronous** probe: no await, no clobber window.

**Files:**
- Modify: `electron/services/OneCLIGatewayService.ts` (insert after `awaitCoverage`, ~line 222 of the worktree file)
- Modify: `electron/main.ts` (openai branch of `createSTTProvider`, anchor `stt = new OpenAIStreamingSTT(effectiveSttKey, baseUrl, sttGatewayTransport);`, main ~2791)
- Test: `electron/services/__tests__/OneCLIGatewayService.test.mjs`, `electron/audio/__tests__/SttSyncConstructionGuard.test.mjs`

**Interfaces:**
- Consumes: `awaitCoverage(timeoutMs: number): Promise<boolean>` and private fields `mode` / `passCompleted` (both exist — commit `1125579`); `OpenAIStreamingSTT` constructor `(apiKey: string, baseUrl?: string, gatewayTransport?: { agent: unknown; ca: string } | null, gatewayCoverageWait?: ((timeoutMs: number) => Promise<boolean>) | null)` (exists — commit `d8df88a`).
- Produces: `public isCoverageSettled(): boolean` on `OneCLIGatewayService` (Task 6 reuses it indirectly via the same decision inputs); production instances constructed with the 4th-arg hook while coverage is unsettled.

- [ ] **Step 1: Write the failing service tests**

Append to `electron/services/__tests__/OneCLIGatewayService.test.mjs` (top-level, after the existing `describe('awaitCoverage (boot-race bounded wait)')` block; reuse that block's existing construction helpers/imports — read it first and match its idiom for driving a detection pass):

```js
describe('isCoverageSettled (synchronous companion to awaitCoverage)', () => {
    test('false on a fresh service (no pass ever completed)', () => {
        const svc = new OneCLIGatewayService({ scheduleTimers: false });
        assert.strictEqual(svc.isCoverageSettled(), false);
    });

    test('true when mode is off (no gateway by policy)', () => {
        const svc = new OneCLIGatewayService({ scheduleTimers: false });
        svc.configure({ mode: 'off', dashboardUrl: null });
        assert.strictEqual(svc.isCoverageSettled(), true);
    });

    test('sticky true after the first pass completes, agreeing with awaitCoverage', async () => {
        // Unreachable dashboard: the pass completes fast as not-detected.
        const svc = new OneCLIGatewayService({ scheduleTimers: false });
        svc.configure({ mode: 'auto', dashboardUrl: 'http://127.0.0.1:1' });
        await svc.redetect();
        assert.strictEqual(svc.isCoverageSettled(), true);
        assert.strictEqual(await svc.awaitCoverage(50), true);
    });
});
```

(If `redetect()` is not public in this file's usage, drive the pass exactly the way the neighboring `awaitCoverage` tests do — same helper, same release mechanism. The assertion pair at the end is the contract.)

- [ ] **Step 2: Run — must FAIL (method missing)**

```bash
cd /home/dan/code/iago/.worktrees/stt-boot-race-repair
npm run build:electron
node --test electron/services/__tests__/OneCLIGatewayService.test.mjs
```

Expected: the three new tests fail with `svc.isCoverageSettled is not a function`; all pre-existing tests still pass.

- [ ] **Step 3: Implement `isCoverageSettled`**

In `electron/services/OneCLIGatewayService.ts`, immediately after the closing brace of `awaitCoverage(...)` (before `public getStatus()`):

```ts
    /**
     * SYNCHRONOUS companion to awaitCoverage(): true once the boot coverage answer
     * is known without waiting — mode 'off' (no gateway by policy) or at least one
     * full detection pass completed (sticky, like awaitCoverage). Lets
     * createSTTProvider stay synchronous while deciding whether to arm the
     * instance-level first-connect deferral hook.
     */
    public isCoverageSettled(): boolean {
        return this.mode === 'off' || this.passCompleted;
    }
```

- [ ] **Step 4: Run the service tests — must PASS**

```bash
npm run build:electron
node --test electron/services/__tests__/OneCLIGatewayService.test.mjs   # expect: all pass
```

- [ ] **Step 5: Write the failing arming pin**

Append to `electron/audio/__tests__/SttSyncConstructionGuard.test.mjs` (same file as Task 2, below the existing describe):

```js
describe('bounded first-connect deferral arming (synchronous)', () => {
    test('openai branch consults isCoverageSettled() and arms awaitCoverage as the 4th ctor arg', () => {
        const openaiIdx = mainSrc.indexOf("} else if (sttProvider === 'openai') {");
        assert.notStrictEqual(openaiIdx, -1, 'anchor: the openai branch must exist in createSTTProvider');
        const branch = mainSrc.slice(openaiIdx, openaiIdx + 6000);
        assert.match(branch, /isCoverageSettled\(\)/,
            'must use the SYNCHRONOUS settled probe (never await) to decide whether to arm the hook');
        assert.match(branch, /new OpenAIStreamingSTT\([\s\S]{0,500}?awaitCoverage\(/,
            'the constructor call must arm an awaitCoverage-backed deferral hook');
    });
});
```

```bash
node --test electron/audio/__tests__/SttSyncConstructionGuard.test.mjs
```

Expected: the new test FAILS (`isCoverageSettled` not referenced in main.ts); the Task 2 tests still pass.

- [ ] **Step 6: Arm the hook in `electron/main.ts`**

In `createSTTProvider`'s openai branch, replace exactly this (anchor — main's verbatim text):

```ts
      if (apiKey || sttGatewayTransport) {
        const effectiveSttKey = sttGatewayTransport ? ONECLI_PLACEHOLDER_KEY : apiKey;
        if (sttGatewayTransport) console.log('[STT] OpenAI streaming STT routed via OneCLI gateway');
        console.log(`[Main] Using OpenAIStreamingSTT for ${speaker}${baseUrl ? ` (custom endpoint: ${baseUrl})` : ' (WebSocket+REST fallback)'}`);
        stt = new OpenAIStreamingSTT(effectiveSttKey, baseUrl, sttGatewayTransport);
      } else {
```

with:

```ts
      if (apiKey || sttGatewayTransport) {
        const effectiveSttKey = sttGatewayTransport ? ONECLI_PLACEHOLDER_KEY : apiKey;
        if (sttGatewayTransport) console.log('[STT] OpenAI streaming STT routed via OneCLI gateway');
        console.log(`[Main] Using OpenAIStreamingSTT for ${speaker}${baseUrl ? ` (custom endpoint: ${baseUrl})` : ' (WebSocket+REST fallback)'}`);
        // BOOT-RACE SUSPENDERS (docs/plans/2026-08-09-stt-boot-race-repair.md):
        // construction stays SYNCHRONOUS (an await here would let a reconfigure
        // clobber a started provider). If the boot coverage pass hasn't completed,
        // arm the instance's bounded FIRST-CONNECT deferral instead — the ring
        // buffer holds pre-session audio, so no speech is lost while the first
        // connect waits (<=3s) for the pushed route. Custom endpoints and
        // already-routed constructions never defer.
        const gatewayCoverageSettled =
          !isDefaultSttEndpoint || sttGatewayTransport !== null || oneCliGw.isCoverageSettled();
        stt = new OpenAIStreamingSTT(
          effectiveSttKey,
          baseUrl,
          sttGatewayTransport,
          gatewayCoverageSettled ? null : (timeoutMs: number) => oneCliGw.awaitCoverage(timeoutMs),
        );
      } else {
```

(`isDefaultSttEndpoint` and `oneCliGw` already exist earlier in the branch — main.ts:2774-2783.)

- [ ] **Step 7: Run everything this touched — must PASS**

```bash
npm run typecheck:electron
npm run build:electron
node --test electron/audio/__tests__/SttSyncConstructionGuard.test.mjs \
            electron/audio/__tests__/OneCLISttBootDeferral.test.mjs \
            electron/audio/__tests__/OneCLISttLateBinding.test.mjs \
            electron/audio/__tests__/OneCLISttWs.test.mjs \
            electron/services/__tests__/OneCLIGatewayService.test.mjs
```

Expected: all pass. (`OneCLISttWs.test.mjs` anchors ±2000 chars around the first `isRealtimeWsRoutable()` occurrence; the insertion sits after its required strings, but if it fails, HALT and report rather than widening the test's window.)

- [ ] **Step 8: Commit**

```bash
git add electron/services/OneCLIGatewayService.ts \
        electron/services/__tests__/OneCLIGatewayService.test.mjs \
        electron/main.ts \
        electron/audio/__tests__/SttSyncConstructionGuard.test.mjs
git commit -m "feat(stt): arm the bounded first-connect deferral synchronously via isCoverageSettled()

Replaces the reverted construction-time coverage probe: createSTTProvider
stays synchronous and instead injects the awaitCoverage hook (4th ctor arg)
whenever the boot coverage answer is not yet settled. Keyed boots defer only
their first connect (ring-buffer covered); no await window exists in which a
reconfigure could clobber a started provider.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 4: Route the live setters through the gate (council BREAK #1)

`setRecognitionLanguage` (IPC-reachable: `set-recognition-language` → `AppState.setRecognitionLanguage`, main.ts:6728 → both live instances) and `setApiKey` (latent — no production caller today) both do `_closeWs(true); _connectWs();`. During a deferral that opens an **ungated** socket with the stored (possibly stale) key, and the deferral's later `proceed()` opens a **second** live socket (`_connectWs` never closes a predecessor). Fix: call `_connectWsGated()` instead — during a deferral it coalesces into the pending deferred connect (which reads `this.apiKey`/`this.languageKey` at connect time); outside a deferral its fast path calls `this._connectWs()` synchronously, preserving live-rotation behavior (and keeping the behavioral tests in `OpenAIRealtimeGAProtocol.test.mjs:402-445` green — verified: they stub `stt._connectWs` and only need the synchronous pass-through).

**Files:**
- Modify: `electron/audio/OpenAIStreamingSTT.ts` (`setApiKey` ~line 253-268, `setRecognitionLanguage` ~line 319-327 of the worktree file)
- Test: `electron/audio/__tests__/OneCLISttBootDeferral.test.mjs` (append a describe block)

**Interfaces:**
- Consumes: `_connectWsGated()` private method (exists, commit `d8df88a`); test harness helpers `trackStt`, `deferredWait`, `tick`, `STT_GATEWAY_COVERAGE_WAIT_MS` already defined at the top of the test file.
- Produces: setters that never bypass the first-connect gate. No signature changes.

- [ ] **Step 1: Write the failing interleaving tests**

Append to `electron/audio/__tests__/OneCLISttBootDeferral.test.mjs`, after the existing describe block:

```js
describe('setters during the deferral are gated (no ungated or duplicate socket)', () => {
    test('setRecognitionLanguage mid-deferral coalesces into the pending deferral', async () => {
        const { wait, resolve, calls } = deferredWait();
        const stt = trackStt(new OpenAIStreamingSTT('sk-stored-key', undefined, null, wait));
        let connected = 0;
        stt._connectWs = () => { connected++; };
        stt.start();
        assert.strictEqual(connected, 0, 'first connect deferred');
        assert.deepStrictEqual(calls, [STT_GATEWAY_COVERAGE_WAIT_MS]);

        stt.setRecognitionLanguage('spanish');
        assert.strictEqual(connected, 0,
            'language change during the deferral must NOT open an ungated socket');

        resolve(true);
        await tick();
        assert.strictEqual(connected, 1, 'exactly one socket after the deferral settles');
        assert.strictEqual(stt.languageKey, 'spanish', 'new language in place for the deferred connect');
    });

    test('setApiKey mid-deferral coalesces into the pending deferral (rotation applies to the single deferred connect)', async () => {
        const { wait, resolve } = deferredWait();
        const stt = trackStt(new OpenAIStreamingSTT('sk-stale-key', undefined, null, wait));
        let connected = 0;
        let keyAtConnect = null;
        stt._connectWs = () => { connected++; keyAtConnect = stt.apiKey; };
        stt.start();
        assert.strictEqual(connected, 0);

        stt.setApiKey('sk-rotated-key');
        assert.strictEqual(connected, 0,
            'key rotation during the deferral must NOT open an ungated socket');

        resolve(true);
        await tick();
        assert.strictEqual(connected, 1, 'exactly one socket after the deferral settles');
        assert.strictEqual(keyAtConnect, 'sk-rotated-key', 'the deferred connect uses the rotated key');
    });

    test('both setters plus write() mid-deferral still produce exactly one socket', async () => {
        const { wait, resolve } = deferredWait();
        const stt = trackStt(new OpenAIStreamingSTT('sk-stored-key', undefined, null, wait));
        let connected = 0;
        stt._connectWs = () => { connected++; };
        stt._ringBufferPush = () => {};
        stt.start();
        stt.write(Buffer.alloc(320));
        stt.setRecognitionLanguage('german');
        stt.setApiKey('sk-rotated-key');
        stt.write(Buffer.alloc(320));
        assert.strictEqual(connected, 0, 'nothing connects while coverage is pending');
        resolve(true);
        await tick();
        assert.strictEqual(connected, 1, 'exactly one socket total — never a duplicate');
    });

    test('after the gate is done, setters reconnect immediately (live rotation preserved)', async () => {
        const { wait, resolve } = deferredWait();
        const stt = trackStt(new OpenAIStreamingSTT('sk-stored-key', undefined, null, wait));
        let connected = 0;
        stt._connectWs = () => { connected++; };
        stt.start();
        resolve(true);
        await tick();
        assert.strictEqual(connected, 1);
        stt.setRecognitionLanguage('french');
        assert.strictEqual(connected, 2, 'post-gate language change reconnects synchronously');
        stt.setApiKey('sk-second-rotation');
        assert.strictEqual(connected, 3, 'post-gate key rotation reconnects synchronously');
    });
});
```

- [ ] **Step 2: Run — the first three must FAIL, the fourth passes**

```bash
cd /home/dan/code/iago/.worktrees/stt-boot-race-repair
npm run build:electron
node --test electron/audio/__tests__/OneCLISttBootDeferral.test.mjs
```

Expected: tests 1-3 of the new block fail (`connected` is 1 during the deferral — the ungated bypass — and 2 after settle — the duplicate socket). Test 4 passes (behavior-preservation pin).

- [ ] **Step 3: Route both setters through the gate**

In `electron/audio/OpenAIStreamingSTT.ts`, in `setApiKey`, replace:

```ts
        if (changed && this.isActive && this.mode === 'ws') {
            console.log('[OpenAIStreaming] Reconnecting WS to apply new API key');
            this._closeWs(true);
            this._connectWs();
        }
```

with:

```ts
        if (changed && this.isActive && this.mode === 'ws') {
            console.log('[OpenAIStreaming] Reconnecting WS to apply new API key');
            this._closeWs(true);
            // Through the GATE, not _connectWs directly: during the bounded
            // first-connect deferral this coalesces into the pending deferred
            // connect (which reads this.apiKey at handshake time) instead of
            // opening an ungated socket that the deferral's proceed() would then
            // duplicate (_connectWs never closes a live predecessor). Outside a
            // deferral the gate is a synchronous pass-through.
            this._connectWsGated();
        }
```

In `setRecognitionLanguage`, replace:

```ts
        if (key !== prev && this.isActive && this.mode === 'ws') {
            console.log(`[OpenAIStreaming] Language changed to ${key} — restarting WS session`);
            this._closeWs(true);
            this._connectWs();
        }
```

with:

```ts
        if (key !== prev && this.isActive && this.mode === 'ws') {
            console.log(`[OpenAIStreaming] Language changed to ${key} — restarting WS session`);
            this._closeWs(true);
            // Through the GATE — same reasoning as setApiKey above: a language
            // change mid-deferral must coalesce into the single deferred connect,
            // not open an ungated stale-key socket plus a later duplicate.
            this._connectWsGated();
        }
```

- [ ] **Step 4: Run — must PASS, plus the adjacent behavioral suites**

```bash
npm run typecheck:electron
npm run build:electron
node --test electron/audio/__tests__/OneCLISttBootDeferral.test.mjs \
            electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs \
            electron/audio/__tests__/OpenAISessionRestart.test.mjs \
            electron/audio/__tests__/OpenAIManualCommitEngine.test.mjs
```

Expected: all pass. `OpenAIRealtimeGAProtocol`'s `setApiKey live rotation` block must be green — its instances have no coverage hook, so the gate's fast path calls the stubbed `_connectWs` synchronously.

- [ ] **Step 5: Commit**

```bash
git add electron/audio/OpenAIStreamingSTT.ts electron/audio/__tests__/OneCLISttBootDeferral.test.mjs
git commit -m "fix(stt): route live setter reconnects through the first-connect gate

setRecognitionLanguage (IPC-reachable) and setApiKey bypassed _connectWsGated
during the bounded boot deferral: they opened an ungated socket with the
stored (possibly stale) key, after which the deferral's proceed() opened a
SECOND live WebSocket (_connectWs never closes a predecessor). Both setters
now coalesce into the pending deferred connect; outside a deferral the gate
is a synchronous pass-through, preserving live-rotation behavior.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 5: Replace the source-text key-logging GUARD with a behavioral test

Test #10 of `OneCLISttBootDeferral.test.mjs` (`GUARD: _connectWsGated never logs key material (source-text)`) slices the method body by indentation-sensitive `indexOf` — the one fragile source-regex left in the file. Replace it with a console-capture behavioral test covering the WHOLE deferral path in both branches (strictly stronger, reformat-proof).

**Files:**
- Modify: `electron/audio/__tests__/OneCLISttBootDeferral.test.mjs` (delete the old test #10, add the replacement)

**Interfaces:**
- Consumes: `FAKE_TRANSPORT`, `deferredWait`, `trackStt`, `tick` from the same file; `setGatewayTransport(transport, apiKey)` on the class.
- Produces: nothing new — test-only change. The Global Constraint "no log line may interpolate key material" is now enforced behaviorally.

- [ ] **Step 1: Delete the old GUARD test**

Remove the entire `test('GUARD: _connectWsGated never logs key material (source-text)', ...)` block (it reads the `.ts` source with `fs.readFileSync` and regex-slices the method body).

- [ ] **Step 2: Add the behavioral replacement in its place**

```js
    test('GUARD: the deferral path never logs key material (behavioral console capture)', async () => {
        const SENTINEL = 'sk-SENTINEL-DO-NOT-LOG';
        const captured = [];
        const orig = { log: console.log, warn: console.warn, error: console.error };
        console.log = (...a) => { captured.push(a.join(' ')); };
        console.warn = (...a) => { captured.push(a.join(' ')); };
        console.error = (...a) => { captured.push(a.join(' ')); };
        try {
            // Branch 1: deferral settles with a gateway route pushed mid-wait.
            {
                const { wait, resolve } = deferredWait();
                const stt = trackStt(new OpenAIStreamingSTT(SENTINEL, undefined, null, wait));
                stt._connectWs = () => {};
                stt.start();
                stt.setGatewayTransport(FAKE_TRANSPORT, 'onecli-managed');
                resolve(true);
                await tick();
            }
            // Branch 2: deferral times out and proceeds direct with the stored key.
            {
                const { wait, resolve } = deferredWait();
                const stt = trackStt(new OpenAIStreamingSTT(SENTINEL, undefined, null, wait));
                stt._connectWs = () => {};
                stt.start();
                resolve(false);
                await tick();
            }
        } finally {
            console.log = orig.log; console.warn = orig.warn; console.error = orig.error;
        }
        assert.ok(captured.some((l) => l.includes('Deferring first connect')),
            'sanity: the deferral actually ran and logged');
        for (const line of captured) {
            assert.ok(!line.includes(SENTINEL), `log line leaks the API key: ${line}`);
            assert.doesNotMatch(line, /Bearer/i, `log line leaks a bearer token: ${line}`);
        }
    });
```

(If the file defines no `tick` helper at top level, it does — line 23: `const tick = () => new Promise((resolve) => setImmediate(resolve));`.)

- [ ] **Step 3: Run the file — must PASS with the same test count as before Task 5**

```bash
cd /home/dan/code/iago/.worktrees/stt-boot-race-repair
node --test electron/audio/__tests__/OneCLISttBootDeferral.test.mjs
```

Expected: all pass (10 original − 1 removed + 4 from Task 4 + 1 replacement = 14 tests, 0 fail). No build needed — no `.ts` changed.

- [ ] **Step 4: Commit**

```bash
git add electron/audio/__tests__/OneCLISttBootDeferral.test.mjs
git commit -m "test(stt): behavioral console-capture guard replaces source-text key-logging pin

Covers the whole deferral path (settle-with-gateway and timeout-direct
branches) instead of one lexically-sliced method body; cannot be defeated by
reformatting and cannot go vacuous on rename.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 6: Keyless no-coverage banner — main process, IPC, preload

The corner the amputation gives up: booting with **openai selected + no stored key + no gateway coverage** installs a silently-dead keyless `GoogleSTT` fallback. Decision table (per the repair spec, evaluated only once the coverage answer is due): covered → nothing (the existing push fix owns routing); not-covered + key present → nothing; **not-covered + no key → user-facing error**. Requirements implemented here: fire only after the answer resolves or its bounded wait expires (never synchronously at boot — a gateway-covered keyless user must not be false-alarmed while the answer is in flight); never double-fire (idempotent transition-only emits, evaluated *after* `applySttGatewayRouting()` in the same callback); clear once a key is saved AND applied — validated (load-bearing ledger A7, FALSIFIED): persist-only key save never restores transcription (the handler never reconfigured; meeting teardown never nulls STT instances; the next meeting reuses the dead keyless GoogleSTT), so the key-save handler performs the serialized main-side `reconfigureSttProvider()` (the deepgram/base-URL handlers' existing pattern) before re-evaluating; the reconfigure tail and any later status change that falsifies the condition also clear it.

**Files:**
- Modify: `electron/main.ts` (import ~line 436; fields after `_lastRecordingDirectory` ~line 1768; constructor block ~lines 1004-1021; helper block after `applySttGatewayRouting`'s closing brace ~line 3846, before `prewarmSttProviders`' PERF doc comment — placement is load-bearing, see Step 3e; `_doReconfigureSttProvider` tail ~line 4760)
- Modify: `electron/ipcHandlers.ts` (`set-openai-stt-api-key` ~line 3255; new handler after `get-stt-provider` ~line 3218)
- Modify: `electron/preload.ts` (type block near line 171; impl block near line 1210)
- Test: `electron/services/__tests__/SttOpenAiKeyMissingBanner.test.mjs` (create)

**Interfaces:**
- Consumes: `sendToMeetingSurfaces(channel, payload)` (main.ts:1064 region — private, used from inside `AppState`); `oneCliGateway.awaitCoverage` / `isProviderRouted('openai')` / `isRealtimeWsRoutable()`; `CredentialsManager.getSttProvider()/getOpenAiSttApiKey()/getOpenAiSttBaseUrl()`; `STT_GATEWAY_COVERAGE_WAIT_MS` export; `safeHandle` + `appState` (parameter of `initializeIpcHandlers`, ipcHandlers.ts:38); `appState.reconfigureSttProvider()` (existing public serialized reconfigure — the same call the deepgram/base-URL key handlers already make).
- Produces (Task 7 consumes these exact names):
  - IPC push channel `'stt-openai-key-missing'` with payload `{ active: boolean }` (meeting surfaces only)
  - IPC invoke channel `'get-stt-openai-key-missing'` → `boolean`
  - `AppState.evaluateSttOpenAiKeyMissing(): void` (public), `AppState.getSttOpenAiKeyMissing(): boolean` (public)
  - preload API: `onSttOpenAiKeyMissing(cb: (data: { active: boolean }) => void): () => void`, `getSttOpenAiKeyMissing(): Promise<boolean>`

- [ ] **Step 1: Write the failing wiring tests**

Create `electron/services/__tests__/SttOpenAiKeyMissingBanner.test.mjs`:

```js
// Keyless STT boot-race banner wiring (docs/plans/2026-08-09-stt-boot-race-repair.md).
// House convention: main.ts/preload wiring is pinned by source-text (AppState cannot
// be instantiated headlessly); the service-level behavior (awaitCoverage,
// isCoverageSettled) is covered behaviorally in OneCLIGatewayService.test.mjs.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mainSrc = fs.readFileSync(path.resolve(__dirname, '../../main.ts'), 'utf8');
const ipcSrc = fs.readFileSync(path.resolve(__dirname, '../../ipcHandlers.ts'), 'utf8');
const preloadSrc = fs.readFileSync(path.resolve(__dirname, '../../preload.ts'), 'utf8');

describe('stt-openai-key-missing banner wiring (main process)', () => {
    test('evaluator exists, targets meeting surfaces, is answer-gated and idempotent', () => {
        const idx = mainSrc.indexOf('public evaluateSttOpenAiKeyMissing(');
        assert.notStrictEqual(idx, -1, 'evaluateSttOpenAiKeyMissing must exist');
        const end = mainSrc.indexOf('public getSttOpenAiKeyMissing(', idx);
        assert.notStrictEqual(end, -1, 'pull-side getter must follow the evaluator');
        const body = mainSrc.slice(idx, end);
        assert.match(body, /this\.sendToMeetingSurfaces\('stt-openai-key-missing'/,
            'must emit to meeting surfaces (same invariant as sendSttStatus/sendAudioCaptureFailed)');
        assert.doesNotMatch(body, /this\.broadcast\(/, 'must not leak into settings/model-selector windows');
        assert.doesNotMatch(body, /getAllWindows\(/, 'must not use getAllWindows');
        assert.match(body, /if \(!this\.sttCoverageAnswerDue\) return;/,
            'must never fire before the boot coverage answer is due');
        assert.match(body, /if \(active === this\.sttOpenAiKeyMissing\) return;/,
            'must be idempotent (transition-only emits — no double-fire alongside the push fix)');
    });

    test('one-shot boot arming waits for the coverage answer (or its bound) before evaluating', () => {
        assert.match(
            mainSrc,
            /awaitCoverage\(STT_GATEWAY_COVERAGE_WAIT_MS\)\.then\(\(\) => \{[\s\S]{0,200}?this\.sttCoverageAnswerDue = true;[\s\S]{0,200}?this\.evaluateSttOpenAiKeyMissing\(\);/,
            'constructor must arm the one-shot awaitCoverage evaluation'
        );
    });

    test('re-evaluated on gateway status changes, AFTER the routing push', () => {
        const hookIdx = mainSrc.indexOf('oneCliGateway.onStatusChange(');
        assert.notStrictEqual(hookIdx, -1);
        const hookBody = mainSrc.slice(hookIdx, hookIdx + 900);
        const pushIdx = hookBody.indexOf('this.applySttGatewayRouting();');
        const evalIdx = hookBody.indexOf('this.evaluateSttOpenAiKeyMissing();');
        assert.ok(pushIdx !== -1 && evalIdx !== -1 && evalIdx > pushIdx,
            'onStatusChange must re-evaluate the banner AFTER pushing routing (the push may clear the condition)');
    });

    test('reconfigure tail and key-save handler both re-evaluate (clear-on-key-saved)', () => {
        const reconfIdx = mainSrc.indexOf("this.broadcast('stt-config-changed'");
        assert.notStrictEqual(reconfIdx, -1);
        assert.match(mainSrc.slice(reconfIdx, reconfIdx + 300), /this\.evaluateSttOpenAiKeyMissing\(\);/,
            'reconfigure tail must re-evaluate (provider/key/base-url changes funnel here)');
        const saveIdx = ipcSrc.indexOf("safeHandle('set-openai-stt-api-key'");
        assert.notStrictEqual(saveIdx, -1);
        const saveBody = ipcSrc.slice(saveIdx, saveIdx + 1400);
        assert.match(saveBody, /await appState\.reconfigureSttProvider\(\);/,
            'key save must APPLY the key via the serialized main-side reconfigure (ledger A7: persist-only never restores transcription)');
        assert.match(saveBody, /appState\.evaluateSttOpenAiKeyMissing\(\);/,
            'key save must clear the banner without a renderer-side second reconfigure');
        assert.ok(saveBody.indexOf('await appState.reconfigureSttProvider();')
                < saveBody.indexOf('appState.evaluateSttOpenAiKeyMissing();'),
            'banner re-evaluation must run AFTER the key is applied');
    });

    test('pull-on-mount IPC + preload bridge exist', () => {
        assert.match(ipcSrc, /safeHandle\('get-stt-openai-key-missing'/);
        assert.match(preloadSrc, /ipcRenderer\.on\('stt-openai-key-missing', subscription\)/);
        assert.match(preloadSrc, /getSttOpenAiKeyMissing: \(\) => ipcRenderer\.invoke\('get-stt-openai-key-missing'\)/);
    });
});
```

- [ ] **Step 2: Run — must FAIL (nothing exists yet)**

```bash
cd /home/dan/code/iago/.worktrees/stt-boot-race-repair
node --test electron/services/__tests__/SttOpenAiKeyMissingBanner.test.mjs
```

Expected: 5 tests, 5 fail.

- [ ] **Step 3: Implement — `electron/main.ts`**

3a. Import (anchor — exact line): change

```ts
import { OpenAIStreamingSTT } from "./audio/OpenAIStreamingSTT"
```

to

```ts
import { OpenAIStreamingSTT, STT_GATEWAY_COVERAGE_WAIT_MS } from "./audio/OpenAIStreamingSTT"
```

3b. Fields — insert immediately after `private _lastRecordingDirectory: string | null = null;`:

```ts
  /** Keyless STT boot-race banner state (docs/plans/2026-08-09-stt-boot-race-repair.md):
   *  true while [openai selected + no stored key + no gateway coverage] holds after the
   *  boot coverage answer became due. Renderer pulls this on mount via
   *  get-stt-openai-key-missing (push can fire before the overlay's listener exists). */
  private sttOpenAiKeyMissing = false;
  /** The boot coverage answer is due: the first detection pass completed, or the bounded
   *  wait expired. evaluateSttOpenAiKeyMissing() never fires before this — a
   *  gateway-covered keyless user must not see a false alarm at boot while the answer
   *  is still in flight. */
  private sttCoverageAnswerDue = false;
```

3c. Constructor — inside the existing `oneCliGateway.onStatusChange(() => { ... })` callback, add one line directly after `this.applySttGatewayRouting();`:

```ts
        this.applySttGatewayRouting();
        this.evaluateSttOpenAiKeyMissing();
```

3d. Constructor — directly after the `oneCliGateway.start();` statement (keep its trailing comment lines intact), add:

```ts
      // Keyless boot-race compensation (belt for the amputated construction-time
      // wait): once the boot coverage answer is known — or the bounded wait
      // expires — decide whether transcription is silently dead for lack of a
      // key and tell the user. awaitCoverage never starts a pass and its timer
      // is unref'd, so machines without a gateway pay nothing.
      void oneCliGateway.awaitCoverage(STT_GATEWAY_COVERAGE_WAIT_MS).then(() => {
        this.sttCoverageAnswerDue = true;
        this.evaluateSttOpenAiKeyMissing();
      });
```

3e. Methods — insert after the closing brace of `public applySttGatewayRouting(): void` (i.e., directly before the `/** PERF: Pre-construct STT provider objects at app launch ... */` doc comment that precedes `public prewarmSttProviders(): void`):

PLACEMENT IS LOAD-BEARING — do NOT insert this method anywhere earlier in the file. Its body contains the literal `isRealtimeWsRoutable()`, and `OneCLISttWs.test.mjs` anchors on the FIRST `isRealtimeWsRoutable()` occurrence in `main.ts`, which must stay inside `createSTTProvider` (an invariant `OneCLISttLateBinding.test.mjs` documents verbatim: "OneCLISttWs.test.mjs anchors on the FIRST isRealtimeWsRoutable() occurrence, which must stay inside createSTTProvider"). Placed here — after both `createSTTProvider` (~2718, first occurrence ~2784) and `applySttGatewayRouting` (~3822-3846), more than 1000 lines below the anchor and far outside its ±2000-char window — the first occurrence and its anchored region are untouched, and the evaluator sits directly beside the two methods its MIRROR NOTE requires it to stay in sync with. Step 6 runs `OneCLISttWs.test.mjs` to enforce this at this task's gate.

```ts
  /**
   * Keyless STT boot-race banner (docs/plans/2026-08-09-stt-boot-race-repair.md):
   * when the OpenAI STT provider is selected with no stored key and no OneCLI
   * gateway coverage, the keyless GoogleSTT fallback is silently dead for the
   * whole meeting (GoogleSTT has no setGatewayTransport, so applySttGatewayRouting
   * cannot rescue it). Decision table, evaluated only once the boot coverage
   * answer is due: covered -> no banner (the push fix owns routing);
   * not-covered + key present -> no banner; not-covered + no key -> banner.
   * Idempotent: emits only on state transitions. Cleared when a key is saved,
   * the provider changes, or a later gateway status change falsifies the condition.
   */
  public evaluateSttOpenAiKeyMissing(): void {
    if (!this.sttCoverageAnswerDue) return;
    const { CredentialsManager } = require('./services/CredentialsManager');
    const sttProvider = CredentialsManager.getInstance().getSttProvider();
    const apiKey = CredentialsManager.getInstance().getOpenAiSttApiKey();
    const baseUrl = CredentialsManager.getInstance().getOpenAiSttBaseUrl();
    const { OneCLIGatewayService } = require('./services/OneCLIGatewayService');
    const oneCliGw = OneCLIGatewayService.getInstance();
    // MIRROR NOTE: same three-predicate coverage gate as createSTTProvider's
    // openai branch and applySttGatewayRouting — keep in sync.
    const isDefaultSttEndpoint = !baseUrl || baseUrl === 'https://api.openai.com';
    const covered = isDefaultSttEndpoint && oneCliGw.isProviderRouted('openai') && oneCliGw.isRealtimeWsRoutable();
    const active = sttProvider === 'openai' && !apiKey && !covered;
    if (active === this.sttOpenAiKeyMissing) return;
    this.sttOpenAiKeyMissing = active;
    this.sendToMeetingSurfaces('stt-openai-key-missing', { active });
  }

  // Pull-side counterpart of the 'stt-openai-key-missing' push (same pairing as
  // recording-status / get-meeting-active): a one-shot webContents.send can fire
  // before the overlay's listener exists, so the overlay pulls this once on mount.
  public getSttOpenAiKeyMissing(): boolean {
    return this.sttOpenAiKeyMissing;
  }
```

3f. `_doReconfigureSttProvider` tail — after the existing line `this.broadcast('stt-config-changed', { configured: newProvider !== 'none', provider: newProvider });` (last statement of the method), add:

```ts
    this.evaluateSttOpenAiKeyMissing();
```

- [ ] **Step 4: Implement — `electron/ipcHandlers.ts`**

4a. In `safeHandle('set-openai-stt-api-key', ...)`, after the `credentials-changed` forEach block and before the `return`:

```ts
      BrowserWindow.getAllWindows().forEach((win) => {
        if (!win.isDestroyed()) win.webContents.send('credentials-changed');
      });
      // APPLY the key, then clear (or raise) the banner. Persisting alone never
      // restores transcription (ledger A7: teardown never nulls STT instances;
      // the next meeting reuses the dead keyless GoogleSTT), so mirror the
      // deepgram/base-URL handlers' serialized MAIN-side reconfigure. The
      // renderer stays reconfigure-free (SttReconfigureSerialization pins only
      // renderer-side flows — verified against its regexes).
      await appState.reconfigureSttProvider();
      appState.evaluateSttOpenAiKeyMissing();
      return sttKeyPersistenceWarning(apiKey, persisted) ?? { success: true };
```

(If the handler is not already `async`, make it so — `safeHandle` wraps async handlers throughout the file. The `_doReconfigureSttProvider` tail added in Step 3f also calls the evaluator, so the explicit call here is belt-and-suspenders that additionally covers any early-return path.)

4b. Immediately after the `safeHandle('get-stt-provider', ...)` handler, add:

```ts
  safeHandle('get-stt-openai-key-missing', async () => {
    try {
      return appState.getSttOpenAiKeyMissing();
    } catch {
      return false;
    }
  });
```

- [ ] **Step 5: Implement — `electron/preload.ts`**

5a. Type block — after the `onSttConfigChanged` type declaration (near `onCredentialsChanged`):

```ts
  onSttOpenAiKeyMissing: (
    callback: (data: { active: boolean }) => void,
  ) => () => void;
  getSttOpenAiKeyMissing: () => Promise<boolean>;
```

5b. Implementation — after the `onSttConfigChanged` implementation block (match its shape exactly):

```ts
  // Keyless STT boot-race banner (push + pull-on-mount pairing)
  onSttOpenAiKeyMissing: (callback: (data: { active: boolean }) => void) => {
    const subscription = (_: any, data: any) => callback(data);
    ipcRenderer.on('stt-openai-key-missing', subscription);
    return () => {
      ipcRenderer.removeListener('stt-openai-key-missing', subscription);
    };
  },
  getSttOpenAiKeyMissing: () => ipcRenderer.invoke('get-stt-openai-key-missing'),
```

- [ ] **Step 6: Run — must PASS, plus the broadcast-invariant suites**

```bash
npm run typecheck:electron
npm run build:electron
node --test electron/services/__tests__/SttOpenAiKeyMissingBanner.test.mjs \
            electron/services/__tests__/SttAndPermissionDeniedBroadcastBothSurfaces.test.mjs \
            electron/services/__tests__/AudioCaptureFailedBroadcastBothSurfaces.test.mjs \
            electron/audio/__tests__/AudioStatusBroadcastTargeting.test.mjs \
            electron/services/__tests__/OneCLIIpcAndBoot.test.mjs \
            electron/audio/__tests__/OneCLISttLateBinding.test.mjs \
            electron/audio/__tests__/OneCLISttWs.test.mjs \
            electron/services/__tests__/SttReconfigureSerialization.test.mjs
```

Expected: all pass. (`OneCLISttWs.test.mjs` is in this gate to catch any Step 3e placement error immediately: it pins the first-`isRealtimeWsRoutable()` anchor region inside `createSTTProvider`. If it fails, fix the Step 3e insertion point — never widen the test's window.)

- [ ] **Step 7: Commit**

```bash
git add electron/main.ts electron/ipcHandlers.ts electron/preload.ts \
        electron/services/__tests__/SttOpenAiKeyMissingBanner.test.mjs
git commit -m "feat(stt): surface keyless no-coverage boot error to meeting surfaces

Amputation compensation: a keyless boot while gateway coverage is unresolved
installs a silently-dead GoogleSTT fallback that the routing push can never
rescue. Once the boot coverage answer resolves (or its 3s bound expires):
covered -> nothing; not-covered+key -> nothing; not-covered+no-key -> emit
stt-openai-key-missing to meeting surfaces. Idempotent transition-only emits.
Key save now APPLIES the key via the serialized main-side reconfigure
(ledger A7: persist-only never restored transcription — the dead keyless
GoogleSTT survived meeting teardown) and then clears the banner; the
reconfigure tail / later coverage also clear. Pull-on-mount handler
mirrors the recording-status pairing.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 7: Keyless no-coverage banner — renderer UI

**Files:**
- Modify: `src/types/electron.d.ts` (after the `onSttConfigChanged` declaration, ~line 156 — NOTE: this file uses NO semicolons)
- Modify: `src/components/IagoInterface.tsx` (state/effect after the `sttNotConfigured` block ~line 2028; banner JSX after the `sttNotConfigured` banner ~line 6390)
- Modify: `electron/audio/__tests__/WarningBannerNeutralGlass.test.mjs` (Step 5b — the two exact-count pin assertions at lines ~33-34)
- Test: `electron/audio/__tests__/SttOpenAiKeyMissingBannerUi.test.mjs` (create)

**Interfaces:**
- Consumes (from Task 6): `window.electronAPI.onSttOpenAiKeyMissing(cb: (data: { active: boolean }) => void): () => void` and `window.electronAPI.getSttOpenAiKeyMissing(): Promise<boolean>`; existing `warning-banner-surface` / `warning-banner-button` CSS classes; `X` icon (already imported in `IagoInterface.tsx`); `toggleSettingsWindow()` preload API (used by the neighboring banner).
- Produces: the visible, dismissable banner (production outcome of spec item 3).

**Visibility (validated — ledger A8):** the banner lives in the overlay window's `{isExpanded && ...}` subtree; the overlay is created hidden at boot (pull-on-mount still works in the hidden window), every `switchToOverlay()` (meeting start) sends `ensure-expanded`, and no visible-but-collapsed overlay state exists — so the banner is guaranteed visible at meeting start, exactly when transcription matters. Keep the subscription effect's `[]` deps exactly as written below (mount-persistent listener — do NOT move it into any `isExpanded`-dependent effect, which drops events while collapsed).

- [ ] **Step 1: Capture the renderer typecheck baseline**

```bash
cd /home/dan/code/iago/.worktrees/stt-boot-race-repair
BASE=/home/dan/code/iago/.worktrees/.the-usual-logs/stt-boot-race-repair/baselines && mkdir -p "$BASE"
npx tsc --noEmit -p tsconfig.json > "$BASE/renderer-tsc-baseline.txt" 2>&1 || true
wc -l "$BASE/renderer-tsc-baseline.txt"   # note the count — only NEW errors count later (durable location — ledger A10)
```

- [ ] **Step 2: Write the failing UI wiring test**

Create `electron/audio/__tests__/SttOpenAiKeyMissingBannerUi.test.mjs`:

```js
// Renderer wiring pins for the keyless STT boot-race banner
// (docs/plans/2026-08-09-stt-boot-race-repair.md). House convention: UI wiring
// is pinned by source-text (no renderer test runner in this repo).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ui = fs.readFileSync(path.resolve(__dirname, '../../../src/components/IagoInterface.tsx'), 'utf8');
const dts = fs.readFileSync(path.resolve(__dirname, '../../../src/types/electron.d.ts'), 'utf8');

describe('keyless STT boot-race banner (renderer)', () => {
    test('pull-on-mount + push subscription both present', () => {
        assert.match(ui, /getSttOpenAiKeyMissing\?\.\(\)/,
            'must pull current state on mount (the overlay can mount after the push fired)');
        assert.match(ui, /onSttOpenAiKeyMissing\?\.\(/,
            'must subscribe to live pushes');
    });

    test('banner renders on the shared warning surface with actionable copy', () => {
        const idx = ui.indexOf('Transcription needs an OpenAI API key');
        assert.notStrictEqual(idx, -1, 'banner title copy must exist');
        const region = ui.slice(Math.max(0, idx - 2500), idx + 2500);
        assert.match(region, /warning-banner-surface/,
            'must use the opacity-independent warning surface (stays legible at low overlay opacity)');
        assert.match(region, /Open Settings/, 'must offer a settings affordance');
        assert.match(region, /setSttKeyMissing\(false\)/, 'must be dismissable');
    });

    test('preload API declared for the renderer', () => {
        assert.match(dts, /onSttOpenAiKeyMissing: \(callback: \(data: \{ active: boolean \}\) => void\) => \(\) => void/);
        assert.match(dts, /getSttOpenAiKeyMissing: \(\) => Promise<boolean>/);
    });
});
```

```bash
node --test electron/audio/__tests__/SttOpenAiKeyMissingBannerUi.test.mjs
```

Expected: 3 tests, 3 fail.

- [ ] **Step 3: Declare the API — `src/types/electron.d.ts`**

After the line `onSttConfigChanged: (callback: (data: { configured: boolean; provider: string }) => void) => () => void` (keep the file's no-semicolon style):

```ts
  // Keyless STT boot-race banner (openai selected + no key + no gateway coverage)
  onSttOpenAiKeyMissing: (callback: (data: { active: boolean }) => void) => () => void
  getSttOpenAiKeyMissing: () => Promise<boolean>
```

- [ ] **Step 4: State + subscription — `src/components/IagoInterface.tsx`**

Insert directly after the `sttNotConfigured` useState/useEffect block (the one subscribing `onSttConfigChanged`, ~line 2028):

```tsx
  // Keyless STT boot-race banner: openai selected + no stored key + no OneCLI
  // gateway coverage => transcription is silently dead (keyless GoogleSTT
  // fallback). Main pushes only after the boot coverage answer resolves (or its
  // bounded wait expires); pull-on-mount so an overlay mounted after the push
  // still shows it.
  const [sttKeyMissing, setSttKeyMissing] = useState(false);
  useEffect(() => {
    let mounted = true;
    window.electronAPI
      ?.getSttOpenAiKeyMissing?.()
      .then((active: boolean) => {
        if (mounted) setSttKeyMissing(active);
      })
      .catch(() => {});
    const unsub = window.electronAPI?.onSttOpenAiKeyMissing?.(
      (data: { active: boolean }) => {
        if (mounted) setSttKeyMissing(data.active);
      },
    );
    return () => {
      mounted = false;
      unsub?.();
    };
  }, []);
```

- [ ] **Step 5: Banner JSX**

Insert directly after the closing `)}` of the `sttNotConfigured` banner block (the one titled "Transcription Not Configured", ~line 6390), as a sibling:

```tsx
              {/* Keyless STT boot-race banner (docs/plans/2026-08-09-stt-boot-race-repair.md):
                  OpenAI transcription selected but there is no API key and no OneCLI
                  gateway coverage — the keyless GoogleSTT fallback is silently dead.
                  Same opacity-independent surface as the banners above. */}
              {sttKeyMissing && (
                <div className="flex items-center justify-between mx-4 mt-3 mb-1 px-3.5 py-2.5 warning-banner-surface border rounded-[12px] shadow-sm relative no-drag group/stt-key-warning">
                  <div className="flex flex-col gap-1 pr-3">
                    <div className="flex items-center gap-2 text-[12.5px] text-orange-600 dark:text-orange-400/90 font-medium leading-tight">
                      <div className="shrink-0 p-1 bg-orange-500/20 rounded-full">
                        <svg
                          className="w-3.5 h-3.5 text-orange-600 dark:text-orange-400"
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            strokeWidth={2.5}
                            d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z"
                          />
                        </svg>
                      </div>
                      <span>Transcription needs an OpenAI API key</span>
                    </div>
                    <p className="text-[11px] overlay-text-secondary leading-snug pl-[26px]">
                      Add it in Settings → Audio to enable transcription.
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      onClick={() => {
                        window.electronAPI?.toggleSettingsWindow?.();
                      }}
                      className="px-3 py-1.5 rounded-lg warning-banner-button overlay-text-primary text-[11px] font-semibold transition-all active:scale-95 border shadow-sm"
                    >
                      Open Settings
                    </button>
                    <button
                      onClick={() => setSttKeyMissing(false)}
                      className="p-1.5 rounded-full hover:bg-black/5 dark:hover:bg-white/10 overlay-text-muted transition-colors absolute top-1 right-1 opacity-0 group-hover/stt-key-warning:opacity-100"
                      title="Dismiss"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              )}
```

(`sttKeyMissing` requires provider `openai` while `sttNotConfigured` requires provider `none` — mutually exclusive by construction, so no precedence guard is needed between them.)

- [ ] **Step 5b: Update the exact-count pins in `WarningBannerNeutralGlass.test.mjs`**

`electron/audio/__tests__/WarningBannerNeutralGlass.test.mjs` source-scans
`src/components/IagoInterface.tsx` and pins the EXACT occurrence counts of the shared
banner classes (currently 2 surfaces / 3 buttons). Step 5 adds the 3rd
`warning-banner-surface` and the 4th `warning-banner-button` (the dismiss `X` button
carries neither class), so without this edit the guard fails as a NEW failure in
Task 8's sweep. Replace exactly these two assertions (lines ~33-34):

```js
  assert.equal(tsx.split('warning-banner-surface').length - 1, 2, 'both banners use .warning-banner-surface');
  assert.equal(tsx.split('warning-banner-button').length - 1, 3, 'all three action buttons use .warning-banner-button');
```

with:

```js
  assert.equal(tsx.split('warning-banner-surface').length - 1, 3, 'all three banners use .warning-banner-surface');
  assert.equal(tsx.split('warning-banner-button').length - 1, 4, 'all four action buttons use .warning-banner-button');
```

Change NOTHING else in that file. Its color prohibitions are already satisfied by
Step 5's JSX: the banned literals are `bg-orange-500/10`, `bg-orange-500/15`, and
`text-orange-600/70` — the banner uses `bg-orange-500/20` and plain `text-orange-600`,
which match none of them.

- [ ] **Step 6: Run — must PASS; renderer typecheck must show no NEW errors**

```bash
node --test electron/audio/__tests__/SttOpenAiKeyMissingBannerUi.test.mjs   # expect: 3 pass
node --test electron/audio/__tests__/WarningBannerNeutralGlass.test.mjs     # expect: 3 pass (count pins updated in Step 5b)
BASE=/home/dan/code/iago/.worktrees/.the-usual-logs/stt-boot-race-repair/baselines
npx tsc --noEmit -p tsconfig.json > /tmp/renderer-tsc-after.txt 2>&1 || true
diff "$BASE/renderer-tsc-baseline.txt" /tmp/renderer-tsc-after.txt          # expect: no NEW error lines
```

- [ ] **Step 7: Commit**

```bash
git add src/types/electron.d.ts src/components/IagoInterface.tsx \
        electron/audio/__tests__/SttOpenAiKeyMissingBannerUi.test.mjs \
        electron/audio/__tests__/WarningBannerNeutralGlass.test.mjs
git commit -m "feat(ui): keyless transcription banner with pull-on-mount sync

Renders the stt-openai-key-missing state on the shared warning-banner surface
beside the existing Transcription Not Configured banner: actionable copy,
Open Settings affordance, dismissable, and pull-on-mount so an overlay
mounted after the push still shows it.

Updates WarningBannerNeutralGlass's exact-count pins (surfaces 2->3,
buttons 3->4) — that guard source-scans IagoInterface.tsx, so the new
banner must be counted in.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 8: Full WSL regression sweep (only NEW failures count)

**Files:** none (verification only; fix-forward commits allowed if a NEW failure is yours)

**Interfaces:**
- Consumes: the durable baselines from Tasks 1 and 7 under `/home/dan/code/iago/.worktrees/.the-usual-logs/stt-boot-race-repair/baselines/`: `audio-baseline-failures.txt`, `services-baseline-failures.txt`, `renderer-tsc-baseline.txt`.
- Produces: a green candidate for the Windows gate.

- [ ] **Step 1: Typecheck + rebuild**

```bash
cd /home/dan/code/iago/.worktrees/stt-boot-race-repair
git status --short            # expect: empty
npm run typecheck:electron    # expect: clean
npm run build:electron
BASE=/home/dan/code/iago/.worktrees/.the-usual-logs/stt-boot-race-repair/baselines
ls "$BASE/audio-baseline-failures.txt" "$BASE/services-baseline-failures.txt" "$BASE/renderer-tsc-baseline.txt"
# ALL three must exist (captured by Tasks 1 and 7). If any is missing, HALT and report —
# NEVER recapture a baseline post-change (it would mask regressions introduced by Tasks 2-7).
```

- [ ] **Step 2: Audio suite vs baseline**

```bash
node --test 'electron/audio/__tests__/**/*.test.mjs' > /tmp/audio-after.tap 2>&1 || true
grep '^not ok' /tmp/audio-after.tap | sed 's/^not ok [0-9]* - //' | sort > /tmp/audio-after-failures.txt
comm -13 "$BASE/audio-baseline-failures.txt" /tmp/audio-after-failures.txt
```

PASS criterion: the `comm` output is **empty** (no NEW failing names). If a new name appears, fix it (or your change) before proceeding; commit fixes with conventional messages + trailer.

- [ ] **Step 3: Services/llm/update sweep vs baseline (never `--test-force-exit` here)**

```bash
files=$(find electron/services/__tests__ -name '*.test.mjs' ! -name 'IntelligenceEngineScreenContext.test.mjs' | sort)
node --test $files 'electron/llm/__tests__/**/*.test.mjs' 'electron/llm/codeVerification/__tests__/**/*.test.mjs' 'electron/update/**/*.test.mjs' > /tmp/services-after.tap 2>&1 || true
grep '^not ok' /tmp/services-after.tap | sed 's/^not ok [0-9]* - //' | sort > /tmp/services-after-failures.txt
comm -13 "$BASE/services-baseline-failures.txt" /tmp/services-after-failures.txt
```

PASS criterion: empty. NOTE: the Task 1 baseline covered only `electron/services`; if this wider sweep surfaces pre-existing llm/update failures, verify each is also failing on `main` (`git stash` not needed — check the name against `main` by running just that file on a temp worktree ONLY if in doubt) and treat main-failing names as baseline.

```bash
node --test --test-force-exit electron/services/__tests__/IntelligenceEngineScreenContext.test.mjs   # run alone; expect pass
```

- [ ] **Step 4: Renderer typecheck (Tasks 6-7 touched preload/renderer)**

```bash
npx tsc --noEmit -p tsconfig.json > /tmp/renderer-tsc-final.txt 2>&1 || true
diff "$BASE/renderer-tsc-baseline.txt" /tmp/renderer-tsc-final.txt   # expect: no NEW error lines
```

---

### Task 9: MANDATORY Windows fixture-smoke gate (`-Stt openai`)

Runs on **Windows** (never WSL) against the build checkout `%TEMP%\iago-build` (`/mnt/c/Users/dan/AppData/Local/Temp/iago-build` from WSL), driven via `powershell.exe`. Landing criterion (from the branch's own checklist): the EARLY scenario passes with **zero `stage:'stt'` error lines** — the boot race is closed by design; ANY stt auth error with the stored key is a regression: FAIL and escalate, do NOT loop re-runs.

**Files:** none in the repo (verification only)

**Interfaces:**
- Consumes: the branch tip SHA (candidate); the Windows checkout whose `origin` is `\\wsl.localhost\Ubuntu\home\dan\code\iago`.
- Produces: PASS/FAIL evidence: `%TEMP%\iago-fixture-dnd-smoke.jsonl` + `%TEMP%\iago-dev-out-dnd-smoke.log`.

- [ ] **Step 1: Resolve the candidate and sync the Windows checkout**

```bash
CAND=$(git -C /home/dan/code/iago/.worktrees/stt-boot-race-repair rev-parse HEAD) && echo "$CAND"

# If the checkout is missing, clone it first (one-time):
ls /mnt/c/Users/dan/AppData/Local/Temp/iago-build/package.json 2>/dev/null || \
  powershell.exe -NoProfile -ExecutionPolicy Bypass -Command \
    "git clone \\\\wsl.localhost\\Ubuntu\\home\\dan\\code\\iago \"\$env:TEMP\\iago-build\""

powershell.exe -NoProfile -ExecutionPolicy Bypass -Command \
  "cd \"\$env:TEMP\\iago-build\"; git fetch origin '+refs/heads/*:refs/remotes/origin/*'; git reset --hard $CAND; git log --oneline -1"
```

Expected: the last line printed is the candidate SHA's subject. (PowerShell refuses UNC working directories — the `cd \"$env:TEMP\iago-build\"` inside `-Command` is load-bearing.)

Gateway preflight (verified alive 2026-08-09 — but perishable machine state, so re-check now; ledger A5/A6):

```bash
powershell.exe -NoProfile -Command "Invoke-RestMethod http://127.0.0.1:10254/v1/health -TimeoutSec 10"
# expect: status ok — if unreachable, HALT per the gate-cannot-run rule in Step 4.
```

- [ ] **Step 2: Ensure dependencies + pre-check the stale-native-binary pitfall**

```bash
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command \
  "cd \"\$env:TEMP\\iago-build\"; if (-not (Test-Path node_modules)) { npm install }"
```

(Use a generous timeout — `npm install` can take minutes.) Known pitfall (AGENTS.md): a stale native binary shadows the Electron-ABI prebuilt. If the run in Step 3 fails with `not a valid Win32 application` / a `better-sqlite3` (or `keytar`) load failure, apply the documented fix — kill stray `Iago.exe`/`electron.exe` processes first, then copy the prebuilt over the stale build output:

```bash
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command \
  "Get-Process Iago,electron -ErrorAction SilentlyContinue | Stop-Process -Force; \
   cd \"\$env:TEMP\\iago-build\\node_modules\\better-sqlite3\"; \
   Copy-Item (Get-ChildItem bin\\win32-x64-*\\better_sqlite3.node | Select-Object -First 1 -ExpandProperty FullName) build\\Release\\better_sqlite3.node -Force"
```

(Adjust the module path if the failing module is `keytar` instead; same bin→build/Release copy trick.)

- [ ] **Step 2b: Establish the stale-key precondition — clear BOTH fixture stores now (ledger A6 — FALSIFIED, repaired here)**

Why this is mandatory at gate time: a **live** `OPENAI_API_KEY` is set at User scope on
the gate machine, and the harness seeds a store from the process environment **only when
the store field is empty** (`FixtureRun.ts` `seedFixtureSttCredentialsFromEnv`, guard
`if (envValue && !seed.get())` at ~:170) into safeStorage files at each store's root
(`credentials.enc`, `credentials.fallback.enc`, `credentials.salt`).
`scripts/fixture-smoke.ps1` deletes only its four log files and NEVER cleans the stores,
so store contents persist across runs. The 2026-08-09 observation that both stores
(`%TEMP%\iago-fixture-userdata`, `...-discovery`) were empty is perishable machine state
— exactly like the gateway preflight above — and any intermediate bare harness run since
then would have permanently seeded the LIVE key. With a live key in the store, Step 3's
per-process stale override is inert (seeding skips non-empty fields) and every Step 4
check goes vacuously green: a live key succeeds even on an ungated direct connect, so
"zero `stage:'stt'` errors" would prove nothing. The EARLY criterion is only meaningful
with a STALE key in the store. So re-establish the precondition now by clearing the
credential files from BOTH fixture stores (fixture-only stores; seeding rebuilds them on
the next run):

```bash
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command \
  "Remove-Item \"\$env:TEMP\\iago-fixture-userdata\\credentials.enc\", \
     \"\$env:TEMP\\iago-fixture-userdata\\credentials.fallback.enc\", \
     \"\$env:TEMP\\iago-fixture-userdata\\credentials.salt\", \
     \"\$env:TEMP\\iago-fixture-userdata-discovery\\credentials.enc\", \
     \"\$env:TEMP\\iago-fixture-userdata-discovery\\credentials.fallback.enc\", \
     \"\$env:TEMP\\iago-fixture-userdata-discovery\\credentials.salt\" \
     -Force -ErrorAction SilentlyContinue; \
   (Get-ChildItem \"\$env:TEMP\\iago-fixture-userdata\", \"\$env:TEMP\\iago-fixture-userdata-discovery\" \
     -Filter 'credentials*' -ErrorAction SilentlyContinue | Measure-Object).Count"
# expect: 0 — both stores hold no credentials files, so Step 3's per-process stale
# key is deterministically what seeding writes into them. If non-zero, HALT: a
# credentials file survived deletion (locked by a stray Iago.exe/electron.exe —
# kill them with Step 2's Stop-Process command and re-run this step).
```

Step 3 then sets a per-process, deliberately-invalid stale-format key for the harness
run; seeding reproduces the original QA scenario (stale stored key + gateway coverage
⇒ the deferred first connect must ride the gateway placeholder and never burn an auth
attempt). The override lives in Step 3's command; never modify the User-scope variable
itself.



- [ ] **Step 3: Run the gate (long-running: ~2-4 min per scenario; use a 900s+ timeout)**

```bash
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command \
  "cd \"\$env:TEMP\\iago-build\"; \$env:OPENAI_API_KEY='sk-fixture-stale-deliberately-invalid-0000'; npm run test:fixture-smoke -- -Stt openai"
```

- [ ] **Step 4: Evaluate against the landing criterion**

```bash
L=/mnt/c/Users/dan/AppData/Local/Temp/iago-fixture-dnd-smoke.jsonl
grep -c '"stage":"stt"' "$L"                              # MUST be 0
grep -o '"resolvedSttProvider":"[^"]*"' "$L" | head -1    # MUST be "openai" (else the run proves nothing)
grep -o '"openAiSttKey":[a-z]*' "$L" | head -1            # MUST be true (the deliberately-stale key seeded per Steps 2b/3)
grep -nE 'Deferring first connect|Gateway coverage (settled|still pending)|OneCLIGateway\] coverage complete|routed via OneCLI gateway' \
  /mnt/c/Users/dan/AppData/Local/Temp/iago-dev-out-dnd-smoke.log
```

PASS: script exit 0 AND zero `stage:"stt"` lines AND provider/key preconditions hold. Expected log evidence: either the construction-time route (`[STT] OpenAI streaming STT routed via OneCLI gateway`) or the deferral pair (`Deferring first connect up to 3000ms...` then `Gateway coverage settled — connecting (gateway)`).

Escalation rules (verbatim policy from the checklist):
- ANY `stage:'stt'` auth error with the stored key present → **FAIL, HALT, report** — do not loop re-runs.
- Sole exception: log shows `Gateway coverage still pending after bounded wait — connecting (direct)` AND `[OneCLIGateway] coverage complete` appears more than 3s after the first connect attempt → the pass exceeded the bound on this hardware; re-run ONCE, then escalate with timing evidence if it persists.
- If only the discovery leg fails and its JSONL (`%TEMP%\iago-fixture-discovery.jsonl`) shows a keyless discovery store (`openAiSttKey: false` in its `run_start`), that is the documented store-state trap, not a code failure: seed the key state to match (the stores persist across runs) and re-run the gate; alternatively run the EARLY leg with `-SkipDiscovery` **only** to isolate the diagnosis — the merge decision still requires the full invocation to exit 0.
- If the gate cannot be run at all (no gateway coverage available on the machine, missing fixture key seeding), HALT and report — the merge gate is mandatory and must not be waived.
- If any NON-stt stage fails with OpenAI auth errors traceable to the deliberately-stale seeded key, the single-key assumption broke: HALT and report with the failing stage lines. Do NOT swap in the live key to force a green — a live-key run cannot prove the boot race is closed (any ungated direct connect would silently succeed).

---

### Task 10: Merge to `main` (fast-forward only) — leave everything else in place

**Files:** none (git only). Runs from the PRIMARY checkout, not the worktree.

**Interfaces:**
- Consumes: green Task 8 + Task 9 on the current branch tip.
- Produces: `main` fast-forwarded to the branch tip. Nothing deleted, nothing pushed.

- [ ] **Step 1: Preconditions**

```bash
cd /home/dan/code/iago
git status --short
# expect exactly: " M AGENTS.md" (the user's local edit — do NOT stage, commit, stash, or touch it)
git log --oneline -1 stt-boot-race-repair    # the verified candidate
git merge-base --is-ancestor main stt-boot-race-repair && echo FF-OK
```

Expected: `FF-OK`. If not (main moved since Task 1): go back to the worktree, `git rebase main`, re-run Task 8 AND Task 9 on the new tip, then return here. Never merge an unverified tip.

- [ ] **Step 2: Fast-forward merge**

```bash
git merge --ff-only stt-boot-race-repair
git log --oneline -3    # main is now at the branch tip
```

(The branch's touched files do not include `AGENTS.md`, so the user's dirty file is untouched by the fast-forward.)

- [ ] **Step 3: Post-merge hygiene check — and STOP**

```bash
git status --short       # expect: still exactly " M AGENTS.md"
git branch --list 'stt-*'
# expect: stt-boot-race-repair AND stt-gateway-boot-race both still present
ls -d .worktrees/stt-gateway-boot-race .worktrees/stt-boot-race-repair   # both still present
```

Do **not** push. Do **not** delete any branch or worktree — the user cleans up after verifying.

---

## Verification summary (what proves the user story)

1. **Behavioral unit level:** `OneCLISttBootDeferral.test.mjs` (kept + extended) proves the first connect waits for the pushed route, that mid-deferral setters coalesce into exactly one socket (council interleaving i), and — behaviorally — that the deferral path never logs key material. `OneCLIGatewayService.test.mjs` proves `awaitCoverage` is bounded/early-resolving/pass-preserving and `isCoverageSettled` agrees with it. `OpenAIRealtimeGAProtocol.test.mjs` continues to pin live key-rotation behavior.
2. **Wiring level (house source-text convention for main.ts/renderer):** `SttSyncConstructionGuard.test.mjs` pins synchronous construction (council interleaving ii) and the synchronous hook arming; `SttOpenAiKeyMissingBanner.test.mjs` + `SttOpenAiKeyMissingBannerUi.test.mjs` pin the banner's answer-gated, idempotent, meeting-surfaces-only emission, its key-apply + clear-on-key-save path (`await appState.reconfigureSttProvider()` ordered before re-evaluation — ledger A7), and the renderer's pull-on-mount + dismissable banner. The regression sweeps prove no existing suite regressed (NEW-failures-only vs Task 1 baselines).
3. **Production outcome level:** `npm run test:fixture-smoke -- -Stt openai` on Windows with the stale stored key must pass with **zero `stage:'stt'` errors** — a real end-to-end run against the real gateway; no stubs or fakes stand in for the outcome (test fakes are used only for the wait/probe seams the service constructor already exposes). The keyless banner is real production code driven by the real coverage answer; its automated coverage is the wiring pins plus the behavioral service tests of its trigger primitive (`awaitCoverage`), and it is user-verifiable by booting keyless with the gateway stopped.

Residual behavior note (explicit spec decision, not a gap): when the gateway IS covered but the user is keyless and coverage resolved after prewarm, the spec's decision table says "covered → nothing" (no banner, push owns routing); the keyless GoogleSTT instance in that corner behaves exactly as on `main` today. The banner deliberately targets only the not-covered + no-key corner the spec names.

Gate-time residuals (accepted, measured by Task 9 — load-bearing ledger 2026-08-09): (1) whether the coverage pass settles inside the 3000 ms bound on the gate machine — the read-only HTTP legs measured 28–117 ms (25–100x headroom), but the full pass including the realtime-WS probe is only measurable by the gate itself; Task 9's bound-exceeded escalation is the pre-planned contingency. (2) A bound-expiry direct connect can backoff-retry the stale key until the push lands — the same FAIL/escalation rules cover it. Static closure of every boot-window auth path was verified by exhaustive call-path audit (ledger A4): the class has exactly two auth sites (WS handshake, REST upload) and every raw `_connectWs` caller is gated or inherently post-gate under the planned Tasks 3-4 edits.

## Self-review record (author)

- **Spec coverage:** council fix #1 (setter bypass, both setters) → Task 4; #2 (amputation, revert-not-guard) → Task 2 + synchronous re-arm Task 3; #3 (user-visible error: resolve-gated, no-double-fire, clear-on-key-save, off the existing onStatusChange hook + the kept awaitCoverage primitive, no async construction re-introduced) → Tasks 6-7; #4 (regression tests for interleavings i and ii; keep/adapt OneCLISttBootDeferral; replace fragile regex where practical) → Tasks 2, 4, 5 (the branch's three whitespace-exact main.ts regexes are deleted by the Task 2 revert; replacement pins are tolerant); #5 (rebase with the one known conflict, keep plan doc, merge only when green) → Tasks 1, 2 (status note), 9, 10. Windows gate + WSL unit tests + no-push + no-deletion constraints → Global Constraints, Tasks 8-10.
- **No silent deferrals (1b):** every requirement lands as production behavior in these tasks; no stubs/mocks stand in for user-facing outcomes (test doubles exist only inside unit tests). The one intentionally-uncovered corner (covered + keyless) is the spec's explicit "covered → nothing" arm, recorded above as a decision echo, not moved to future work.
- **Placeholder scan:** no TBD/TODO/"add validation"/"similar to Task N" items; every code step shows the code; commands carry expected outputs.
- **Type consistency:** `isCoverageSettled(): boolean` (Tasks 3/6 consistent); `evaluateSttOpenAiKeyMissing()` / `getSttOpenAiKeyMissing()` / channel `'stt-openai-key-missing'` / payload `{ active: boolean }` / preload `onSttOpenAiKeyMissing`/`getSttOpenAiKeyMissing` are identical across Tasks 6, 7 and both test files; `_connectWsGated()` spelling matches the class; constructor 4-arg order `(effectiveSttKey, baseUrl, sttGatewayTransport, hook)` matches `d8df88a`'s signature.
- **Load-bearing validation (2026-08-09):** 12 assumptions adjudicated — 8 verified, 2 falsified (repaired in this plan), 2 acceptable (ledger: `/home/dan/code/iago/.worktrees/.the-usual-logs/stt-boot-race-repair/load-bearing-ledger.md`). Falsified + repaired: A6 (fixture stores empty + live env key on the gate machine → Task 9 gained the gateway preflight, Step 2b stale-key seeding via per-process env override, and a no-live-key-substitution escalation rule) and A7 (persist-only key save never restores transcription → Task 6's save handler now applies the key via `await appState.reconfigureSttProvider()` before re-evaluating the banner, with the wiring test pinning the order). A10 eliminated (durable baselines under the logs dir, HALT-if-missing in Task 8). Verified by sandbox replay (rebase/revert/anchor-window/log-literals), read-only Windows probes (PS bridge, wsl.localhost fetch path, natives, gateway health), and exhaustive static audits (connect-path gating, banner predicate mirror, banner visibility class: guaranteed at meeting start). Residual gate-time questions (coverage-pass timing vs the 3000 ms bound; bound-expiry backoff) are measured by Task 9 with pre-planned escalations.
