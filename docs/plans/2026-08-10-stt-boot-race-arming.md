# STT Boot-Race Coverage-Settled Semantics Fix + Landing Implementation Plan

> **For agentic workers:** This plan is executed task-by-task by the
> workflow's execute stage: a fresh implementer per task, with a spec +
> quality review after each task. Steps use checkbox (`- [ ]`) syntax
> for tracking.

**Goal:** Fix the "settled" semantics gap in the STT gateway boot-race work (an early
not-detected detection pass must not count as coverage-settled during the boot window),
re-run the mandatory Windows fixture gate against a correctly-synced build checkout, and
land the entire boot-race work onto local `main`.

**Architecture:** All production changes live in `electron/services/OneCLIGatewayService.ts`:
"coverage settled" becomes *mode-off OR a completed pass that FOUND the gateway OR the boot
detection window has elapsed* (instead of *any completed pass*), applied identically to
`isCoverageSettled()` and `awaitCoverage()`; plus a fast reprobe cadence while the boot
window is open so a daemon that is still starting is caught in seconds, not 30s. The
existing consumers in `electron/main.ts` and `electron/audio/OpenAIStreamingSTT.ts` are
untouched (one comment line updated) — the new semantics flow through the existing
`isCoverageSettled()` gate and `awaitCoverage()` hook automatically.

**Tech Stack:** Electron + TypeScript (esbuild transpile via `scripts/build-electron.js`),
`node:test` + `node:assert/strict` `.test.mjs` suites importing compiled JS from
`dist-electron/`, Windows fixture-smoke gate via `scripts/fixture-smoke.ps1` driven from
WSL through `powershell.exe`.

## Global Constraints

- **Repo root (worktree for ALL tasks except Task 7):** `/home/dan/code/iago/.worktrees/stt-boot-race-arming`, branch `stt-boot-race-arming` (based on current main `304b151`). Task 7 operates on `/home/dan/code/iago` (branch `main`).
- **No pushes to any remote.** The final landing is a LOCAL merge into `main` in `/home/dan/code/iago` only.
- **Commit message convention:** Conventional-Commits subject (`fix(stt):`, `test(stt):`, `docs:`, …), prose body, then verbatim footer:

  ```
  🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

  Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
  ```
- **Minimal diff.** This is a surgical semantics fix plus tests — not a redesign. Do NOT reintroduce the amputated async-`createSTTProvider` pattern; do NOT make the deferral fire on later (post-boot-window) reconstructions; preserve the bounded 3s worst case per first connect; keep `mode === 'off'` immediately-settled (no deferral by policy).
- **NEVER run plain `npm test` in WSL** — it never terminates (`IntelligenceEngineScreenContext.test.mjs` leaks handles). Use the sweep protocol in Task 5. There is no lint script in this repo; do not claim "lint passes".
- **WSL is edit+unit-test only; the fixture gate runs on Windows** in `%TEMP%\iago-build` via `powershell.exe` (Task 6). Always `npm run build:electron` before running any `.test.mjs` after editing `.ts` files.
- **Pre-existing unit failures are NOT yours to fix:** baseline is 9 audio + 78 services + 32 llm failing names (recorded in `baselines/` — the spec's "27" figure is not supported by any artifact; the verified baseline is these files). The llm baseline was captured at validation time from the plain-main control (`baseline-main` @ `99eb87f`, byte-identical to the candidate tree's llm failures — `$LOGS/reports/V5.md`) and already lives at `$LOGS/baselines/llm-baseline-failures.txt`. Criterion everywhere: **no NEW failing test names**.
- `/home/dan/code/iago` has an uncommitted `AGENTS.md` modification. **Never stage, commit, or revert it.**
- Leave branches `stt-boot-race-repair`, `boot-race-landing`, `stt-gateway-boot-race` and their worktrees, and the `baseline-main` worktree, in place for the user.
- README.md is the only end-user markdown doc; this plan under `docs/plans/` is a working/agent doc (fine). No other new markdown docs.
- Logs/evidence directory for this run: `/home/dan/code/iago/.worktrees/.the-usual-logs/stt-boot-race-arming/` (referred to below as `$LOGS`).

---

## Context: verified root cause (read this before Task 2)

The spec's root-cause narrative was **verified against the code and both captured logs and
is partially REFUTED**. Full evidence: `$LOGS/reports/code-root-cause.md`,
`$LOGS/reports/logs-comparison.md`, `$LOGS/reports/tests-and-gate.md`. Summary:

1. **The sticky-settled mechanism is real.** `passCompleted` is set in `redetect()`'s
   `.finally()` (`OneCLIGatewayService.ts:185-193` on the candidate tree), so it flips true
   when a pass *terminates regardless of outcome* — including a "not detected" pass while
   the daemon may still be starting — and is never reset. `isCoverageSettled()`
   (`:231-233`) returns `this.mode === 'off' || this.passCompleted`, and `awaitCoverage()`
   (`:196-222`) resolves `true` immediately once `passCompleted` is true.
2. **But the spec's boot sequence cannot occur:** there is no `await`/yield point in
   `initializeApp()` between `AppState.getInstance()` (`main.ts:7979`, whose ctor starts
   the one boot detection pass) and `appState.prewarmSttProviders()` (`main.ts:8079`).
   `passCompleted` is a microtask assignment, so it is **provably false at prewarm** — on
   `auto`/`on` mode the deferral hook IS armed at boot construction.
3. **The prior "healthy run with 4 errors and no deferral line" was a gate-infrastructure
   failure, not a code failure:** the Windows build checkout `%TEMP%\iago-build` was on
   plain `main @ 304b151`; its compiled bundle contains **zero** occurrences of
   `Deferring first connect` — the feature was absent from the binary. Both runs had
   near-identical boot ordering. (The "skewed" 0-error run was additionally confounded: a
   real key was seeded and better_sqlite3 was broken.)
4. **The genuine residual defects this plan fixes:**
   - After an early not-detected pass, `isCoverageSettled()` is sticky-true forever, so any
     STT construction *after* that pass but still in the boot window never gets the hook,
     and `awaitCoverage()` resolves `true` ("settled") even though the daemon may be
     seconds from coming up — the suspenders mechanism is dead in exactly that window.
   - After a not-detected boot pass, the reprobe ladder waits 30s (30→60→…→300s cap)
     before looking again, so a daemon that finishes starting a few seconds after the app
     connects nothing until the ladder fires.
5. **Consumers of the changed semantics** (both stay unchanged in code):
   - `main.ts:2820-2827` — hook arming: `gatewayCoverageSettled = !isDefaultSttEndpoint || sttGatewayTransport !== null || oneCliGw.isCoverageSettled();` then 4th ctor arg `gatewayCoverageSettled ? null : (timeoutMs) => oneCliGw.awaitCoverage(timeoutMs)`.
   - `main.ts:1028-1031` — keyless banner arming: `void oneCliGateway.awaitCoverage(STT_GATEWAY_COVERAGE_WAIT_MS).then(() => { this.sttCoverageAnswerDue = true; this.evaluateSttOpenAiKeyMissing(); });` — **ignores the resolved boolean**, so returning `false` after a not-detected in-window pass does not change banner timing.
6. **Load-bearing validation (post-planning, 2026-08-10) verified the plan's key premises**
   (ledger: `$LOGS/load-bearing-ledger.md`; evidence `$LOGS/reports/V1.md`–`V6.md`):
   the exact Task-1 merge pair is conflict-free and reproduces the examined tree (result
   tree `34a118e`); the onStatusChange belt DOES re-route live, already-connected STT
   instances — route is read at every connect attempt, and a stale-key-direct instance's
   401→backoff loop (1s·2ⁿ≤30s) picks up the pushed gateway transport within the pending
   backoff; `fetchJson` resolves a 503 as a not-detected pass; `npm start` rebuilds
   `dist-electron` unconditionally (no stale-bundle door in the gate driver); node
   v22.21.1 expands the sweep's quoted globs; both fixture userdata dirs still hold the
   stale `sk-fixtu…0000` key (unmodified since 2026-08-10T06:59Z).

---

### Task 1: Bring the boot-race work onto the arming branch

**Files:**
- Modify: (merge) entire candidate tree — `git merge stt-boot-race-repair` into branch `stt-boot-race-arming`
- No hand-edits in this task.

**Interfaces:**
- Consumes: branch `stt-boot-race-repair` @ `1d20eed` (the boot-race candidate), branch `stt-boot-race-arming` @ `304b151` (current main).
- Produces: a single tree = current main + boot-race work. Later tasks rely on: `OneCLIGatewayService.isCoverageSettled(): boolean`, `awaitCoverage(timeoutMs: number): Promise<boolean>`, `OpenAIStreamingSTT` 4-arg constructor with `gatewayCoverageWait?: ((timeoutMs: number) => Promise<boolean>) | null`, the 6 boot-race test files, and `scripts/fix-native-prebuilts.js` + the `pretest:fixture-smoke` hook (from main's `304b151`).

- [ ] **Step 1: Confirm clean starting state**

```bash
cd /home/dan/code/iago/.worktrees/stt-boot-race-arming
git status --short            # expect: empty (or only docs/plans/2026-08-10-stt-boot-race-arming.md already committed)
git log --oneline -1          # expect the plan commit or 304b151
git rev-parse stt-boot-race-repair   # expect 1d20eed83e58eeac934a635beeef4fe96c33915b
```

- [ ] **Step 2: Merge the candidate branch**

The exact Task-1 pair was dry-run verified at validation time (`$LOGS/reports/V1.md`):
`git merge-tree --write-tree stt-boot-race-arming stt-boot-race-repair` → zero conflicts,
result tree `34a118e`, with `electron/**` + `src/**` byte-identical to the examined
`boot-race-landing` @ `687abc3` and all Task 3/4 line anchors re-verified on the result
tree. Additional docs-only commits on the arming branch (e.g. this plan file) do not
affect that result (the candidate touches no `docs/plans/` path). Expect a clean merge:

```bash
git merge --no-ff stt-boot-race-repair -m "Merge branch 'stt-boot-race-repair' into stt-boot-race-arming

Brings the boot-race candidate (awaitCoverage/isCoverageSettled, bounded
first-connect deferral, keyless banner, 6 test files) onto a base that
includes main's 304b151 native-prebuilt guard, so the Windows fixture gate
runs with pretest:fixture-smoke armed.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

Expected: `Merge made by the 'ort' strategy.` with ~16 files changed, no conflicts.
If a conflict occurs anyway, STOP and report — do not hand-resolve without evidence.

- [ ] **Step 3: Verify the merged tree has both sides**

```bash
grep -n "isCoverageSettled\|awaitCoverage\|passCompleted" electron/services/OneCLIGatewayService.ts | head -5   # expect hits
grep -n "gatewayCoverageWait" electron/audio/OpenAIStreamingSTT.ts | head -3                                    # expect hits
ls scripts/fix-native-prebuilts.js                                                                              # expect exists
grep -n "pretest:fixture-smoke" package.json                                                                    # expect 1 hit
```

- [ ] **Step 4: Build and run the 6 boot-race test files (must be green)**

```bash
npm run build:electron
node --test electron/audio/__tests__/OneCLISttBootDeferral.test.mjs \
  electron/audio/__tests__/SttSyncConstructionGuard.test.mjs \
  electron/audio/__tests__/SttOpenAiKeyMissingBannerUi.test.mjs \
  electron/audio/__tests__/WarningBannerNeutralGlass.test.mjs \
  electron/services/__tests__/OneCLIGatewayService.test.mjs \
  electron/services/__tests__/SttOpenAiKeyMissingBanner.test.mjs
```

Expected: `# fail 0` (all ~50 branch tests plus the pre-existing tests in
`OneCLIGatewayService.test.mjs` pass).

- [ ] **Step 5: Seed the baseline files for later sweeps**

```bash
mkdir -p /home/dan/code/iago/.worktrees/.the-usual-logs/stt-boot-race-arming/baselines
cp /home/dan/code/iago/.worktrees/.the-usual-logs/stt-boot-race-repair/baselines/audio-baseline-failures.txt \
   /home/dan/code/iago/.worktrees/.the-usual-logs/stt-boot-race-repair/baselines/services-baseline-failures.txt \
   /home/dan/code/iago/.worktrees/.the-usual-logs/stt-boot-race-arming/baselines/
# The services baseline was written with '#' escaped as '\#'; normalize once now:
sed -i 's/\\#/#/g' /home/dan/code/iago/.worktrees/.the-usual-logs/stt-boot-race-arming/baselines/*.txt
# The llm baseline is ALREADY seeded (captured at validation time from the plain-main
# control baseline-main @ 99eb87f — see $LOGS/reports/V5.md); just confirm it exists:
ls /home/dan/code/iago/.worktrees/.the-usual-logs/stt-boot-race-arming/baselines/llm-baseline-failures.txt
```

(No commit for step 5 — baselines live outside the repo tree.)

---

### Task 2: Regression tests for the new "settled" semantics (RED)

**Files:**
- Modify: `electron/services/__tests__/OneCLIGatewayService.test.mjs` (the two describes added by the candidate branch: `awaitCoverage (boot-race bounded wait)` and `isCoverageSettled (synchronous companion to awaitCoverage)`)

**Interfaces:**
- Consumes: existing helpers in the same file — `startMockDashboard()`, `makeService()`, `FAKE_CA`, and the compiled `OneCLIGatewayService` from `dist-electron/electron/services/OneCLIGatewayService.js`.
- Produces: behavioral tests that Task 3 must make pass. They encode the new ctor-deps options `bootCoverageWindowMs?: number` (Task 3) — the tests are the contract for that option's name and semantics.

House rules for this file: `node:test` + `node:assert/strict`, NO mocking library, NO fake
timers, dependency injection through the ctor deps bag, timing asserted with real
`Date.now()` deltas. Match the local indentation of each describe you edit.

- [ ] **Step 1: Replace the old sticky-semantics test in the `isCoverageSettled` describe**

In `electron/services/__tests__/OneCLIGatewayService.test.mjs`, find this test (4-space
indent block inside `describe('isCoverageSettled (synchronous companion to awaitCoverage)')`):

```js
    test('sticky true after the first pass completes, agreeing with awaitCoverage', async () => {
        // Unreachable dashboard: the pass completes fast as not-detected.
        const svc = new OneCLIGatewayService({ scheduleTimers: false });
        svc.configure({ mode: 'auto', dashboardUrl: 'http://127.0.0.1:1' });
        await svc.redetect();
        assert.strictEqual(svc.isCoverageSettled(), true);
        assert.strictEqual(await svc.awaitCoverage(50), true);
    });
```

Replace it with these three tests (the first is the spec-mandated regression test):

```js
    test('REGRESSION: an early not-detected pass does NOT settle coverage while the boot window is open', async () => {
        // Unreachable dashboard: the pass completes fast as not-detected — but the
        // daemon may simply still be starting, so this must stay provisional.
        const svc = new OneCLIGatewayService({ scheduleTimers: false, bootCoverageWindowMs: 60_000 });
        svc.configure({ mode: 'auto', dashboardUrl: 'http://127.0.0.1:1' });
        await svc.redetect();
        assert.strictEqual(svc.isCoverageSettled(), false,
            'a pass that found nothing inside the boot window must not count as settled');
        assert.strictEqual(await svc.awaitCoverage(50), false,
            'awaitCoverage agrees: the answer is still provisional');
    });

    test('settled (sticky) once a completed pass FOUND the gateway, agreeing with awaitCoverage', async () => {
        const { server, url } = await startMockDashboard();
        try {
            const svc = makeService();
            svc.configure({ mode: 'auto', dashboardUrl: url });
            await svc.redetect();
            assert.strictEqual(svc.isCoverageSettled(), true);
            assert.strictEqual(await svc.awaitCoverage(50), true);
        } finally {
            server.close();
        }
    });

    test('settled once the boot detection window has elapsed, even when nothing was ever found', async () => {
        const svc = new OneCLIGatewayService({ scheduleTimers: false, bootCoverageWindowMs: 0 });
        svc.configure({ mode: 'auto', dashboardUrl: 'http://127.0.0.1:1' });
        assert.strictEqual(svc.isCoverageSettled(), true, 'window elapsed: gateway treated as absent by policy');
        assert.strictEqual(await svc.awaitCoverage(50), true);
        await svc.redetect();
        assert.strictEqual(svc.isCoverageSettled(), true, 'still settled after a post-window not-detected pass');
    });
```

- [ ] **Step 2: Add the in-flight-pass regression to the `awaitCoverage` describe**

Inside `describe('awaitCoverage (boot-race bounded wait)', ...)`, add (match that
describe's existing indentation):

```js
  test('resolves false when the in-flight pass completes not-detected inside the boot window', async () => {
    const svc = new OneCLIGatewayService({ scheduleTimers: false, bootCoverageWindowMs: 60_000 });
    svc.configure({ mode: 'auto', dashboardUrl: 'http://127.0.0.1:1' });
    const pass = svc.redetect();                 // in flight (unreachable dashboard, completes not-detected)
    const waiting = svc.awaitCoverage(30_000);   // parked on the in-flight pass
    assert.strictEqual(await waiting, false,
        'pass completed not-detected within the window: provisional, not settled');
    await pass;
    assert.strictEqual(svc.isCoverageSettled(), false, 'synchronous companion agrees');
  });
```

- [ ] **Step 3: Reconcile the existing sticky awaitCoverage test**

Locate the existing test named `after a completed pass resolves immediately true (sticky —
reprobes never re-arm the wait)` in the `awaitCoverage` describe. **Verified at validation
time (`$LOGS/reports/V4.md`): its arrange uses a healthy `startMockDashboard()` +
`makeService({ ws: true })` — a detected pass — so it remains valid under the new
semantics; only rename it to
`'after a completed DETECTED pass resolves immediately true (sticky — reprobes never re-arm the wait)'`.**
(Fallback, only if the file unexpectedly differs: an unreachable-dashboard arrange would
need this rewrite, keeping its assert shape:)

```js
  test('after a completed DETECTED pass resolves immediately true (sticky — reprobes never re-arm the wait)', async () => {
    const { server, url } = await startMockDashboard();
    try {
      const svc = makeService();
      svc.configure({ mode: 'auto', dashboardUrl: url });
      await svc.redetect();
      const t0 = Date.now();
      assert.strictEqual(await svc.awaitCoverage(30_000), true);
      assert.ok(Date.now() - t0 < 1_000, 'resolved immediately, not by timeout');
    } finally {
      server.close();
    }
  });
```

- [ ] **Step 4: Run the file — verify the new tests FAIL for the right reason**

```bash
cd /home/dan/code/iago/.worktrees/stt-boot-race-arming
npm run build:electron
node --test electron/services/__tests__/OneCLIGatewayService.test.mjs
```

Expected: FAIL. The three not-yet-implemented behaviors fail with assertion errors like
`Expected values to be strictly equal: true !== false` (old code settles on any completed
pass, and the ctor silently ignores the unknown `bootCoverageWindowMs` option). The
detected-pass and mode-off tests still pass. If the failures are crashes (not assertion
mismatches), fix the test arrange before proceeding.

- [ ] **Step 5: Commit the red tests**

```bash
git add electron/services/__tests__/OneCLIGatewayService.test.mjs
git commit -m "test(stt): encode boot-window coverage-settled semantics (red)

An early not-detected detection pass must NOT count as settled while the
boot detection window is open — for isCoverageSettled() and awaitCoverage()
alike. Settled means: mode off, a completed pass that FOUND the gateway, or
the boot window elapsed. Red until the semantics fix lands.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 3: Implement the coverage-settled semantics fix (GREEN)

**Files:**
- Modify: `electron/services/OneCLIGatewayService.ts` (constants near `REPROBE_BASE_MS`/`REPROBE_MAX_MS` at `:40-41`; deps type; fields near `:107-110`; `redetect()`'s `.finally()` at `:185-193`; `awaitCoverage()` at `:196-222`; `isCoverageSettled()` at `:224-233`)
- Modify: `electron/main.ts` (comment only, at the BOOT-RACE SUSPENDERS block `:2813-2819`)
- Test: `electron/services/__tests__/OneCLIGatewayService.test.mjs` (from Task 2)

**Interfaces:**
- Consumes: existing fields `mode`, `detected`, `detectInFlight`, `redetectQueued`; ctor deps bag (same object that carries `scheduleTimers`, `coverageResolver`, `wsProbe`, `env`).
- Produces (later tasks + production consumers rely on these exact names):
  - `export const BOOT_COVERAGE_WINDOW_MS = 15_000;`
  - ctor deps option `bootCoverageWindowMs?: number` (default `BOOT_COVERAGE_WINDOW_MS`; **must use `??`, not `||`**, so `0` works)
  - `public isCoverageSettled(): boolean` — `mode==='off' || coverageAnswerKnown || bootWindowElapsed()`
  - `public awaitCoverage(timeoutMs: number): Promise<boolean>` — same predicate; parks on the in-flight pass; resolves the predicate on pass completion; `false` on timeout; still never starts a pass
  - private field `coverageAnswerKnown: boolean`, private helper `bootWindowElapsed(): boolean` (Task 4 reuses both in `scheduleReprobe()`)
  - field `passCompleted` is REMOVED (its only readers were the two methods above)

- [ ] **Step 1: Add the constant**

Next to the existing reprobe constants (`REPROBE_BASE_MS = 30_000`, `REPROBE_MAX_MS = 300_000` at ~`:40-41`), add:

```ts
/** BOOT DETECTION WINDOW: how long after service construction an early "not detected"
 *  pass is still treated as provisional — the daemon may simply be starting. Inside the
 *  window, "not detected" does NOT settle coverage; after it, absence is the answer. */
export const BOOT_COVERAGE_WINDOW_MS = 15_000;
```

- [ ] **Step 2: Add the deps option and fields**

In the ctor deps type (the same interface/inline type that declares `scheduleTimers`), add:

```ts
    /** Test hook: boot detection window length (default BOOT_COVERAGE_WINDOW_MS). */
    bootCoverageWindowMs?: number;
```

Replace the `passCompleted` field declaration (`:107-110`, including its doc comment) with:

```ts
    /** A completed detection pass FOUND the gateway (detected — active, auth-required and
     *  activation-incomplete all count: the daemon exists and the onStatusChange push will
     *  finish the job). Sticky true. A pass that found NOTHING while the boot window is
     *  still open is provisional and does not set this — the daemon may be starting. */
    private coverageAnswerKnown = false;
    /** Epoch ms after which the boot detection window is over (anchored at construction). */
    private readonly bootCoverageDeadline: number;
```

In the constructor, where the other deps are read (mirror the exact pattern used for
`scheduleTimers`), add:

```ts
        this.bootCoverageDeadline = Date.now() + (deps?.bootCoverageWindowMs ?? BOOT_COVERAGE_WINDOW_MS);
```

(Adapt the receiver name — `deps`, `options`, or destructured — to match how
`scheduleTimers` is read in the actual constructor. `??` is mandatory so `bootCoverageWindowMs: 0` works.)

- [ ] **Step 3: Rewrite the pass-completion write in `redetect()`**

In `redetect()`'s `.finally()` (`:185-193`), replace `this.passCompleted = true;` with:

```ts
            // Coverage is only ANSWERED by a pass that found the gateway. A pass that
            // found nothing while the boot window is open stays provisional (the daemon
            // may be starting); after the window, bootWindowElapsed() supplies "absent".
            if (this.detected) this.coverageAnswerKnown = true;
```

- [ ] **Step 4: Add the window helper and rewrite the two predicates**

Add the private helper next to `isCoverageSettled()`:

```ts
    private bootWindowElapsed(): boolean {
        return Date.now() >= this.bootCoverageDeadline;
    }
```

Replace `isCoverageSettled()` (`:224-233`, including its doc comment) with:

```ts
    /**
     * SYNCHRONOUS companion to awaitCoverage(): true once the boot coverage answer is
     * KNOWN without waiting — mode 'off' (no gateway by policy), a completed detection
     * pass that FOUND the gateway (sticky; however routing turned out, the answer is
     * real), or the boot detection window elapsed (a daemon that never showed up within
     * the window is treated as absent; later arrivals are corrected by the onStatusChange
     * push). An early "not detected" pass while the window is open is NOT settled — the
     * daemon may simply be starting (2026-08-10: the previous any-pass-completes
     * semantics made this sticky-true and disarmed the STT first-connect deferral for
     * every later construction in exactly the boot window it exists for).
     */
    public isCoverageSettled(): boolean {
        return this.mode === 'off' || this.coverageAnswerKnown || this.bootWindowElapsed();
    }
```

Replace `awaitCoverage()` (`:196-222`, including its doc comment) with:

```ts
    /**
     * BOOT-RACE BRIDGE (suspenders to applySttGatewayRouting's belt): resolve once the
     * boot coverage answer is KNOWN — a completed pass that found the gateway, mode
     * 'off' (no gateway by policy), or the boot detection window elapsed — or after
     * timeoutMs, whichever comes first. Returns true when the answer is settled/known,
     * false while it is still provisional (the caller proceeds with whatever is known).
     * NEVER starts a pass (a machine without a gateway must not pay a live probe on the
     * meeting-start path) — within the boot window the service itself reprobes on the
     * fast cadence, so waiters piggyback on the in-flight pass when one exists. Sticky
     * once known: after a detected pass or window expiry this resolves true immediately
     * forever; reprobes/redetections are corrected by the onStatusChange push.
     */
    public awaitCoverage(timeoutMs: number): Promise<boolean> {
        if (this.mode === 'off') return Promise.resolve(true);
        if (this.coverageAnswerKnown || this.bootWindowElapsed()) return Promise.resolve(true);
        const inFlight = this.detectInFlight;
        if (!inFlight) return Promise.resolve(false);
        return new Promise<boolean>((resolve) => {
            let done = false;
            const timer = setTimeout(() => {
                if (!done) { done = true; resolve(false); }
            }, timeoutMs);
            timer.unref();
            const settle = () => {
                if (!done) {
                    done = true;
                    clearTimeout(timer);
                    resolve(this.coverageAnswerKnown || this.bootWindowElapsed());
                }
            };
            inFlight.then(settle, settle);
        });
    }
```

Then verify `passCompleted` is fully gone:

```bash
grep -n "passCompleted" electron/services/OneCLIGatewayService.ts   # expect: no output
```

- [ ] **Step 5: Update the one stale comment in `main.ts`**

At the BOOT-RACE SUSPENDERS comment above the `OpenAIStreamingSTT` construction
(`main.ts:~2813-2819`), change the sentence

```
        // clobber a started provider). If the boot coverage pass hasn't completed,
```

to

```
        // clobber a started provider). If the boot coverage answer isn't known yet
        // (no pass has FOUND the gateway and the boot detection window is open),
```

Do not touch the code lines — `SttSyncConstructionGuard.test.mjs` pins
`isCoverageSettled()` and the `awaitCoverage(`-backed 4th ctor arg by source-text regex.

- [ ] **Step 6: Build, typecheck, run the tests (GREEN)**

```bash
cd /home/dan/code/iago/.worktrees/stt-boot-race-arming
npm run typecheck:electron
npm run build:electron
node --test electron/services/__tests__/OneCLIGatewayService.test.mjs
node --test electron/audio/__tests__/OneCLISttBootDeferral.test.mjs \
  electron/audio/__tests__/SttSyncConstructionGuard.test.mjs \
  electron/services/__tests__/SttOpenAiKeyMissingBanner.test.mjs
```

Expected: typecheck clean (no NEW errors vs main), all listed test files `# fail 0`.

- [ ] **Step 7: Commit**

```bash
git add electron/services/OneCLIGatewayService.ts electron/main.ts electron/services/__tests__/OneCLIGatewayService.test.mjs
git commit -m "fix(stt): coverage settles only on a detected pass or boot-window expiry

'Settled' previously meant 'any detection pass terminated' — one early
not-detected pass (daemon still starting) sticky-disarmed the STT
first-connect deferral for every later construction in the boot window,
and awaitCoverage() resolved true against a provisional answer. Settled
now means: mode off, a completed pass that FOUND the gateway, or the
boot detection window (15s from construction) elapsed. Both consumers
(main.ts hook arming, keyless banner arming) flow through unchanged.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 4: Fast reprobe cadence inside the boot window

Without this, "not settled during the window" is honest but inert: after a not-detected
boot pass the next look at the daemon is the reprobe ladder's 30s. With it, a daemon that
finishes starting seconds after the app is caught within ~2s, and the onStatusChange push
routes the live STT instances.

**Files:**
- Modify: `electron/services/OneCLIGatewayService.ts` (`scheduleReprobe()` at ~`:337-343`; new constant; deps option)
- Test: `electron/services/__tests__/OneCLIGatewayService.test.mjs`

**Interfaces:**
- Consumes: `coverageAnswerKnown`, `bootWindowElapsed()` from Task 3; existing `scheduleTimers`, `reprobeTimer`, `reprobeDelayMs`, `REPROBE_MAX_MS`.
- Produces: `export const BOOT_REPROBE_MS = 2_000;`, ctor deps option `bootReprobeMs?: number` (default `BOOT_REPROBE_MS`, read with `??`).

- [ ] **Step 1: Write the failing test**

Add a new describe at the end of `electron/services/__tests__/OneCLIGatewayService.test.mjs`:

```js
describe('boot detection window reprobe cadence', () => {
  test('a not-detected boot pass reprobes fast and settles once the daemon appears', async () => {
    // Simulate "daemon still starting": every endpoint 503s until healthy=true.
    let healthy = false;
    const server = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (!healthy) { res.writeHead(503); res.end('{"status":"starting"}'); return; }
      if (req.url === '/v1/health') { res.end('{"status":"ok"}'); return; }
      if (req.url === '/v1/agents') { res.end(JSON.stringify([{ isDefault: true, accessToken: 'aoc_mock_token' }])); return; }
      if (req.url === '/v1/container-config') {
        res.end(JSON.stringify({
          env: {
            HTTPS_PROXY: 'http://x:aoc_mock_token@host.docker.internal:19999',
            https_proxy: 'http://x:aoc_mock_token@host.docker.internal:19999',
          },
          caCertificate: FAKE_CA,
        }));
        return;
      }
      res.writeHead(404); res.end('{}');
    });
    const url = await new Promise((resolve) => server.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${server.address().port}`)));
    const svc = new OneCLIGatewayService({
      env: {},
      coverageResolver: async () => ({ openai: true, claude: false, groq: false, deepseek: false }),
      wsProbe: async () => true,
      scheduleTimers: true,            // cadence under test: timers ON
      bootCoverageWindowMs: 60_000,
      bootReprobeMs: 25,               // fast cadence for the test
    });
    try {
      svc.configure({ mode: 'auto', dashboardUrl: url });
      await svc.redetect();            // boot pass: 503 -> not detected
      assert.strictEqual(svc.isCoverageSettled(), false, 'not settled after the failed boot pass');
      healthy = true;                  // the daemon finishes starting
      const t0 = Date.now();
      while (!svc.isCoverageSettled() && Date.now() - t0 < 5_000) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.strictEqual(svc.isCoverageSettled(), true, 'boot-cadence reprobe found the daemon');
      assert.ok(Date.now() - t0 < 5_000, 'settled far below the 30s ladder base');
      assert.strictEqual(svc.isActive(), true, 'gateway activated by the boot-window reprobe');
    } finally {
      svc.stop();
      server.close();
    }
  });
});
```

Note (verified at validation time, `$LOGS/reports/V4.md`): `stop()` → `clearTimers()`
clears both `healthTimer` and `reprobeTimer` (OneCLIGatewayService.ts:166-168, :309-312 on
the candidate tree), so the `finally`'s `svc.stop()` is sufficient cleanup. Also verified:
`scheduleReprobe()` no-ops unless `scheduleTimers: true` (guard at :338) — this test's ctor
correctly sets it — and `fetchJson` resolves a 503 as `{ ok: false, status: 503 }` (no
throw) → a not-detected pass that runs `scheduleReprobe()`, so the 503 mock arrange drives
exactly the intended red→green behavior.

- [ ] **Step 2: Run to verify it fails**

```bash
npm run build:electron
node --test electron/services/__tests__/OneCLIGatewayService.test.mjs
```

Expected: the new test FAILS — with the ladder, the first reprobe is 30s out, so the 5s
poll expires and `isCoverageSettled()` is still `false`
(`Expected values to be strictly equal: false !== true` on 'boot-cadence reprobe found the daemon').
The Task 2/3 tests must still pass.

- [ ] **Step 3: Implement the cadence**

Add next to `BOOT_COVERAGE_WINDOW_MS`:

```ts
/** Reprobe cadence while the boot detection window is open and the coverage answer is
 *  still unknown — a daemon that is starting at login must be caught within the window,
 *  not 30s later. The exponential ladder owns every post-window reprobe. */
export const BOOT_REPROBE_MS = 2_000;
```

Add to the ctor deps type and constructor (same pattern as `bootCoverageWindowMs`):

```ts
    /** Test hook: boot-window reprobe cadence (default BOOT_REPROBE_MS). */
    bootReprobeMs?: number;
```

```ts
        this.bootReprobeMs = deps?.bootReprobeMs ?? BOOT_REPROBE_MS;
```

with the field:

```ts
    private readonly bootReprobeMs: number;
```

Replace `scheduleReprobe()` (`:337-343`) with:

```ts
    private scheduleReprobe(): void {
        if (!this.scheduleTimers || this.mode === 'off') return;
        if (this.reprobeTimer) clearTimeout(this.reprobeTimer);
        // BOOT DETECTION WINDOW: while the boot coverage answer is unknown and the
        // window is open, retry on the fast cadence; the exponential ladder (30s -> 300s
        // cap) owns every post-window reprobe and only advances when it is in charge.
        const inBootWindow = !this.coverageAnswerKnown && !this.bootWindowElapsed();
        const delayMs = inBootWindow ? this.bootReprobeMs : this.reprobeDelayMs;
        this.reprobeTimer = setTimeout(() => { void this.redetect(); }, delayMs);
        if (typeof this.reprobeTimer.unref === 'function') this.reprobeTimer.unref();
        if (!inBootWindow) this.reprobeDelayMs = Math.min(this.reprobeDelayMs * 2, REPROBE_MAX_MS);
    }
```

- [ ] **Step 4: Run tests to verify they pass**

```bash
npm run typecheck:electron
npm run build:electron
node --test electron/services/__tests__/OneCLIGatewayService.test.mjs
```

Expected: `# fail 0` for this file.

- [ ] **Step 5: Commit**

```bash
git add electron/services/OneCLIGatewayService.ts electron/services/__tests__/OneCLIGatewayService.test.mjs
git commit -m "feat(stt): fast reprobe cadence while the boot detection window is open

After a not-detected boot pass the next reprobe was the ladder's 30s —
longer than the whole boot window the deferral exists for. While the
window is open and no pass has found the gateway, reprobe every 2s; the
exponential ladder owns (and only advances on) post-window reprobes.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 5: WSL verification sweep (no NEW failures)

**Files:**
- No source changes. Outputs go to `$LOGS` = `/home/dan/code/iago/.worktrees/.the-usual-logs/stt-boot-race-arming/`.

**Interfaces:**
- Consumes: baselines seeded in Task 1 Step 5 (`$LOGS/baselines/audio-baseline-failures.txt`, `services-baseline-failures.txt` — both already `\#`-normalized).
- Produces: `$LOGS/verification/wsl-sweep.md` — the record Task 6/7 cite.

- [ ] **Step 1: Full sweep (WSL-safe substitute for `npm test`)**

```bash
cd /home/dan/code/iago/.worktrees/stt-boot-race-arming
LOGS=/home/dan/code/iago/.worktrees/.the-usual-logs/stt-boot-race-arming
mkdir -p "$LOGS/verification"
npm run build:electron
files=$(find electron/services/__tests__ -name '*.test.mjs' ! -name 'IntelligenceEngineScreenContext.test.mjs' | sort)
node --test $files 'electron/llm/__tests__/**/*.test.mjs' 'electron/llm/codeVerification/__tests__/**/*.test.mjs' 'electron/audio/__tests__/**/*.test.mjs' 'electron/update/**/*.test.mjs' > "$LOGS/verification/sweep.tap" 2>&1 || true
grep '^not ok' "$LOGS/verification/sweep.tap" | sed 's/^not ok [0-9]* - //' | sed 's/\\#/#/g' | sort > "$LOGS/verification/sweep-failures.txt"
cat "$LOGS/baselines/audio-baseline-failures.txt" "$LOGS/baselines/services-baseline-failures.txt" "$LOGS/baselines/llm-baseline-failures.txt" | sort > "$LOGS/verification/baseline-all.txt"
comm -13 "$LOGS/verification/baseline-all.txt" "$LOGS/verification/sweep-failures.txt"
```

Expected: the final `comm -13` prints **NOTHING** (no NEW failing names). Do NOT use
`--test-force-exit` on the sweep. Exit code 1 from `node --test` is expected (~119
pre-existing failing names across the three baselines). Validated at planning time
(`$LOGS/reports/V5.md`): this exact invocation terminates in ~30s on node v22.21.1 (quoted
globs ARE node-expanded — verified empirically), and the llm suite's 32 failures are
byte-identical on the plain-main control — pre-existing, not this branch's. One llm name
(`wiring pins`) can never pass in ANY worktree (it reads untracked `premium/` content that
exists only in the main checkout); it is in the llm baseline. If new names appear, they are
yours — fix before proceeding; if a new name looks environmental, verify against a
plain-main control (`/home/dan/code/iago/.worktrees/baseline-main`) before attributing.

- [ ] **Step 2: Run the excluded file alone**

```bash
node --test --test-force-exit electron/services/__tests__/IntelligenceEngineScreenContext.test.mjs
```

Expected: same pass/fail as baseline (any failures must be in the services baseline list).

- [ ] **Step 3: Typecheck**

```bash
npm run typecheck:electron
```

Expected: exit 0 (the candidate and main are both clean; any error is NEW and yours).

- [ ] **Step 4: Record the results**

Write `$LOGS/verification/wsl-sweep.md` containing: HEAD SHA (`git rev-parse HEAD`), the
sweep tail (`# tests / # pass / # fail` lines for the run), the (empty) `comm -13` result,
and the typecheck result. No commit (evidence lives outside the repo).

---

### Task 6: MANDATORY Windows fixture gate

Run from WSL via `powershell.exe`. The prior run's central failure was gating the WRONG
BINARY (checkout on plain main). This task pins the checkout to the candidate SHA and
proves the feature is in the tree before trusting any result.

**Files:**
- Create: `/mnt/c/Users/dan/AppData/Local/Temp/iago-gate.ps1` (Windows-side driver; disposable)
- Create: `$LOGS/gate-evidence/candidate-<sha>/` (evidence: `gate-script-output.log`, both JSONLs, both dev logs)

**Interfaces:**
- Consumes: branch `stt-boot-race-arming` (all Task 1-4 commits) visible to the build checkout — its `origin` IS the WSL repo `\\wsl.localhost\Ubuntu\home\dan\code\iago`, and worktree branches are fetchable from it.
- Produces: PASS/FAIL verdict against the four landing criteria; evidence directory that Task 7 requires.

**Landing criteria (ALL required — never waived):**
1. `[OpenAIStreaming] Deferring first connect up to 3000ms for OneCLI gateway coverage...` present in the dev console log (deferral armed).
2. `stt errors : 0` in the fixture verification (zero `"stage":"stt"` error lines in the JSONL).
3. `dm_scene_break` AND `dm_rules_question` dynamic actions detected.
4. No NEW "other errors" (prior candidate evidence had `other errors : 0`; if >0, each must be shown pre-existing via the prior evidence or a plain-main control before acceptance).

**Precondition sanity (evidence must show):** `run_start.keyPresence.openAiSttKey: true` and
NO `Seeded openai STT key` line in the dev log — i.e. the stale stored fixture key
(`sk-fixtu…0000`, persisted in `%TEMP%\iago-fixture-userdata` from the prior runs) was used,
so 0 stt errors proves the gateway route, not a freshly-seeded valid key.

- [ ] **Step 1: Note the candidate SHA**

```bash
cd /home/dan/code/iago/.worktrees/stt-boot-race-arming
SHA=$(git rev-parse HEAD); echo "$SHA"
```

- [ ] **Step 2: Write the Windows driver script**

Write `/mnt/c/Users/dan/AppData/Local/Temp/iago-gate.ps1` with exactly:

```powershell
param([string]$Sha)
$ErrorActionPreference = 'Continue'
$buildDir = Join-Path $env:TEMP 'iago-build'
if (!(Test-Path $buildDir)) {
  git clone --branch main "\\wsl.localhost\Ubuntu\home\dan\code\iago" $buildDir
}
Set-Location $buildDir
Stop-Process -Name Iago -Force -ErrorAction SilentlyContinue
git fetch origin stt-boot-race-arming
git reset --hard $Sha
Write-Output "SYNCED-HEAD: $(git rev-parse HEAD)"
if (!(Test-Path (Join-Path $buildDir 'node_modules'))) { npm install }
npm run test:fixture-smoke -- -Stt openai
Write-Output "GATE-EXIT: $LASTEXITCODE"
exit $LASTEXITCODE
```

Notes: `-- -Stt openai` is the ONLY working route (`fixture-smoke.ps1` clobbers a shell-set
`IAGO_FIXTURE_STT`). `pretest:fixture-smoke` (present on this branch via main's `304b151`)
runs `scripts/fix-native-prebuilts.js` automatically, guarding the better_sqlite3 pitfall.
If the checkout is corrupt (fetch/reset errors), `Remove-Item -Recurse -Force $buildDir`
from PowerShell and rerun (the clone guard recreates it).

- [ ] **Step 2b: Pre-gate daemon health check (mandatory, read-only)**

The dashboard's `/v1/health` is static-ok (it never reflects proxy death — verified,
`$LOGS/reports/V6.md`), so probe BOTH ports. The daemon is a docker container INSIDE WSL
(no Windows service/auto-start), reached from Windows via `wslrelay` — transient relay
hiccups were observed live, so retry once after ~5s before concluding failure:

```bash
powershell.exe -NoProfile -Command "(Invoke-WebRequest -UseBasicParsing http://127.0.0.1:10254/v1/health).StatusCode"   # expect 200
powershell.exe -NoProfile -Command "(Invoke-WebRequest -UseBasicParsing http://127.0.0.1:10255/healthz).StatusCode"     # expect 200
```

If either probe still fails after one retry, STOP — the daemon/relay is not ready; do not
run the gate (under the NEW semantics a not-ready daemon produces
`still pending after bounded wait — connecting (direct)` + stale-key 401s that mimic a fix
failure). NEVER probe `/v1/container-config` (it has write side effects — auto-creates a
default agent) or `/v1/agents` (returns access tokens).

- [ ] **Step 3: Run the gate (survives shell timeouts: log file + generous timeout)**

```bash
LOGS=/home/dan/code/iago/.worktrees/.the-usual-logs/stt-boot-race-arming
mkdir -p "$LOGS/gate-evidence/candidate-$SHA"
cd /mnt/c/Users/dan/AppData/Local/Temp
timeout 1500 powershell.exe -NoProfile -ExecutionPolicy Bypass \
  -File 'C:\Users\dan\AppData\Local\Temp\iago-gate.ps1' -Sha "$SHA" \
  > "$LOGS/gate-evidence/candidate-$SHA/gate-script-output.log" 2>&1
echo "wrapper-exit=$?"
```

Both scenarios take ~2-4 min each (8-min ceiling per scenario); the 1500s timeout covers
`npm install` if needed. If the wrapper times out, check the log tail — the run may still
be progressing; poll `%TEMP%` outputs before rerunning.

- [ ] **Step 4: Verify the gate ran against the right tree**

```bash
grep 'SYNCED-HEAD' "$LOGS/gate-evidence/candidate-$SHA/gate-script-output.log"   # must equal $SHA
grep -c 'Deferring first connect' /mnt/c/Users/dan/AppData/Local/Temp/iago-dev-out-dnd-smoke.log
grep -c 'not a valid Win32' /mnt/c/Users/dan/AppData/Local/Temp/iago-dev-out-dnd-smoke.log; true   # expect 0
```

If `SYNCED-HEAD` mismatches or the deferral string count is 0, the binary/tree is wrong —
fix the sync before evaluating anything else (this exact failure poisoned the prior run).
If `not a valid Win32` appears, the better_sqlite3 pitfall struck despite the pretest hook:
run `node scripts/fix-native-prebuilts.js` in the Windows checkout (kill stray
`Iago.exe`/`electron.exe` first) and re-run the gate.

- [ ] **Step 5: Evaluate the landing criteria**

```bash
J=/mnt/c/Users/dan/AppData/Local/Temp/iago-fixture-dnd-smoke.jsonl
D=/mnt/c/Users/dan/AppData/Local/Temp/iago-dev-out-dnd-smoke.log
grep -c 'Deferring first connect up to 3000ms' "$D"          # (i)  expect >= 1 (typically 2, one per channel)
grep -c '"stage":"stt"' "$J"; true                           # (ii) expect 0
grep -o '"actionType":"[^"]*"' "$J" | sort -u                # (iii) expect dm_scene_break AND dm_rules_question
grep -c '"type":"error"' "$J"; true                          # (iv) expect 0 (else attribute each line)
grep -o '"openAiSttKey":[a-z]*' "$J" | head -1               # precondition: true
grep -c 'Seeded openai STT key' "$D"; true                   # precondition: 0
grep -c 'sk-fixtu' "$D" "$J"; true                           # NEGATIVE fingerprint: expect 0 in both (a direct connect with the stale key would 401-echo it)
grep -c 'coverage via /v1/secrets introspection' "$D"        # POSITIVE route proof: expect >= 1
grep -c 'gateway proxy became unavailable' "$D"; true        # expect 0 (>0 = wslrelay flake mid-run: environment, not the fix — re-run once)
grep -E 'RESULT: (PASS|FAIL)|stt errors|other errors|dynamic actions' "$LOGS/gate-evidence/candidate-$SHA/gate-script-output.log"
```

Also expect in `$D`: `[OpenAIStreaming] Gateway coverage settled — connecting (gateway)`
and `[STT] OpenAI streaming STT routed via OneCLI gateway` (construction-time or late-bound).
Known acceptable exception (from the standing checklist): if the log instead shows
`Gateway coverage still pending after bounded wait — connecting (direct)` AND
`[OneCLIGateway] coverage complete` more than 3s after the first connect attempt, the pass
exceeded the bound on this hardware — re-run ONCE; if it persists, STOP and escalate with
timing evidence. Never loop re-runs against stt errors.

**Pass-case discrimination (validated, `$LOGS/reports/V6.md`):** the stale `sk-fixtu…0000`
key is confirmed still stored in BOTH fixture userdata dirs (unmodified since
2026-08-10T06:59Z), and a 401 demonstrably echoes the masked key that was used. So
`0 stt errors` + zero `sk-fixtu` echoes + the `/v1/secrets introspection` coverage line
together prove the gateway route. If stt 401s DO appear, read the echoed masked key to
attribute: fixture `sk-fixtu…0000` means the direct path was taken with the stale key
(routing/coverage problem or wslrelay flake — check the `gateway proxy became unavailable`
marker); anything else means the store changed and the precondition is void.

**Criterion (iii) attribution (validated, `$LOGS/reports/V3.md`):** the gate-counted
dynamic-action emission is pure regex over transcripts (`IntelligenceEngine.ts:624-645`,
no LLM call on the counted path); the `dm_*` triggers live in ModesManager-persisted
settings (sqlite-backed). If (iii) fails with transcripts PRESENT but zero dm actions →
mode-binding/sqlite, outside this plan's scope: STOP and escalate (do not loop re-runs).
With transcripts ABSENT or empty → STT/routing: investigate against this plan's changes.

**Discovery-leg flake policy:** if the ONLY failure is the discovery scenario's
`interviewer` opening-phrase check (`opening phrases : {"user":true,"interviewer":false}`),
that is the known-flaky pre-roll-prefix check (see
`$LOGS/../stt-boot-race-repair/gate-evidence/mergebase-d8db3e5/gate-script-output.log:39-41`).
Re-run the gate once; treat as non-blocking only if the EARLY leg is fully clean, the
`user` opening phrase passed, and both latches are correct — and record the verbatim
`opening phrases` line in the evidence. The four landing criteria above are NEVER waived.

- [ ] **Step 6: Preserve the evidence**

```bash
cp /mnt/c/Users/dan/AppData/Local/Temp/iago-fixture-dnd-smoke.jsonl \
   /mnt/c/Users/dan/AppData/Local/Temp/iago-dev-out-dnd-smoke.log \
   /mnt/c/Users/dan/AppData/Local/Temp/iago-fixture-discovery.jsonl \
   /mnt/c/Users/dan/AppData/Local/Temp/iago-dev-out-discovery.log \
   "$LOGS/gate-evidence/candidate-$SHA/"
ls -la "$LOGS/gate-evidence/candidate-$SHA/"    # expect 5 files incl. gate-script-output.log
```

- [ ] **Step 7: Verdict**

Write `$LOGS/gate-evidence/candidate-$SHA/VERDICT.md`: the four criteria with their
observed values, the precondition sanity results, and PASS/FAIL. **If any criterion fails,
STOP — do not proceed to Task 7**; report the failure with the evidence paths.

---

### Task 7: Land on local main and wrap up

Only on a fully green Task 6 verdict.

**Files:**
- Modify: `/home/dan/code/iago` (branch `main`) — merge commit only. No file edits.

**Interfaces:**
- Consumes: branch `stt-boot-race-arming` (fix + tests + plan, gate-proven at its HEAD SHA).
- Produces: `main` = previous main + boot-race work + arming fix. No remote pushes.

- [ ] **Step 1: Pre-merge checks in the main checkout**

```bash
cd /home/dan/code/iago
git status --short          # expect ONLY: M AGENTS.md  (leave it strictly alone)
git log --oneline -1        # expect 304b151
git merge-tree --write-tree main stt-boot-race-arming >/dev/null && echo CLEAN   # expect CLEAN
```

If main has advanced beyond `304b151` since planning, STOP: re-merge main into
`stt-boot-race-arming` first (repeat Task 5's sweep and re-run Task 6's gate on the new
HEAD — the gate proves a specific tree, not a diff), then return here.

- [ ] **Step 2: Merge (local only — NO push)**

```bash
git merge --no-ff stt-boot-race-arming -m "Merge branch 'stt-boot-race-arming'

Lands the STT gateway boot-race work: bounded first-connect deferral,
awaitCoverage/isCoverageSettled with detected-or-window-elapsed settled
semantics, boot-window fast reprobe cadence, keyless no-coverage banner,
and the regression suite. Windows fixture gate: deferral armed, 0 stt
errors, both dynamic actions detected (evidence:
.worktrees/.the-usual-logs/stt-boot-race-arming/gate-evidence/).

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

Expected: clean merge, no conflicts. Verify: `git status --short` shows only `M AGENTS.md`;
`git log --oneline -3` shows the merge on top of `304b151`.

- [ ] **Step 3: Post-merge smoke on main**

```bash
cd /home/dan/code/iago
npm run build:electron
node --test electron/services/__tests__/OneCLIGatewayService.test.mjs \
  electron/audio/__tests__/OneCLISttBootDeferral.test.mjs \
  electron/audio/__tests__/SttSyncConstructionGuard.test.mjs
```

Expected: `# fail 0`.

- [ ] **Step 4: Leave the site tidy**

- Do NOT delete branches `stt-boot-race-repair`, `boot-race-landing`, `stt-gateway-boot-race`
  or their worktrees, and leave `.worktrees/baseline-main` in place (user cleans up after
  verification).
- Do NOT push anything.
- Delete only the disposable Windows driver:
  `rm -f /mnt/c/Users/dan/AppData/Local/Temp/iago-gate.ps1`
- Confirm the evidence dir is complete:
  `ls /home/dan/code/iago/.worktrees/.the-usual-logs/stt-boot-race-arming/gate-evidence/candidate-*/`

---

## Self-review record (planning-time)

- **Spec coverage:** (1) root-cause verification against code + both logs — done at planning
  time, recorded in Context + `$LOGS/reports/`; the mandated behavioral regression test is
  Task 2 Step 1; existing branch tests kept green in Tasks 2-5. (2) single tree = current
  main + boot-race work + fix — Task 1 (merge onto main-based branch) + Tasks 3-4.
  (3) WSL unit suites with pre-existing-failure control — Task 5 (baseline figure honestly
  corrected: 9+78 recorded names, not "27"). (4) mandatory Windows gate with all four
  criteria + flaky policy + native-prebuilt guard — Task 6. (5) land on local main +
  preserve evidence — Task 7 + Task 6 Step 6. (6) leave branches/worktrees — Task 7 Step 4.
- **No silent deferrals:** every requirement has a covering task; no stubs/mocks stand in
  for production behavior (service tests use the real class + real HTTP server; the gate is
  the real app on Windows). No known-limitations displacement.
- **Type consistency:** `bootCoverageWindowMs`/`bootReprobeMs` (deps), `coverageAnswerKnown`,
  `bootWindowElapsed()`, `BOOT_COVERAGE_WINDOW_MS`/`BOOT_REPROBE_MS` are used with the same
  names and types in Tasks 2, 3, and 4; `isCoverageSettled(): boolean` and
  `awaitCoverage(timeoutMs: number): Promise<boolean>` signatures unchanged from the
  candidate, matching both `main.ts` consumers.
- **Load-bearing validation (2026-08-10, post-planning):** 19 assumptions surfaced and
  adjudicated — 13 verified, 1 falsified (A9: the llm suite carries 32 pre-existing failing
  names, byte-identical on the plain-main control ⇒ Task 5 now unions a third,
  validation-time llm baseline), 5 accepted as residual risks with mitigations folded into
  this plan (A2 window-model constants — bounded by the verified A19 onStatusChange belt;
  A6 UNC fetch — branch advertised via ls-remote, SYNCED-HEAD guard catches failure; A7
  key-store state — negative `sk-fixtu` fingerprint + positive route proof added to Task 6
  Step 5; A12 criterion (iii) — attribution guidance added; A13 gate-time daemon state —
  mandatory pre-gate health check added as Task 6 Step 2b). Ledger:
  `$LOGS/load-bearing-ledger.md`; evidence: `$LOGS/reports/V1.md`–`V6.md`.
