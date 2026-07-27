# STT OpenAI Gateway-First (Late-Bindable Transport) Implementation Plan

> **For agentic workers:** This plan is executed task-by-task by the
> workflow's execute stage: a fresh implementer per task, with a spec +
> quality review after each task. Steps use checkbox (`- [ ]`) syntax
> for tracking.

**Goal:** Make the OpenAI STT gateway decision late and refreshable so a stale stored API key never beats an available OneCLI gateway (gateway-first), fixing the 2026-07-27 Windows fixture-smoke failure (23x `Incorrect API key` sent direct to api.openai.com while chat in the same run was gateway-routed).

**Architecture:** Add a `setGatewayTransport(transport, apiKey)` method to `OpenAIStreamingSTT` (mirrors the existing `setApiKey` late-mutation pattern, but deliberately WITHOUT the close+reopen — an established session may finish; every fresh connect and REST upload already reads `this.gatewayTransport`/`this.apiKey` at attempt time). Add `AppState.applySttGatewayRouting()` in `electron/main.ts` that recomputes the same gateway gate used at construction and pushes the current best route into live instances, wired into the existing `OneCLIGatewayService.onStatusChange` subscriber — the exact same hook that already rebuilds the LLM clients when coverage resolves.

**Tech Stack:** Electron main process (TypeScript, compiled to `dist-electron`), `ws` WebSocket client, axios REST fallback, Node built-in test runner (`node --test`, `*.test.mjs`, `node:assert/strict`).

## Global Constraints

- **Worktree:** all work happens in `/home/dan/code/iago/.worktrees/stt-openai-gateway-first` on branch `stt-openai-gateway-first`. The main working tree has PRE-EXISTING uncommitted files (modified `DeepgramStreamingSTT.ts` + untracked `finalizationGuard.*`) unrelated to this work — the worktree forks from committed HEAD so they don't appear here; do NOT touch or absorb them.
- **WSL command policy:** ALLOWED: `npm install`, `npm run build:electron`, `npm run typecheck:electron`, `node --test <files>`, `npx tsc`. FORBIDDEN: `npm run dist`, `npm start`, anything that launches the app, and plain `npm test` (VALIDATION-VERIFIED to never terminate in WSL — use the SUITE REGRESSION PROTOCOL below instead).
- **SUITE REGRESSION PROTOCOL (per docs/plans/2026-07-24-gpt-5-6-model-config.md, all-depth refinement):** exclude `IntelligenceEngineScreenContext.test.mjs` from the sweep and run it alone with `--test-force-exit`. PASS = `comm -13 /tmp/test-baseline-failures.txt /tmp/sweep-failures.txt` is empty AND the excluded file passes. Only NEW failing test names count; main carries ~340 all-depth pre-existing failures that are not your concern. Never use `--test-force-exit` on the full sweep. Known flake to absorb via re-run: `LocalWhisperSTT.waitForDrain (fixture-smoke tail-segment-loss fix)`. Exact commands are in Task 1 Step 0 and Task 4 Step 1. SWEEP SANITY CHECK (VALIDATION-VERIFIED sharp edge): a mistyped glob runs 0 tests and exits 0 with a normal TAP summary — after every sweep/baseline run, confirm it actually ran tests (`grep -c -E '^(not )?ok ' /tmp/sweep.tap` must be in the thousands, comparable to the baseline); a near-zero count means a glob typo, NOT a pass.
- **Placeholder key:** the literal is `'onecli-managed'`, exported as `ONECLI_PLACEHOLDER_KEY` from `electron/services/onecliTransport.ts:17`. It is NOT a secret (do not redact it); NEVER persist it into CredentialsManager/SettingsManager/.env.
- **Pinned source-text tests (do not break):** `electron/audio/__tests__/OneCLISttWs.test.mjs` asserts on RAW SOURCE TEXT of `OpenAIStreamingSTT.ts` lines ~206 (field decl), ~222 (ctor param), ~443 (WS transport spread), ~1335 (REST transport spread) and on `main.ts` `createSTTProvider`'s openai branch (region ±2000 chars around the FIRST `isRealtimeWsRoutable()` occurrence must contain `ONECLI_PLACEHOLDER_KEY` and `apiKey || sttGatewayTransport`). Do NOT reformat those lines, do NOT extract the inline `{ agent: unknown; ca: string } | null` type into a named type, and do NOT move code above `createSTTProvider` that contains `isRealtimeWsRoutable()` (it would shift the test's `indexOf` anchor). The new `applySttGatewayRouting()` method must be placed AFTER `createSTTProvider` in the file.
- **Token hygiene:** never interpolate `this.apiKey` (or any key/token) into log lines; `_scrubBearerTokens` remains the defensive layer for server-echoed bodies.
- **Live verification (optional, encouraged; NEVER commit spike scripts):** OneCLI gateway dashboard `http://127.0.0.1:10254` (GET `/v1/agents` for the `aoc_` token, GET `/v1/container-config` for the CA); placeholder Bearer per convention; fixture audio at `test/fixtures/audio/dnd-smoke.mic.wav`. NO `OPENAI_API_KEY` exists in the WSL env (deliberate — do not add one).
- **Docs:** README.md is the only end-user markdown doc; this plan and the manual checklist under `docs/plans/` are working/agent docs and are fine. No other new markdown files.
- **Commits:** conventional commits (`feat(stt):`, `fix(stt):`, `test(stt):`, `docs(stt):`), imperative subject, body explains WHY and names the covering test, and EVERY commit carries this trailer verbatim:

  ```
  🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

  Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
  ```

- **Out of scope:** STT providers other than OpenAI; OneCLI detection/coverage internals (the existing `onStatusChange` hook is sufficient — no new events needed); the stale sk-proj key stored in the app (user deletes it via settings; no key-cleanup UX); gpt-realtime-whisper protocol behavior (just merged, working).

---

## Design Notes (read before Task 1)

### Root cause (verified 2026-07-27 by code reading; line anchors re-verified in this worktree)

- `electron/main.ts:2701-2728` (`createSTTProvider`, openai branch): builds `sttGatewayTransport` only if `isDefaultSttEndpoint && oneCliGw.isProviderRouted('openai') && oneCliGw.isRealtimeWsRoutable()` AT CONSTRUCTION TIME (gate at :2715, construction at :2724). If the gate is false the instance is built with the STORED key and `null` transport — permanently.
- `electron/services/OneCLIGatewayService.ts`: `isRealtimeWsRoutable()` (:211-213) = `this.active && this.realtimeWsRoutable === true`; `realtimeWsRoutable` starts `null` (:96) and only becomes `true` after the async coverage pass commits (:536-538), which includes a live realtime-WS probe taking seconds after boot. The service `emit()`s to its `onStatusChange` listeners at :523 (activation, coverage still stale) and :541 (coverage final).
- **The race:** `prewarmSttProviders()` (`main.ts:3721`, called at app launch) constructs the OpenAI STT objects while `oneCliGateway.start()` (`main.ts:1004`) is explicitly fire-and-forget — so the instances are typically built seconds BEFORE coverage resolves, freeze the stored (stale, invalid) key, and are never revisited. Every request in the fixture run then 401'd direct against api.openai.com.
- **The contrast:** the LLM side IS push-rebuilt — the sole `onStatusChange` subscriber (`main.ts:994-999`) calls `llmHelper.applyGatewayRouting()` (logs `[LLMHelper] OneCLI gateway routing applied`, fires on both emits). STT has no equivalent. That is the gap this plan closes.
- **Validation status (load-bearing stage, 2026-07-27):** the whole mechanism above was independently re-verified against code (freeze at construction, un-awaited `start()`, no rebuild path in a fixture run, fixture key-injection ruled out as a distinct cause). A **live probe** confirmed the error channel: an invalid-key realtime-WS upgrade against api.openai.com completes with HTTP 101 and then delivers an in-band `{type:'error', code:'invalid_api_key'}` frame — i.e. it reaches `_handleWsMessage`'s `case 'error':`, the exact source of the 23x log lines (a reconnect storm across ≤9 WS attempts × 2 channels plus per-flush REST 401s — not 23 utterances). **One residual:** "chat was gateway-routed" proves `isProviderRouted('openai')` but NOT that the realtime-WS probe succeeded on that machine; if the probe had failed, the same 23x-401 signature appears and the push computes `transport = null`. Check the archived 2026-07-27 run log for the `[OneCLIGateway] coverage complete … realtime WS: <bool>` line (OneCLIGatewayService.ts:540) at/before the Windows gate (checklist item added). Even in that case the push still heals later successful re-probes.

### Chosen shape and why

- **Push, not poll, not bounded wait.** `_connectWs` (:426, transport spread at :443) and `_restUpload` (:1311, spread at :1335) already read `this.gatewayTransport` / `this.apiKey` fresh on EVERY attempt — the decision inputs are instance fields; only the fields were frozen. Keeping the fields current via a push from the existing `onStatusChange` hook makes every future connect/reconnect/REST attempt late-bound, satisfying the "re-check at connect/reconnect time" requirement with zero new machinery in the connect paths. The bounded-wait alternative (block `createSTTProvider` ≤2-3s) was rejected: `createSTTProvider` is synchronous, the wait would ripple async through four call sites, and the push covers strictly more cases (including gateway re-probes long after boot).
- **Key travels with the transport** — they are one decision: gateway ⇒ `ONECLI_PLACEHOLDER_KEY` (the gateway injects the real credential in transit), direct ⇒ stored key. So the setter takes both.
- **No mid-flight socket surgery** (user decision in spec): unlike `setApiKey` (:238-253, which deliberately close+reopens), `setGatewayTransport` only stores. A session already connected with a stored key may finish; the next connect (lazy write-connect :371, backoff reconnect :1051, model advance :611, proactive session restart :1138) picks up the current best route. In the bug scenario the stored key is invalid, so the session is failing/retrying anyway and the very next retry heals onto the gateway.
- **Mirror, don't refactor.** `applySttGatewayRouting()` duplicates the ~10-line gate from `createSTTProvider` instead of extracting a shared helper. This is deliberate and follows the codebase's existing pattern (`test-stt-connection` in `ipcHandlers.ts:3603-3621` already "deliberately mirrors createSTTProvider"), and it keeps the pinned source-text tests on the openai branch byte-safe. Both sites get MIRROR NOTE comments pointing at each other.
- **REST-mode instances heal too:** if the WS ladder already exhausted onto REST (mode `'rest'`) when the push lands, the next `_restUpload` rides the gateway agent with the placeholder key (whisper-1 REST via gateway is an established, tested path). The session does not climb back to WS until its next start — accepted, documented in the checklist as a known limit.
- **Gateway death with no stored key:** `applySttGatewayRouting()` pushes nothing when there is neither a gateway route nor a stored key (nothing better exists). This matches the pre-existing documented known limit ("mid-meeting gateway death leaves the streaming-STT session on the stale transport until the meeting/STT session restarts").
- **Off-mode / absence:** mode `'off'` (and gateway absence) drive `deactivate()` → `isProviderRouted`/`isRealtimeWsRoutable` both false (each checks `this.active`) → the push computes `transport = null`, `effectiveKey = stored key` → stored-key fallback preserved. Those predicates are already covered by `OneCLIGatewayService.test.mjs`; the new tests pin that the push path gates on them.
- **Known limit (VALIDATION-SURFACED, follow-up, not fixed here) — keyless prewarm freezes GoogleSTT:** if provider=openai with NO stored key and coverage unresolved at prewarm, `createSTTProvider` falls back to `new GoogleSTT` (main.ts:2726-2727); the fields then hold a non-OpenAI instance the duck-typed push can never upgrade (`targets.length === 0` → return). A gateway-only (keyless) user stays on GoogleSTT until an STT settings change or resume rebuilds through the gate. Distinct from the "gateway death with no stored key" limit above (here a gateway route EXISTS but the wrong class occupies the fields). Fixing it needs provider-rebuild plumbing, outside this push's minimal shape — documented in the Task 4 checklist known-limits.
- **Why the "never re-frozen" invariant holds (VALIDATION-VERIFIED):** `OpenAIStreamingSTT.setApiKey` has zero production callers (repo-wide grep; only `llmHelper.setApiKey` is called anywhere), and every rebuild path nulls + recreates through the live gate. So no post-push mutator can re-freeze the stale key today — but that safety is incidental, not guarded: any FUTURE key-change path that calls STT `setApiKey` directly must re-run the routing gate (call `applySttGatewayRouting()` after it) or it will reintroduce this bug class.

### Uniformity audit — other construction-time gateway decisions (spec item 4; verified in this worktree)

| Path | Frozen decision? | Action |
|---|---|---|
| `RestSTT` (groq/azure/ibmwatson STT) | **No** — resolves the gateway **per upload** (`electron/audio/RestSTT.ts:143-162`, header comment: "Resolved per upload so routing follows the gateway live") | None needed (already the pattern this plan adopts) |
| `test-stt-connection` / `test-llm-connection` (`ipcHandlers.ts:3603-3621`, `:3809-3819`) | **No frozen instance** — the decision is recomputed fresh on every invocation (user-triggered, one-shot) | None needed |
| `local-whisper` | Local inference, no gateway | None |
| RAG/embeddings (`main.ts:1206-1214`, `:1229-1246`) | **Partially** — the *transport* is resolved per-request via `resolveOpenAIDirectFetch()` ("Resolved on EVERY request so routing follows gateway activation/death live"), so the gateway still engages late; only the *key* choice (`isProviderRouted('openai') ? ONECLI_PLACEHOLDER_KEY : undefined`) is frozen at startup | **Follow-up, not fixed here** (spec authorizes: "fix uniformly if cheap, note as follow-up if not"). VALIDATION NOTE: mechanically cheaper than first thought — `RAGManager.initializeEmbeddings()` already exists and is already re-invoked post-boot (main.ts:1208) — so the deferral rests NOT on cost but on (a) it is not an STT path (out of this plan's scope), (b) mid-session re-init safety of RAGManager was not audited, and (c) because the transport resolves per-request, gateway-first already holds for requests made after coverage — the residual gap is only the availability decision when NO stored key exists at startup. |

So the OpenAI streaming STT path fixed by this plan is the only path with a fully frozen, user-visible gateway decision.

### What proves the end-user story

The end-user story is: *"with the OneCLI gateway available and a stale/invalid stored OpenAI key still present in settings, an openai-STT meeting transcribes via the gateway — no 401 spam."* Production proof is the Windows manual QA gate (`fixture-smoke.ps1 -Stt openai` must now PASS with the stale key still stored — Task 4's checklist, run manually after merge per repo convention: WSL cannot build/run the app). VALIDATION CAVEAT (accepted risk): verify-run.mjs counts EVERY `stage:'stt'` error line with zero tolerance, the harness has no coverage-readiness gating, and the no-socket-surgery design deliberately does not close the boot race — so the gate rides a push-vs-first-connect race (coverage ~1-3s typical/12s cap vs first lazy STT connect ~2-4s after boot). Assessed likely-pass; the checklist carries explicit race-aware guidance (one re-run allowed on a heal-evidenced FAIL, escalation if persistent) rather than a forced reconnect, which would reverse the standing no-surgery user decision. The automated tests in Tasks 1-3 prove each link of that chain against the real compiled class (no mocks of the gateway decision itself): late-bound field update, no socket surgery, connect paths reading fields fresh (pinned), gate parity between construction and push, wiring into the real `onStatusChange` hook.

---

### Task 1: Late-bindable gateway transport on `OpenAIStreamingSTT`

**Files:**
- Modify: `electron/audio/OpenAIStreamingSTT.ts` (insert new public method immediately after `setApiKey`, i.e. after line ~253)
- Test: `electron/audio/__tests__/OneCLISttLateBinding.test.mjs` (new file)

**Interfaces:**
- Consumes: existing private fields `this.gatewayTransport` (:206), `this.apiKey` (:118), `this.isCustomEndpoint` (:203); existing `setApiKey` (:238-253) as the adjacent pattern.
- Produces: `public setGatewayTransport(transport: { agent: unknown; ca: string } | null, apiKey: string): void` — Task 2's `applySttGatewayRouting()` calls exactly this signature on live instances.

- [ ] **Step 0: Capture the regression baseline (once, on the clean worktree)**

```bash
cd /home/dan/code/iago/.worktrees/stt-openai-gateway-first
npm install
npm run build:electron
files=$(find electron/services/__tests__ -name '*.test.mjs' ! -name 'IntelligenceEngineScreenContext.test.mjs' | sort)
node --test $files 'electron/llm/__tests__/**/*.test.mjs' 'electron/llm/codeVerification/__tests__/**/*.test.mjs' 'electron/audio/__tests__/**/*.test.mjs' 'electron/update/**/*.test.mjs' > /tmp/test-baseline-1.tap 2>&1 || true
node --test $files 'electron/llm/__tests__/**/*.test.mjs' 'electron/llm/codeVerification/__tests__/**/*.test.mjs' 'electron/audio/__tests__/**/*.test.mjs' 'electron/update/**/*.test.mjs' > /tmp/test-baseline-2.tap 2>&1 || true
cat /tmp/test-baseline-1.tap /tmp/test-baseline-2.tap | grep -E '^ *not ok' | sed -E 's/^ *not ok [0-9]+ - //' | sort -u > /tmp/test-baseline-failures.txt
wc -l /tmp/test-baseline-failures.txt
```

Expected: a non-trivial count (~340 all-depth pre-existing failures inherited from main). `/tmp` artifacts are never committed.

- [ ] **Step 1: Write the failing tests**

Create `electron/audio/__tests__/OneCLISttLateBinding.test.mjs` with exactly this content:

```js
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const compiledPath = path.resolve(__dirname, '../../../dist-electron/electron/audio/OpenAIStreamingSTT.js');
if (!fs.existsSync(compiledPath)) {
    throw new Error(
        `Compiled file not found: ${compiledPath}\n` +
        `Run 'npm run build:electron' before this test suite.`
    );
}
const { OpenAIStreamingSTT } = await import(pathToFileURL(compiledPath).href);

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

const FAKE_TRANSPORT = { agent: { fake: 'agent' }, ca: 'FAKE-PEM' };

describe('late-binding gateway transport (gateway-first fix)', () => {
    test('construction with null transport, push later: next connect inputs are updated', () => {
        const stt = trackStt(new OpenAIStreamingSTT('sk-stored-key'));
        assert.strictEqual(stt.gatewayTransport, null);
        stt.setGatewayTransport(FAKE_TRANSPORT, 'onecli-managed');
        assert.strictEqual(stt.gatewayTransport, FAKE_TRANSPORT);
        assert.strictEqual(stt.apiKey, 'onecli-managed');
        // _connectWs (:443) and _restUpload (:1335) read these fields fresh on
        // every attempt (shape pinned by OneCLISttWs.test.mjs), so the next
        // connect rides the gateway with the placeholder key.
    });

    test('push does NOT tear down a live socket (session may finish; next connect re-routes)', () => {
        const stt = trackStt(new OpenAIStreamingSTT('sk-stored-key'));
        stt.isActive = true;
        stt.mode = 'ws';
        let closed = 0;
        let connected = 0;
        stt._closeWs = () => { closed++; };
        stt._connectWs = () => { connected++; };
        stt.setGatewayTransport(FAKE_TRANSPORT, 'onecli-managed');
        assert.strictEqual(closed, 0, 'no mid-flight socket surgery');
        assert.strictEqual(connected, 0, 'no forced reconnect');
    });

    test('custom baseUrl bypass preserved: transport push is ignored on custom endpoints', () => {
        const stt = trackStt(new OpenAIStreamingSTT('sk-stored-key', 'https://speaches.example.com'));
        stt.setGatewayTransport(FAKE_TRANSPORT, 'onecli-managed');
        assert.strictEqual(stt.gatewayTransport, null, 'custom endpoints are never gateway-routed');
        assert.strictEqual(stt.apiKey, 'sk-stored-key', 'stored key untouched on the bypass path');
    });

    test('stored-key fallback preserved: pushing null transport restores the direct route', () => {
        const stt = trackStt(new OpenAIStreamingSTT('sk-stored-key'));
        stt.setGatewayTransport(FAKE_TRANSPORT, 'onecli-managed');
        stt.setGatewayTransport(null, 'sk-stored-key');
        assert.strictEqual(stt.gatewayTransport, null);
        assert.strictEqual(stt.apiKey, 'sk-stored-key');
    });

    test('setGatewayTransport never logs key material', () => {
        const source = read('electron/audio/OpenAIStreamingSTT.ts');
        const idx = source.indexOf('public setGatewayTransport(');
        assert.notStrictEqual(idx, -1, 'method must exist');
        const end = source.indexOf('\n    public ', idx + 1);
        const body = source.slice(idx, end === -1 ? idx + 2000 : end);
        assert.doesNotMatch(body, /console\.[a-z]+\([^\n]*apiKey/, 'log lines must not interpolate the key');
    });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

```bash
cd /home/dan/code/iago/.worktrees/stt-openai-gateway-first
npm run build:electron
node --test electron/audio/__tests__/OneCLISttLateBinding.test.mjs
```

Expected: FAIL — 5 failing tests (`stt.setGatewayTransport is not a function` for the behavioral ones; `method must exist` for the source-text one).

- [ ] **Step 3: Implement `setGatewayTransport`**

In `electron/audio/OpenAIStreamingSTT.ts`, insert immediately AFTER the closing brace of `setApiKey` (line ~253) and BEFORE `setRecognitionLanguage`:

```ts
    /**
     * Late-bind (or drop) the OneCLI gateway transport on a live instance.
     *
     * WHY: gateway coverage (detect -> introspection/probe -> live realtime-WS
     * probe) resolves seconds AFTER boot, while prewarmSttProviders()
     * constructs this object at app launch -- so the construction-time gateway
     * decision in main.ts createSTTProvider can be permanently stale
     * (2026-07-27 Windows fixture QA: 23x 'Incorrect API key' sent direct
     * while the gateway was available). main.ts pushes the fresh decision
     * here from its OneCLIGatewayService.onStatusChange subscriber
     * (applySttGatewayRouting -- the same hook that rebuilds the LLM clients).
     *
     * Unlike setApiKey, this does NOT close+reopen a live socket: an
     * established session may finish on its previous route; every fresh
     * connect (lazy write-connect, backoff reconnect, model advance,
     * proactive session restart) and every REST upload reads
     * this.gatewayTransport / this.apiKey at attempt time, so the next
     * attempt picks up the current best route. No mid-flight socket surgery.
     *
     * The key travels with the transport because they are one decision:
     * gateway => ONECLI_PLACEHOLDER_KEY (the gateway injects the real
     * credential in transit), direct => stored key.
     */
    public setGatewayTransport(transport: { agent: unknown; ca: string } | null, apiKey: string): void {
        if (this.isCustomEndpoint) {
            // Custom OpenAI-compatible endpoints are never gateway-routed
            // (REST-only against that endpoint) -- same rule as construction.
            return;
        }
        const changed = this.gatewayTransport !== transport || this.apiKey !== apiKey;
        this.gatewayTransport = transport;
        this.apiKey = apiKey;
        if (changed) {
            console.log(`[OpenAIStreaming] Gateway route updated: ${transport ? 'gateway' : 'direct'} (applies on next connect)`);
        }
    }
```

Do NOT touch lines :206, :222, :443, :1335 (pinned by `OneCLISttWs.test.mjs`).

- [ ] **Step 4: Build, typecheck, and run the tests to verify they pass**

```bash
cd /home/dan/code/iago/.worktrees/stt-openai-gateway-first
npm run typecheck:electron
npm run build:electron
node --test electron/audio/__tests__/OneCLISttLateBinding.test.mjs electron/audio/__tests__/OneCLISttWs.test.mjs electron/audio/__tests__/OpenAISessionRestart.test.mjs
```

Expected: PASS — 5 new tests pass, and the pinned `OneCLISttWs` (4 tests) + `OpenAISessionRestart` suites keep passing.

- [ ] **Step 5: Run the SUITE REGRESSION PROTOCOL**

```bash
cd /home/dan/code/iago/.worktrees/stt-openai-gateway-first
files=$(find electron/services/__tests__ -name '*.test.mjs' ! -name 'IntelligenceEngineScreenContext.test.mjs' | sort)
node --test $files 'electron/llm/__tests__/**/*.test.mjs' 'electron/llm/codeVerification/__tests__/**/*.test.mjs' 'electron/audio/__tests__/**/*.test.mjs' 'electron/update/**/*.test.mjs' > /tmp/sweep.tap 2>&1 || true
grep -E '^ *not ok' /tmp/sweep.tap | sed -E 's/^ *not ok [0-9]+ - //' | sort > /tmp/sweep-failures.txt
comm -13 /tmp/test-baseline-failures.txt /tmp/sweep-failures.txt
node --test --test-force-exit electron/services/__tests__/IntelligenceEngineScreenContext.test.mjs
```

Expected: `comm -13` output empty (if non-empty, re-run the sweep once — only names failing in BOTH runs count) AND the excluded file passes.

- [ ] **Step 6: Commit**

```bash
cd /home/dan/code/iago/.worktrees/stt-openai-gateway-first
git add electron/audio/OpenAIStreamingSTT.ts electron/audio/__tests__/OneCLISttLateBinding.test.mjs
git commit -m "$(cat <<'EOF'
feat(stt): late-bindable OneCLI gateway transport on OpenAIStreamingSTT

The gateway transport was constructor-frozen: an instance built before the
gateway's async coverage pass resolved (prewarm at launch, meeting started
soon after boot) kept the stored key forever -- the 2026-07-27 Windows
fixture QA hit 23x 'Incorrect API key' direct to api.openai.com while chat
in the same run was gateway-routed. setGatewayTransport(transport, key)
updates the connect-time inputs without mid-flight socket surgery; every
fresh WS connect and REST upload already reads them per attempt.

Covered by OneCLISttLateBinding.test.mjs (5 tests): late-bind push,
no forced reconnect, custom-baseUrl bypass, stored-key fallback restore,
no key material in logs.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
EOF
)"
```

---

### Task 2: Push gateway routing into live STT instances from the coverage hook

**Files:**
- Modify: `electron/main.ts` — (a) new public method `applySttGatewayRouting()` on the AppState class, placed AFTER `createSTTProvider` (whose openai branch is :2701-2728 — placement AFTER is mandatory, see Global Constraints pinned-tests note); (b) 2-line MIRROR NOTE comment inside `createSTTProvider`'s openai branch just above the gate at :2715; (c) one call added to the `onStatusChange` subscriber at :994-999.
- Test: `electron/audio/__tests__/OneCLISttLateBinding.test.mjs` (append one `describe` block)

**Interfaces:**
- Consumes: `OpenAIStreamingSTT.setGatewayTransport(transport: { agent: unknown; ca: string } | null, apiKey: string): void` from Task 1; existing `OneCLIGatewayService` singleton API: `isProviderRouted('openai')`, `isRealtimeWsRoutable()`, `nodeHttpsAgent()`, `getCaCertificate()`; `ONECLI_PLACEHOLDER_KEY` from `./services/onecliTransport`; `CredentialsManager.getInstance().getOpenAiSttApiKey()` / `.getOpenAiSttBaseUrl()` (same getters `createSTTProvider` uses at :2705-2706); AppState private fields `this.googleSTT` / `this.googleSTT_User` (:1731-1732).
- Produces: `public applySttGatewayRouting(): void` on AppState — called from the startup `onStatusChange` subscriber (and nothing else).

- [ ] **Step 1: Write the failing tests**

Append to `electron/audio/__tests__/OneCLISttLateBinding.test.mjs`:

```js
describe('main.ts pushes gateway routing into live STT instances', () => {
    test('applySttGatewayRouting exists and mirrors the construction-time gate', () => {
        const source = read('electron/main.ts');
        const idx = source.indexOf('public applySttGatewayRouting()');
        assert.notStrictEqual(idx, -1, 'AppState.applySttGatewayRouting must exist');
        const body = source.slice(idx, idx + 3500);
        assert.match(body, /isProviderRouted\('openai'\)/);
        assert.match(body, /isRealtimeWsRoutable\(\)/);
        assert.match(body, /isDefaultSttEndpoint/);
        assert.match(body, /ONECLI_PLACEHOLDER_KEY/);
        assert.match(body, /setGatewayTransport\(/);
    });

    test('the gateway status-change subscriber re-applies STT routing (same hook as the LLM rebuild)', () => {
        const source = read('electron/main.ts');
        const idx = source.indexOf('onStatusChange(');
        assert.notStrictEqual(idx, -1);
        const region = source.slice(idx, idx + 800);
        assert.match(region, /applyGatewayRouting\(\)/, 'LLM rebuild must remain');
        assert.match(region, /applySttGatewayRouting\(\)/, 'STT push must ride the same hook');
    });

    test('the push method must be defined AFTER createSTTProvider (pinned-test anchor safety)', () => {
        const source = read('electron/main.ts');
        assert.ok(
            source.indexOf('public applySttGatewayRouting()') > source.indexOf('private createSTTProvider('),
            'OneCLISttWs.test.mjs anchors on the FIRST isRealtimeWsRoutable() occurrence, which must stay inside createSTTProvider'
        );
    });

    test('deepgram/soniox/elevenlabs streaming STT are untouched (fixture-smoke safety)', () => {
        for (const file of ['electron/audio/DeepgramStreamingSTT.ts', 'electron/audio/SonioxStreamingSTT.ts', 'electron/audio/ElevenLabsStreamingSTT.ts']) {
            assert.doesNotMatch(read(file), /setGatewayTransport|applySttGatewayRouting/);
        }
    });
});
```

- [ ] **Step 2: Run the tests to verify the new ones fail**

```bash
cd /home/dan/code/iago/.worktrees/stt-openai-gateway-first
node --test electron/audio/__tests__/OneCLISttLateBinding.test.mjs
```

Expected: FAIL — `AppState.applySttGatewayRouting must exist` and the subscriber test fail; the Task 1 tests and the deepgram/soniox/elevenlabs guard still pass. (Source-text tests need no rebuild.)

- [ ] **Step 3: Implement the AppState method**

In `electron/main.ts`, add this method to the AppState class, placed AFTER `createSTTProvider` (i.e. after line ~2790, following the transcript-event wiring that ends that function — anywhere later in the class body is fine, e.g. right before `prewarmSttProviders()` at :3721 which is thematically adjacent):

```ts
  /**
   * GATEWAY-FIRST (standing user decision from the OneCLI feature): when the
   * gateway is available and covers openai, it wins over stored/env keys -- a
   * stale stored key must never beat an available gateway.
   *
   * createSTTProvider's construction-time gate is evaluated ONCE, but gateway
   * coverage (including the live realtime-WS probe) resolves seconds after
   * boot -- AFTER prewarmSttProviders() has already constructed the STT
   * objects. This recomputes the current best route and pushes it into live
   * OpenAIStreamingSTT instances; they apply it on their next connect (no
   * mid-flight socket surgery). Wired to OneCLIGatewayService.onStatusChange,
   * the same hook that rebuilds the LLM clients.
   *
   * MIRROR NOTE: the decision below deliberately mirrors createSTTProvider's
   * openai branch (same pattern as test-stt-connection in ipcHandlers.ts,
   * which also mirrors it). Keep the two in sync.
   */
  public applySttGatewayRouting(): void {
    const targets: Array<{ setGatewayTransport: (t: { agent: unknown; ca: string } | null, k: string) => void }> = [];
    for (const s of [this.googleSTT, this.googleSTT_User]) {
      if (s && typeof (s as any).setGatewayTransport === 'function') targets.push(s as any);
    }
    if (targets.length === 0) return; // no live OpenAI streaming STT instances
    const { CredentialsManager } = require('./services/CredentialsManager');
    const apiKey = CredentialsManager.getInstance().getOpenAiSttApiKey();
    const baseUrl = CredentialsManager.getInstance().getOpenAiSttBaseUrl();
    const { OneCLIGatewayService } = require('./services/OneCLIGatewayService');
    const { ONECLI_PLACEHOLDER_KEY } = require('./services/onecliTransport');
    const oneCliGw = OneCLIGatewayService.getInstance();
    let transport: { agent: unknown; ca: string } | null = null;
    // A custom non-default baseUrl is never gateway-routed (same rule as construction).
    const isDefaultSttEndpoint = !baseUrl || baseUrl === 'https://api.openai.com';
    if (isDefaultSttEndpoint && oneCliGw.isProviderRouted('openai') && oneCliGw.isRealtimeWsRoutable()) {
      const agent = oneCliGw.nodeHttpsAgent();
      const ca = oneCliGw.getCaCertificate();
      if (agent && ca) transport = { agent, ca };
    }
    const effectiveKey = transport ? ONECLI_PLACEHOLDER_KEY : apiKey;
    if (!effectiveKey) return; // no gateway route and no stored key: nothing better to push
    if (transport) console.log('[STT] OpenAI streaming STT routed via OneCLI gateway (late-bound)');
    for (const stt of targets) stt.setGatewayTransport(transport, effectiveKey);
  }
```

Note the duck-typed `setGatewayTransport` check instead of `instanceof` — it avoids any new import of `OpenAIStreamingSTT` at the top of main.ts and matches the file's lazy-require style. Match the surrounding class's indentation (2-space method bodies as in the rest of AppState).

INVARIANT (VALIDATION-VERIFIED — keep the `targets.length === 0` early-return FIRST in the method body, before any `require`): the `onStatusChange` subscriber is registered inside AppState's **constructor**, and with stored `onecliMode='off'`, `configure()` reaches `detect()`'s off-branch `emit()` with no intervening await — i.e. `applySttGatewayRouting()` can be called synchronously DURING AppState construction. That call is safe only because the field initializers (`this.googleSTT`/`googleSTT_User`, :1731-1732) have already run (both empty) and the early-return fires before anything else executes. Do not move or reorder that check.

- [ ] **Step 4: Add the MIRROR NOTE inside `createSTTProvider`'s openai branch**

In `electron/main.ts`, directly ABOVE the gate line `if (isDefaultSttEndpoint && oneCliGw.isProviderRouted('openai') && oneCliGw.isRealtimeWsRoutable()) {` (:2715), insert:

```ts
      // MIRROR NOTE: applySttGatewayRouting() re-evaluates this same decision
      // when gateway status changes later (late-bind push) -- keep in sync.
```

Change nothing else in the branch (its exact expressions are pinned by `OneCLISttWs.test.mjs`).

- [ ] **Step 5: Wire the push into the status-change subscriber**

In `electron/main.ts` at the startup subscriber (:994-999), add one call so it becomes:

```ts
      oneCliGateway.onStatusChange(() => {
        llmHelper.applyGatewayRouting();
        // Gateway-first for STT too: coverage resolves seconds after boot,
        // AFTER prewarmSttProviders() constructed the OpenAI STT objects --
        // push the fresh route into live instances (applied on next connect).
        this.applySttGatewayRouting();
        BrowserWindow.getAllWindows().forEach((win) => {
          win.webContents.send('onecli-gateway-status-changed', oneCliGateway.getStatus());
        });
      });
```

Receiver (VALIDATION-VERIFIED, replaces the earlier VERIFY note): the subscriber block lives INSIDE AppState's constructor (:676–:1048), so the receiver is `this.` — there is no `appState` variable in scope there, and `AppState.getInstance()` must NOT be used (at that moment it would construct a second AppState, :6533-6538). The subscriber is registered BEFORE `oneCliGateway.start()` (:1004) — keep that ordering, it guarantees no emit is missed. Note a synchronous emit can fire during the constructor itself (see the INVARIANT in Step 3); the pinned and new tests are receiver-agnostic, so no test change is needed.

- [ ] **Step 6: Build, typecheck, and run the tests to verify they pass**

```bash
cd /home/dan/code/iago/.worktrees/stt-openai-gateway-first
npm run typecheck:electron
npm run build:electron
node --test electron/audio/__tests__/OneCLISttLateBinding.test.mjs electron/audio/__tests__/OneCLISttWs.test.mjs
```

Expected: PASS — 9 tests in `OneCLISttLateBinding` + the 4 pinned `OneCLISttWs` tests.

- [ ] **Step 7: Run the SUITE REGRESSION PROTOCOL**

Same commands as Task 1 Step 5. Expected: `comm -13` empty; excluded file passes.

- [ ] **Step 8: Commit**

```bash
cd /home/dan/code/iago/.worktrees/stt-openai-gateway-first
git add electron/main.ts electron/audio/__tests__/OneCLISttLateBinding.test.mjs
git commit -m "$(cat <<'EOF'
fix(stt): push gateway routing into live STT instances when coverage resolves (gateway-first)

The STT gateway decision was construction-frozen while the LLM clients were
already push-rebuilt from the OneCLIGatewayService.onStatusChange hook. Now
the same hook calls AppState.applySttGatewayRouting(), which recomputes the
createSTTProvider gate (default endpoint + isProviderRouted('openai') +
isRealtimeWsRoutable) and pushes transport + effective key into live
OpenAIStreamingSTT instances via setGatewayTransport. Fixes the 2026-07-27
Windows fixture QA failure: prewarmed STT built before the coverage pass
kept a stale stored sk-proj key and sent 23 direct 401s while the gateway
was available.

Covered by OneCLISttLateBinding.test.mjs (gate mirror, subscriber wiring,
pinned-test anchor safety, deepgram/soniox/elevenlabs untouched).

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
EOF
)"
```

---

### Task 3: Direct-path auth-error breadcrumb (gateway-first diagnostic)

**Files:**
- Modify: `electron/audio/OpenAIStreamingSTT.ts` (inside `_handleWsMessage`'s `case 'error':` block, immediately after the `const errMsg = OpenAIStreamingSTT._scrubBearerTokens(rawErrMsg);` line at :811)
- Test: `electron/audio/__tests__/OneCLISttLateBinding.test.mjs` (append one `describe` block)

**Interfaces:**
- Consumes: `this.gatewayTransport` field; scrubbed `errMsg` local in the existing `case 'error':` block.
- Produces: nothing consumed by other tasks (log-only).

- [ ] **Step 1: Write the failing test**

Append to `electron/audio/__tests__/OneCLISttLateBinding.test.mjs`:

```js
describe('direct-path auth-error breadcrumb (gateway-first diagnostic)', () => {
    test('a 401/invalid-key error on the direct path logs the gateway-first hint', () => {
        const source = read('electron/audio/OpenAIStreamingSTT.ts');
        const idx = source.indexOf("case 'error':");
        assert.notStrictEqual(idx, -1);
        const region = source.slice(idx, idx + 2500);
        assert.match(region, /!this\.gatewayTransport && .*(incorrect api key|401)/i, 'hint must be gated on the DIRECT path');
        assert.match(region, /gateway-first/, 'hint must name the policy');
    });
});
```

- [ ] **Step 2: Run the test to verify it fails**

```bash
cd /home/dan/code/iago/.worktrees/stt-openai-gateway-first
node --test electron/audio/__tests__/OneCLISttLateBinding.test.mjs
```

Expected: FAIL — `hint must be gated on the DIRECT path` (the 9 earlier tests pass).

- [ ] **Step 3: Implement the breadcrumb**

In `electron/audio/OpenAIStreamingSTT.ts`, inside `case 'error':`, insert immediately AFTER `const errMsg = OpenAIStreamingSTT._scrubBearerTokens(rawErrMsg);` (:811):

```ts
                // Gateway-first breadcrumb (2026-07-27 fixture QA): an
                // invalid-key error on the DIRECT path is exactly the
                // stale-stored-key scenario the gateway exists to prevent.
                // One clear line, no auto-retry -- the onStatusChange push
                // (applySttGatewayRouting) re-routes on the next connect.
                if (!this.gatewayTransport && /incorrect api key|invalid.?api.?key|401/i.test(errMsg)) {
                    console.warn('[OpenAIStreaming][WS] Auth error on the direct path with the configured key -- if the OneCLI gateway is active and covers openai, the next gateway status update re-routes this session (gateway-first).');
                }
```

The message is static text — no `errMsg`/key interpolation (the surrounding block already logs the scrubbed `errMsg`).

Placement is VALIDATION-VERIFIED by live probe: an invalid-key realtime-WS upgrade against api.openai.com completes with HTTP 101 and then delivers an in-band `{type:'error', code:'invalid_api_key', …}` frame — it reaches exactly this `case 'error':` block (the source of the 23x lines). Scope note (deliberate): 401s on the whisper-1 REST path surface via the REST error handling (~:1300), not this WS block — the breadcrumb is WS-only, matching where the storm occurred.

- [ ] **Step 4: Build, typecheck, and run the tests to verify they pass**

```bash
cd /home/dan/code/iago/.worktrees/stt-openai-gateway-first
npm run typecheck:electron
npm run build:electron
node --test electron/audio/__tests__/OneCLISttLateBinding.test.mjs
```

Expected: PASS — 10 tests.

- [ ] **Step 5: Run the SUITE REGRESSION PROTOCOL**

Same commands as Task 1 Step 5. Expected: `comm -13` empty; excluded file passes.

- [ ] **Step 6: Commit**

```bash
cd /home/dan/code/iago/.worktrees/stt-openai-gateway-first
git add electron/audio/OpenAIStreamingSTT.ts electron/audio/__tests__/OneCLISttLateBinding.test.mjs
git commit -m "$(cat <<'EOF'
feat(stt): breadcrumb log for direct-path auth errors (gateway-first diagnostic)

When a WS error reports an invalid key while no gateway transport is bound,
log one clear line pointing at the gateway-first re-route -- the exact
signature of the 2026-07-27 fixture failure (stale stored sk-proj key,
gateway available). Static text, no key material, no auto-retry.

Covered by the breadcrumb test in OneCLISttLateBinding.test.mjs.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
EOF
)"
```

---

### Task 4: Final verification, optional live check, and Windows manual QA checklist

**Files:**
- Create: `docs/plans/verification/2026-07-27-stt-openai-gateway-first-manual-checklist.md`

**Interfaces:**
- Consumes: everything from Tasks 1-3 (log line texts `[STT] OpenAI streaming STT routed via OneCLI gateway (late-bound)` and `[OpenAIStreaming] Gateway route updated: gateway (applies on next connect)` are referenced verbatim in the checklist — if an earlier task's review changed those strings, update the checklist to match the committed code).
- Produces: the manual QA gate document for the post-merge Windows verification.

- [ ] **Step 1: Full regression verification**

```bash
cd /home/dan/code/iago/.worktrees/stt-openai-gateway-first
npm run typecheck:electron
npm run build:electron
files=$(find electron/services/__tests__ -name '*.test.mjs' ! -name 'IntelligenceEngineScreenContext.test.mjs' | sort)
node --test $files 'electron/llm/__tests__/**/*.test.mjs' 'electron/llm/codeVerification/__tests__/**/*.test.mjs' 'electron/audio/__tests__/**/*.test.mjs' 'electron/update/**/*.test.mjs' > /tmp/sweep.tap 2>&1 || true
grep -E '^ *not ok' /tmp/sweep.tap | sed -E 's/^ *not ok [0-9]+ - //' | sort > /tmp/sweep-failures.txt
comm -13 /tmp/test-baseline-failures.txt /tmp/sweep-failures.txt
node --test --test-force-exit electron/services/__tests__/IntelligenceEngineScreenContext.test.mjs
node --test electron/audio/__tests__/OneCLISttLateBinding.test.mjs electron/audio/__tests__/OneCLISttWs.test.mjs electron/audio/__tests__/OneCLISttRest.test.mjs electron/audio/__tests__/OpenAISessionRestart.test.mjs electron/services/__tests__/OpenAIRealtimeGAProtocol.test.mjs electron/services/__tests__/OneCLIGatewayService.test.mjs
```

Expected: typecheck clean; `comm -13` empty; excluded file passes; the targeted STT/gateway suites all pass (OneCLISttLateBinding: 10 tests).

- [ ] **Step 2 (OPTIONAL but encouraged): live verification via the OneCLI gateway**

Only if the gateway is running locally (check: `curl -s http://127.0.0.1:10254/v1/agents` returns JSON). Run the existing opt-in live E2E, which proves the gateway realtime-WS path end to end:

```bash
cd /home/dan/code/iago/.worktrees/stt-openai-gateway-first
env -u OPENAI_API_KEY node electron/services/__tests__/OneCLIGatewayLive.manual.mjs
```

Expected: exit 0 and a `realtime WS session.created via gateway` PASS line. Additionally, a throwaway spike exercising the NEW path is allowed (construct `OpenAIStreamingSTT` from `dist-electron` with a bogus stored key and `null` transport, then `setGatewayTransport` with a real agent built via `createGatewayHttpAgent` from the dashboard's `/v1/agents` token + `/v1/container-config` CA, feed `test/fixtures/audio/dnd-smoke.mic.wav`, expect transcript deltas and zero auth errors). Write any such spike under `/tmp/` — NEVER commit spike scripts. If the gateway is not running, skip this step; it gates nothing.

- [ ] **Step 3: Write the Windows manual QA checklist**

Create `docs/plans/verification/2026-07-27-stt-openai-gateway-first-manual-checklist.md` with exactly this content:

```markdown
# STT gateway-first (OpenAI) — Manual Checklist (Windows build)

Build per AGENTS.md: commit in WSL → fetch/reset `%TEMP%\iago-build` → `npm run dist` → install; re-check the better-sqlite3/keytar `build/Release` stale-binary pitfall after every `dist`. PRECONDITIONS: OneCLI gateway running (dashboard http://127.0.0.1:10254) with openai coverage; a STALE/INVALID OpenAI key deliberately left in Settings (this is the exact 2026-07-27 regression scenario — do NOT delete it before testing); no `OPENAI_API_KEY` in the environment. KEY PROVENANCE (validated): fixture mode uses its own userData stores, NOT the real app's Settings — the stale key must be present in the fixture store (`%TEMP%\iago-fixture-userdata`; seeds persist across runs) and the run JSONL must show `run_start.keyPresence.openAiSttKey: true`, else the openai branch falls back to GoogleSTT and the test proves nothing. The discovery scenario uses a THIRD store (`iago-fixture-userdata-discovery`) and `-Stt` propagates to it (fixture-smoke.ps1:160) — ensure its key state matches, or expect the discovery leg to fall back to GoogleSTT (a keyless discovery store likely fails opening-words → full-script exit ≠ 0 even when the EARLY scenario passes). Before trusting the gate, also check the archived 2026-07-27 failing run's log for `[OneCLIGateway] coverage complete … realtime WS: <bool>` — it confirms the realtime-WS probe succeeded on this machine (the root-cause diagnosis's one unverified residual). Run `npm run test:fixture-smoke` FIRST (default STT path must be unaffected).

- [ ] EARLY — `npm run test:fixture-smoke -- -Stt openai` PASSES with the stale stored sk-proj key still present: run JSONL `run_start` shows `resolvedSttProvider: 'openai'` and `keyPresence.openAiSttKey: true`, verify-run.mjs reports zero `stage:'stt'` error lines, RESULT PASS (previously: 23x `Incorrect API key`, RESULT FAIL). RACE NOTE (accepted at validation): verify-run counts EVERY `stage:'stt'` error with zero tolerance, and the no-socket-surgery design does not close the boot race — if a first STT connect beats the coverage push, its counted 401 fails the run despite correct healing. If a FAIL shows ONLY pre-coverage auth errors (timestamped before `[OneCLIGateway] coverage complete`) followed by heal evidence (gateway-first breadcrumb + gateway-routed transcription + zero stt errors after coverage), re-run ONCE — the race is timing-dependent and typically won (coverage ~1-3s vs first lazy connect ~2-4s). A PERSISTENT failure of this shape means the race is real on this hardware: escalate (options: harness readiness gating, or revisiting the no-socket-surgery decision) rather than looping re-runs.
- [ ] Log ordering proves the late-bind: the session log shows `[STT] OpenAI streaming STT routed via OneCLI gateway (late-bound)` and `[OpenAIStreaming] Gateway route updated: gateway (applies on next connect)` after gateway coverage resolves, even though the STT objects were prewarmed at launch before coverage.
- [ ] Race window heals: start a meeting within ~2s of app boot (before coverage resolves) — transcription recovers onto the gateway without an app restart; no sustained `Incorrect API key` spam after the coverage-complete log; if any early direct auth error fired, it is accompanied by the `gateway-first` breadcrumb warn line.
- [ ] Custom baseUrl bypass preserved: set a custom OpenAI-compatible STT base URL — no STT gateway logs, REST goes to the custom endpoint, no `Gateway route updated` lines for that provider instance.
- [ ] Off-mode preserved: OneCLI mode `off` — STT uses the stored key direct (auth errors expected with the stale key; that IS the correct fallback), no gateway logs.
- [ ] Default STT providers unaffected: plain `npm run test:fixture-smoke` still RESULT PASS.
- [ ] No token leakage: grep the session log for `sk-` — only `sk-[REDACTED]` forms appear; the placeholder `onecli-managed` may appear (not a secret).

> Known limit (pre-existing) — mid-meeting gateway death with no stored key leaves the streaming-STT session on the stale transport until the next STT session start.
> Known limit (deliberate) — a session already connected direct may finish on its old route; the push applies on the NEXT connect (no mid-flight socket surgery). A session that ladder-exhausted onto whisper-1 REST before the push continues on REST (via the gateway) until its next start.
> Known limit (validation-surfaced, follow-up) — keyless prewarm before coverage builds the GoogleSTT fallback into the live slots; the push cannot upgrade a non-OpenAI instance (`targets.length === 0` no-op), so a gateway-only user with NO stored key stays on GoogleSTT until an STT settings change or resume rebuilds through the gate.
```

- [ ] **Step 4: Commit**

```bash
cd /home/dan/code/iago/.worktrees/stt-openai-gateway-first
git add docs/plans/verification/2026-07-27-stt-openai-gateway-first-manual-checklist.md
git commit -m "$(cat <<'EOF'
docs(stt): Windows manual QA checklist for gateway-first STT verification

The decisive gate: fixture-smoke -Stt openai must now PASS with the stale
stored key still present, proving the gateway-first late-bind end to end.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
EOF
)"
```

---

## Self-Review (performed at plan time)

**1. Spec coverage:**
- Late & refreshable gateway decision (fix shape 1) → Tasks 1 + 2 (push model; connect-time re-check is inherently satisfied because `_connectWs`/`_restUpload` read the instance fields on every attempt and the push keeps the fields current — see Design Notes for why the bounded-wait alternative was rejected).
- Mid-session safety, no socket surgery (fix shape 2) → Task 1 (dedicated no-reconnect behavioral test).
- Preserved semantics (fix shape 3): custom baseUrl bypass → Task 1 behavioral test + class-level guard; off-mode → gate predicates check `this.active` (covered by existing `OneCLIGatewayService.test.mjs` + the gate-mirror pin); stored-key fallback → Task 1 behavioral test (null-transport push restores stored key); token scrubbing → Task 1 log-hygiene test + static-text breadcrumb.
- Other frozen-decision paths (fix shape 4) → audited with evidence in Design Notes: RestSTT and the key-test handlers already resolve live/per-invocation (no change needed); RAG/embeddings resolve *transport* per-request (gateway-first already holds for their requests) with only the startup key-availability choice frozen — noted as follow-up under the spec's explicit "fix uniformly if cheap, note as follow-up if not" authorization (not cheap: non-STT rebuild plumbing).
- 401-with-gateway-available hint (fix shape 5, "cheap, optional") → Task 3.
- Tests in repo style, dist-electron imports, existing suites keep passing, baseline protocol → every task's steps + Global Constraints.
- Windows manual QA checklist update with the decisive -Stt openai gate → Task 4.

**1b. No silent deferrals:** the user-facing outcome (gateway-first STT with a stale stored key present) is proven by the Task 4 checklist's EARLY item on the real packaged app — the repo's standing convention for Windows-only verification (WSL cannot run the app; `npm run dist`/`npm start` are forbidden here). No stub or mock stands in for the production gateway decision: behavioral tests run the real compiled class, and the only "fakes" (a fake agent object, seam-injected `_connectWs` counters) test field mutation and non-reconnection, while the actual transport plumbing is pinned by the pre-existing `OneCLISttWs.test.mjs` production-shape assertions and exercised live by the optional gateway E2E. The RAG/embeddings key note is a spec-authorized follow-up, not a silent deferral (spec item 4 wording quoted in Design Notes).

**2. Placeholder scan:** no TBDs; every code step shows complete code; no VERIFY instructions remain — the AppState receiver question in Task 2 Step 5 was resolved by the load-bearing validation stage (the subscriber lives inside AppState's constructor, so the receiver is `this.`; see Step 5's note).

**3. Type consistency:** `setGatewayTransport(transport: { agent: unknown; ca: string } | null, apiKey: string): void` is identical in Task 1's implementation, Task 1's tests, Task 2's Interfaces block, Task 2's duck-typed call, and the Task 2 gate-mirror pin. Log strings referenced in Task 4's checklist match Task 1 (`[OpenAIStreaming] Gateway route updated: gateway (applies on next connect)`) and Task 2 (`[STT] OpenAI streaming STT routed via OneCLI gateway (late-bound)`) verbatim, with an explicit instruction to re-sync if reviews changed them.
