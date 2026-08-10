# STT Gateway Boot-Race Bounded Wait Implementation Plan

> **Status (2026-08-09):** landed in repaired form. The construction-time coverage
> probe / async `createSTTProvider` half was amputated (unguarded await windows could
> clobber a started provider); the `awaitCoverage` bridge and the gated first-connect
> deferral were kept and re-armed synchronously. See
> `docs/plans/2026-08-09-stt-boot-race-repair.md` for the repair.

> **For agentic workers:** This plan is executed task-by-task by the
> workflow's execute stage: a fresh implementer per task, with a spec +
> quality review after each task. Steps use checkbox (`- [ ]`) syntax
> for tracking.

**Goal:** Close the residual boot race in Iago's gateway-first OpenAI STT so the first STT connection at meeting start no longer burns auth attempts on a stale stored key while the OneCLI gateway coverage pass (live realtime-WS probe included) is still in flight.

**Architecture:** Three small, composable pieces. (1) `OneCLIGatewayService.awaitCoverage(timeoutMs)` — a promise that settles when the in-flight detection pass (coverage + realtime-WS probe) completes, or after a bounded timeout; it NEVER starts a pass, and resolves immediately when the gateway is off/absent or the answer is already known. (2) `OpenAIStreamingSTT` gains a bounded FIRST-connect deferral: when constructed while coverage was still unresolved, its first connect waits (≤3s) for the coverage answer before opening the socket — the existing ring buffer holds pre-session audio, so no speech is lost, and the existing `applySttGatewayRouting()` push (unchanged — the "belt") lands the gateway route before that first connect fires. (3) `createSTTProvider` becomes async but NEVER blocks a keyed construction: it consults `awaitCoverage(0)` (an instant probe — is the answer already known?) to decide whether to arm the deferral hook, and does the full bounded wait ONLY before the keyless `GoogleSTT` fallback — that decision is permanent (`GoogleSTT` has no `setGatewayTransport`), while every keyed decision is healed by the push/deferral. VALIDATION-FALSIFIED and fixed: an earlier draft awaited before every construction, but live captures write to a null STT slot while a construction is pending (`this.googleSTT?.write(chunk)`, `main.ts:3337`/`:3542`) — on the `metadata?.audio` meeting-start path (captures started by `reconfigureAudio` before the pipeline setup runs) and after resume (captures restarted at `:3884`/`:3912` before the STT recreation), up to 3s of speech would be dropped before any ring buffer exists. Keyed instances must therefore exist immediately; their FIRST CONNECT (ring-buffer-covered) is what waits.

**Why both (2) and (3):** the observed fixture failure connects through a *prewarmed* instance — `setupSystemAudioPipeline`'s `if (!this.googleSTT)` guard skips `createSTTProvider` at meeting start, so a construction-time wait alone cannot gate that first connect. Conversely, the in-class deferral cannot fix the keyless case, where the wrong decision (permanent `GoogleSTT`, which has no `setGatewayTransport`) is made in `createSTTProvider` itself. Each fix covers what the other cannot. Validation added a third reason: for keyed constructions the wait MUST live in the instance (piece 2), never in `createSTTProvider` — a construction-time wait parks while live captures drop audio into a null slot; the construction-time wait survives only where it is genuinely irreplaceable, the keyless fallback decision.

**Tech Stack:** Electron main process (TypeScript, compiled to `dist-electron` via `npm run build:electron`), `node:test` + `node:assert/strict` `.mjs` suites (behavioral tests import compiled JS from `dist-electron`; `main.ts` wiring is tested by source-text regex — house convention).

## Global Constraints

- Work ONLY in the worktree `/home/dan/code/iago/.worktrees/stt-gateway-boot-race` (branch `stt-gateway-boot-race`, forked from `f7dd929`).
- Allowed commands: `npm install`, `npm run build:electron`, `npm run typecheck:electron`, `node --test <files>`, `tsc`. **FORBIDDEN: `npm run dist`, `npm start`.**
- **NEVER run plain `npm test`** — VALIDATION-VERIFIED: it never terminates in WSL (`IntelligenceEngineScreenContext.test.mjs` leaves open handles).
- Tests importing `dist-electron` require `npm run build:electron` first (the worktree starts without `dist-electron/`).
- SUITE REGRESSION PROTOCOL (from `docs/plans/2026-07-24-gpt-5-6-model-config.md`): only NEW failing test names vs the Task 1 Step 0 baseline count as failures — main carries ~120 pre-existing failing top-level tests. Never use `--test-force-exit` on the full sweep (false-green risk); use it ONLY for the single excluded file run alone.
- The bounded wait is **3000 ms** (spec: ≤3s) — one exported constant, `STT_GATEWAY_COVERAGE_WAIT_MS`.
- The 3s bound is PER DECISION. VALIDATION-QUANTIFIED worst-case added meeting-start latency: keyed ≈ ≤3s (constructions are instant — `awaitCoverage(0)` probe only; first-connect deferrals run concurrently); keyless cold start ≤6s (two sequential construction waits; the second resolves instantly whenever the pass completed during the first). A pass outliving every wait falls back to today's behavior (decide with what is known).
- `prewarmSttProviders` must never clobber a slot filled — or keep a build whose provider setting changed — while it was parked on an await: post-await slot + `sttBuildEpoch` guard (VALIDATION-SURFACED: the unguarded overwrite can replace a STARTED meeting instance with a dead, never-started one).
- The existing push mechanism (`AppState.applySttGatewayRouting()`, `main.ts:3730-3754`, and its `onStatusChange` subscription at `main.ts:994-1003`) must remain **unchanged** — it is the belt; the waits are suspenders.
- Preserve exactly: custom-baseUrl bypass (`isDefaultSttEndpoint`), gateway off-mode semantics, stored-key fallback, placeholder-key swap (`ONECLI_PLACEHOLDER_KEY = 'onecli-managed'`), token scrubbing. No new log line may interpolate key material (`apiKey`, Bearer tokens).
- Do NOT touch `electron/audio/DeepgramStreamingSTT.ts` or any `finalizationGuard.*` files — they are unrelated pre-existing uncommitted work in the main checkout; they do not exist in this worktree and must not be created here.
- No other STT provider's construction logic may change (only the openai branch, including its Google-fallback line). No OneCLI coverage internals changes beyond the `awaitCoverage` helper + one private flag.
- No new end-user markdown docs. The only doc change is the existing manual checklist `docs/plans/verification/2026-07-27-stt-openai-gateway-first-manual-checklist.md`.
- Commits: conventional commits, each ending with the trailer block:

  ```
  🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

  Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
  ```

---

## File Structure

| File | Change | Responsibility |
|---|---|---|
| `electron/services/OneCLIGatewayService.ts` | Modify (~+40 lines) | Add `private passCompleted` flag + `public awaitCoverage(timeoutMs)` — the "when is the coverage answer known" mechanism. |
| `electron/services/__tests__/OneCLIGatewayService.test.mjs` | Modify (append) | Behavioral tests for `awaitCoverage` using the file's existing fake-dashboard + injected-seam harness. |
| `electron/audio/OpenAIStreamingSTT.ts` | Modify (~+55 lines) | Export `STT_GATEWAY_COVERAGE_WAIT_MS`; optional 4th constructor arg `gatewayCoverageWait`; `_connectWsGated()` bounded first-connect deferral gating both `start()` and the `write()` lazy connect. |
| `electron/audio/__tests__/OneCLISttBootDeferral.test.mjs` | Create | Behavioral suite for the first-connect deferral (compiled-JS import, house `_live`/`trackStt`/`after` hygiene). |
| `electron/main.ts` | Modify | `createSTTProvider` → async: instant coverage probe (`awaitCoverage(0)`) before the transport gate, full bounded wait ONLY before the keyless `GoogleSTT` fallback; passes the wait hook to `OpenAIStreamingSTT`; three call sites updated (`setupSystemAudioPipeline`; `prewarmSttProviders` with a post-await stale-build guard backed by a new `sttBuildEpoch` field bumped in `_doReconfigureSttProvider`; `restartCapturesAfterResume`). |
| `electron/audio/__tests__/OneCLISttLateBinding.test.mjs` | Modify | Update the `'private createSTTProvider('` anchor (now `async`); add structural tests pinning wait-before-gate and wait-before-fallback ordering. |
| `electron/services/__tests__/AuditFixesSourceGuards.test.mjs` | Modify | Update the two pinned assignment regexes (lines ~60/62) for the new `await` call shape. |
| `electron/audio/__tests__/OneCLISttWs.test.mjs` | Verify/Modify | Its line-18 anchor pins the FIRST `isRealtimeWsRoutable()` occurrence inside `createSTTProvider`; update the anchor string only if it uses `'private createSTTProvider('`. |
| `docs/plans/verification/2026-07-27-stt-openai-gateway-first-manual-checklist.md` | Modify | Scenario 1 now requires 0 stt errors (race closed); scenario 2 accepts construction-time OR late-bound gateway log; keyless known-limit note narrowed. |

Interfaces between tasks (exact, because implementers see only their own task):

- Task 1 produces `OneCLIGatewayService.awaitCoverage(timeoutMs: number): Promise<boolean>` — resolves `true` when the coverage answer is settled/known (mode off counts as known), `false` when still unresolved at return (timeout, or nothing ever probed). Resolves in ≤ `timeoutMs`. Never starts a detection pass.
- Task 2 produces `new OpenAIStreamingSTT(apiKey: string, baseUrl?: string, gatewayTransport?: { agent: unknown; ca: string } | null, gatewayCoverageWait?: ((timeoutMs: number) => Promise<boolean>) | null)` and `export const STT_GATEWAY_COVERAGE_WAIT_MS = 3_000` from `electron/audio/OpenAIStreamingSTT.ts`.
- Task 3 consumes both: `await oneCliGw.awaitCoverage(apiKey ? 0 : STT_GATEWAY_COVERAGE_WAIT_MS)` in the openai branch (instant probe when keyed; the full bound only for the keyless decision) and passes `(timeoutMs: number) => oneCliGw.awaitCoverage(timeoutMs)` as the 4th constructor arg when the answer was still unresolved at construction.

---

### Task 1: `OneCLIGatewayService.awaitCoverage(timeoutMs)`

**Files:**
- Modify: `electron/services/OneCLIGatewayService.ts` (field block `:86-106`, `redetect()` at `:166-189`, new method after `redetect()`)
- Test: `electron/services/__tests__/OneCLIGatewayService.test.mjs` (append)

**Interfaces:**
- Consumes: existing private state — `mode`, `detectInFlight: Promise<void> | null` (assigned synchronously in `redetect()`, nulled in its `.finally`; `detect()` does not resolve until coverage AND the realtime-WS probe complete).
- Produces: `public awaitCoverage(timeoutMs: number): Promise<boolean>` — `true` = coverage answer settled/known now; `false` = still unresolved (returned immediately when nothing was ever probed, or after `timeoutMs` while a pass is in flight). Never starts a pass. Sticky: after the first completed pass it resolves `true` immediately forever (later reprobes are corrected by the `onStatusChange` push, not by waiting).

- [ ] **Step 0: Capture the pre-existing failure baseline (SUITE REGRESSION PROTOCOL, one-time)**

```bash
cd /home/dan/code/iago/.worktrees/stt-gateway-boot-race
npm install          # only if node_modules is missing
npm run build:electron
files=$(find electron/services/__tests__ -name '*.test.mjs' ! -name 'IntelligenceEngineScreenContext.test.mjs' | sort)
node --test $files 'electron/llm/__tests__/**/*.test.mjs' 'electron/llm/codeVerification/__tests__/**/*.test.mjs' 'electron/audio/__tests__/**/*.test.mjs' 'electron/update/**/*.test.mjs' > /tmp/test-baseline.tap 2>&1 || true
grep '^not ok' /tmp/test-baseline.tap | sed 's/^not ok [0-9]* - //' | sort > /tmp/test-baseline-failures.txt
wc -l /tmp/test-baseline-failures.txt   # expect ~120
```

Expected: baseline file written; ~120 pre-existing failing names. These are NOT this task's concern.

- [ ] **Step 1: Write the failing tests**

First, in `electron/services/__tests__/OneCLIGatewayService.test.mjs`, change line 1 from `import { test } from 'node:test';` to `import { test, describe } from 'node:test';` — the block below uses `describe`, which node's test runner does NOT provide as an ESM global; without this import the whole file crashes at module load with `ReferenceError: describe is not defined` and zero tests run.

Then append to the same file (it already imports `OneCLIGatewayService` from `dist-electron`, and defines `startMockDashboard`, `makeService`, `FAKE_CA` — reuse them; place this `describe` before any final cleanup code in the file):

```js
describe('awaitCoverage (boot-race bounded wait)', () => {
  test('mode off resolves immediately true (no wait when gateway is mode-off)', async () => {
    const svc = makeService();
    svc.configure({ mode: 'off', dashboardUrl: null });
    const t0 = Date.now();
    assert.equal(await svc.awaitCoverage(5_000), true);
    assert.ok(Date.now() - t0 < 1_000, 'must not consume the timeout');
  });

  test('nothing ever probed resolves immediately false (no wait, never starts a pass)', async () => {
    const svc = makeService(); // no configure(), no redetect(): detectInFlight is null
    const t0 = Date.now();
    assert.equal(await svc.awaitCoverage(5_000), false);
    assert.ok(Date.now() - t0 < 1_000, 'must not consume the timeout');
    assert.equal(svc.isActive(), false, 'must not have started a detection pass');
  });

  test('resolves early (true) when the in-flight pass completes before the timeout', async () => {
    const { server, url } = await startMockDashboard();
    try {
      let release;
      const gate = new Promise((r) => { release = r; });
      const svc = new OneCLIGatewayService({
        env: {},
        coverageResolver: async () => { await gate; return { openai: true, claude: false, groq: false, deepseek: false }; },
        wsProbe: async () => true,
        scheduleTimers: false,
      });
      svc.configure({ mode: 'auto', dashboardUrl: url });
      const pass = svc.redetect(); // joins the pass configure() kicked off (or starts the one and only pass)
      const waiting = svc.awaitCoverage(30_000);
      assert.equal(svc.isRealtimeWsRoutable(), false, 'unresolved while the pass is held open');
      release();
      assert.equal(await waiting, true, 'settled by pass completion, not by the 30s timeout');
      await pass;
      assert.equal(svc.isRealtimeWsRoutable(), true, 'the answer is readable the moment awaitCoverage settles');
    } finally {
      server.close();
    }
  });

  test('times out (false) while the pass is still unresolved, without killing the pass', async () => {
    const { server, url } = await startMockDashboard();
    try {
      let release;
      const gate = new Promise((r) => { release = r; });
      const svc = new OneCLIGatewayService({
        env: {},
        coverageResolver: async () => { await gate; return { openai: true, claude: false, groq: false, deepseek: false }; },
        wsProbe: async () => true,
        scheduleTimers: false,
      });
      svc.configure({ mode: 'auto', dashboardUrl: url });
      const pass = svc.redetect();
      assert.equal(await svc.awaitCoverage(50), false, 'bounded: gives up after timeoutMs');
      release();
      await pass;
      assert.equal(svc.isRealtimeWsRoutable(), true, 'the pass survives the caller timing out');
      assert.equal(await svc.awaitCoverage(50), true, 'after a completed pass the answer is known immediately');
    } finally {
      server.close();
    }
  });

  test('after a completed pass resolves immediately true (sticky — reprobes never re-arm the wait)', async () => {
    const { server, url } = await startMockDashboard();
    try {
      const svc = makeService({ ws: true });
      svc.configure({ mode: 'auto', dashboardUrl: url });
      await svc.redetect();
      const t0 = Date.now();
      assert.equal(await svc.awaitCoverage(30_000), true);
      assert.ok(Date.now() - t0 < 1_000, 'must not consume the timeout');
    } finally {
      server.close();
    }
  });
});
```

- [ ] **Step 2: Run the tests — verify they fail**

```bash
cd /home/dan/code/iago/.worktrees/stt-gateway-boot-race
node --test electron/services/__tests__/OneCLIGatewayService.test.mjs
```

Expected: the five new tests FAIL with `TypeError: svc.awaitCoverage is not a function`. All pre-existing tests in the file still pass.

- [ ] **Step 3: Implement**

In `electron/services/OneCLIGatewayService.ts`:

(a) Add one field to the private field block (`:86-106`), next to `detectInFlight`:

```ts
    /** At least one full detection pass (coverage + realtime-WS probe included) has run to
     *  completion since this service was constructed. Sticky true: awaitCoverage() only exists
     *  to bridge the FIRST boot pass — later reprobes are corrected by the onStatusChange push. */
    private passCompleted = false;
```

(b) In `redetect()` (`:166-189`), set the flag in the existing `.finally`:

```ts
        this.detectInFlight = this.detect().finally(() => {
            this.passCompleted = true;
            this.detectInFlight = null;
            if (this.redetectQueued) {
                this.redetectQueued = false;
                void this.redetect();
            }
        });
```

(only the `this.passCompleted = true;` line is new; everything else in `redetect()` stays byte-identical).

(c) Add the method immediately after `redetect()` and before `getStatus()`:

```ts
    /**
     * BOOT-RACE BRIDGE (suspenders to applySttGatewayRouting's belt): resolve once the
     * in-flight detection pass — coverage and realtime-WS probe included — has completed,
     * or after timeoutMs, whichever comes first. Returns true when the coverage answer is
     * settled/known (mode-off counts as known: no gateway by policy), false when it is
     * still pending (the caller proceeds with whatever is known). NEVER starts a pass
     * (unlike redetect()) — a machine without a gateway must not pay a live probe on the
     * meeting-start path. Sticky: after the first completed pass this resolves true
     * immediately forever; reprobes/redetections are corrected by the onStatusChange push.
     */
    public awaitCoverage(timeoutMs: number): Promise<boolean> {
        if (this.mode === 'off') return Promise.resolve(true);
        if (this.passCompleted) return Promise.resolve(true);
        const inFlight = this.detectInFlight;
        if (!inFlight) return Promise.resolve(false);
        return new Promise<boolean>((resolve) => {
            let done = false;
            const timer = setTimeout(() => {
                if (!done) { done = true; resolve(false); }
            }, timeoutMs);
            timer.unref();
            const settle = () => {
                if (!done) { done = true; clearTimeout(timer); resolve(true); }
            };
            inFlight.then(settle, settle);
        });
    }
```

Note: `timer.unref()` follows the service's existing timer convention (see the `unref()` calls around `:297` and `:340`); if `tsc` complains about the timer type here, mirror exactly how those existing call sites are typed.

- [ ] **Step 4: Build and run the tests — verify they pass**

```bash
npm run typecheck:electron
npm run build:electron
node --test electron/services/__tests__/OneCLIGatewayService.test.mjs
node --test electron/services/__tests__/OneCLIIpcAndBoot.test.mjs
```

Expected: typecheck clean; all tests in both files PASS (the new five plus every pre-existing one).

- [ ] **Step 5: Commit**

```bash
cd /home/dan/code/iago/.worktrees/stt-gateway-boot-race
git add electron/services/OneCLIGatewayService.ts electron/services/__tests__/OneCLIGatewayService.test.mjs
git commit -m "feat(onecli): awaitCoverage(timeoutMs) — bounded wait for the boot coverage pass

Never starts a pass; resolves immediately when the gateway is off/absent
or the answer is already known. Bridge for the STT gateway-first boot race.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 2: `OpenAIStreamingSTT` bounded first-connect deferral

**Files:**
- Modify: `electron/audio/OpenAIStreamingSTT.ts` (constants near `:27`, field block near `:206`, constructor `:222`, `start()` `:319-352`, `write()` `:395-418`, new private method before `_connectWs()` at `:463`)
- Create: `electron/audio/__tests__/OneCLISttBootDeferral.test.mjs`

**Interfaces:**
- Consumes: nothing from Task 1 directly (the wait function is injected — tests use hand-rolled fakes; `main.ts` injects the real one in Task 3).
- Produces:
  - `export const STT_GATEWAY_COVERAGE_WAIT_MS = 3_000;` (module-level, `electron/audio/OpenAIStreamingSTT.ts`)
  - Constructor: `constructor(apiKey: string, baseUrl?: string, gatewayTransport?: { agent: unknown; ca: string } | null, gatewayCoverageWait?: ((timeoutMs: number) => Promise<boolean>) | null)`
  - Behavior: when `gatewayCoverageWait` is set, no gateway transport is present, and the endpoint is default, the FIRST `_connectWs()` (from `start()` or the `write()` lazy path) is deferred until the wait function settles (it is expected to self-bound at ≤ `STT_GATEWAY_COVERAGE_WAIT_MS`). The gate runs at most once per instance. `stop()` during the deferral cancels the pending connect. The ring buffer keeps accumulating audio during the deferral (existing behavior — `write()` ring-buffers whenever `!isSessionReady`).

- [ ] **Step 1: Write the failing test suite**

Create `electron/audio/__tests__/OneCLISttBootDeferral.test.mjs`:

```js
// Boot-race suspenders: OpenAIStreamingSTT defers its FIRST connect (bounded)
// while OneCLI gateway coverage is unresolved, so the first meeting connect
// doesn't burn auth attempts on a stale stored key. The applySttGatewayRouting
// push (the belt) lands the route during the deferral; the ring buffer holds
// pre-session audio, so no speech is lost.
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
const { OpenAIStreamingSTT, STT_GATEWAY_COVERAGE_WAIT_MS } = await import(pathToFileURL(compiledPath).href);

const FAKE_TRANSPORT = { agent: { fake: true }, ca: '-----BEGIN CERTIFICATE-----\nZmFrZQ==\n-----END CERTIFICATE-----\n' };
const tick = () => new Promise((resolve) => setImmediate(resolve));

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

// Hand-rolled controllable wait function (house style: no mocking library).
function deferredWait() {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    const calls = [];
    return { wait: (timeoutMs) => { calls.push(timeoutMs); return promise; }, resolve, calls };
}

describe('OneCLI STT bounded first-connect deferral', () => {
    test('exports the 3s bound', () => {
        assert.strictEqual(STT_GATEWAY_COVERAGE_WAIT_MS, 3_000);
    });

    test('no coverage hook: start() connects immediately (current behavior preserved)', () => {
        const stt = trackStt(new OpenAIStreamingSTT('sk-stored-key'));
        let connected = 0;
        stt._connectWs = () => { connected++; };
        stt.start();
        assert.strictEqual(connected, 1);
    });

    test('gateway route already resolved at construction: no deferral', () => {
        const { wait, calls } = deferredWait();
        const stt = trackStt(new OpenAIStreamingSTT('onecli-managed', undefined, FAKE_TRANSPORT, wait));
        let connected = 0;
        stt._connectWs = () => { connected++; };
        stt.start();
        assert.strictEqual(connected, 1, 'transport known — nothing to wait for');
        assert.strictEqual(calls.length, 0, 'wait function never consulted');
    });

    test('coverage pending: first connect waits, then uses the route pushed mid-deferral', async () => {
        const { wait, resolve, calls } = deferredWait();
        const stt = trackStt(new OpenAIStreamingSTT('sk-stored-key', undefined, null, wait));
        let connected = 0;
        stt._connectWs = () => { connected++; };
        stt.start();
        assert.strictEqual(connected, 0, 'connect deferred while coverage pending');
        assert.deepStrictEqual(calls, [STT_GATEWAY_COVERAGE_WAIT_MS], 'wait bounded by the exported constant');
        // The applySttGatewayRouting push lands during the deferral:
        stt.setGatewayTransport(FAKE_TRANSPORT, 'onecli-managed');
        resolve(true);
        await tick();
        assert.strictEqual(connected, 1, 'exactly one connect after coverage settles');
        assert.strictEqual(stt.gatewayTransport, FAKE_TRANSPORT, 'connect will ride the pushed gateway route');
        assert.strictEqual(stt.apiKey, 'onecli-managed');
    });

    test('coverage wait times out: connects anyway with what is known (stored key, direct)', async () => {
        const { wait, resolve } = deferredWait();
        const stt = trackStt(new OpenAIStreamingSTT('sk-stored-key', undefined, null, wait));
        let connected = 0;
        stt._connectWs = () => { connected++; };
        stt.start();
        resolve(false); // the service-side timeout fired
        await tick();
        assert.strictEqual(connected, 1);
        assert.strictEqual(stt.gatewayTransport, null, 'no route known — direct');
        assert.strictEqual(stt.apiKey, 'sk-stored-key');
    });

    test('write() during the deferral ring-buffers and never opens a second connect path', async () => {
        const { wait, resolve } = deferredWait();
        const stt = trackStt(new OpenAIStreamingSTT('sk-stored-key', undefined, null, wait));
        let connected = 0;
        let buffered = 0;
        stt._connectWs = () => { connected++; };
        stt._ringBufferPush = () => { buffered++; };
        stt.start();
        stt.write(Buffer.alloc(320));
        stt.write(Buffer.alloc(320));
        stt.write(Buffer.alloc(320));
        assert.strictEqual(connected, 0, 'lazy write-connect must respect the deferral');
        assert.strictEqual(buffered, 3, 'audio is ring-buffered while deferred — no speech lost');
        resolve(true);
        await tick();
        assert.strictEqual(connected, 1, 'still exactly one connect');
    });

    test('stop() during the deferral cancels the pending connect', async () => {
        const { wait, resolve } = deferredWait();
        const stt = trackStt(new OpenAIStreamingSTT('sk-stored-key', undefined, null, wait));
        let connected = 0;
        stt._connectWs = () => { connected++; };
        stt.start();
        stt.stop();
        resolve(true);
        await tick();
        assert.strictEqual(connected, 0, 'no zombie connect after stop()');
    });

    test('the gate runs at most once per instance (reconnects and later starts go straight through)', async () => {
        const { wait, resolve, calls } = deferredWait();
        const stt = trackStt(new OpenAIStreamingSTT('sk-stored-key', undefined, null, wait));
        let connected = 0;
        stt._connectWs = () => { connected++; };
        stt.start();
        resolve(true);
        await tick();
        assert.strictEqual(connected, 1);
        stt.stop();
        stt.start();
        assert.strictEqual(connected, 2, 'second start connects synchronously');
        assert.strictEqual(calls.length, 1, 'wait consulted exactly once per instance');
    });

    test('custom endpoint never defers (REST-only bypass preserved)', () => {
        const { wait, calls } = deferredWait();
        const stt = trackStt(new OpenAIStreamingSTT('sk-key', 'https://speaches.local:8000', null, wait));
        let rest = 0;
        stt._switchToRest = () => { rest++; };
        stt.start();
        assert.strictEqual(rest, 1, 'custom endpoint goes straight to REST');
        assert.strictEqual(calls.length, 0, 'wait function never consulted');
    });

    test('GUARD: _connectWsGated never logs key material (source-text)', () => {
        const source = fs.readFileSync(path.resolve(__dirname, '../../audio/OpenAIStreamingSTT.ts'), 'utf8');
        const idx = source.indexOf('private _connectWsGated(');
        assert.notStrictEqual(idx, -1, 'method must exist');
        const end = source.indexOf('\n    private ', idx + 1);
        const body = source.slice(idx, end === -1 ? idx + 3000 : end);
        assert.doesNotMatch(body, /console\.[a-z]+\([^\n]*apiKey/, 'log lines must not interpolate the key');
        assert.doesNotMatch(body, /console\.[a-z]+\([^\n]*Bearer/i, 'log lines must not interpolate tokens');
    });
});
```

- [ ] **Step 2: Run the suite — verify it fails**

```bash
cd /home/dan/code/iago/.worktrees/stt-gateway-boot-race
node --test electron/audio/__tests__/OneCLISttBootDeferral.test.mjs
```

Expected: FAIL — `STT_GATEWAY_COVERAGE_WAIT_MS` is `undefined` in the first test; the pending-coverage tests fail with `connected` being `1` instead of `0` (no deferral exists yet); the GUARD test fails with 'method must exist'.

- [ ] **Step 3: Implement**

In `electron/audio/OpenAIStreamingSTT.ts`:

(a) Near the other module constants (around `REALTIME_WS_URL` at `:27`):

```ts
/** Bounded wait for the OneCLI coverage pass before the FIRST connect (boot-race suspenders). */
export const STT_GATEWAY_COVERAGE_WAIT_MS = 3_000;
```

(b) In the field block next to `gatewayTransport` (around `:206`):

```ts
    /** Resolves when OneCLI gateway coverage is settled (or after its own bounded timeout).
     *  Injected by main.ts createSTTProvider ONLY when the coverage answer was still
     *  unresolved at construction time. Null = no gating (gateway off/absent/settled,
     *  or custom endpoint). */
    private gatewayCoverageWait: ((timeoutMs: number) => Promise<boolean>) | null = null;
    /** The first-connect coverage gate has been passed (or was never needed). At most once per instance. */
    private firstConnectGateDone = false;
    /** A deferral is currently awaiting coverage; suppresses duplicate connect triggers (write() lazy path). */
    private connectDeferralInFlight = false;
```

(c) Constructor (`:222`) — add the 4th optional parameter and store it (first two added/changed lines shown in context):

```ts
    constructor(apiKey: string, baseUrl?: string, gatewayTransport?: { agent: unknown; ca: string } | null,
                gatewayCoverageWait?: ((timeoutMs: number) => Promise<boolean>) | null) {
        super();
        this.apiKey = apiKey;
        this.gatewayTransport = gatewayTransport || null;
        this.gatewayCoverageWait = gatewayCoverageWait || null;
```

(the rest of the constructor is unchanged).

(d) New private method, placed immediately BEFORE `_connectWs()` (`:463`):

```ts
    /**
     * BOOT-RACE SUSPENDERS (applySttGatewayRouting's push is the belt): the OneCLI
     * coverage pass (live realtime-WS probe included) resolves seconds after boot, so an
     * instance constructed direct at prewarm time would open its FIRST meeting connect
     * with the (possibly stale) stored key while the gateway answer is still in flight
     * (2026-07-27 Windows fixture QA: 4x 'Incorrect API key' before the push landed).
     * Defer the FIRST connect a bounded time until coverage settles; the ring buffer
     * holds pre-session audio, so no speech is lost. All later connects (backoff
     * reconnects, session restarts, later start() calls) go straight through.
     */
    private _connectWsGated(): void {
        if (
            this.firstConnectGateDone ||
            !this.gatewayCoverageWait ||
            this.isCustomEndpoint ||
            this.gatewayTransport
        ) {
            this.firstConnectGateDone = true;
            this._connectWs();
            return;
        }
        if (this.connectDeferralInFlight) return;
        this.connectDeferralInFlight = true;
        console.log(`[OpenAIStreaming] Deferring first connect up to ${STT_GATEWAY_COVERAGE_WAIT_MS}ms for OneCLI gateway coverage...`);
        const proceed = (settled: boolean) => {
            this.connectDeferralInFlight = false;
            this.firstConnectGateDone = true;
            if (!this.isActive || !this.shouldReconnect) return; // stopped during the deferral
            console.log(`[OpenAIStreaming] Gateway coverage ${settled ? 'settled' : 'still pending after bounded wait'} — connecting (${this.gatewayTransport ? 'gateway' : 'direct'})`);
            this._connectWs();
        };
        this.gatewayCoverageWait(STT_GATEWAY_COVERAGE_WAIT_MS).then(proceed, () => proceed(false));
    }
```

(e) In `start()` (`:319-352`), change ONLY the last two lines:

```ts
        this.mode = 'ws';
        this._connectWsGated();
```

(f) In `write()` (`:395-418`), inside the `!this.isSessionReady` branch, change ONLY the lazy-connect call:

```ts
                if (!this.isConnecting && this.shouldReconnect && !this.reconnectTimer &&
                    !this.sessionRestartInFlight) {
                    this._connectWsGated();
                }
```

No changes to `_connectWs()`, `setGatewayTransport()`, `stop()`, `_clearTimers()`, the ring buffer, or the reconnect/restart paths (they call `_connectWs()` directly and must keep doing so). The deferral holds no timer of its own — the bound lives in the injected wait function — so `stop()`/`_clearTimers()` need no new cleanup; `proceed` re-checks `isActive`/`shouldReconnect` instead.

- [ ] **Step 4: Build and run the tests — verify they pass**

```bash
npm run typecheck:electron
npm run build:electron
node --test electron/audio/__tests__/OneCLISttBootDeferral.test.mjs
node --test electron/audio/__tests__/OneCLISttLateBinding.test.mjs
node --test electron/audio/__tests__/OpenAISessionRestart.test.mjs
node --test electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs
```

Expected: all PASS (the existing three suites prove no regression in late-binding, session-restart, and GA-protocol behavior).

- [ ] **Step 5: Commit**

```bash
git add electron/audio/OpenAIStreamingSTT.ts electron/audio/__tests__/OneCLISttBootDeferral.test.mjs
git commit -m "feat(stt): bounded first-connect deferral while OneCLI gateway coverage is pending

Suspenders to the applySttGatewayRouting push (the belt): the first WS
connect waits <=3s for the coverage answer instead of burning auth
attempts on the stored key. Ring buffer holds pre-session audio.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 3: `createSTTProvider` coverage probe (keyed) + bounded keyless wait, hook wiring, guarded prewarm

**Files:**
- Modify: `electron/main.ts` — `createSTTProvider` declaration `:2655`, openai branch `:2705-2734`, call site A `setupSystemAudioPipeline` `:3660`/`:3680`, call site B `prewarmSttProviders` `:3770-3786` (+ its caller `:7842`, + a new `sttBuildEpoch` field and a one-line bump at the top of `_doReconfigureSttProvider` `:4640`), call site C `restartCapturesAfterResume` `:3934`/`:3943`
- Modify: `electron/audio/__tests__/OneCLISttLateBinding.test.mjs` (anchor + new structural tests)
- Modify: `electron/services/__tests__/AuditFixesSourceGuards.test.mjs` (pinned regexes at lines ~60/62)
- Verify/Modify: `electron/audio/__tests__/OneCLISttWs.test.mjs` (line-18 anchor)

**Interfaces:**
- Consumes: `oneCliGw.awaitCoverage(timeoutMs: number): Promise<boolean>` (Task 1); `new OpenAIStreamingSTT(apiKey, baseUrl, gatewayTransport, gatewayCoverageWait)` and `STT_GATEWAY_COVERAGE_WAIT_MS` (Task 2).
- Produces: `private async createSTTProvider(speaker: 'interviewer' | 'user'): Promise<STTProvider | null>` — awaited at all three call sites; `public async prewarmSttProviders(): Promise<void>` called as `void appState.prewarmSttProviders();`.

- [ ] **Step 1: Write the failing structural tests**

Append inside the existing `describe` block of `electron/audio/__tests__/OneCLISttLateBinding.test.mjs` (it already defines `read`):

```js
    test('createSTTProvider probes coverage before the transport gate and waits (bounded) only before the keyless fallback', () => {
        const source = read('electron/main.ts');
        const start = source.indexOf('private async createSTTProvider(');
        assert.notStrictEqual(start, -1, 'createSTTProvider must be async (bounded coverage wait)');
        const openaiIdx = source.indexOf("sttProvider === 'openai'", start);
        assert.notStrictEqual(openaiIdx, -1, 'openai branch must exist inside createSTTProvider');
        const branch = source.slice(openaiIdx, openaiIdx + 6000);
        const waitIdx = branch.indexOf('awaitCoverage(');
        const gateIdx = branch.indexOf("isProviderRouted('openai')");
        const googleIdx = branch.indexOf('new GoogleSTT(speaker)');
        assert.notStrictEqual(waitIdx, -1, 'openai branch must call awaitCoverage');
        assert.ok(gateIdx !== -1 && waitIdx < gateIdx, 'coverage probe must precede the transport gate');
        assert.ok(googleIdx !== -1 && waitIdx < googleIdx, 'bounded wait must precede the keyless GoogleSTT fallback');
        assert.match(branch, /awaitCoverage\(apiKey \? 0 : STT_GATEWAY_COVERAGE_WAIT_MS\)/, 'keyed constructions must not block (instant probe); only the keyless decision waits the full shared bound');
    });

    test('prewarmSttProviders discards stale builds (post-await slot/epoch guard)', () => {
        const source = read('electron/main.ts');
        const start = source.indexOf('public async prewarmSttProviders(');
        assert.notStrictEqual(start, -1, 'prewarmSttProviders must be async');
        const body = source.slice(start, start + 3500);
        assert.match(body, /const epoch = this\.sttBuildEpoch/, 'must capture the build epoch before awaiting');
        assert.match(body, /if \(!this\.googleSTT && this\.sttBuildEpoch === epoch\) this\.googleSTT = built;/, 'interviewer slot: assign only when still empty and same epoch');
        assert.match(body, /if \(!this\.googleSTT_User && this\.sttBuildEpoch === epoch\) this\.googleSTT_User = built;/, 'user slot: assign only when still empty and same epoch');
    });

    test('createSTTProvider arms the first-connect deferral hook when coverage was unresolved', () => {
        const source = read('electron/main.ts');
        const openaiIdx = source.indexOf("sttProvider === 'openai'", source.indexOf('private async createSTTProvider('));
        const branch = source.slice(openaiIdx, openaiIdx + 6000);
        assert.match(
            branch,
            /gatewayCoverageSettled \? null : \(timeoutMs: number\) => oneCliGw\.awaitCoverage\(timeoutMs\)/,
            'the 4th OpenAIStreamingSTT arg must be the awaitCoverage hook, armed only while unresolved'
        );
    });
```

Also in the SAME file, replace the existing anchor test (report: "the push method must be defined AFTER createSTTProvider (pinned-test anchor safety)", lines 105-111) with this version:

```js
    test('the push method must be defined AFTER createSTTProvider (pinned-test anchor safety)', () => {
        const source = read('electron/main.ts');
        const createIdx = source.indexOf('private async createSTTProvider(');
        assert.notStrictEqual(createIdx, -1, 'anchor: private async createSTTProvider( must exist in main.ts');
        assert.ok(
            source.indexOf('public applySttGatewayRouting()') > createIdx,
            'OneCLISttWs.test.mjs anchors on the FIRST isRealtimeWsRoutable() occurrence, which must stay inside createSTTProvider'
        );
    });
```

(was a single `assert.ok(... > source.indexOf('private createSTTProvider('), ...)`. Just swapping the anchor string is NOT enough: pre-implementation `indexOf` returns `-1`, making the `>` comparison vacuously true — the test would pass both before and after implementation, and would also pass silently if the anchor string ever disappeared. The explicit `notStrictEqual(createIdx, -1, ...)` existence assertion is what makes this a genuinely failing test right now AND a real anchor guard afterward; it starts passing after Step 3.)

- [ ] **Step 2: Run — verify the new/updated tests fail**

```bash
node --test electron/audio/__tests__/OneCLISttLateBinding.test.mjs
```

Expected: FAIL — the two new tests fail with `'createSTTProvider must be async (bounded coverage wait)'`-style assertions, and the replaced anchor test fails on `'anchor: private async createSTTProvider( must exist in main.ts'` (no `private async createSTTProvider(` in source yet). Pre-existing behavioral tests still pass.

- [ ] **Step 3: Implement in `electron/main.ts`**

(a) Import the constant. Find where `OpenAIStreamingSTT` is imported/required in `main.ts` (search for `OpenAIStreamingSTT` — it is either a top-of-file import or a `require('./audio/OpenAIStreamingSTT')`). Add `STT_GATEWAY_COVERAGE_WAIT_MS` to that same import/destructure, e.g.:

```ts
const { OpenAIStreamingSTT, STT_GATEWAY_COVERAGE_WAIT_MS } = require('./audio/OpenAIStreamingSTT');
```

(or the `import { OpenAIStreamingSTT, STT_GATEWAY_COVERAGE_WAIT_MS } from './audio/OpenAIStreamingSTT';` form if the file uses ES imports there — match the existing form exactly.)

(b) Declaration (`:2655`):

```ts
  private async createSTTProvider(speaker: 'interviewer' | 'user'): Promise<STTProvider | null> {
```

(c) Replace the openai branch (`:2705-2734`) with (comments included — the MIRROR NOTE must survive):

```ts
    } else if (sttProvider === 'openai') {
      // OpenAI: WebSocket Realtime (gpt-realtime-whisper → gpt-4o-transcribe → gpt-4o-mini-transcribe) with whisper-1 REST fallback.
      // If a custom OpenAI-compatible base URL is configured (e.g. Speaches), the STT class
      // skips the Realtime WS path and uses REST against the custom endpoint.
      const apiKey = CredentialsManager.getInstance().getOpenAiSttApiKey();
      const baseUrl = CredentialsManager.getInstance().getOpenAiSttBaseUrl();
      const { OneCLIGatewayService } = require('./services/OneCLIGatewayService');
      const { ONECLI_PLACEHOLDER_KEY } = require('./services/onecliTransport');
      const oneCliGw = OneCLIGatewayService.getInstance();
      let sttGatewayTransport: { agent: unknown; ca: string } | null = null;
      // A custom non-default baseUrl bypasses WS entirely today (the class
      // forces REST-only against that endpoint) — keep that behavior: never
      // engage the gateway when a custom endpoint is configured.
      const isDefaultSttEndpoint = !baseUrl || baseUrl === 'https://api.openai.com';
      let gatewayCoverageSettled = true;
      if (isDefaultSttEndpoint) {
        // BOOT-RACE FIX: the coverage pass (live realtime-WS probe included)
        // resolves seconds after boot; reading isRealtimeWsRoutable() while it
        // is in flight freezes a wrong decision (keyed: direct with a possibly
        // stale key; keyless: permanent GoogleSTT fallback — GoogleSTT has no
        // setGatewayTransport, so the push can never rescue it).
        // KEYED constructions must NOT block here (validation-falsified an
        // await-everywhere draft): while a construction is pending, live
        // captures write into a null STT slot and that audio is dropped before
        // any ring buffer exists. awaitCoverage(0) is an instant probe — is
        // the answer already known? If not, the instance is built immediately
        // and its FIRST CONNECT (ring-buffer-covered) does the bounded wait
        // via the 4th-arg hook. Only the KEYLESS decision — permanent,
        // un-pushable — blocks for the full bound before the GoogleSTT
        // fallback. awaitCoverage never starts a pass: gateway
        // off/absent/already-settled resolves immediately, so machines
        // without a gateway pay nothing.
        gatewayCoverageSettled = await oneCliGw.awaitCoverage(apiKey ? 0 : STT_GATEWAY_COVERAGE_WAIT_MS);
        if (!gatewayCoverageSettled && !apiKey) {
          console.log('[STT] OneCLI gateway coverage still pending after bounded wait — deciding with what is known');
        }
      }
      // MIRROR NOTE: applySttGatewayRouting() re-evaluates this same decision
      // when gateway status changes later (late-bind push) -- keep in sync.
      if (isDefaultSttEndpoint && oneCliGw.isProviderRouted('openai') && oneCliGw.isRealtimeWsRoutable()) {
        const agent = oneCliGw.nodeHttpsAgent();
        const ca = oneCliGw.getCaCertificate();
        if (agent && ca) sttGatewayTransport = { agent, ca };
      }
      if (apiKey || sttGatewayTransport) {
        const effectiveSttKey = sttGatewayTransport ? ONECLI_PLACEHOLDER_KEY : apiKey;
        if (sttGatewayTransport) console.log('[STT] OpenAI streaming STT routed via OneCLI gateway');
        console.log(`[Main] Using OpenAIStreamingSTT for ${speaker}${baseUrl ? ` (custom endpoint: ${baseUrl})` : ' (WebSocket+REST fallback)'}`);
        // 4th arg arms the FIRST-connect deferral (suspenders to the
        // applySttGatewayRouting push) ONLY when the answer was still
        // unresolved here: if this instance's first connect still races the
        // coverage pass, it waits bounded for the answer instead of burning
        // attempts on the stored key.
        stt = new OpenAIStreamingSTT(
          effectiveSttKey,
          baseUrl,
          sttGatewayTransport,
          gatewayCoverageSettled ? null : (timeoutMs: number) => oneCliGw.awaitCoverage(timeoutMs),
        );
      } else {
        console.warn(`[Main] No API key for OpenAI STT, falling back to GoogleSTT`);
        stt = new GoogleSTT(speaker);
      }
```

(The `if (apiKey || sttGatewayTransport)`/`else` shape, log strings, placeholder-key swap, and the `new GoogleSTT(speaker)` fallback are byte-identical to today except for the new 4th constructor argument and its comment — the ONLY structural additions are the `gatewayCoverageSettled` block and that argument.)

(d) Call site A — `setupSystemAudioPipeline` (`:3660`, `:3680`): add `await` (the enclosing function is already `async`; the surrounding try/catch stays as-is):

```ts
          this.googleSTT = await this.createSTTProvider('interviewer');
```

```ts
          this.googleSTT_User = await this.createSTTProvider('user');
```

NOTE (validation): with the keyed openai path instant (`awaitCoverage(0)` is a microtask / one 0 ms-timer tick), these awaits open no material null-slot window. Only the KEYLESS case can park here up to 3s while already-running captures (`metadata?.audio` path) write to a null slot — accepted residual (ledger acceptable decision #2): the edge requires no stored key + gateway-only + meeting within ~3s of boot, and lands on the GoogleSTT fallback anyway.

(e) Call site C — `restartCapturesAfterResume` (`:3934`, `:3943`): add `await` the same way (enclosing function already `async`; the `?.start()` lines after them stay unchanged):

```ts
        this.googleSTT = await this.createSTTProvider('interviewer');
        this.googleSTT?.start();
```

```ts
        this.googleSTT_User = await this.createSTTProvider('user');
        this.googleSTT_User?.start();
```

NOTE (validation-surfaced): `restartCapturesAfterResume` starts captures (`:3884`/`:3912`) BEFORE these recreation lines, so a KEYLESS coverage wait here would drop up-to-3s of post-wake audio into a null slot; the keyed path is instant. Same accepted keyless residual as call site A (ledger acceptable decision #2).

(f) Call site B — `prewarmSttProviders` (`:3770-3786`) becomes async. Replace the whole method body (keep the existing doc comment above it, and append one paragraph to it as shown):

```ts
  /**
   * (…existing PERF doc comment stays…)
   *
   * ASYNC NOTE (boot-race fix): createSTTProvider now probes gateway coverage
   * (and, keyless only, awaits it bounded <=3s) before deciding, so prewarm is
   * async and fire-and-forget (void). GUARD (validation-surfaced): while parked
   * on an await, a meeting can start (and start() a fresh instance into the
   * slot) or the STT provider setting can change — the unguarded assignment
   * would replace a STARTED instance with a dead, never-started one, or install
   * a stale-provider build. Assign only when the slot is still empty AND the
   * build epoch is unchanged; otherwise discard our build (never started —
   * discard is side-effect-free, validation-verified for the OpenAI and Google
   * constructors).
   */
  public async prewarmSttProviders(): Promise<void> {
    if (this.googleSTT && this.googleSTT_User) return;
    try {
      if (!this.googleSTT) {
        console.log('[Main] Pre-warming interviewer STT provider...');
        const epoch = this.sttBuildEpoch;
        const built = await this.createSTTProvider('interviewer');
        if (!this.googleSTT && this.sttBuildEpoch === epoch) this.googleSTT = built;
        else console.log('[Main] Pre-warm discarded stale interviewer STT build (slot filled or provider changed during the coverage wait)');
      }
      if (!this.googleSTT_User) {
        console.log('[Main] Pre-warming user STT provider...');
        const epoch = this.sttBuildEpoch;
        const built = await this.createSTTProvider('user');
        if (!this.googleSTT_User && this.sttBuildEpoch === epoch) this.googleSTT_User = built;
        else console.log('[Main] Pre-warm discarded stale user STT build (slot filled or provider changed during the coverage wait)');
      }
    } catch (err) {
      // Pre-warm failure is non-fatal; setupSystemAudioPipeline will retry on
      // first meeting start with full error handling.
      console.warn('[Main] STT pre-warm failed (will retry on meeting start):', err);
    }
  }
```

(f2) The epoch guard's two supporting lines: add the field next to the STT slot declarations (near `googleSTT`), and bump it as the FIRST line of `_doReconfigureSttProvider`'s body (`:4640`; nothing else in that method changes):

```ts
  /** Bumped whenever the STT provider configuration is rebuilt; prewarm discards builds that crossed an epoch (stale-provider guard). */
  private sttBuildEpoch = 0;
```

```ts
    this.sttBuildEpoch++;
```

(g) Its caller (`:7842`):

```ts
  void appState.prewarmSttProviders();
```

- [ ] **Step 4: Update the pinned source-text tests to the new call shape**

(a) `electron/services/__tests__/AuditFixesSourceGuards.test.mjs` lines ~60/62 currently pin the literal assignment text, e.g. `this\.googleSTT\s*=\s*this\.createSTTProvider\('interviewer'\)`. Insert `await ` into each:

```js
        assert.match(source, /this\.googleSTT\s*=\s*await this\.createSTTProvider\('interviewer'\)/);
        assert.match(source, /this\.googleSTT_User\s*=\s*await this\.createSTTProvider\('user'\)/);
```

(Open the file and preserve whatever surrounding assertion text/messages exist — change ONLY the regex patterns, adding `await ` after `=\s*`.)

(b) `electron/audio/__tests__/OneCLISttWs.test.mjs` line 18 anchors on `createSTTProvider` source text (it requires the FIRST `isRealtimeWsRoutable()` occurrence in `main.ts` to stay inside `createSTTProvider` — still true after this change, since the new `awaitCoverage` line adds no `isRealtimeWsRoutable()` occurrence). Open it: if the anchor string is `'private createSTTProvider('`, change it to `'private async createSTTProvider('`; otherwise leave it untouched.

- [ ] **Step 5: Typecheck, build, run the affected suites**

```bash
npm run typecheck:electron
npm run build:electron
node --test electron/audio/__tests__/OneCLISttLateBinding.test.mjs
node --test electron/audio/__tests__/OneCLISttWs.test.mjs
node --test electron/audio/__tests__/OneCLISttBootDeferral.test.mjs
node --test electron/services/__tests__/AuditFixesSourceGuards.test.mjs
node --test electron/services/__tests__/OneCLIIpcAndBoot.test.mjs
node --test electron/services/__tests__/OneCLIGatewayService.test.mjs
node --test electron/audio/__tests__/OpenAISessionRestart.test.mjs
node --test electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs
```

Expected: typecheck clean (tsc will catch any call site missed in Step 3 — there must be none), all suites PASS. If `typecheck:electron` reports other `createSTTProvider` awaits missing, fix them the same way as (d)/(e) — the three call sites listed are the complete set as of `f7dd929` (grep-verified: invocation lines 3660, 3680, 3775, 3779, 3934, 3943 only).

- [ ] **Step 6: Commit**

```bash
git add electron/main.ts electron/audio/__tests__/OneCLISttLateBinding.test.mjs electron/audio/__tests__/OneCLISttWs.test.mjs electron/services/__tests__/AuditFixesSourceGuards.test.mjs
git commit -m "fix(stt): coverage probe before STT transport choice, bounded wait for keyless fallback, guarded prewarm

createSTTProvider is now async: the openai branch probes coverage
instantly (awaitCoverage(0)) to arm the first-connect deferral hook, and
waits <=3s ONLY before the keyless GoogleSTT fallback (previously a
frozen wrong decision). Keyed constructions stay instant so live
captures never write into a null STT slot. prewarmSttProviders discards
stale builds (slot/epoch guard). Push mechanism (applySttGatewayRouting)
unchanged.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 4: Manual QA checklist update + full regression sweep

**Files:**
- Modify: `docs/plans/verification/2026-07-27-stt-openai-gateway-first-manual-checklist.md`

**Interfaces:**
- Consumes: the log lines produced by Tasks 2-3: `[OpenAIStreaming] Deferring first connect up to 3000ms for OneCLI gateway coverage...`, `[OpenAIStreaming] Gateway coverage settled — connecting (gateway)`, `[STT] OneCLI gateway coverage still pending after bounded wait — deciding with what is known`, plus the pre-existing `[STT] OpenAI streaming STT routed via OneCLI gateway` (construction) and `[STT] OpenAI streaming STT routed via OneCLI gateway (late-bound)` (push).
- Produces: an updated checklist a human runs on the Windows build.

- [ ] **Step 1: Update scenario 1 (EARLY)**

Replace the scenario-1 checkbox paragraph (line 5 — it currently carries a RACE NOTE with a re-run-once amnesty) with:

```markdown
- [ ] EARLY — `npm run test:fixture-smoke -- -Stt openai` PASSES with the stale stored sk-proj key still present: run JSONL `run_start` shows `resolvedSttProvider: 'openai'` and `keyPresence.openAiSttKey: true`, verify-run.mjs reports zero `stage:'stt'` error lines, RESULT PASS (history: 23x `Incorrect API key` before the push fix, then 4x before this bounded-wait fix). The boot race is now closed by design — belt (coverage push) + suspenders (bounded <=3s coverage wait before the keyless fallback decision and before the first connect): expect either the construction-time route (`[STT] OpenAI streaming STT routed via OneCLI gateway` with no prior stt errors) or the deferral pair (`[OpenAIStreaming] Deferring first connect up to 3000ms for OneCLI gateway coverage...` then `[OpenAIStreaming] Gateway coverage settled — connecting (gateway)`). ANY `stage:'stt'` auth error with the stored key is now a regression: FAIL and escalate — do NOT loop re-runs. Exception: if the log shows `[OpenAIStreaming] Gateway coverage still pending after bounded wait — connecting (direct)` AND `[OneCLIGateway] coverage complete` appears more than 3s after the first connect attempt, the coverage pass exceeded the bound on this hardware; re-run ONCE, and if it persists escalate with the timing evidence (options: raise the bound, or harness readiness gating).
```

- [ ] **Step 2: Update scenario 2 (Log ordering)**

Replace the scenario-2 checkbox paragraph (line 6) with:

```markdown
- [ ] Log ordering proves gateway-first routing: EITHER (a) the prewarm-time bounded wait resolved coverage before construction, shown by `[STT] OpenAI streaming STT routed via OneCLI gateway` (construction-time) with no `(late-bound)` line needed, OR (b) construction beat coverage and the push healed it, shown by `[STT] OpenAI streaming STT routed via OneCLI gateway (late-bound)` and `[OpenAIStreaming] Gateway route updated: gateway (applies on next connect)` after `[OneCLIGateway] coverage complete`. Both prove the gateway wins over the stale stored key; record which path this run took.
```

- [ ] **Step 3: Update the keyless known-limit note**

Replace the third `>` blockquote (line 15, tagged `(validation-surfaced, follow-up)`) with:

```markdown
> Known limit (narrowed by the 2026-07-27 bounded-wait fix) — the keyless decision in createSTTProvider now waits <=3s for coverage before falling back to GoogleSTT, so a gateway-only user with NO stored key gets OpenAI-via-gateway whenever coverage settles within the bound. Only when the coverage pass exceeds the bound does the GoogleSTT fallback still freeze (the push cannot upgrade a non-OpenAI instance) until an STT settings change or resume rebuilds through the gate.
```

- [ ] **Step 4: Run the SUITE REGRESSION PROTOCOL (final sweep)**

```bash
cd /home/dan/code/iago/.worktrees/stt-gateway-boot-race
npm run build:electron
files=$(find electron/services/__tests__ -name '*.test.mjs' ! -name 'IntelligenceEngineScreenContext.test.mjs' | sort)
node --test $files 'electron/llm/__tests__/**/*.test.mjs' 'electron/llm/codeVerification/__tests__/**/*.test.mjs' 'electron/audio/__tests__/**/*.test.mjs' 'electron/update/**/*.test.mjs' > /tmp/sweep.tap 2>&1 || true
grep '^not ok' /tmp/sweep.tap | sed 's/^not ok [0-9]* - //' | sort > /tmp/sweep-failures.txt
comm -13 /tmp/test-baseline-failures.txt /tmp/sweep-failures.txt   # PASS criterion: empty (no NEW failing names)
node --test --test-force-exit electron/services/__tests__/IntelligenceEngineScreenContext.test.mjs   # run the excluded file alone; expect pass
```

Expected: the `comm` output is EMPTY and the excluded file passes. If any NEW failing name appears, fix it before committing (do not rebaseline).

- [ ] **Step 5: Optional live sanity check (only if the local gateway is up)**

```bash
curl -s -m 3 -H "Authorization: Bearer placeholder" http://127.0.0.1:10254/v1/health || echo "gateway not running — skip (Windows manual checklist covers live verification)"
```

Expected: either a health JSON (gateway present — the Windows `-Stt openai` fixture run in the checklist is the real live verification) or the skip message. No env `OPENAI_API_KEY` is needed by design.

- [ ] **Step 6: Commit**

```bash
git add docs/plans/verification/2026-07-27-stt-openai-gateway-first-manual-checklist.md
git commit -m "docs(stt): checklist expects 0 stt errors in EARLY scenario (boot race closed)

Scenario 1 drops the re-run amnesty (regression on any stored-key auth
error), scenario 2 accepts construction-time OR late-bound gateway
routing, keyless known-limit narrowed to coverage passes exceeding the
3s bound.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

## Verification summary (what proves the user story)

The end-user story — "meeting started right after app boot transcribes through the gateway with zero auth errors, stale stored key still present" — is proven at three levels:

1. **Behavioral unit level (automated, this plan):** `OneCLISttBootDeferral.test.mjs` proves the first connect waits for the pushed route and never burns an attempt on the stored key while coverage is pending; `OneCLIGatewayService.test.mjs` proves the wait is bounded, early-resolving, pass-preserving, and free on machines without a gateway.
2. **Wiring level (automated, this plan):** the structural tests pin probe-before-gate, bounded-wait-before-keyless-fallback, the armed deferral hook, and the guarded prewarm in `main.ts`; the regression sweep proves the existing gateway-first suites (`OneCLISttLateBinding`, `OneCLISttWs`, `OpenAIRealtimeGAProtocol`, `OpenAISessionRestart`, gateway service suites) still pass.
3. **Production outcome level (manual, Windows checklist — updated by Task 4):** `npm run test:fixture-smoke -- -Stt openai` with the stale stored key must PASS scenario 1 with zero `stage:'stt'` errors. This is a real end-to-end run against the real gateway — no stubs, mocks, or synthetic endpoints stand in for the outcome; the automated tests use injected fakes only for the wait/probe seams the service constructor already exposes, and the fixture run exercises the production path. The checklist run is executed by the user on the Windows build (this repo's WSL side cannot run `npm run dist`/`npm start` by constraint); the plan's automated coverage plus the updated checklist is the complete verification story for this change.

## Self-review record

- **Spec coverage:** coverage consulted in `createSTTProvider` before the transport choice → Task 3 (instant `awaitCoverage(0)` probe when keyed — a blocking wait there was VALIDATION-FALSIFIED, see below); keyless fallback covered by the full bounded wait → Task 3 (structural test pins wait-before-`new GoogleSTT(speaker)`); "no wait when gateway off/absent" → Task 1 (`mode off` / `nothing probed` tests); "resolves early / times out" → Task 1 tests; class-deferral alternative → adopted IN ADDITION because the prewarm-reuse path makes a construction-only wait unable to gate the observed first connect (rationale in Architecture); `awaitCoverage` helper, no other service changes → Task 1 (one private flag + one method); push mechanism unchanged → Global Constraints + no Task touches `applySttGatewayRouting`; custom-baseUrl bypass / off-mode / stored-key fallback / token scrubbing preserved → Task 2 test 'custom endpoint never defers' + GUARD test, Task 3 branch code byte-preserves those lines; unit tests in repo structural style with dist-electron imports → Tasks 1-3; baseline protocol → Task 1 Step 0 + Task 4 Step 4; existing suites keep passing → Task 2 Step 4, Task 3 Step 5, Task 4 Step 4; checklist update → Task 4; out-of-scope items (other providers, coverage internals, RAG follow-up, routing-check consolidation) → untouched by any task.
- **No silent deferrals:** the only manual element is the Windows fixture run, which is the spec's own designated verification vehicle (the checklist), not a stub standing in for behavior — every code behavior has an automated test in Tasks 1-3.
- **Type consistency check:** `awaitCoverage(timeoutMs: number): Promise<boolean>` used identically in Task 1 (definition), Task 2 (hook type `(timeoutMs: number) => Promise<boolean>`), Task 3 (call + hook lambda; `awaitCoverage(0)` is a legal timeout per Task 1's contract — off/settled → immediate `true`, nothing probed → immediate `false`, in-flight → `false` on the 0 ms timer). Call shape `awaitCoverage(apiKey ? 0 : STT_GATEWAY_COVERAGE_WAIT_MS)` identical between Task 3 Step 3(c) and the structural-test regex. Constant name `STT_GATEWAY_COVERAGE_WAIT_MS` identical across Tasks 2 and 3 and the structural tests. Constructor arity/order identical between Task 2 definition and Task 3 call. Prewarm guard strings identical between Task 3 Step 3(f) code and the Step 1 structural test (`const epoch = this.sttBuildEpoch`, `if (!this.googleSTT && this.sttBuildEpoch === epoch) this.googleSTT = built;`, user-slot twin).
- **Load-bearing validation record (2026-07-27, this revision):** A1/A2/A6 FALSIFIED and fixed — keyed constructions no longer block (instant probe; the in-class deferral carries the wait where the ring buffer genuinely covers audio); prewarm gained the slot/epoch stale-build guard (an unguarded overwrite could replace a STARTED meeting instance with a dead one, or install a stale-provider build); the per-decision 3s bound and worst-case latency budget (keyed ≈3s, keyless ≤6s) are documented in Global Constraints. VERIFIED: A3 (detection pass is structurally kicked off in the AppState constructor before prewarm), A4 (void prewarm breaks no completion-dependency; FixtureRun's ordering contract is call-order only), A5 (pass normally ≤3s; tail bounded ≈62s with enumerated triggers — on-target measurement stays with the Task 4 checklist), A7 (the failing fixture connect IS a prewarmed instance), A10 (the onStatusChange push lands synchronously BEFORE `detectInFlight` waiters run — a deferral wakes to an already-landed route by ordering, not luck), A11 (discarding never-started OpenAI/Google builds is side-effect-free). Degraded-path note N1: a REJECTING detection pass settles waiters without a push; the deferral then connects direct with the stored key — identical to the timeout path, bounded. Accepted residuals (ledger): keyless-only ≤3s null-slot audio window on the pre-attached-audio and resume paths; on-target coverage-timing distribution unmeasured (checklist escape hatch records it). Full ledger: `.worktrees/.the-usual-logs/stt-gateway-boot-race/load-bearing-ledger.md`.
