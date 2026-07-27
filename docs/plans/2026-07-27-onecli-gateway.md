# OneCLI Credential Gateway Integration Implementation Plan

> **For agentic workers:** This plan is executed task-by-task by the
> workflow's execute stage: a fresh implementer per task, with a spec +
> quality review after each task. Steps use checkbox (`- [ ]`) syntax
> for tracking.

**Goal:** When the OneCLI credential-injection gateway is present on the machine, route Iago's cloud LLM provider traffic through it **in preference to** locally stored API keys, with per-provider coverage resolved by gateway secret introspection (empirical probes as fallback), graceful fallback to stored keys, and a settings UI showing what is routed where.

**Architecture:** A new stateful singleton `OneCLIGatewayService` (main process) owns detection (settings mode → env signals → health probe), agent-token + CA acquisition from the OneCLI dashboard API, per-provider coverage via `GET /v1/secrets` introspection (empirical probes as the fallback/validity check), and a health loop with backoff that probes the proxy's own `/healthz` (the dashboard's `/v1/health` is static-ok and never reflects proxy death). `LLMHelper` client construction is refactored into per-provider `rebuild*Client()` methods that consult the service: when a provider is gateway-routed, the SDK client is constructed with the placeholder key `onecli-managed` and an **explicit per-client proxy transport** (undici `ProxyAgent` dispatcher for OpenAI/Anthropic/DeepSeek, `HttpsProxyAgent` for groq-sdk/axios/ws) that trusts the gateway CA **only on those requests**. Embeddings, key-test probes, REST STT, and streaming-WS STT get the same treatment. Gemini is permanently stored-key (its SDK has no transport hook — verified).

**Tech Stack:** TypeScript (Electron 33 main = Node 20.18.3 + React renderer), `undici` (ProxyAgent + fetch, new direct dep), `https-proxy-agent` (new direct dep, already hoisted transitively at 7.0.6), Node built-in test runner (`node --test`, `.test.mjs`).

## Global Constraints

Every task's requirements implicitly include this section.

- **Worktree:** all work happens in `/home/dan/code/iago/.worktrees/onecli-gateway` (branch `onecli-gateway`). Every path below is relative to that root unless absolute.
- **WSL editing checkout:** ALLOWED: `npm install`, `npm run build:electron`, targeted `node --test`, `npm run typecheck:electron`, `npx tsc --noEmit`, `vite build`. FORBIDDEN: `npm run dist`, `npm start`, anything that launches the app, and plain `npm test` (it never terminates in WSL — `electron/services/__tests__/IntelligenceEngineScreenContext.test.mjs` leaves open handles).
- **SUITE REGRESSION PROTOCOL** (run where a task says so; baseline captured once in Task 1 Step 0):
  ```bash
  npm run build:electron
  files=$(find electron/services/__tests__ -name '*.test.mjs' ! -name 'IntelligenceEngineScreenContext.test.mjs' | sort)
  node --test $files 'electron/llm/__tests__/**/*.test.mjs' 'electron/llm/codeVerification/__tests__/**/*.test.mjs' 'electron/audio/__tests__/**/*.test.mjs' 'electron/update/**/*.test.mjs' > /tmp/sweep.tap 2>&1 || true
  grep '^not ok' /tmp/sweep.tap | sed 's/^not ok [0-9]* - //' | sort > /tmp/sweep-failures.txt
  comm -13 /tmp/test-baseline-failures.txt /tmp/sweep-failures.txt   # PASS: empty (no NEW failing names)
  node --test --test-force-exit electron/services/__tests__/IntelligenceEngineScreenContext.test.mjs   # expect pass
  ```
  Never use `--test-force-exit` on the full sweep. Only NEW failures count (~120 pre-existing on main).
- **Do NOT modify anything under `/home/dan/code/this-machine-projects/**`** (OneCLI itself and its docs). Integration lives entirely in Iago.
- **Never auto-start, install, or docker-compose the gateway.** Detect only.
- **Never persist the placeholder key or the agent token** into CredentialsManager, SettingsManager, `.env`, or any file. Agent token is memory-only, re-fetched each run.
- **Never log agent tokens.** Sanitize error text with `aoc_[A-Za-z0-9_\-]+` → `aoc_[REDACTED]`.
- **Gateway CA trusted per-transport only** (undici `requestTls.ca` / agent `ca` option). Never `NODE_EXTRA_CA_CERTS`, never global dispatcher, never system CA install.
- **Precedence (THE user decision, deliberately inverting onecli.md guidance):** a provider routes via gateway when the gateway is detected AND that provider is covered (per `/v1/secrets` introspection, or the probe fallback) — even if the user has a stored/env key. `off` disables entirely; `on` forces detection failure to surface as a visible warning instead of silent fallback.
- **Placeholder key literal:** `onecli-managed` (exported as `ONECLI_PLACEHOLDER_KEY`). Do not redact it in logs (it is not a secret).
- **Out of scope:** Codex CLI path, custom/cURL providers, LiteLLM, Ollama/local models, Gemini gateway routing (SDK transport-unsupported), STT model-ladder modernization, modifying OneCLI.
- **Existing SDK timeouts stay as-is** (the gateway adds a hop; do not change `withTimeout`/axios timeouts).
- **Live gateway is available in WSL** (dashboard `http://127.0.0.1:10254`, proxy `http://127.0.0.1:10255`; this machine runs AUTH_MODE=local). Proxy liveness = `GET http://127.0.0.1:10255/healthz` (200, EMPTY body — status-code check only); the dashboard's `/v1/health` returns ok unconditionally and must never be used as a proxy-liveness signal. Live tests MUST unset/ignore env provider keys (`OPENAI_API_KEY` may linger stale in the parent env).
- **Live-network tests are opt-in/manual** — the live script is named `*.manual.mjs` so the `*.test.mjs` globs never pick it up.
- **IPC additions go in THREE places:** `electron/ipcHandlers.ts`, `electron/preload.ts` (interface + `exposeInMainWorld`), `src/types/electron.d.ts`.
- **Commits:** conventional commits; every commit body ends with (verbatim, including the blank line between the two lines):
  ```
  🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

  Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
  ```
- Key reference facts (verified 2026-07-27, incl. live-validation pass): `openai@6.38.0` / `@anthropic-ai/sdk@0.74.0` accept `fetch` + `fetchOptions` (undici `dispatcher`), NOT `httpAgent`; `groq-sdk@0.37.0` bundles node-fetch@2 and accepts `httpAgent` only; `@google/genai@1.52.0` has NO transport hook; Electron 33.4.11 main process = Node 20.18.3 with global fetch (bundled undici 6.21.1 — which is why we pass npm-undici's own `fetch` alongside its `dispatcher`). Live-verified: undici `ProxyAgent {uri, token, requestTls:{ca}}` works E2E against the real gateway under BOTH node and Electron-as-node; https-proxy-agent@7.0.6's ctor `{ca}` never reaches origin TLS — set `agent.options.ca = caPem` post-construction (missing-CA failure class is `SELF_SIGNED_CERT_IN_CHAIN`); the gateway relays SSE unbuffered (per-chunk timing + forward.rs `bytes_stream()`); `GET /v1/secrets` enumerates configured injection (hostPattern + injectionConfig) — the coverage introspection endpoint; realtime WS: model `gpt-realtime`, NO `OpenAI-Beta` header, success gate = first server event `session.created`; container-config env proxy URLs use host `host.docker.internal` (container-perspective) — rewrite to the dashboard host before use.

**Scope check:** this is one subsystem (gateway routing) with integration points (LLMHelper, embeddings, STT, UI) that only make sense together against the same service; one plan, with the end-to-end proof carried by the live verification script (Task 5) plus the Windows manual QA checklist (Task 13).

---

## File Structure

| File | Status | Responsibility |
|---|---|---|
| `electron/services/onecliDetection.ts` | create | Pure detection functions: env-signal parsing, `aoc_` proxy-URL recognition, mode normalization. Zero Electron imports (behaviorally testable). |
| `electron/services/onecliTransport.ts` | create | Placeholder constant + transport factories: undici `ProxyAgent` dispatcher, gateway-bound `fetch`, `HttpsProxyAgent`, per-request OpenAI fetch resolver for embeddings. |
| `electron/services/onecliCoverage.ts` | create | Coverage via `/v1/secrets` introspection (primary) + probe fallback/validity runner with gateway-body classifier, realtime-WS probe (`session.created` gate), `GATEWAY_TRANSPORT_UNSUPPORTED` (gemini). |
| `electron/services/OneCLIGatewayService.ts` | create | Stateful singleton: detection→activation lifecycle, token+CA acquisition (401-safe), proxy `/healthz` health loop + backoff, routing table, status, change events. |
| `electron/services/SettingsManager.ts` | modify | Add `onecliMode` / `onecliDashboardUrl` to `AppSettings` (non-secret only). |
| `electron/LLMHelper.ts` | modify | Per-provider `rebuild*Client()` methods consulted by constructor + setters; `setOneCLIGateway` / `applyGatewayRouting`. |
| `electron/main.ts` | modify | Boot wiring in `AppState` ctor; status→rebuild+broadcast; RAG embeddings key fallback; STT provider gateway wiring. |
| `electron/ipcHandlers.ts` | modify | New `get/set-onecli-gateway-config`, `get-onecli-gateway-status`; gateway-aware `test-llm-connection` + whisper STT probe. |
| `electron/preload.ts` | modify | New channel exposure + interface entries. |
| `src/types/electron.d.ts` | modify | Renderer copies of the new API signatures. |
| `electron/rag/providers/OpenAIEmbeddingProvider.ts` | modify | Per-request gateway fetch + placeholder auth. |
| `electron/audio/RestSTT.ts` | modify | Gateway agent + placeholder key for routed hosts (openai/groq). |
| `electron/audio/OpenAIStreamingSTT.ts` | modify | Optional gateway transport param (`agent` + `ca`) on the WS handshake. |
| `src/components/settings/AIProvidersSettings.tsx` | modify | OneCLI section (mode select, status line, dashboard URL) + per-provider routed hints. |
| `src/components/settings/ProviderCard.tsx` | modify | `gatewayManaged` hint prop. |
| `electron/services/__tests__/OneCLI*.test.mjs`, `electron/audio/__tests__/OneCLIStt*.test.mjs` | create | Unit/guard tests (house styles a+b). |
| `electron/services/__tests__/OneCLIGatewayLive.manual.mjs` | create | Opt-in live end-to-end script (all three transports + WS), run under node AND Electron's node. |
| `docs/plans/verification/2026-07-27-onecli-gateway-manual-checklist.md` | create | Windows manual QA checklist. |

---

### Task 1: Test baseline, dependencies, and the pure detection module

**Files:**
- Create: `electron/services/onecliDetection.ts`
- Test: `electron/services/__tests__/OneCLIDetection.test.mjs`
- Modify: `package.json` (via `npm install`)

**Interfaces:**
- Consumes: nothing (pure module, no Electron imports).
- Produces (later tasks import these from `./onecliDetection`):
  - `type OneCLIMode = 'auto' | 'on' | 'off'`
  - `normalizeOneCLIMode(value: unknown): OneCLIMode` (anything not `'on'`/`'off'` → `'auto'`)
  - `parseGatewayProxyUrl(value: string | null | undefined): { proxyUrl: string; agentToken: string } | null` (proxyUrl is credential-free `http://host:port`)
  - `detectGatewayEnvSignals(env: Record<string, string | undefined>): GatewayEnvSignals` where `GatewayEnvSignals = { proxyUrl: string | null; agentToken: string | null; dashboardUrl: string | null; dashboardApiKey: string | null; source: string | null }`

- [ ] **Step 0: Capture the suite baseline (once, before any change)**

```bash
cd /home/dan/code/iago/.worktrees/onecli-gateway
git branch --show-current   # must print: onecli-gateway
ls node_modules >/dev/null 2>&1 || npm install
npm run build:electron
files=$(find electron/services/__tests__ -name '*.test.mjs' ! -name 'IntelligenceEngineScreenContext.test.mjs' | sort)
node --test $files 'electron/llm/__tests__/**/*.test.mjs' 'electron/llm/codeVerification/__tests__/**/*.test.mjs' 'electron/audio/__tests__/**/*.test.mjs' 'electron/update/**/*.test.mjs' > /tmp/test-baseline.tap 2>&1 || true
grep '^not ok' /tmp/test-baseline.tap | sed 's/^not ok [0-9]* - //' | sort > /tmp/test-baseline-failures.txt
wc -l /tmp/test-baseline-failures.txt   # record the number (expect ~120)
```

- [ ] **Step 1: Install the two new direct dependencies**

```bash
npm install undici@^6.21.0 https-proxy-agent@^7.0.6
npm run typecheck:electron   # expect clean (same result as before install)
```

Note: both were already hoisted transitively (`undici@6.25.0`, `https-proxy-agent@7.0.6`); this makes them contractual. undici 6.x matches Electron 33's Node 20 line.

- [ ] **Step 2: Write the failing test**

Create `electron/services/__tests__/OneCLIDetection.test.mjs`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeOneCLIMode,
  parseGatewayProxyUrl,
  detectGatewayEnvSignals,
} from '../../../dist-electron/electron/services/onecliDetection.js';

test('normalizeOneCLIMode defaults everything unknown to auto', () => {
  assert.equal(normalizeOneCLIMode('on'), 'on');
  assert.equal(normalizeOneCLIMode('off'), 'off');
  assert.equal(normalizeOneCLIMode('auto'), 'auto');
  assert.equal(normalizeOneCLIMode(undefined), 'auto');
  assert.equal(normalizeOneCLIMode('ON'), 'auto');
  assert.equal(normalizeOneCLIMode(1), 'auto');
});

test('parseGatewayProxyUrl recognizes an aoc_ agent token and strips credentials from the proxy URL', () => {
  const parsed = parseGatewayProxyUrl('http://x:aoc_abc123@127.0.0.1:10255');
  assert.deepEqual(parsed, { proxyUrl: 'http://127.0.0.1:10255', agentToken: 'aoc_abc123' });
});

test('parseGatewayProxyUrl REJECTS proxies without an aoc_ token (a plain corporate proxy is NOT a gateway)', () => {
  // No credentials at all
  assert.equal(parseGatewayProxyUrl('http://proxy.example.com:8080'), null);
  // Credentials, but not an agent token
  assert.equal(parseGatewayProxyUrl('http://user:hunter2@proxy.example.com:8080'), null);
  // Garbage / empty / non-http
  assert.equal(parseGatewayProxyUrl('not a url'), null);
  assert.equal(parseGatewayProxyUrl(''), null);
  assert.equal(parseGatewayProxyUrl(undefined), null);
  assert.equal(parseGatewayProxyUrl('socks5://x:aoc_t@127.0.0.1:1080'), null);
});

test('detectGatewayEnvSignals precedence: ONECLI_GATEWAY_URL > CREDENTIAL_GATEWAY_PROXY > HTTPS_PROXY > HTTP_PROXY > ALL_PROXY', () => {
  const signals = detectGatewayEnvSignals({
    ONECLI_GATEWAY_URL: 'http://x:aoc_first@127.0.0.1:10255',
    HTTPS_PROXY: 'http://x:aoc_second@127.0.0.1:10255',
  });
  assert.equal(signals.agentToken, 'aoc_first');
  assert.equal(signals.proxyUrl, 'http://127.0.0.1:10255');
  assert.equal(signals.source, 'ONECLI_GATEWAY_URL');
});

test('detectGatewayEnvSignals ignores plain proxies but still picks up dashboard URL and API key', () => {
  const signals = detectGatewayEnvSignals({
    HTTPS_PROXY: 'http://proxy.corp.example.com:8080',
    ONECLI_URL: 'http://127.0.0.1:10254/',
    ONECLI_API_KEY: 'oc_dashkey',
  });
  assert.equal(signals.proxyUrl, null);
  assert.equal(signals.agentToken, null);
  assert.equal(signals.dashboardUrl, 'http://127.0.0.1:10254'); // trailing slash stripped
  assert.equal(signals.dashboardApiKey, 'oc_dashkey');
});

test('detectGatewayEnvSignals accepts lowercase proxy variable spellings', () => {
  const signals = detectGatewayEnvSignals({ https_proxy: 'http://x:aoc_low@localhost:10255' });
  assert.equal(signals.agentToken, 'aoc_low');
  assert.equal(signals.source, 'https_proxy');
});

test('detectGatewayEnvSignals with an empty env returns all-null signals', () => {
  assert.deepEqual(detectGatewayEnvSignals({}), {
    proxyUrl: null, agentToken: null, dashboardUrl: null, dashboardApiKey: null, source: null,
  });
});
```

- [ ] **Step 3: Run the test to verify it fails**

```bash
node --test electron/services/__tests__/OneCLIDetection.test.mjs
```
Expected: FAIL — `Cannot find module .../dist-electron/electron/services/onecliDetection.js`.

- [ ] **Step 4: Write the implementation**

Create `electron/services/onecliDetection.ts`:

```ts
// Pure detection logic for the OneCLI credential gateway.
// Deliberately free of Electron imports so it can be unit-tested from
// dist-electron with plain `node --test`.
//
// Signal semantics follow /home/dan/code/this-machine-projects/docs/onecli.md:
// ONECLI_GATEWAY_URL / CREDENTIAL_GATEWAY_PROXY are explicit gateway proxy URLs;
// HTTPS_PROXY / HTTP_PROXY / ALL_PROXY count ONLY when their embedded proxy
// password is an agent token (aoc_ prefix) — a plain corporate proxy is NOT a
// credential gateway.

export type OneCLIMode = 'auto' | 'on' | 'off';

export function normalizeOneCLIMode(value: unknown): OneCLIMode {
    return value === 'on' || value === 'off' ? value : 'auto';
}

export interface ParsedGatewayProxy {
    /** Credential-free proxy origin, e.g. http://127.0.0.1:10255 */
    proxyUrl: string;
    /** aoc_-prefixed agent token from the URL's password position. */
    agentToken: string;
}

export function parseGatewayProxyUrl(value: string | null | undefined): ParsedGatewayProxy | null {
    const raw = (value || '').trim();
    if (!raw) return null;
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        return null;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    let token = '';
    try {
        token = decodeURIComponent(url.password || '');
    } catch {
        token = url.password || '';
    }
    // The aoc_ prefix is the load-bearing discriminator between a credential
    // gateway and an ordinary proxy. No token => not a gateway.
    if (!token.startsWith('aoc_')) return null;
    return { proxyUrl: `${url.protocol}//${url.host}`, agentToken: token };
}

export interface GatewayEnvSignals {
    proxyUrl: string | null;
    agentToken: string | null;
    dashboardUrl: string | null;
    dashboardApiKey: string | null;
    /** Name of the env var the proxy signal came from (diagnostics only). */
    source: string | null;
}

const PROXY_SIGNAL_VARS = [
    'ONECLI_GATEWAY_URL',
    'CREDENTIAL_GATEWAY_PROXY',
    'HTTPS_PROXY',
    'https_proxy',
    'HTTP_PROXY',
    'http_proxy',
    'ALL_PROXY',
    'all_proxy',
] as const;

export function detectGatewayEnvSignals(env: Record<string, string | undefined>): GatewayEnvSignals {
    const signals: GatewayEnvSignals = {
        proxyUrl: null,
        agentToken: null,
        dashboardUrl: null,
        dashboardApiKey: null,
        source: null,
    };
    for (const name of PROXY_SIGNAL_VARS) {
        const parsed = parseGatewayProxyUrl(env[name]);
        if (parsed) {
            signals.proxyUrl = parsed.proxyUrl;
            signals.agentToken = parsed.agentToken;
            signals.source = name;
            break;
        }
    }
    const dashboard = (env.ONECLI_URL || '').trim().replace(/\/+$/, '');
    if (dashboard) signals.dashboardUrl = dashboard;
    const apiKey = (env.ONECLI_API_KEY || env.CREDENTIAL_GATEWAY_API_KEY || '').trim();
    if (apiKey) signals.dashboardApiKey = apiKey;
    return signals;
}
```

- [ ] **Step 5: Build and run the test to verify it passes**

```bash
npm run build:electron
node --test electron/services/__tests__/OneCLIDetection.test.mjs
```
Expected: PASS (7 tests).

- [ ] **Step 6: Commit**

```bash
git add package.json package-lock.json electron/services/onecliDetection.ts electron/services/__tests__/OneCLIDetection.test.mjs
git commit -m "feat(onecli): gateway env-signal detection module + undici/https-proxy-agent deps"
```
(Include the Amplifier trailer per Global Constraints — every commit in this plan.)

---

### Task 2: Transport factories (dispatcher, gateway fetch, https agent)

**Files:**
- Create: `electron/services/onecliTransport.ts`
- Test: `electron/services/__tests__/OneCLITransport.test.mjs`

**Interfaces:**
- Consumes: `undici` (`ProxyAgent`, `fetch`), `https-proxy-agent` (`HttpsProxyAgent`).
- Produces (imported by Tasks 3–11 from `./onecliTransport`):
  - `ONECLI_PLACEHOLDER_KEY: string` — the literal `'onecli-managed'`
  - `buildProxyAuthorization(agentToken: string): string` — `'Basic ' + base64('x:' + token)`
  - `createGatewayDispatcher(proxyUrl: string, agentToken: string, caPem: string): ProxyAgent`
  - `createGatewayFetch(dispatcher: ProxyAgent): typeof globalThis.fetch`
  - `createGatewayHttpAgent(proxyUrl: string, agentToken: string, caPem: string): HttpsProxyAgent<string>`
  - `resolveOpenAIDirectFetch(): { fetchFn: typeof globalThis.fetch; placeholderKey: string | null }` (added in Task 9 — listed here so the module owner is clear)

- [ ] **Step 1: Write the failing test**

Create `electron/services/__tests__/OneCLITransport.test.mjs`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ONECLI_PLACEHOLDER_KEY,
  buildProxyAuthorization,
  createGatewayDispatcher,
  createGatewayFetch,
  createGatewayHttpAgent,
} from '../../../dist-electron/electron/services/onecliTransport.js';

const FAKE_CA = '-----BEGIN CERTIFICATE-----\nZmFrZQ==\n-----END CERTIFICATE-----\n';

test('placeholder key is the canonical non-secret literal from onecli.md', () => {
  assert.equal(ONECLI_PLACEHOLDER_KEY, 'onecli-managed');
});

test('buildProxyAuthorization is Basic base64("x:<token>") — the gateway proxy-auth convention', () => {
  assert.equal(
    buildProxyAuthorization('aoc_tok'),
    'Basic ' + Buffer.from('x:aoc_tok').toString('base64'),
  );
});

test('createGatewayDispatcher returns a live undici dispatcher (has dispatch/destroy)', async () => {
  const d = createGatewayDispatcher('http://127.0.0.1:10255', 'aoc_tok', FAKE_CA);
  assert.equal(typeof d.dispatch, 'function');
  await d.destroy(); // destroy(), never close() — see Task 4 teardown rule
});

test('createGatewayFetch binds the dispatcher and preserves caller init options', async () => {
  // Port 1 is guaranteed-closed: the REAL gateway may be live on 10255 on this
  // machine, and this unit test must not depend on (or hit) it.
  const d = createGatewayDispatcher('http://127.0.0.1:1', 'aoc_tok', FAKE_CA);
  const gwFetch = createGatewayFetch(d);
  assert.equal(typeof gwFetch, 'function');
  // Closed proxy port: must reject with a transport error (proving it actually
  // attempted the proxy), never resolve.
  await assert.rejects(
    gwFetch('https://api.openai.com/v1/models', { method: 'GET', signal: AbortSignal.timeout(1500) }),
  );
  await d.destroy();
});

test('createGatewayHttpAgent embeds x:<token> credentials and puts the CA where origin TLS reads it', () => {
  const agent = createGatewayHttpAgent('http://127.0.0.1:10255', 'aoc_tok', FAKE_CA);
  // https-proxy-agent exposes the parsed proxy URL on .proxy
  assert.equal(agent.proxy.username, 'x');
  assert.equal(decodeURIComponent(agent.proxy.password), 'aoc_tok');
  // LOAD-BEARING (validated 2026-07-27, A4 falsified): the ctor `{ ca }` lands
  // only in connectOpts — the PLAINTEXT proxy socket, where ca is inert. A
  // previous draft asserted `agent.connectOpts.ca`, which passes while runtime
  // origin TLS fails SELF_SIGNED_CERT_IN_CHAIN. The option that actually
  // reaches the tunneled origin tls.connect() is `agent.options` (merged by
  // http.Agent into per-request opts) — assert THAT.
  assert.equal(agent.options.ca, FAKE_CA);
  agent.destroy();
});
```

- [ ] **Step 2: Run the test to verify it fails**

```bash
node --test electron/services/__tests__/OneCLITransport.test.mjs
```
Expected: FAIL — `Cannot find module .../onecliTransport.js`.

- [ ] **Step 3: Write the implementation**

Create `electron/services/onecliTransport.ts`:

```ts
// Explicit per-client gateway transports for the OneCLI credential gateway.
//
// HARD RULES (see plan Global Constraints):
// - NEVER env-var-based proxying (NODE_USE_ENV_PROXY / HTTPS_PROXY): it would
//   leak proxying onto unrelated traffic (telemetry, updater) and undici's
//   EnvHttpProxyAgent is experimental.
// - The gateway CA is trusted ONLY on these transports (requestTls.ca / ca),
//   never via NODE_EXTRA_CA_CERTS or a global dispatcher.
import { ProxyAgent, fetch as undiciFetch } from 'undici';
import { HttpsProxyAgent } from 'https-proxy-agent';

/**
 * Non-secret placeholder that satisfies SDK "key required" validation when a
 * request is carried by the gateway (which injects the real key in transit).
 * NEVER persist this into CredentialsManager/SettingsManager/.env.
 */
export const ONECLI_PLACEHOLDER_KEY = 'onecli-managed';

/** Gateway proxy-auth convention: username literal "x", password = agent token. */
export function buildProxyAuthorization(agentToken: string): string {
    return 'Basic ' + Buffer.from(`x:${agentToken}`).toString('base64');
}

/**
 * undici ProxyAgent for the OpenAI/Anthropic/DeepSeek SDK clients
 * (fetchOptions.dispatcher) and for the coverage probe fallback.
 * requestTls.ca trusts the gateway's MITM CA for the tunneled origin TLS on
 * THIS dispatcher only.
 */
export function createGatewayDispatcher(proxyUrl: string, agentToken: string, caPem: string): ProxyAgent {
    return new ProxyAgent({
        uri: proxyUrl,
        token: buildProxyAuthorization(agentToken),
        requestTls: { ca: caPem },
    });
}

/**
 * A fetch bound to the gateway dispatcher. We use undici's OWN fetch (not the
 * global Node/Electron fetch) so the dispatcher and fetch implementation come
 * from the same undici copy — the runtime's built-in fetch is a different
 * undici build and may not accept a foreign Dispatcher instance.
 */
export function createGatewayFetch(dispatcher: ProxyAgent): typeof globalThis.fetch {
    const gatewayFetch = (input: any, init?: any) =>
        undiciFetch(input, { ...(init || {}), dispatcher });
    return gatewayFetch as unknown as typeof globalThis.fetch;
}

/**
 * Node-style Agent for the transports that predate undici dispatchers:
 * groq-sdk (node-fetch@2 httpAgent), axios (httpsAgent + proxy:false), and
 * the ws upgrade request. Credentials ride in the proxy URL userinfo.
 *
 * CA plumbing (live-verified 2026-07-27, node 20/22 AND Electron-as-node):
 * https-proxy-agent@7.0.6's constructor `{ ca }` NEVER reaches the tunneled
 * ORIGIN TLS — dist/index.js:64 overwrites `this.options` right after
 * super(opts), so ctor opts land only in `connectOpts`, which is used solely
 * for the PLAINTEXT proxy socket (net.connect) where `ca` is inert. The origin
 * upgrade (tls.connect over the tunnel) merges from `agent.options`, so we set
 * the CA there post-construction. Without this, every request fails
 * SELF_SIGNED_CERT_IN_CHAIN. (200 through the real gateway with this fix.)
 */
export function createGatewayHttpAgent(proxyUrl: string, agentToken: string, caPem: string): HttpsProxyAgent<string> {
    const url = new URL(proxyUrl);
    url.username = 'x';
    url.password = agentToken;
    const agent = new HttpsProxyAgent(url.toString());
    // Post-construction assignment is the load-bearing step — see comment above.
    (agent as any).options.ca = caPem;
    return agent;
}
```

- [ ] **Step 4: Build and run the test to verify it passes**

```bash
npm run build:electron
node --test electron/services/__tests__/OneCLITransport.test.mjs
```
Expected: PASS (5 tests). Do NOT "simplify" `createGatewayHttpAgent` back to a ctor `{ ca }` (and do not assert `connectOpts.ca` — that is the plaintext proxy socket's options bag; a ctor-ca agent passes that assertion while failing origin TLS at runtime with `SELF_SIGNED_CERT_IN_CHAIN`). If `agent.options` is shaped differently on your installed https-proxy-agent, inspect `node_modules/https-proxy-agent/dist/index.js` and keep the assertion on whatever bag feeds the origin `tls.connect` merge — do not weaken the test to "agent exists".

- [ ] **Step 5: Commit**

```bash
git add electron/services/onecliTransport.ts electron/services/__tests__/OneCLITransport.test.mjs
git commit -m "feat(onecli): explicit per-client gateway transports (undici dispatcher, gateway fetch, https agent)"
```

---

### Task 3: Coverage module — `/v1/secrets` introspection first, probes as fallback/validity, realtime WS

Redesigned after the 2026-07-27 validation pass (A8 falsified): the dashboard DOES enumerate coverage. `GET <dashboardUrl>/v1/secrets` exists (unauthenticated under AUTH_MODE=local today; the live response enumerated 12 secrets, each with `hostPattern` + `injectionConfig{headerName,valueFormat}`), and its host patterns matched the empirical probe results exactly. Introspection is therefore the PRIMARY coverage source — a provider is "covered" iff a secret's `hostPattern` matches its API host. The per-provider probe runner stays, but demoted to (a) fallback when `/v1/secrets` returns non-200 (it may gain auth later) and (b) optional key-validity confirmation. Net effect: the module gets SIMPLER (probes become cheap GETs of the providers' models endpoints; no request bodies, no model registry dependency).

**Files:**
- Create: `electron/services/onecliCoverage.ts`
- Test: `electron/services/__tests__/OneCLICoverage.test.mjs`

**Interfaces:**
- Consumes: `ONECLI_PLACEHOLDER_KEY` (Task 2), `ws` package.
- Produces (imported by Task 4 from `./onecliCoverage`):
  - `type CloudProvider = 'openai' | 'claude' | 'groq' | 'deepseek' | 'gemini'`
  - `GATEWAY_TRANSPORT_UNSUPPORTED: CloudProvider[]` (contains exactly `'gemini'`)
  - `PROVIDER_API_HOSTS: Record<Exclude<CloudProvider, 'gemini'>, string>`
  - `hostPatternMatches(pattern: string, host: string): boolean`
  - `coverageFromSecrets(secrets: GatewaySecret[]): Partial<Record<CloudProvider, boolean>>`
  - `resolveCoverage(options: { dashboardUrl: string; fetchImpl: typeof globalThis.fetch; gatewayFetch: typeof globalThis.fetch; headers?: Record<string, string> }): Promise<Partial<Record<CloudProvider, boolean>>>` — the entry point Task 4 uses (introspection first, probe fallback)
  - `coverageProbeTargets(): Array<{ provider: Exclude<CloudProvider, 'gemini'>; url: string; headers: Record<string, string> }>`
  - `classifyProbeResponse(status: number, bodyText: string): 'covered' | 'not_covered' | 'invalid_key' | 'indeterminate'`
  - `runCoverageProbes(gatewayFetch: typeof globalThis.fetch, opts?: { attempts?: number; backoffMs?: number }): Promise<Partial<Record<CloudProvider, boolean>>>`
  - `probeRealtimeWsThroughGateway(agent: unknown, caPem: string): Promise<boolean>`

- [ ] **Step 1: Write the failing test**

Create `electron/services/__tests__/OneCLICoverage.test.mjs`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GATEWAY_TRANSPORT_UNSUPPORTED,
  hostPatternMatches,
  coverageFromSecrets,
  resolveCoverage,
  coverageProbeTargets,
  classifyProbeResponse,
  runCoverageProbes,
} from '../../../dist-electron/electron/services/onecliCoverage.js';

// Mirrors the REAL /v1/secrets shape captured live 2026-07-27 (each secret:
// type/name/scope + hostPattern + pathPattern + injectionConfig{headerName,
// valueFormat}). This machine's live response had 12 secrets incl. openai,
// deepseek, and gemini — no anthropic, no groq.
const LIVE_SHAPED_SECRETS = [
  { type: 'openai', name: 'OpenAI', scope: 'user', hostPattern: 'api.openai.com', pathPattern: '*', injectionConfig: { headerName: 'Authorization', valueFormat: 'Bearer {value}' } },
  { type: 'generic', name: 'DeepSeek', scope: 'user', hostPattern: 'api.deepseek.com', pathPattern: '*', injectionConfig: { headerName: 'Authorization', valueFormat: 'Bearer {value}' } },
  { type: 'generic', name: 'Gemini', scope: 'user', hostPattern: 'generativelanguage.googleapis.com', pathPattern: '*', injectionConfig: { headerName: 'x-goog-api-key', valueFormat: '{value}' } },
];

test('gemini is permanently transport-unsupported (SDK-side; independent of coverage)', () => {
  assert.deepEqual(GATEWAY_TRANSPORT_UNSUPPORTED, ['gemini']);
});

test('hostPatternMatches: exact and *.suffix wildcard (OneCLI host_matches semantics)', () => {
  assert.equal(hostPatternMatches('api.openai.com', 'api.openai.com'), true);
  assert.equal(hostPatternMatches('*.openai.com', 'api.openai.com'), true);
  assert.equal(hostPatternMatches('api.openai.com', 'api.groq.com'), false);
  assert.equal(hostPatternMatches('', 'api.openai.com'), false);
});

test('coverageFromSecrets maps hostPatterns onto the four proxyable providers', () => {
  const coverage = coverageFromSecrets(LIVE_SHAPED_SECRETS);
  assert.equal(coverage.openai, true);
  assert.equal(coverage.deepseek, true);
  assert.equal(coverage.claude, false); // no anthropic secret configured
  assert.equal(coverage.groq, false);
});

test('resolveCoverage uses /v1/secrets introspection as primary and never probes when it answers', async () => {
  let probed = false;
  const fetchImpl = async (url) => {
    assert.match(String(url), /\/v1\/secrets$/);
    return { status: 200, json: async () => LIVE_SHAPED_SECRETS };
  };
  const gatewayFetch = async () => { probed = true; throw new Error('must not probe'); };
  const coverage = await resolveCoverage({ dashboardUrl: 'http://127.0.0.1:10254', fetchImpl, gatewayFetch });
  assert.equal(coverage.openai, true);
  assert.equal(coverage.claude, false);
  assert.equal(probed, false);
});

test('resolveCoverage falls back to empirical probes when /v1/secrets is unavailable (it may gain auth later)', async () => {
  const fetchImpl = async () => ({ status: 401, json: async () => ({}) });
  const seen = [];
  const gatewayFetch = async (url) => {
    seen.push(String(url));
    if (String(url).includes('api.openai.com')) return { status: 200, text: async () => '{}' };
    // Verified no-key taxonomy: upstream status PRESERVED, body REWRITTEN to gateway JSON.
    return { status: 401, text: async () => JSON.stringify({ error: 'credential_not_found', hostname: 'x' }) };
  };
  const coverage = await resolveCoverage({ dashboardUrl: 'http://127.0.0.1:10254', fetchImpl, gatewayFetch });
  assert.equal(coverage.openai, true);
  assert.equal(coverage.claude, false);
  assert.equal(coverage.groq, false);
  assert.equal(coverage.deepseek, false);
  assert.equal(seen.length, 4);
});

test('probe targets: anthropic sends BOTH x-api-key AND Authorization placeholders (OAuth-type secrets replace Authorization only)', () => {
  const targets = coverageProbeTargets();
  assert.deepEqual(targets.map((t) => t.provider).sort(), ['claude', 'deepseek', 'groq', 'openai']);
  const byProvider = Object.fromEntries(targets.map((t) => [t.provider, t]));
  // Cheap, non-metered GETs of the providers' models endpoints (all auth-required).
  assert.equal(byProvider.openai.url, 'https://api.openai.com/v1/models');
  assert.equal(byProvider.claude.url, 'https://api.anthropic.com/v1/models');
  assert.equal(byProvider.groq.url, 'https://api.groq.com/openai/v1/models');
  assert.equal(byProvider.deepseek.url, 'https://api.deepseek.com/models');
  assert.equal(byProvider.openai.headers.Authorization, 'Bearer onecli-managed');
  // Anthropic API-key secrets inject via x-api-key; OAuth-type secrets inject
  // via Authorization REPLACEMENT only — an x-api-key-only probe would
  // false-negative on OAuth secrets, so send both placeholders.
  assert.equal(byProvider.claude.headers['x-api-key'], 'onecli-managed');
  assert.equal(byProvider.claude.headers.Authorization, 'Bearer onecli-managed');
  assert.equal(byProvider.claude.headers['anthropic-version'], '2023-06-01');
});

test('classifyProbeResponse implements the verified gateway response taxonomy', () => {
  assert.equal(classifyProbeResponse(200, '{}'), 'covered');
  // Gateway rewrote the body (no key to inject): NOT covered, deterministic.
  assert.equal(classifyProbeResponse(401, JSON.stringify({ error: 'credential_not_found' })), 'not_covered');
  assert.equal(classifyProbeResponse(403, JSON.stringify({ error: 'access_restricted' })), 'not_covered');
  assert.equal(classifyProbeResponse(400, JSON.stringify({ error: 'app_not_connected' })), 'not_covered');
  // Bare provider 401 (no gateway JSON marker): a key IS configured but invalid.
  assert.equal(classifyProbeResponse(401, JSON.stringify({ error: { message: 'Incorrect API key provided' } })), 'invalid_key');
  // Transient statuses are never a permanent verdict.
  assert.equal(classifyProbeResponse(429, ''), 'indeterminate');
  assert.equal(classifyProbeResponse(502, JSON.stringify({ error: 'bad_gateway' })), 'indeterminate');
});

test('indeterminate probes get a bounded retry and never a permanent verdict', async () => {
  let calls = 0;
  const gatewayFetch = async () => { calls += 1; throw new Error('ECONNREFUSED'); };
  const results = await runCoverageProbes(gatewayFetch, { attempts: 2, backoffMs: 1 });
  assert.equal(results.openai, false); // not routed THIS pass; service backoff re-probes
  assert.equal(calls, 8); // 4 providers x 2 bounded attempts
});
```

- [ ] **Step 2: Run the test to verify it fails**

```bash
node --test electron/services/__tests__/OneCLICoverage.test.mjs
```
Expected: FAIL — module not found.

- [ ] **Step 3: Write the implementation**

Create `electron/services/onecliCoverage.ts`:

```ts
// Provider coverage for the OneCLI gateway — INTROSPECTION-FIRST.
//
// PRIMARY source (live-verified 2026-07-27): GET <dashboardUrl>/v1/secrets
// enumerates every configured secret with `hostPattern` + `injectionConfig
// {headerName, valueFormat}`. A provider is covered iff a secret's
// hostPattern matches its API host. The endpoint is unauthenticated under
// AUTH_MODE=local today but may gain auth later — a non-200 falls back to the
// empirical probe runner below, which also doubles as an optional
// key-validity confirmation.
//
// NOTE: coverage is per-agent when an agent's secretMode is "selective"; this
// service operates as the DEFAULT agent, so coverage reflects that agent's
// access (a gateway `access_restricted` body means "grant the agent access",
// not "add a key").
//
// Results are cached per session by OneCLIGatewayService and refreshed on
// gateway reconnect.
import { ONECLI_PLACEHOLDER_KEY } from './onecliTransport';

export type CloudProvider = 'openai' | 'claude' | 'groq' | 'deepseek' | 'gemini';

/**
 * Providers whose SDK offers no per-client transport hook, so gateway routing
 * is impossible without a global dispatcher (which we refuse — it would proxy
 * unrelated traffic). @google/genai@1.x httpOptions has only
 * baseUrl/apiVersion/headers/timeout/extraBody/retryOptions.
 *
 * This exclusion is TRANSPORT-side and independent of coverage: the live
 * gateway on this machine even has a gemini secret configured
 * (generativelanguage.googleapis.com via x-goog-api-key) — the SDK just has
 * no place to attach the proxy.
 */
export const GATEWAY_TRANSPORT_UNSUPPORTED: CloudProvider[] = ['gemini'];

export const COVERAGE_PROBE_TIMEOUT_MS = 10_000;

export const PROVIDER_API_HOSTS: Record<Exclude<CloudProvider, 'gemini'>, string> = {
    openai: 'api.openai.com',
    claude: 'api.anthropic.com',
    groq: 'api.groq.com',
    deepseek: 'api.deepseek.com',
};

/** OneCLI host matching (mirrors gateway connect.rs host_matches): exact, or `*.suffix` wildcard. */
export function hostPatternMatches(pattern: string, host: string): boolean {
    const p = (pattern || '').trim().toLowerCase();
    const h = host.toLowerCase();
    if (!p) return false;
    if (p.startsWith('*.')) return h === p.slice(2) || h.endsWith(p.slice(1));
    return p === h;
}

export interface GatewaySecret {
    hostPattern?: string;
    injectionConfig?: { headerName?: string; valueFormat?: string } | null;
}

export function coverageFromSecrets(secrets: GatewaySecret[]): Partial<Record<CloudProvider, boolean>> {
    const results: Partial<Record<CloudProvider, boolean>> = {};
    for (const provider of Object.keys(PROVIDER_API_HOSTS) as Array<Exclude<CloudProvider, 'gemini'>>) {
        results[provider] = secrets.some((s) => hostPatternMatches(s?.hostPattern || '', PROVIDER_API_HOSTS[provider]));
    }
    return results;
}

export interface CoverageOptions {
    dashboardUrl: string;
    /** Plain (non-gateway) fetch for the dashboard API. */
    fetchImpl: typeof globalThis.fetch;
    /** Gateway-bound fetch for the probe fallback. */
    gatewayFetch: typeof globalThis.fetch;
    /** Dashboard auth headers, if any (ONECLI_API_KEY). */
    headers?: Record<string, string>;
}

/** Introspection-first coverage: /v1/secrets, falling back to empirical probes. */
export async function resolveCoverage(options: CoverageOptions): Promise<Partial<Record<CloudProvider, boolean>>> {
    try {
        const res: any = await options.fetchImpl(`${options.dashboardUrl}/v1/secrets`, {
            headers: options.headers,
            signal: AbortSignal.timeout(COVERAGE_PROBE_TIMEOUT_MS),
        });
        if (res.status === 200) {
            const secrets = await res.json();
            if (Array.isArray(secrets)) {
                const coverage = coverageFromSecrets(secrets as GatewaySecret[]);
                console.log(`[OneCLIGateway] coverage via /v1/secrets introspection: ${JSON.stringify(coverage)}`);
                return coverage;
            }
        }
        console.log(`[OneCLIGateway] /v1/secrets returned HTTP ${res.status} — falling back to empirical probes`);
    } catch {
        console.log('[OneCLIGateway] /v1/secrets unreachable — falling back to empirical probes');
    }
    return runCoverageProbes(options.gatewayFetch);
}

export interface CoverageProbeTarget {
    provider: Exclude<CloudProvider, 'gemini'>;
    url: string;
    headers: Record<string, string>;
}

/**
 * Fallback/validity probes: cheap non-metered GETs of each provider's models
 * endpoint (all auth-required, so no auth-optional false positives).
 * The anthropic probe sends BOTH `x-api-key` AND `Authorization` placeholders:
 * API-key-type anthropic secrets inject via x-api-key (SetHeader + remove
 * authorization — hardcoded in gateway connect.rs), while OAuth-type secrets
 * inject via Authorization REPLACEMENT only, so an x-api-key-only probe would
 * false-negative on OAuth secrets.
 */
export function coverageProbeTargets(): CoverageProbeTarget[] {
    return [
        {
            provider: 'openai',
            url: 'https://api.openai.com/v1/models',
            headers: { Authorization: `Bearer ${ONECLI_PLACEHOLDER_KEY}` },
        },
        {
            provider: 'claude',
            url: 'https://api.anthropic.com/v1/models',
            headers: {
                'x-api-key': ONECLI_PLACEHOLDER_KEY,
                Authorization: `Bearer ${ONECLI_PLACEHOLDER_KEY}`,
                'anthropic-version': '2023-06-01',
            },
        },
        {
            provider: 'groq',
            url: 'https://api.groq.com/openai/v1/models',
            headers: { Authorization: `Bearer ${ONECLI_PLACEHOLDER_KEY}` },
        },
        {
            provider: 'deepseek',
            url: 'https://api.deepseek.com/models',
            headers: { Authorization: `Bearer ${ONECLI_PLACEHOLDER_KEY}` },
        },
    ];
}

export type ProbeVerdict = 'covered' | 'not_covered' | 'invalid_key' | 'indeterminate';

/** Gateway JSON bodies that deterministically mean "no key will be injected". */
const GATEWAY_NOT_COVERED_ERRORS = new Set([
    'credential_not_found',
    'app_not_connected',
    'app_not_connected_unknown_provider',
    'access_restricted',
]);

/**
 * Verified gateway taxonomy (2026-07-27): when the gateway had no key to
 * inject (injection_count == 0) and upstream returned 401/403 (or an
 * auth-shaped 400), it PRESERVES the upstream status but REWRITES the body to
 * its own JSON (`error` ∈ credential_not_found / app_not_connected /
 * access_restricted) and sets `x-should-retry: false`. So classify on the
 * body's `error` field, never on status alone. A bare provider 401/403
 * (no gateway JSON marker) means a key IS configured but INVALID.
 */
export function classifyProbeResponse(status: number, bodyText: string): ProbeVerdict {
    if (status === 200 || status === 201) return 'covered';
    if (status === 400 || status === 401 || status === 403) {
        try {
            const body = JSON.parse(bodyText);
            if (body && typeof body.error === 'string' && GATEWAY_NOT_COVERED_ERRORS.has(body.error)) {
                return 'not_covered';
            }
        } catch { /* not JSON => not a gateway-rewritten body */ }
        if (status === 401 || status === 403) return 'invalid_key';
    }
    // 429 / 5xx / network / anything else: transient — never a permanent verdict.
    return 'indeterminate';
}

export async function runCoverageProbes(
    gatewayFetch: typeof globalThis.fetch,
    opts: { attempts?: number; backoffMs?: number } = {},
): Promise<Partial<Record<CloudProvider, boolean>>> {
    const attempts = opts.attempts ?? 3;
    const backoffMs = opts.backoffMs ?? 1_000;
    const results: Partial<Record<CloudProvider, boolean>> = {};
    await Promise.all(coverageProbeTargets().map(async (target) => {
        for (let attempt = 1; attempt <= attempts; attempt++) {
            let verdict: ProbeVerdict = 'indeterminate';
            try {
                const res: any = await gatewayFetch(target.url, {
                    method: 'GET',
                    headers: target.headers,
                    signal: AbortSignal.timeout(COVERAGE_PROBE_TIMEOUT_MS),
                });
                let text = '';
                try { text = await res.text(); } catch { /* drain best-effort */ }
                verdict = classifyProbeResponse(res.status, text);
            } catch { verdict = 'indeterminate'; }
            if (verdict === 'covered') { results[target.provider] = true; return; }
            if (verdict === 'not_covered') {
                results[target.provider] = false;
                console.log(`[OneCLIGateway] coverage probe: ${target.provider} has no gateway secret — stored key stays in use`);
                return;
            }
            if (verdict === 'invalid_key') {
                results[target.provider] = false;
                console.warn(`[OneCLIGateway] coverage probe: ${target.provider} has a gateway secret but the provider REJECTED it — fix the key in OneCLI; stored key stays in use`);
                return;
            }
            // indeterminate (429/5xx/network): bounded retry, then leave
            // unrouted for THIS pass only — the service's backoff re-probe
            // will try again (never a permanent verdict).
            if (attempt < attempts) await new Promise((r) => setTimeout(r, backoffMs * attempt));
        }
        results[target.provider] = false;
        console.log(`[OneCLIGateway] coverage probe: ${target.provider} indeterminate after retries — stored key for now, will re-probe`);
    }));
    return results;
}

/**
 * Realtime-WS coverage probe through the gateway with the placeholder key.
 *
 * VERIFIED (2026-07-27): a successful `open` is a FALSE POSITIVE — OpenAI
 * accepts the WS upgrade even with an invalid key and errors only post-open.
 * The probe therefore gates on the FIRST server event: `session.created`
 * within the timeout = injected & routable; an `error` event (e.g.
 * invalid_api_key) = not. Model is `gpt-realtime` (gpt-4o-realtime-preview no
 * longer exists in /v1/models) and the `OpenAI-Beta: realtime=v1` header must
 * NOT be sent (the beta API shape now hard-errors `beta_api_shape_disabled`).
 * This exact probe received `session.created` through the real gateway with
 * the corrected CA plumbing.
 */
export function probeRealtimeWsThroughGateway(agent: unknown, caPem: string): Promise<boolean> {
    return new Promise((resolve) => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const WebSocket = require('ws');
        let settled = false;
        const done = (ok: boolean, ws?: any) => {
            if (settled) return;
            settled = true;
            try { ws?.terminate?.(); } catch { /* ignore */ }
            resolve(ok);
        };
        let ws: any;
        try {
            ws = new WebSocket('wss://api.openai.com/v1/realtime?model=gpt-realtime', {
                agent,
                ca: caPem,
                headers: { Authorization: `Bearer ${ONECLI_PLACEHOLDER_KEY}` }, // no OpenAI-Beta header — see above
                handshakeTimeout: 8_000,
            });
        } catch {
            done(false);
            return;
        }
        // `open` is transport-only; wait for the first server event.
        ws.on('message', (data: unknown) => {
            let event: any = null;
            try { event = JSON.parse(String(data)); } catch { /* non-JSON frame — keep waiting */ }
            if (event?.type === 'session.created') { done(true, ws); return; }
            if (event?.type === 'error') {
                console.log(`[OneCLIGateway] realtime WS probe: first event was error (${event?.error?.code || 'unknown'}) — streaming STT keeps stored keys`);
                done(false, ws);
            }
        });
        ws.on('unexpected-response', (_req: unknown, res: any) => {
            console.log(`[OneCLIGateway] realtime WS probe: upgrade rejected (HTTP ${res?.statusCode}) — streaming STT keeps stored keys`);
            done(false, ws);
        });
        ws.on('error', () => done(false, ws));
        ws.on('close', () => done(false, ws));
        setTimeout(() => done(false, ws), 12_000).unref();
    });
}
```

- [ ] **Step 4: Build and run the test to verify it passes**

```bash
npm run build:electron
node --test electron/services/__tests__/OneCLICoverage.test.mjs
```
Expected: PASS (8 tests). Do not reintroduce a probe-first design or an `open`-gated WS probe — both were falsified against the live gateway (see the task preamble and the WS probe's doc comment).

- [ ] **Step 5: Commit**

```bash
git add electron/services/onecliCoverage.ts electron/services/__tests__/OneCLICoverage.test.mjs
git commit -m "feat(onecli): coverage via /v1/secrets introspection + probe fallback, session.created-gated realtime-WS probe"
```

---

### Task 4: OneCLIGatewayService — detection→activation lifecycle

**Files:**
- Create: `electron/services/OneCLIGatewayService.ts`
- Test: `electron/services/__tests__/OneCLIGatewayService.test.mjs`

**Interfaces:**
- Consumes: Tasks 1–3 modules.
- Produces (the service API every later task consumes):

```ts
export const DEFAULT_ONECLI_DASHBOARD_URL = 'http://127.0.0.1:10254';
export interface OneCLIGatewayStatus {
    mode: OneCLIMode;
    detected: boolean;
    active: boolean;
    dashboardUrl: string;
    proxyUrl: string | null;                 // credential-free
    routedProviders: CloudProvider[];
    realtimeWsRoutable: boolean | null;      // null = not yet probed
    warning: string | null;                  // set when mode==='on' but not active
    lastError: string | null;                // sanitized (no tokens)
}
export class OneCLIGatewayService {
    static getInstance(): OneCLIGatewayService;
    constructor(deps?: {                     // test seams; all optional
        fetchImpl?: typeof globalThis.fetch;
        env?: Record<string, string | undefined>;
        coverageResolver?: (options: { dashboardUrl: string; fetchImpl: typeof globalThis.fetch; gatewayFetch: typeof globalThis.fetch; headers?: Record<string, string> }) => Promise<Partial<Record<CloudProvider, boolean>>>;  // default: resolveCoverage (introspection-first)
        wsProbe?: (agent: unknown, caPem: string) => Promise<boolean>;
        scheduleTimers?: boolean;            // default true; false in tests
    });
    configure(config: { mode: OneCLIMode; dashboardUrl?: string | null }): void; // triggers redetect (fire-and-forget)
    start(): void;                            // fire-and-forget initial detection — NEVER blocks startup
    stop(): void;
    redetect(): Promise<void>;                // awaitable (used by tests)
    getStatus(): OneCLIGatewayStatus;
    isActive(): boolean;
    isProviderRouted(provider: CloudProvider): boolean;
    isRealtimeWsRoutable(): boolean;
    getCaCertificate(): string | null;
    openAiStyleFetchConfig(): { fetch: typeof globalThis.fetch; fetchOptions: { dispatcher: any } } | null;
    nodeHttpsAgent(): any | null;             // HttpsProxyAgent when active, else null
    onStatusChange(callback: () => void): () => void; // returns unsubscribe
}
```

- [ ] **Step 1: Write the failing test**

Create `electron/services/__tests__/OneCLIGatewayService.test.mjs`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OneCLIGatewayService } from '../../../dist-electron/electron/services/OneCLIGatewayService.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');

const FAKE_CA = '-----BEGIN CERTIFICATE-----\nZmFrZQ==\n-----END CERTIFICATE-----\n';

function startMockDashboard({ requireAuth = false, agents = [{ isDefault: true, accessToken: 'aoc_mock_token' }] } = {}) {
  const server = http.createServer((req, res) => {
    if (requireAuth && req.headers.authorization !== 'Bearer oc_test') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":"unauthorized"}');
      return;
    }
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/health') { res.end('{"status":"ok"}'); return; }
    if (req.url === '/v1/agents') { res.end(JSON.stringify(agents)); return; }
    if (req.url === '/v1/container-config') {
      // Real shape (captured 2026-07-27): proxy URLs use the CONTAINER-perspective
      // host `host.docker.internal`, there is NO ALL_PROXY key, and lowercase
      // twins mirror the uppercase vars.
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
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({ server, url: `http://127.0.0.1:${server.address().port}` });
  }));
}

function makeService({ env = {}, coverage = { openai: true, claude: false, groq: false, deepseek: false }, ws = false } = {}) {
  return new OneCLIGatewayService({
    env,
    coverageResolver: async () => ({ ...coverage }),
    wsProbe: async () => ws,
    scheduleTimers: false,
  });
}

test('mode off never detects, never activates, never probes', async () => {
  const svc = makeService();
  svc.configure({ mode: 'off', dashboardUrl: 'http://127.0.0.1:1' });
  await svc.redetect();
  const status = svc.getStatus();
  assert.equal(status.detected, false);
  assert.equal(status.active, false);
  assert.deepEqual(status.routedProviders, []);
  assert.equal(svc.isProviderRouted('openai'), false);
});

test('auto mode with a healthy local-auth dashboard activates and routes per coverage results', async () => {
  const { server, url } = await startMockDashboard();
  try {
    const svc = makeService({ ws: true });
    svc.configure({ mode: 'auto', dashboardUrl: url });
    await svc.redetect();
    const status = svc.getStatus();
    assert.equal(status.detected, true);
    assert.equal(status.active, true);
    // Derived from container-config env, credential-free, AND with the
    // container-perspective host `host.docker.internal` rewritten to the
    // dashboard's hostname (here 127.0.0.1) — the Electron app runs on the
    // HOST, where host.docker.internal does not generally resolve.
    assert.equal(status.proxyUrl, 'http://127.0.0.1:19999');
    assert.deepEqual(status.routedProviders, ['openai']);
    assert.equal(svc.isProviderRouted('openai'), true);
    assert.equal(svc.isProviderRouted('claude'), false);
    assert.equal(svc.isProviderRouted('gemini'), false); // transport-unsupported, always
    assert.equal(svc.isRealtimeWsRoutable(), true);
    assert.equal(svc.getCaCertificate(), FAKE_CA);
    assert.ok(svc.openAiStyleFetchConfig());
    assert.ok(svc.nodeHttpsAgent());
    assert.equal(status.warning, null);
  } finally {
    server.close();
  }
});

test('status payload NEVER contains the agent token', async () => {
  const { server, url } = await startMockDashboard();
  try {
    const svc = makeService();
    svc.configure({ mode: 'auto', dashboardUrl: url });
    await svc.redetect();
    assert.doesNotMatch(JSON.stringify(svc.getStatus()), /aoc_mock_token/);
  } finally {
    server.close();
  }
});

test('auto mode with no dashboard and no env signals stays silently inactive (no warning)', async () => {
  const svc = makeService();
  svc.configure({ mode: 'auto', dashboardUrl: 'http://127.0.0.1:1' }); // closed port
  await svc.redetect();
  const status = svc.getStatus();
  assert.equal(status.detected, false);
  assert.equal(status.active, false);
  assert.equal(status.warning, null);
});

test('mode on with no gateway surfaces a visible warning instead of silent fallback', async () => {
  const svc = makeService();
  svc.configure({ mode: 'on', dashboardUrl: 'http://127.0.0.1:1' });
  await svc.redetect();
  const status = svc.getStatus();
  assert.equal(status.active, false);
  assert.match(status.warning || '', /OneCLI/i);
});

test('dashboard requiring auth with no ONECLI_API_KEY degrades gracefully to not-available', async () => {
  const { server, url } = await startMockDashboard({ requireAuth: true });
  try {
    const svc = makeService();
    svc.configure({ mode: 'auto', dashboardUrl: url });
    await svc.redetect();
    const status = svc.getStatus();
    assert.equal(status.active, false);
    assert.match(status.lastError || '', /auth/i);
  } finally {
    server.close();
  }
});

test('env proxy signal (aoc_ token) supplies the token; dashboard still supplies the CA', async () => {
  const { server, url } = await startMockDashboard({ agents: [] }); // /v1/agents would yield nothing
  try {
    const svc = makeService({ env: { HTTPS_PROXY: 'http://x:aoc_env_token@127.0.0.1:18888' } });
    svc.configure({ mode: 'auto', dashboardUrl: url });
    await svc.redetect();
    const status = svc.getStatus();
    assert.equal(status.active, true);
    assert.equal(status.proxyUrl, 'http://127.0.0.1:18888'); // env signal wins over container-config
  } finally {
    server.close();
  }
});

test('onStatusChange fires on activation and the unsubscribe function works', async () => {
  const { server, url } = await startMockDashboard();
  try {
    const svc = makeService();
    let calls = 0;
    const unsubscribe = svc.onStatusChange(() => { calls += 1; });
    svc.configure({ mode: 'auto', dashboardUrl: url });
    await svc.redetect();
    assert.ok(calls >= 1);
    const before = calls;
    unsubscribe();
    svc.configure({ mode: 'off' });
    await svc.redetect();
    assert.equal(calls, before);
  } finally {
    server.close();
  }
});

test('configure({mode:off}) landing mid-detection queues a follow-up pass — the stale pass cannot leave routing active', async () => {
  const { server, url } = await startMockDashboard();
  try {
    // Stall the FIRST /v1/health so configure({mode:'off'}) lands while the
    // detection is in flight (real detections take multiple seconds; without
    // the queued follow-up pass the stale detection completes activation and
    // "off" is silently swallowed).
    let releaseHealth;
    const healthGate = new Promise((resolve) => { releaseHealth = resolve; });
    let stalled = false;
    const stallingFetch = async (input, init) => {
      if (!stalled && String(input).endsWith('/v1/health')) {
        stalled = true;
        await healthGate;
      }
      return globalThis.fetch(input, init);
    };
    const svc = new OneCLIGatewayService({
      fetchImpl: stallingFetch,
      coverageResolver: async () => ({ openai: true }),
      wsProbe: async () => false,
      scheduleTimers: false,
    });
    svc.configure({ mode: 'auto', dashboardUrl: url }); // starts the in-flight pass
    const firstPass = svc.redetect();                    // joins it
    svc.configure({ mode: 'off' });                      // lands mid-detection — must queue
    releaseHealth();
    await firstPass;          // stale pass settles (it may even have activated)
    await svc.redetect();     // joins the queued corrective pass and awaits it
    assert.equal(svc.getStatus().mode, 'off');
    assert.equal(svc.isActive(), false);
    assert.equal(svc.isProviderRouted('openai'), false);
  } finally {
    server.close();
  }
});

test('configure() with an unchanged config is a no-op (no redundant detection pass)', async () => {
  const { server, url } = await startMockDashboard();
  try {
    let healthHits = 0;
    const countingFetch = async (input, init) => {
      if (String(input).endsWith('/v1/health')) healthHits += 1;
      return globalThis.fetch(input, init);
    };
    const svc = new OneCLIGatewayService({
      env: {},
      fetchImpl: countingFetch,
      coverageResolver: async () => ({ openai: true }),
      wsProbe: async () => false,
      scheduleTimers: false,
    });
    svc.configure({ mode: 'auto', dashboardUrl: url }); // changed -> fires the one pass
    await svc.redetect(); // joins that in-flight pass (plain joins never queue)
    assert.equal(svc.isActive(), true);
    assert.equal(healthHits, 1);
    // The settings UI re-saves on every blur even when nothing changed —
    // an unchanged configure() must not fire another full pass.
    svc.configure({ mode: 'auto', dashboardUrl: url });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(healthHits, 1);
    assert.equal(svc.isActive(), true);
  } finally {
    server.close();
  }
});

test('re-activation while active destroys the old transports and never publishes an emptied routed map', async () => {
  const { server, url } = await startMockDashboard();
  try {
    const svc = new OneCLIGatewayService({
      env: {},
      coverageResolver: async () => ({ openai: true }),
      wsProbe: async () => false,
      scheduleTimers: false,
    });
    svc.configure({ mode: 'auto', dashboardUrl: url });
    await svc.redetect();
    assert.equal(svc.isActive(), true);
    const oldDispatcher = svc.openAiStyleFetchConfig().fetchOptions.dispatcher;
    const oldAgent = svc.nodeHttpsAgent();
    const sawEmptyRoutedWhileActive = [];
    svc.onStatusChange(() => {
      if (svc.isActive()) sawEmptyRoutedWhileActive.push(svc.getStatus().routedProviders.length === 0);
    });
    await svc.redetect(); // second full pass over an already-active service
    assert.equal(svc.isActive(), true);
    // The coverage-resolution window must keep the PREVIOUS map — an emit
    // with an emptied map would rebuild routed-but-keyless providers with
    // null clients until coverage resolves.
    assert.ok(!sawEmptyRoutedWhileActive.includes(true), 'routed map was emptied during the coverage window');
    // Old transports are replaced AND destroyed (undici exposes .destroyed).
    assert.notEqual(svc.openAiStyleFetchConfig().fetchOptions.dispatcher, oldDispatcher);
    assert.notEqual(svc.nodeHttpsAgent(), oldAgent);
    assert.equal(oldDispatcher.destroyed, true);
  } finally {
    server.close();
  }
});

test('GUARD: service source never touches persistent storage and never logs the token', () => {
  const source = fs.readFileSync(path.join(root, 'electron/services/OneCLIGatewayService.ts'), 'utf8');
  // The agent token and placeholder must never be persisted.
  assert.doesNotMatch(source, /CredentialsManager/);
  assert.doesNotMatch(source, /SettingsManager/);
  assert.doesNotMatch(source, /writeFileSync|appendFileSync/);
  // No console call may interpolate the token field.
  assert.doesNotMatch(source, /console\.[a-z]+\([^)]*agentToken/);
  // Error text must be scrubbed of aoc_ tokens before logging.
  assert.match(source, /aoc_\[REDACTED\]/);
});
```

- [ ] **Step 2: Run the test to verify it fails**

```bash
node --test electron/services/__tests__/OneCLIGatewayService.test.mjs
```
Expected: FAIL — module not found.

- [ ] **Step 3: Write the implementation**

Create `electron/services/OneCLIGatewayService.ts`:

```ts
// OneCLI credential gateway service: detection, activation, per-provider
// coverage, health loop. Singleton (HindsightManager-style), started
// fire-and-forget from the AppState constructor — NEVER blocks startup and
// NEVER starts the gateway itself.
//
// PRECEDENCE (user decision, deliberately inverting onecli.md): when the
// gateway is active and a provider is covered (per /v1/secrets introspection,
// or the probe fallback), that provider is gateway-routed even if a local key
// is stored. Stored keys remain the
// fallback and are never overwritten.
//
// SECURITY: the agent token lives in memory only. It is never persisted (this
// file must not import the credentials or settings managers — a guard test
// enforces that by grepping this source) and never logged (aoc_ scrubbing below).
import {
    OneCLIMode,
    detectGatewayEnvSignals,
    normalizeOneCLIMode,
    parseGatewayProxyUrl,
} from './onecliDetection';
import {
    createGatewayDispatcher,
    createGatewayFetch,
    createGatewayHttpAgent,
} from './onecliTransport';
import {
    CloudProvider,
    GATEWAY_TRANSPORT_UNSUPPORTED,
    probeRealtimeWsThroughGateway,
    resolveCoverage,
} from './onecliCoverage';

export const DEFAULT_ONECLI_DASHBOARD_URL = 'http://127.0.0.1:10254';
const HEALTH_TIMEOUT_MS = 1_500;
const CONFIG_TIMEOUT_MS = 3_000;
// NOTE: the gateway caches its CONNECT policy for ~60s, so secret changes in
// OneCLI can take up to a minute to affect routing. Nothing to do in code —
// just don't chase "stale injection" ghosts within that window.
const HEALTH_LOOP_MS = 60_000;
const REPROBE_BASE_MS = 30_000;
const REPROBE_MAX_MS = 300_000;

export interface OneCLIGatewayStatus {
    mode: OneCLIMode;
    detected: boolean;
    active: boolean;
    dashboardUrl: string;
    proxyUrl: string | null;
    routedProviders: CloudProvider[];
    realtimeWsRoutable: boolean | null;
    warning: string | null;
    lastError: string | null;
}

interface CoverageResolverOptions {
    dashboardUrl: string;
    fetchImpl: typeof globalThis.fetch;
    gatewayFetch: typeof globalThis.fetch;
    headers?: Record<string, string>;
}

interface OneCLIGatewayServiceDeps {
    fetchImpl?: typeof globalThis.fetch;
    env?: Record<string, string | undefined>;
    coverageResolver?: (options: CoverageResolverOptions) => Promise<Partial<Record<CloudProvider, boolean>>>;
    wsProbe?: (agent: unknown, caPem: string) => Promise<boolean>;
    scheduleTimers?: boolean;
}

export class OneCLIGatewayService {
    private static instance: OneCLIGatewayService | null = null;

    public static getInstance(): OneCLIGatewayService {
        if (!OneCLIGatewayService.instance) {
            OneCLIGatewayService.instance = new OneCLIGatewayService();
        }
        return OneCLIGatewayService.instance;
    }

    private readonly fetchImpl: typeof globalThis.fetch;
    private readonly env: Record<string, string | undefined>;
    private readonly coverageResolver: (options: CoverageResolverOptions) => Promise<Partial<Record<CloudProvider, boolean>>>;
    private readonly wsProbe: (agent: unknown, caPem: string) => Promise<boolean>;
    private readonly scheduleTimers: boolean;

    private mode: OneCLIMode = 'auto';
    private configuredDashboardUrl: string | null = null;
    private detected = false;
    private active = false;
    private agentToken: string | null = null; // memory only — NEVER persisted or logged
    private caCertificate: string | null = null;
    private proxyUrl: string | null = null;   // credential-free
    private dispatcher: any = null;            // undici ProxyAgent
    private httpsAgent: any = null;            // HttpsProxyAgent
    private routed: Partial<Record<CloudProvider, boolean>> = {};
    private realtimeWsRoutable: boolean | null = null;
    private warning: string | null = null;
    private lastError: string | null = null;
    private listeners: Array<() => void> = [];
    private healthTimer: ReturnType<typeof setInterval> | null = null;
    private reprobeTimer: ReturnType<typeof setTimeout> | null = null;
    private reprobeDelayMs = REPROBE_BASE_MS;
    private detectInFlight: Promise<void> | null = null;
    private redetectQueued = false;
    private loggedAuthFailure = false;
    private loggedUnavailable = false;

    constructor(deps: OneCLIGatewayServiceDeps = {}) {
        this.fetchImpl = deps.fetchImpl || globalThis.fetch.bind(globalThis);
        this.env = deps.env || process.env;
        this.coverageResolver = deps.coverageResolver || resolveCoverage;
        this.wsProbe = deps.wsProbe || probeRealtimeWsThroughGateway;
        this.scheduleTimers = deps.scheduleTimers !== false;
    }

    /**
     * Token scrubbing, belt-and-braces: the regex covers every token OneCLI's
     * generator can produce (hardcoded `aoc_` + 64 hex), but the proxy does
     * NOT enforce the prefix — a manually-inserted DB token could evade the
     * regex, so the live in-memory token is also exact-match redacted.
     */
    private scrub(text: string): string {
        let out = String(text).replace(/aoc_[A-Za-z0-9_\-]+/g, 'aoc_[REDACTED]');
        if (this.agentToken) out = out.split(this.agentToken).join('aoc_[REDACTED]');
        return out;
    }

    public configure(config: { mode: OneCLIMode; dashboardUrl?: string | null }): void {
        const mode = normalizeOneCLIMode(config.mode);
        const dashboardUrl = (config.dashboardUrl || '').trim().replace(/\/+$/, '') || null;
        const changed = mode !== this.mode || dashboardUrl !== this.configuredDashboardUrl;
        this.mode = mode;
        this.configuredDashboardUrl = dashboardUrl;
        // The settings UI re-saves on every input blur even when nothing
        // changed, and boot calls configure() then start() — an unchanged
        // configure() must NOT fire a redundant full detection pass (each
        // pass includes a live realtime-WS probe against OpenAI).
        if (!changed) return;
        if (this.detectInFlight) {
            // A config change landed while a detection is in flight. The
            // in-flight pass read mode/dashboardUrl at ITS start, so it may
            // be stale — queue exactly ONE corrective pass that re-reads
            // current state after it settles. Without this, flipping mode to
            // 'off' during a multi-second detection window is silently
            // swallowed and the stale pass can leave the gateway actively
            // routing — violating the "`off` disables entirely" contract.
            this.redetectQueued = true;
            return;
        }
        void this.redetect();
    }

    public start(): void {
        // Fire-and-forget: detection runs async; routing is applied via the
        // status callback when (if) the gateway activates. If configure()
        // already fired a pass (boot calls configure() then start()), this
        // simply joins it — redetect() never queues a duplicate on plain
        // joins, so exactly ONE detection pass runs at boot.
        void this.redetect();
    }

    public stop(): void {
        this.clearTimers();
    }

    public redetect(): Promise<void> {
        if (this.detectInFlight) {
            // Plain re-detection requests (boot start(), reprobe timer,
            // reconnect) landing mid-flight simply JOIN the in-flight pass —
            // it is already doing identical work against identical config,
            // and every full pass includes a live realtime-WS probe, so
            // queuing a duplicate here would double that cost on every boot.
            // Corrective follow-up passes are queued ONLY by configure()
            // (via redetectQueued) when the config actually changed
            // mid-flight. NOTE: the returned promise is the IN-FLIGHT pass,
            // not any queued corrective one — callers that just changed
            // config must await redetect() again to observe the corrected
            // state (the unit tests deliberately double-await).
            return this.detectInFlight;
        }
        this.detectInFlight = this.detect().finally(() => {
            this.detectInFlight = null;
            if (this.redetectQueued) {
                this.redetectQueued = false;
                void this.redetect();
            }
        });
        return this.detectInFlight;
    }

    public getStatus(): OneCLIGatewayStatus {
        return {
            mode: this.mode,
            detected: this.detected,
            active: this.active,
            dashboardUrl: this.getDashboardUrl(),
            proxyUrl: this.proxyUrl,
            routedProviders: (Object.keys(this.routed) as CloudProvider[]).filter((p) => this.routed[p] === true),
            realtimeWsRoutable: this.realtimeWsRoutable,
            warning: this.warning,
            lastError: this.lastError,
        };
    }

    public isActive(): boolean { return this.active; }

    public isProviderRouted(provider: CloudProvider): boolean {
        return this.active && this.routed[provider] === true;
    }

    public isRealtimeWsRoutable(): boolean {
        return this.active && this.realtimeWsRoutable === true;
    }

    public getCaCertificate(): string | null { return this.caCertificate; }

    public openAiStyleFetchConfig(): { fetch: typeof globalThis.fetch; fetchOptions: { dispatcher: any } } | null {
        if (!this.active || !this.dispatcher) return null;
        return { fetch: createGatewayFetch(this.dispatcher), fetchOptions: { dispatcher: this.dispatcher } };
    }

    public nodeHttpsAgent(): any | null {
        return this.active ? this.httpsAgent : null;
    }

    public onStatusChange(callback: () => void): () => void {
        this.listeners.push(callback);
        return () => {
            this.listeners = this.listeners.filter((cb) => cb !== callback);
        };
    }

    // ------------------------------------------------------------------

    private getDashboardUrl(): string {
        const fromEnv = (this.env.ONECLI_URL || '').trim().replace(/\/+$/, '');
        return fromEnv || this.configuredDashboardUrl || DEFAULT_ONECLI_DASHBOARD_URL;
    }

    /**
     * container-config proxy URLs use the CONTAINER-perspective host
     * `host.docker.internal` (verified live) — substitute the dashboard's
     * hostname, i.e. the host we actually reach OneCLI on. Other hosts pass
     * through untouched (GATEWAY_BASE_URL is env-overridable).
     */
    private rewriteContainerProxyHost(proxyUrl: string, dashboardUrl: string): string {
        try {
            const url = new URL(proxyUrl);
            if (url.hostname === 'host.docker.internal') {
                url.hostname = new URL(dashboardUrl).hostname;
                return `${url.protocol}//${url.host}`;
            }
        } catch { /* keep as-is */ }
        return proxyUrl;
    }

    private emit(): void {
        for (const callback of this.listeners) {
            try { callback(); } catch (e: any) {
                console.error('[OneCLIGateway] status listener failed:', this.scrub(e?.message || String(e)));
            }
        }
    }

    private clearTimers(): void {
        if (this.healthTimer) { clearInterval(this.healthTimer); this.healthTimer = null; }
        if (this.reprobeTimer) { clearTimeout(this.reprobeTimer); this.reprobeTimer = null; }
    }

    private deactivate(warning: string | null, lastError: string | null): void {
        const wasActive = this.active;
        const scrubbedError = lastError ? this.scrub(lastError) : null; // scrub BEFORE nulling the token
        this.active = false;
        this.agentToken = null;
        this.caCertificate = null;
        this.proxyUrl = null;
        this.routed = {};
        this.realtimeWsRoutable = null;
        this.warning = warning;
        this.lastError = scrubbedError;
        // TEARDOWN RULE (verified against undici 6.25.0, 2026-07-27): use
        // destroy() ONLY. Never `await dispatcher.close()` — it never resolves
        // while a stream is in flight. Never close-then-destroy — Agent[kClose]
        // clears kClients BEFORE awaiting (undici agent.js:109-117), orphaning
        // in-flight streams as zombies that keep flowing. destroy() is clean:
        // ~8ms, consumers' for-await rejects catchably (TypeError: terminated),
        // zero unhandled rejections.
        if (this.dispatcher) { try { void this.dispatcher.destroy(); } catch { /* ignore */ } this.dispatcher = null; }
        if (this.httpsAgent) { try { this.httpsAgent.destroy(); } catch { /* ignore */ } this.httpsAgent = null; }
        if (wasActive) this.emit();
    }

    private scheduleReprobe(): void {
        if (!this.scheduleTimers || this.mode === 'off') return;
        if (this.reprobeTimer) clearTimeout(this.reprobeTimer);
        this.reprobeTimer = setTimeout(() => { void this.redetect(); }, this.reprobeDelayMs);
        if (typeof this.reprobeTimer.unref === 'function') this.reprobeTimer.unref();
        this.reprobeDelayMs = Math.min(this.reprobeDelayMs * 2, REPROBE_MAX_MS);
    }

    /**
     * Proxy liveness (verified 2026-07-27): the PROXY's own `GET /healthz`
     * returns 200 with an EMPTY body — status-code check only, never parse.
     * The dashboard's /v1/health is STATIC-OK (returns ok unconditionally and
     * never reflects proxy death; the gateway process is backgrounded
     * unsupervised in the same container, so "dashboard up, proxy down" is a
     * reachable, self-sustaining state). Dashboard endpoints are used only for
     * token/CA/secrets acquisition.
     */
    private async probeProxyHealthz(): Promise<boolean> {
        if (!this.proxyUrl) return false;
        try {
            const res = await this.fetchImpl(`${this.proxyUrl}/healthz`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
            return res.status === 200;
        } catch {
            return false;
        }
    }

    private startHealthLoop(): void {
        if (!this.scheduleTimers) return;
        if (this.healthTimer) clearInterval(this.healthTimer);
        this.healthTimer = setInterval(async () => {
            const alive = await this.probeProxyHealthz();
            if (!alive) {
                if (!this.loggedUnavailable) {
                    console.warn('[OneCLIGateway] gateway proxy became unavailable — reverting to stored keys');
                    this.loggedUnavailable = true;
                }
                this.clearTimers();
                this.detected = false;
                this.deactivate(
                    this.mode === 'on' ? 'OneCLI mode is ON but the gateway became unreachable — using stored keys.' : null,
                    'gateway proxy /healthz check failed',
                );
                this.emit();
                this.scheduleReprobe();
            }
        }, HEALTH_LOOP_MS);
        if (typeof this.healthTimer.unref === 'function') this.healthTimer.unref();
    }

    private async fetchJson(
        url: string,
        timeoutMs: number,
        headers?: Record<string, string>,
    ): Promise<{ ok: boolean; status: number; json: any } | null> {
        try {
            const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers });
            let json: any = null;
            try { json = await res.json(); } catch { json = null; }
            return { ok: res.ok, status: res.status, json };
        } catch {
            return null;
        }
    }

    private async detect(): Promise<void> {
        this.clearTimers();
        if (this.mode === 'off') {
            this.detected = false;
            this.deactivate(null, null);
            this.emit();
            return;
        }

        const signals = detectGatewayEnvSignals(this.env);
        const dashboardUrl = this.getDashboardUrl();
        // AUTH_MODE=local (this machine: NEXTAUTH_SECRET unset) serves the
        // dashboard API header-less; if the user ever sets NEXTAUTH_SECRET,
        // ALL dashboard routes (including /v1/health) flip to 401 — the
        // explicit 401 handling below turns that into a distinct,
        // user-explainable state instead of a silent "not detected".
        const authHeaders = signals.dashboardApiKey
            ? { Authorization: `Bearer ${signals.dashboardApiKey}` }
            : undefined;
        // NOTE: dashboard /v1/health is a STATIC ok (it never reflects proxy
        // liveness) — here it only answers "is the dashboard API reachable for
        // token/CA/secrets acquisition". Ongoing traffic-liveness is the
        // proxy's own /healthz, probed by the health loop after activation.
        const health = await this.fetchJson(`${dashboardUrl}/v1/health`, HEALTH_TIMEOUT_MS, authHeaders);
        const healthOk = !!health && health.ok;
        // A 401 means the dashboard EXISTS but requires auth — that is a
        // detection (a closed/absent dashboard yields health === null), so it
        // must NOT fall into the silent not-detected path below.
        const healthAuthRequired = !!health && health.status === 401;
        this.detected = healthOk || healthAuthRequired || signals.proxyUrl !== null;

        if (!this.detected) {
            this.deactivate(
                this.mode === 'on'
                    ? 'OneCLI mode is ON but no gateway was detected — provider traffic is using stored keys.'
                    : null,
                null,
            );
            this.emit();
            this.scheduleReprobe();
            return;
        }

        if (healthAuthRequired) {
            // The dashboard 401'd /v1/health itself: every dashboard route is
            // behind auth and our key (if any) was not accepted — token/CA
            // acquisition below cannot succeed, so degrade gracefully now.
            if (!this.loggedAuthFailure) {
                console.warn('[OneCLIGateway] dashboard requires auth and no accepted ONECLI_API_KEY is set — treating gateway as not available');
                this.loggedAuthFailure = true;
            }
            this.deactivate(
                this.mode === 'on' ? 'OneCLI mode is ON but the dashboard requires auth (set ONECLI_API_KEY).' : null,
                'dashboard auth required (401) and no accepted ONECLI_API_KEY',
            );
            this.emit();
            this.scheduleReprobe();
            return;
        }

        let agentToken = signals.agentToken;
        let proxyUrl = signals.proxyUrl;
        let caCertificate: string | null = null;

        if (healthOk) {
            // authHeaders was computed above (before the health probe). The
            // per-route 401 handling below stays as defense in depth in case
            // a future OneCLI protects data routes while /v1/health stays open.
            if (!agentToken) {
                const agents = await this.fetchJson(`${dashboardUrl}/v1/agents`, CONFIG_TIMEOUT_MS, authHeaders);
                if (agents && agents.status === 401) {
                    if (!this.loggedAuthFailure) {
                        console.warn('[OneCLIGateway] dashboard requires auth and no ONECLI_API_KEY is set — treating gateway as not available');
                        this.loggedAuthFailure = true;
                    }
                    this.deactivate(
                        this.mode === 'on' ? 'OneCLI mode is ON but the dashboard requires auth (set ONECLI_API_KEY).' : null,
                        'dashboard auth required (401) and no ONECLI_API_KEY set',
                    );
                    this.emit();
                    this.scheduleReprobe();
                    return;
                }
                const list = agents && Array.isArray(agents.json) ? agents.json : [];
                const chosen = list.find((a: any) => a && a.isDefault) || list[0];
                agentToken = (chosen && chosen.accessToken) || null;
            }

            // NOTE: GET /v1/container-config has benign write side effects in
            // OneCLI (auto-creates a default agent if none exists, marks
            // onboarding connected) — harmless for us, but not a pure read.
            const config = await this.fetchJson(`${dashboardUrl}/v1/container-config`, CONFIG_TIMEOUT_MS, authHeaders);
            if (config && config.status === 401) {
                if (!this.loggedAuthFailure) {
                    console.warn('[OneCLIGateway] dashboard requires auth and no ONECLI_API_KEY is set — treating gateway as not available');
                    this.loggedAuthFailure = true;
                }
                this.deactivate(
                    this.mode === 'on' ? 'OneCLI mode is ON but the dashboard requires auth (set ONECLI_API_KEY).' : null,
                    'dashboard auth required (401) and no ONECLI_API_KEY set',
                );
                this.emit();
                this.scheduleReprobe();
                return;
            }
            // caCertificate is a single directly-usable PEM string (verified).
            caCertificate = (config && config.json && config.json.caCertificate) || null;
            if (!proxyUrl && config && config.json && config.json.env) {
                // Container-config env carries ONLY HTTPS_PROXY/HTTP_PROXY
                // (+ lowercase twins) — there is NO ALL_PROXY key (verified;
                // the ALL_PROXY entries in Task 1's PROXY_SIGNAL_VARS serve
                // user-set process env, not this path). The URLs are written
                // from a CONTAINER's perspective: host `host.docker.internal`
                // (GATEWAY_BASE_URL default, env-overridable), which does not
                // generally resolve from a host process — rewrite it to the
                // dashboard's hostname before use.
                const cfgEnv = config.json.env as Record<string, string | undefined>;
                const parsed = parseGatewayProxyUrl(cfgEnv.HTTPS_PROXY || cfgEnv.https_proxy || cfgEnv.HTTP_PROXY || cfgEnv.http_proxy);
                if (parsed) {
                    proxyUrl = this.rewriteContainerProxyHost(parsed.proxyUrl, dashboardUrl);
                    if (!agentToken) agentToken = parsed.agentToken;
                }
            }
        }

        if (!agentToken || !caCertificate || !proxyUrl) {
            const missing = [
                !agentToken ? 'agent token' : null,
                !caCertificate ? 'CA certificate' : null,
                !proxyUrl ? 'proxy URL' : null,
            ].filter(Boolean).join(', ');
            this.deactivate(
                this.mode === 'on'
                    ? `OneCLI mode is ON but activation is incomplete (missing: ${missing}) — using stored keys.`
                    : null,
                `gateway detected but activation incomplete (missing: ${missing})`,
            );
            this.emit();
            this.scheduleReprobe();
            return;
        }

        // Activate. RE-activation over an already-active service (settings
        // save, reprobe) needs two guards: (1) destroy the OLD transports
        // before replacing them — same teardown rule as deactivate();
        // silently overwriting orphans the previous ProxyAgent/agent pair and
        // leaks sockets; (2) KEEP the previous coverage map until the new one
        // resolves below — resetting it to {} here would make the emit()
        // rebuild every client WITHOUT the gateway during the coverage
        // window, leaving a routed-but-keyless provider with a null client.
        // (On first activation this.routed is already {} — no behavior change.)
        if (this.dispatcher) { try { void this.dispatcher.destroy(); } catch { /* ignore */ } }
        if (this.httpsAgent) { try { this.httpsAgent.destroy(); } catch { /* ignore */ } }
        this.agentToken = agentToken;
        this.caCertificate = caCertificate;
        this.proxyUrl = proxyUrl;
        this.dispatcher = createGatewayDispatcher(proxyUrl, agentToken, caCertificate);
        this.httpsAgent = createGatewayHttpAgent(proxyUrl, agentToken, caCertificate);
        for (const provider of GATEWAY_TRANSPORT_UNSUPPORTED) this.routed[provider] = false;
        this.active = true;
        this.warning = null;
        this.lastError = null;
        this.reprobeDelayMs = REPROBE_BASE_MS;
        this.loggedUnavailable = false;
        console.log(`[OneCLIGateway] active — proxy ${proxyUrl}, dashboard ${dashboardUrl}; resolving coverage`);
        this.emit();

        // Coverage (cached until the next reconnect/redetect): /v1/secrets
        // introspection first, empirical probes as fallback (Task 3).
        const gatewayFetch = createGatewayFetch(this.dispatcher);
        const coverage = await this.coverageResolver({
            dashboardUrl,
            fetchImpl: this.fetchImpl,
            gatewayFetch,
            headers: signals.dashboardApiKey ? { Authorization: `Bearer ${signals.dashboardApiKey}` } : undefined,
        });
        this.routed = { ...coverage };
        for (const provider of GATEWAY_TRANSPORT_UNSUPPORTED) this.routed[provider] = false;
        this.realtimeWsRoutable = coverage.openai === true
            ? await this.wsProbe(this.httpsAgent, caCertificate)
            : false;
        const routedList = this.getStatus().routedProviders.join(', ') || 'none';
        console.log(`[OneCLIGateway] coverage complete — gateway-routed providers: ${routedList}; realtime WS: ${this.realtimeWsRoutable}`);
        this.emit();
        this.startHealthLoop();
    }
}
```

- [ ] **Step 4: Build and run the test to verify it passes**

```bash
npm run build:electron
node --test electron/services/__tests__/OneCLIGatewayService.test.mjs
```
Expected: PASS (12 tests).

Verification note (A15a residual from the validation pass): destroy-mid-stream semantics were verified against RAW undici (consumer for-await rejects catchably); the SDK-level surfacing is assumed equivalent but unproven. During implementation add ONE integration test (may live in this task's test file or Task 6's) that starts an SDK-style stream against a local mock server via a dispatcher, calls `dispatcher.destroy()` mid-stream, and asserts the consumer's for-await rejects catchably with no unhandled rejection. Also note: the close-orphan behavior is undici-6.25-specific — the dep stays pinned in the ^6.21 range; re-verify the teardown rule on any undici major upgrade.

- [ ] **Step 5: Commit**

```bash
git add electron/services/OneCLIGatewayService.ts electron/services/__tests__/OneCLIGatewayService.test.mjs
git commit -m "feat(onecli): gateway service lifecycle — detection, activation, coverage, health loop with backoff"
```

---

### Task 5: Live gateway verification script (opt-in, load-bearing)

This task proves the production transport mechanisms against the REAL gateway on this machine, under BOTH the system Node and Electron's bundled Node (20.18.3) — the plan's undici-version-compatibility and CA-handling assumptions are validated here, before any LLMHelper wiring lands.

**Files:**
- Create: `electron/services/__tests__/OneCLIGatewayLive.manual.mjs` (name deliberately NOT matching `*.test.mjs` — never runs in the default suite)

**Interfaces:**
- Consumes: `OneCLIGatewayService`, `probeRealtimeWsThroughGateway`, transport factories (all from dist-electron builds of Tasks 1–4).
- Produces: a console report; exit code 0 only if the gateway activates AND the OpenAI HTTP path works via all three transport families (undici fetch+dispatcher, axios+HttpsProxyAgent, openai-SDK-style fetch+dispatcher), the missing-CA negative control fails with `SELF_SIGNED_CERT_IN_CHAIN`, and the groq-sdk leg gets an HTTP response through completed MITM TLS (transport PASS — on THIS machine injection is expected SKIPPED: gateway 401 `credential_not_found`, no groq secret configured). WS result (gated on `session.created`) is reported but non-fatal (verify-or-defer).

- [ ] **Step 1: Write the script**

Create `electron/services/__tests__/OneCLIGatewayLive.manual.mjs`:

```js
// OPT-IN live verification against the real OneCLI gateway on this machine.
// Run manually (never part of the default suite):
//   npm run build:electron
//   env -u OPENAI_API_KEY -u ANTHROPIC_API_KEY -u CLAUDE_API_KEY node electron/services/__tests__/OneCLIGatewayLive.manual.mjs
//   env -u OPENAI_API_KEY ELECTRON_RUN_AS_NODE=1 ./node_modules/electron/dist/electron electron/services/__tests__/OneCLIGatewayLive.manual.mjs
// Env provider keys are unset on purpose: a stale OPENAI_API_KEY would give
// false signals. All success below is placeholder-key-through-gateway.
import { OneCLIGatewayService } from '../../../dist-electron/electron/services/OneCLIGatewayService.js';
import {
  ONECLI_PLACEHOLDER_KEY,
  createGatewayFetch,
  createGatewayDispatcher,
  createGatewayHttpAgent,
} from '../../../dist-electron/electron/services/onecliTransport.js';
import { probeRealtimeWsThroughGateway } from '../../../dist-electron/electron/services/onecliCoverage.js';

delete process.env.OPENAI_API_KEY; // belt and braces vs the env -u invocation

const results = [];
const record = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const svc = new OneCLIGatewayService({ scheduleTimers: false });
svc.configure({ mode: 'auto' });
await svc.redetect();
const status = svc.getStatus();
record('gateway activation', status.active, `proxy=${status.proxyUrl} routed=[${status.routedProviders}] ws=${status.realtimeWsRoutable}`);
if (!status.active) {
  console.error('Gateway not active — is OneCLI running? (GET http://127.0.0.1:10254/v1/health)');
  process.exit(1);
}

const ca = svc.getCaCertificate();
const proxyUrl = status.proxyUrl;
// Rebuild transports from the raw pieces so each transport is tested explicitly.
// (Token comes back out of the service via its agent; we re-derive it the same
// way the service did so the script has no privileged accessor.)
const agent = svc.nodeHttpsAgent();
const dispatcher = createGatewayDispatcher(proxyUrl, decodeURIComponent(agent.proxy.password), ca);
const gwFetch = createGatewayFetch(dispatcher);
const chatBody = JSON.stringify({
  model: 'gpt-5.6-sol',
  messages: [{ role: 'user', content: 'Reply with the single word: pong' }],
  reasoning_effort: 'low',
});

// Transport 1: undici fetch + dispatcher (the OpenAI/Anthropic/DeepSeek SDK path)
try {
  const res = await gwFetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ONECLI_PLACEHOLDER_KEY}` },
    body: chatBody,
    signal: AbortSignal.timeout(60_000),
  });
  const json = await res.json();
  record('undici dispatcher chat completion', res.status === 200 && !!json.choices?.[0]?.message, `HTTP ${res.status}`);
} catch (e) {
  record('undici dispatcher chat completion', false, e.message);
}

// Transport 2: openai SDK client with fetch + fetchOptions (exactly what LLMHelper will do)
try {
  const { default: OpenAI } = await import('openai');
  const client = new OpenAI({
    apiKey: ONECLI_PLACEHOLDER_KEY,
    fetch: gwFetch,
    fetchOptions: { dispatcher },
  });
  const completion = await client.chat.completions.create({
    model: 'gpt-5.6-sol',
    messages: [{ role: 'user', content: 'Reply with the single word: pong' }],
    reasoning_effort: 'low',
  });
  record('openai SDK via gateway', !!completion.choices?.[0]?.message?.content);
  // Streaming through the SDK (SSE pass-through)
  const stream = await client.chat.completions.create({
    model: 'gpt-5.6-sol',
    messages: [{ role: 'user', content: 'Count to three.' }],
    reasoning_effort: 'low',
    stream: true,
  });
  let chunks = 0;
  for await (const _chunk of stream) chunks += 1;
  record('openai SDK streaming via gateway', chunks > 0, `${chunks} chunks`);
} catch (e) {
  record('openai SDK via gateway', false, e.message);
}

// Transport 3: axios + HttpsProxyAgent (the key-probe / REST-STT path). The
// agent comes from the Task 2 factory, i.e. with the corrected CA plumbing
// (post-construction agent.options.ca) — the ctor-ca variant fails here.
try {
  const { default: axios } = await import('axios');
  const res = await axios.post('https://api.openai.com/v1/chat/completions', JSON.parse(chatBody), {
    headers: { Authorization: `Bearer ${ONECLI_PLACEHOLDER_KEY}` },
    httpsAgent: agent,
    proxy: false,
    timeout: 60_000,
  });
  record('axios + HttpsProxyAgent via gateway', res.status === 200);
} catch (e) {
  record('axios + HttpsProxyAgent via gateway', false, e.response ? `HTTP ${e.response.status}` : e.message);
}

// Negative control: WITHOUT the CA, the gateway's MITM chain must be rejected
// with code SELF_SIGNED_CERT_IN_CHAIN (the observed error class — NOT
// UNABLE_TO_VERIFY_LEAF_SIGNATURE). Proves the CA option is load-bearing.
try {
  const { HttpsProxyAgent } = await import('https-proxy-agent');
  const proxyWithCreds = new URL(proxyUrl);
  proxyWithCreds.username = 'x';
  proxyWithCreds.password = decodeURIComponent(agent.proxy.password);
  const bareAgent = new HttpsProxyAgent(proxyWithCreds.toString()); // deliberately no CA
  const { default: axios } = await import('axios');
  await axios.get('https://api.openai.com/v1/models', {
    headers: { Authorization: `Bearer ${ONECLI_PLACEHOLDER_KEY}` },
    httpsAgent: bareAgent, proxy: false, timeout: 30_000,
  });
  record('negative control: missing CA must fail', false, 'request unexpectedly succeeded without the gateway CA');
} catch (e) {
  const code = e?.code || e?.cause?.code || '';
  record('negative control: missing CA must fail', code === 'SELF_SIGNED_CERT_IN_CHAIN', `error code ${code || e.message}`);
}

// Transport 4: groq-sdk (bundled node-fetch@2 + httpAgent). On THIS machine no
// groq secret is configured, so the expected outcome is gateway 401 with JSON
// body error=credential_not_found. ANY HTTP response here means CONNECT +
// proxy auth + MITM TLS all completed — that is the transport PASS. Injection
// is reported as SKIPPED/not-configured, never as a failure.
try {
  const { default: Groq } = await import('groq-sdk');
  const groqClient = new Groq({ apiKey: ONECLI_PLACEHOLDER_KEY, httpAgent: agent });
  await groqClient.models.list();
  record('groq-sdk transport via gateway', true, 'HTTP 200 — groq secret configured AND valid');
} catch (e) {
  const status = e?.status;
  if (typeof status === 'number') {
    record('groq-sdk transport via gateway', true, `HTTP ${status} through completed MITM TLS — transport OK; injection SKIPPED (no groq secret configured on this machine)`);
  } else {
    record('groq-sdk transport via gateway', false, e.message);
  }
}

// Transport 5 (verify-or-defer, non-fatal): realtime WS through the gateway.
// Gate = FIRST server event `session.created` (model gpt-realtime, no
// OpenAI-Beta header); a bare `open` is a false positive — see Task 3.
const wsOk = await probeRealtimeWsThroughGateway(agent, ca);
record('realtime WS session.created via gateway (non-fatal)', wsOk, wsOk ? 'streaming STT can route' : 'streaming STT keeps stored keys on this machine');

await dispatcher.destroy(); // destroy(), never close() — Task 4 teardown rule
svc.stop();
const fatal = results.filter((r) => !r.ok && !r.name.includes('non-fatal'));
console.log(`\n${fatal.length === 0 ? 'ALL REQUIRED TRANSPORTS VERIFIED' : `${fatal.length} REQUIRED FAILURES`}`);
process.exit(fatal.length === 0 ? 0 : 1);
```

- [ ] **Step 2: Run it live under the system Node**

```bash
npm run build:electron
env -u OPENAI_API_KEY -u ANTHROPIC_API_KEY -u CLAUDE_API_KEY node electron/services/__tests__/OneCLIGatewayLive.manual.mjs
```
Expected: exit 0; `gateway activation` PASS with `routed=[openai, deepseek]` (per this machine's /v1/secrets: openai + deepseek secrets exist; anthropic/groq absent; gemini has a secret but is transport-excluded); all three OpenAI HTTP transports PASS (the OpenAI secret has quota — live-verified 2026-07-27, incl. a metered completion); negative control PASS with `SELF_SIGNED_CERT_IN_CHAIN`; groq-sdk leg PASS as transport-OK/injection-SKIPPED (gateway 401 `credential_not_found` — designed stored-key fallback until a groq secret is added). Record the WS line's outcome (live-verified: `session.created` received through the gateway with the corrected CA plumbing).

- [ ] **Step 3: Run it under Electron's bundled Node (20.18.3)**

```bash
env -u OPENAI_API_KEY -u ANTHROPIC_API_KEY -u CLAUDE_API_KEY ELECTRON_RUN_AS_NODE=1 ./node_modules/electron/dist/electron electron/services/__tests__/OneCLIGatewayLive.manual.mjs
```
Expected: exit 0 — this is the load-bearing proof that npm-undici's ProxyAgent + fetch and https-proxy-agent's CA handling work in the exact Node the packaged main process runs.

If either run fails on a REQUIRED transport: STOP and fix the transport factory (Task 2) before proceeding — Tasks 6–11 all assume these mechanisms. Do not paper over with env-var proxying.

- [ ] **Step 4: Commit (include the observed WS result in the commit body)**

```bash
git add electron/services/__tests__/OneCLIGatewayLive.manual.mjs
git commit -m "test(onecli): opt-in live gateway verification script (three transports + WS probe)"
```
In the body, note: which transports passed under node and Electron-node, the groq leg's transport-OK/injection-SKIPPED detail, and whether the realtime WS probe reached `session.created` (this decides what the QA checklist says about streaming STT).

---

### Task 6: LLMHelper client-construction rewiring (gateway-first per provider)

**Files:**
- Modify: `electron/LLMHelper.ts` (constructor `:353-432`, setters `:434-493`, plus new methods near `setCodexCliConfig` `:698`)
- Test: `electron/services/__tests__/OneCLILLMHelperWiring.test.mjs`

**Interfaces:**
- Consumes: `OneCLIGatewayService` (Task 4), `ONECLI_PLACEHOLDER_KEY` (Task 2).
- Produces (used by Task 7's wiring):
  - `LLMHelper.setOneCLIGateway(gateway: OneCLIGatewayService | null): void`
  - `LLMHelper.applyGatewayRouting(): void`
  - private `rebuildOpenaiClient() / rebuildClaudeClient() / rebuildGroqClient() / rebuildDeepseekClient()`

Because streaming, vision, structured generation, and the meeting-summary ladder all call methods on `this.openaiClient` / `this.claudeClient` / `this.groqClient` / `this.deepseekClient`, rebuilding those four client fields covers every in-scope chat/vision/structured/summary path in one move. Gemini (`this.client`), LiteLLM, Ollama, custom/cURL, Codex CLI are deliberately untouched.

- [ ] **Step 1: Write the failing guard test**

Create `electron/services/__tests__/OneCLILLMHelperWiring.test.mjs`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');
const source = fs.readFileSync(path.join(root, 'electron/LLMHelper.ts'), 'utf8');

function methodBody(name) {
  const start = source.indexOf(`${name}(`);
  assert.ok(start >= 0, `${name} should exist in LLMHelper`);
  // Slice a generous window; guard regexes below anchor within it.
  return source.slice(start, start + 2000);
}

test('all four cloud providers have gateway-aware rebuild methods', () => {
  for (const name of ['rebuildOpenaiClient', 'rebuildClaudeClient', 'rebuildGroqClient', 'rebuildDeepseekClient']) {
    assert.ok(source.includes(`private ${name}(`), `${name} missing`);
  }
});

test('gateway routing takes precedence over stored keys, and the placeholder is only used behind isProviderRouted', () => {
  const openai = methodBody('private rebuildOpenaiClient');
  assert.match(openai, /isProviderRouted\('openai'\)/);
  assert.match(openai, /ONECLI_PLACEHOLDER_KEY/);
  // The gateway branch must come BEFORE the stored-key branch.
  assert.ok(
    openai.indexOf('ONECLI_PLACEHOLDER_KEY') < openai.indexOf('this.openaiApiKey'),
    'gateway branch must precede stored-key branch (gateway-first precedence)',
  );
  const claude = methodBody('private rebuildClaudeClient');
  assert.match(claude, /isProviderRouted\('claude'\)/);
  const deepseek = methodBody('private rebuildDeepseekClient');
  assert.match(deepseek, /isProviderRouted\('deepseek'\)/);
  assert.match(deepseek, /DEEPSEEK_BASE_URL/); // baseURL preserved in BOTH branches
  const groq = methodBody('private rebuildGroqClient');
  assert.match(groq, /isProviderRouted\('groq'\)/);
  assert.match(groq, /httpAgent/); // groq-sdk uses httpAgent, not fetchOptions
});

test('OpenAI-style gateway clients pass BOTH the gateway fetch and the dispatcher', () => {
  const openai = methodBody('private rebuildOpenaiClient');
  assert.match(openai, /fetch:/);
  assert.match(openai, /fetchOptions:/);
});

test('every key setter routes through its rebuild method (no direct construction left in setters)', () => {
  assert.match(methodBody('public setOpenaiApiKey'), /rebuildOpenaiClient\(\)/);
  assert.match(methodBody('public setClaudeApiKey'), /rebuildClaudeClient\(\)/);
  assert.match(methodBody('public setGroqApiKey'), /rebuildGroqClient\(\)/);
  assert.match(methodBody('public setDeepseekApiKey'), /rebuildDeepseekClient\(\)/);
});

test('constructor uses the rebuild methods for the four cloud clients', () => {
  const ctorStart = source.indexOf('constructor(apiKey?: string');
  const ctorEnd = source.indexOf('public setApiKey', ctorStart);
  const ctor = source.slice(ctorStart, ctorEnd);
  for (const name of ['rebuildOpenaiClient', 'rebuildClaudeClient', 'rebuildGroqClient', 'rebuildDeepseekClient']) {
    assert.match(ctor, new RegExp(`this\\.${name}\\(\\)`));
  }
  // No stray direct constructions remain in the constructor for these four.
  assert.doesNotMatch(ctor, /new OpenAI\(\{ apiKey: openaiApiKey \}\)/);
  assert.doesNotMatch(ctor, /new Anthropic\(/);
  assert.doesNotMatch(ctor, /new Groq\(/);
});

test('setOneCLIGateway + applyGatewayRouting exist and applyGatewayRouting rebuilds all four', () => {
  const apply = methodBody('public applyGatewayRouting');
  for (const name of ['rebuildOpenaiClient', 'rebuildClaudeClient', 'rebuildGroqClient', 'rebuildDeepseekClient']) {
    assert.match(apply, new RegExp(`${name}\\(\\)`));
  }
  assert.ok(source.includes('public setOneCLIGateway('));
});

test('gemini and litellm are NOT gateway-routed (out of scope / transport-unsupported)', () => {
  assert.doesNotMatch(source, /GoogleGenAI\([^)]*ONECLI/);
  assert.doesNotMatch(source, /litellmClient[^\n]*ONECLI_PLACEHOLDER_KEY/);
  // switchToCustom keeps its existing null-out behavior
  assert.ok(source.includes('switchToCustom'));
});
```

- [ ] **Step 2: Run the test to verify it fails**

```bash
node --test electron/services/__tests__/OneCLILLMHelperWiring.test.mjs
```
Expected: FAIL — `rebuildOpenaiClient missing`.

- [ ] **Step 3: Implement in `electron/LLMHelper.ts`**

3a. Add imports after the existing SDK imports (`LLMHelper.ts:1-4`):

```ts
import { ONECLI_PLACEHOLDER_KEY } from "./services/onecliTransport"
import type { OneCLIGatewayService } from "./services/OneCLIGatewayService"
```

3b. Add a field near the other private fields (e.g. next to `codexCliConfig` at `:264`):

```ts
  // OneCLI credential gateway (memory-held reference; may be null in tests).
  private oneCliGateway: OneCLIGatewayService | null = null;
```

3c. Replace the four constructor blocks (`:386-412`) — keep the field assignments, delegate construction:

```ts
    // Cloud client construction is centralized in the rebuild* methods so the
    // OneCLI gateway can re-route them at activation time. At construction the
    // gateway reference is still null, so these behave exactly like the old
    // direct `new` calls (stored key or uninitialized).
    if (groqApiKey) this.groqApiKey = groqApiKey
    if (openaiApiKey) this.openaiApiKey = openaiApiKey
    if (claudeApiKey) this.claudeApiKey = claudeApiKey
    if (deepseekApiKey) this.deepseekApiKey = deepseekApiKey
    this.rebuildGroqClient()
    this.rebuildOpenaiClient()
    this.rebuildClaudeClient()
    this.rebuildDeepseekClient()
```

(DeepSeek's existing setter trims the key; preserve any existing trim/normalization when moving assignments.)

3d. Add the rebuild methods + public API near `setCodexCliConfig` (`:698`):

```ts
  // ==================== OneCLI credential gateway ====================

  public setOneCLIGateway(gateway: OneCLIGatewayService | null): void {
    this.oneCliGateway = gateway
    this.applyGatewayRouting()
  }

  /**
   * Re-derives all four cloud clients from current gateway routing + stored
   * keys. Called on gateway activation/deactivation. Gateway-routed clients
   * use the placeholder key and an explicit per-client proxy transport; when
   * the gateway is inactive this reduces to plain stored-key construction, so
   * a mid-session gateway death reverts to stored keys on the next status
   * callback (single log line below).
   */
  public applyGatewayRouting(): void {
    this.rebuildOpenaiClient()
    this.rebuildClaudeClient()
    this.rebuildGroqClient()
    this.rebuildDeepseekClient()
    const routed = this.oneCliGateway?.isActive()
      ? this.oneCliGateway.getStatus().routedProviders.join(', ') || 'none'
      : 'none'
    console.log(`[LLMHelper] OneCLI gateway routing applied (gateway-routed: ${routed})`)
  }

  private rebuildOpenaiClient(): void {
    const gw = this.oneCliGateway?.isProviderRouted('openai') ? this.oneCliGateway.openAiStyleFetchConfig() : null
    if (gw) {
      this.openaiClient = new OpenAI({ apiKey: ONECLI_PLACEHOLDER_KEY, fetch: gw.fetch, fetchOptions: gw.fetchOptions })
    } else if (this.openaiApiKey) {
      this.openaiClient = new OpenAI({ apiKey: this.openaiApiKey })
    } else {
      this.openaiClient = null
    }
  }

  private rebuildClaudeClient(): void {
    const gw = this.oneCliGateway?.isProviderRouted('claude') ? this.oneCliGateway.openAiStyleFetchConfig() : null
    if (gw) {
      this.claudeClient = new Anthropic({ apiKey: ONECLI_PLACEHOLDER_KEY, fetch: gw.fetch, fetchOptions: gw.fetchOptions })
    } else if (this.claudeApiKey) {
      this.claudeClient = new Anthropic({ apiKey: this.claudeApiKey })
    } else {
      this.claudeClient = null
    }
  }

  private rebuildGroqClient(): void {
    // groq-sdk bundles node-fetch@2: transport hook is httpAgent, not fetchOptions.
    const agent = this.oneCliGateway?.isProviderRouted('groq') ? this.oneCliGateway.nodeHttpsAgent() : null
    if (agent) {
      this.groqClient = new Groq({ apiKey: ONECLI_PLACEHOLDER_KEY, httpAgent: agent })
    } else if (this.groqApiKey) {
      this.groqClient = new Groq({ apiKey: this.groqApiKey })
    } else {
      this.groqClient = null
    }
  }

  private rebuildDeepseekClient(): void {
    const gw = this.oneCliGateway?.isProviderRouted('deepseek') ? this.oneCliGateway.openAiStyleFetchConfig() : null
    if (gw) {
      this.deepseekClient = new OpenAI({ apiKey: ONECLI_PLACEHOLDER_KEY, baseURL: DEEPSEEK_BASE_URL, fetch: gw.fetch, fetchOptions: gw.fetchOptions })
    } else if (this.deepseekApiKey) {
      this.deepseekClient = new OpenAI({ apiKey: this.deepseekApiKey, baseURL: DEEPSEEK_BASE_URL })
    } else {
      this.deepseekClient = null
    }
  }
```

Match the existing field types: if `openaiClient` etc. are declared as `X | null` this drops in directly; if they are optional (`?`), assign `undefined` instead of `null` in the else-branches. Keep (move) the existing `console.log('[LLMHelper] ... client initialized ...')` lines into the stored-key branches if desired — not load-bearing.

3e. Rewire the four setters (`:460-493`) to assign the field then call the rebuild method, preserving BOTH the existing normalization AND the existing circuit-breaker/health-reset side effects verbatim (they clear the auth cooldown so a freshly entered key is retried immediately — dropping them is a silent, user-visible regression that no test catches). Example for `setOpenaiApiKey` (`:468-473`):

```ts
  public setOpenaiApiKey(apiKey: string) {
    this.openaiApiKey = apiKey
    this.visionHealth.delete('openai') // fresh key → retry immediately, skip auth cooldown
    this.rebuildOpenaiClient()
    console.log(`[LLMHelper] OpenAI API key updated`)
  }
```

Do the same for the others, carrying over each setter's existing resets:
- `setGroqApiKey` (`:460-466`) keeps `this._groqLocalDisabled = false`, `this.visionHealth.delete('groq')`, and `this.textHealth.delete('groq')` before calling `rebuildGroqClient()`.
- `setClaudeApiKey` (`:475-480`) keeps `this.visionHealth.delete('claude')` before calling `rebuildClaudeClient()`.
- `setDeepseekApiKey` (`:482-493`) has no health resets today — keep its `.trim()` + empty→clear handling on the FIELD (both `deepseekApiKey` set/cleared as now), then call `rebuildDeepseekClient()` on ALL paths (the empty→clear path must also rebuild so the client drops to gateway-or-null instead of keeping a stale keyed client).

- [ ] **Step 4: Verify**

```bash
npm run typecheck:electron
npm run build:electron
node --test electron/services/__tests__/OneCLILLMHelperWiring.test.mjs
```
Expected: typecheck clean; guard test PASS (7 tests). If `fetchOptions`'s TS type complains about the dispatcher, type the service accessor's return `fetchOptions` as `any`-carrying (it already is `{ dispatcher: any }`).

- [ ] **Step 5: Run the SUITE REGRESSION PROTOCOL** (Global Constraints). Expected: no NEW failures.

- [ ] **Step 6: Commit**

```bash
git add electron/LLMHelper.ts electron/services/__tests__/OneCLILLMHelperWiring.test.mjs
git commit -m "feat(onecli): gateway-first client construction for openai/claude/groq/deepseek in LLMHelper"
```

---

### Task 7: Settings, boot wiring, IPC channels, preload/renderer types

**Files:**
- Modify: `electron/services/SettingsManager.ts` (AppSettings, `:5-107`)
- Modify: `electron/main.ts` (AppState ctor restore block after `:977-987`)
- Modify: `electron/ipcHandlers.ts` (inside `initializeIpcHandlers`, near the codex handlers `:3946`)
- Modify: `electron/preload.ts` (interface + `exposeInMainWorld`)
- Modify: `src/types/electron.d.ts`
- Test: `electron/services/__tests__/OneCLIIpcAndBoot.test.mjs`

**Interfaces:**
- Consumes: `OneCLIGatewayService` (Task 4), `LLMHelper.setOneCLIGateway/applyGatewayRouting` (Task 6), `normalizeOneCLIMode` (Task 1).
- Produces:
  - Settings keys `onecliMode` (`'auto'|'on'|'off'`, default `'auto'`) and `onecliDashboardUrl` (default `http://127.0.0.1:10254`)
  - IPC channels `get-onecli-gateway-config`, `set-onecli-gateway-config`, `get-onecli-gateway-status`; broadcast event `onecli-gateway-status-changed` (payload: `OneCLIGatewayStatus`)
  - `window.electronAPI.getOneCLIGatewayConfig/setOneCLIGatewayConfig/getOneCLIGatewayStatus/onOneCLIGatewayStatusChanged` (used by Task 12)

- [ ] **Step 1: Write the failing guard test**

Create `electron/services/__tests__/OneCLIIpcAndBoot.test.mjs`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findSafeHandle } from './ipcTestUtils.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('AppSettings declares the two non-secret OneCLI settings (and no token field)', () => {
  const source = read('electron/services/SettingsManager.ts');
  assert.match(source, /onecliMode\?: 'auto' \| 'on' \| 'off';/);
  assert.match(source, /onecliDashboardUrl\?: string;/);
  // Tokens are secrets; they must never gain a settings field.
  assert.doesNotMatch(source, /onecli.*[Tt]oken/);
});

test('AppState boot restores OneCLI config, wires LLMHelper, and starts fire-and-forget', () => {
  const source = read('electron/main.ts');
  assert.match(source, /llmHelper\.setOneCLIGateway\(/);
  assert.match(source, /OneCLIGatewayService\.getInstance\(\)/);
  assert.match(source, /onStatusChange\(/);
  assert.match(source, /normalizeOneCLIMode\(settingsManager\.get\('onecliMode'\)\)/);
  // start() is fire-and-forget: no await on it in main.ts
  assert.doesNotMatch(source, /await\s+\w*[Oo]neCli\w*\.start\(\)/);
});

test('status changes are broadcast to all windows', () => {
  const source = read('electron/main.ts');
  assert.match(source, /onecli-gateway-status-changed/);
});

test('the three IPC handlers exist and set-config persists + reconfigures the live service', () => {
  const source = read('electron/ipcHandlers.ts');
  for (const channel of ['get-onecli-gateway-config', 'set-onecli-gateway-config', 'get-onecli-gateway-status']) {
    assert.ok(findSafeHandle(source, channel) >= 0, `${channel} handler missing`);
  }
  const start = findSafeHandle(source, 'set-onecli-gateway-config');
  const handler = source.slice(start, start + 1600);
  assert.match(handler, /sm\.set\('onecliMode'/);
  assert.match(handler, /sm\.set\('onecliDashboardUrl'/);
  assert.match(handler, /\.configure\(/);
});

test('preload exposes the four renderer APIs and the renderer type copy matches', () => {
  const preload = read('electron/preload.ts');
  const rendererTypes = read('src/types/electron.d.ts');
  for (const name of ['getOneCLIGatewayConfig', 'setOneCLIGatewayConfig', 'getOneCLIGatewayStatus', 'onOneCLIGatewayStatusChanged']) {
    assert.ok(preload.includes(name), `preload missing ${name}`);
    assert.ok(rendererTypes.includes(name), `src/types/electron.d.ts missing ${name}`);
  }
  assert.match(preload, /ipcRenderer\.invoke\('get-onecli-gateway-status'\)/);
});
```

- [ ] **Step 2: Run the test to verify it fails**

```bash
node --test electron/services/__tests__/OneCLIIpcAndBoot.test.mjs
```
Expected: FAIL on every assertion group.

- [ ] **Step 3: Implement**

3a. `electron/services/SettingsManager.ts` — append inside `AppSettings` (after the hindsight group, `:22-30`):

```ts
    // OneCLI credential gateway (local MITM proxy that injects real provider
    // keys). 'auto' = route via gateway when detected + provider covered;
    // 'on' = same, but detection failure surfaces a visible warning;
    // 'off' = never use the gateway. Dashboard URL is overridable for
    // non-default installs (env ONECLI_URL wins over this setting).
    // The agent token is NEVER stored — memory only, re-fetched each run.
    onecliMode?: 'auto' | 'on' | 'off';
    onecliDashboardUrl?: string;
```

3b. `electron/main.ts` — imports near the other service imports:

```ts
import { OneCLIGatewayService } from "./services/OneCLIGatewayService"
import { normalizeOneCLIMode } from "./services/onecliDetection"
```

Then in the AppState constructor, immediately after the `llmHelper.setCodexCliConfig({...})` block (`:977-987`):

```ts
      // OneCLI credential gateway: restore config, wire routing callback,
      // kick off non-blocking detection. Routing is (re)applied whenever the
      // gateway activates, resolves coverage, or dies mid-session.
      const oneCliGateway = OneCLIGatewayService.getInstance();
      llmHelper.setOneCLIGateway(oneCliGateway);
      oneCliGateway.onStatusChange(() => {
        llmHelper.applyGatewayRouting();
        BrowserWindow.getAllWindows().forEach((win) => {
          win.webContents.send('onecli-gateway-status-changed', oneCliGateway.getStatus());
        });
      });
      oneCliGateway.configure({
        mode: normalizeOneCLIMode(settingsManager.get('onecliMode')),
        dashboardUrl: settingsManager.get('onecliDashboardUrl'),
      });
      oneCliGateway.start(); // fire-and-forget; never blocks startup. If the
      // configure() above already fired a detection pass (stored config
      // differs from defaults), start() just JOINS it — redetect() never
      // queues a duplicate on plain joins, so exactly one pass runs at boot.
```

(`BrowserWindow` is already imported in main.ts; verify, otherwise add it to the existing electron import.)

3c. `electron/ipcHandlers.ts` — add next to the codex-cli handlers (`:3946`):

```ts
  // ==================== OneCLI credential gateway ====================
  safeHandle('get-onecli-gateway-config', () => {
    const { SettingsManager } = require('./services/SettingsManager');
    const { normalizeOneCLIMode } = require('./services/onecliDetection');
    const sm = SettingsManager.getInstance();
    return {
      mode: normalizeOneCLIMode(sm.get('onecliMode')),
      dashboardUrl: sm.get('onecliDashboardUrl') || 'http://127.0.0.1:10254',
    };
  });

  safeHandle('set-onecli-gateway-config', (_, config: any) => {
    try {
      const { SettingsManager } = require('./services/SettingsManager');
      const { normalizeOneCLIMode } = require('./services/onecliDetection');
      const { OneCLIGatewayService } = require('./services/OneCLIGatewayService');
      const mode = normalizeOneCLIMode(config?.mode);
      const dashboardUrl = String(config?.dashboardUrl || '').trim() || 'http://127.0.0.1:10254';
      const sm = SettingsManager.getInstance();
      sm.set('onecliMode', mode);
      sm.set('onecliDashboardUrl', dashboardUrl);
      OneCLIGatewayService.getInstance().configure({ mode, dashboardUrl });
      return { success: true, config: { mode, dashboardUrl } };
    } catch (error: any) {
      return { success: false, error: error.message };
    }
  });

  safeHandle('get-onecli-gateway-status', () => {
    const { OneCLIGatewayService } = require('./services/OneCLIGatewayService');
    return OneCLIGatewayService.getInstance().getStatus();
  });
```

3d. `electron/preload.ts` — add to the `ElectronAPI` interface (near the codex entries `:363-400`):

```ts
  getOneCLIGatewayConfig: () => Promise<{ mode: 'auto' | 'on' | 'off'; dashboardUrl: string }>;
  setOneCLIGatewayConfig: (config: { mode: 'auto' | 'on' | 'off'; dashboardUrl: string }) => Promise<{
    success: boolean;
    error?: string;
    config?: { mode: 'auto' | 'on' | 'off'; dashboardUrl: string };
  }>;
  getOneCLIGatewayStatus: () => Promise<{
    mode: 'auto' | 'on' | 'off';
    detected: boolean;
    active: boolean;
    dashboardUrl: string;
    proxyUrl: string | null;
    routedProviders: string[];
    realtimeWsRoutable: boolean | null;
    warning: string | null;
    lastError: string | null;
  }>;
  onOneCLIGatewayStatusChanged: (callback: (status: unknown) => void) => () => void;
```

…and to the `exposeInMainWorld` object (near `:1711-1725`):

```ts
  getOneCLIGatewayConfig: () => ipcRenderer.invoke('get-onecli-gateway-config'),
  setOneCLIGatewayConfig: (config: { mode: 'auto' | 'on' | 'off'; dashboardUrl: string }) =>
    ipcRenderer.invoke('set-onecli-gateway-config', config),
  getOneCLIGatewayStatus: () => ipcRenderer.invoke('get-onecli-gateway-status'),
  onOneCLIGatewayStatusChanged: (callback: (status: unknown) => void) => {
    const subscription = (_event: unknown, status: unknown) => callback(status);
    ipcRenderer.on('onecli-gateway-status-changed', subscription);
    return () => ipcRenderer.removeListener('onecli-gateway-status-changed', subscription);
  },
```

3e. `src/types/electron.d.ts` — add the SAME four signatures (copy the interface block from 3d verbatim) into the renderer `ElectronAPI` interface. The two interfaces are hand-maintained duplicates; keep them identical here.

- [ ] **Step 4: Verify**

```bash
npm run typecheck:electron
npm run build:electron
node --test electron/services/__tests__/OneCLIIpcAndBoot.test.mjs
```
Expected: clean typecheck; PASS (5 tests).

- [ ] **Step 5: Run the SUITE REGRESSION PROTOCOL.** Expected: no NEW failures.

- [ ] **Step 6: Commit**

```bash
git add electron/services/SettingsManager.ts electron/main.ts electron/ipcHandlers.ts electron/preload.ts src/types/electron.d.ts electron/services/__tests__/OneCLIIpcAndBoot.test.mjs
git commit -m "feat(onecli): settings (mode/dashboard URL), boot wiring, IPC config+status channels"
```

---

### Task 8: Key-test probes route through the gateway

**Files:**
- Modify: `electron/ipcHandlers.ts` — `test-llm-connection` handler (`:3782-3930`)
- Test: `electron/services/__tests__/OneCLIKeyProbes.test.mjs`

**Interfaces:**
- Consumes: `OneCLIGatewayService.isProviderRouted/nodeHttpsAgent`, `ONECLI_PLACEHOLDER_KEY`.
- Produces: behavior — `test-llm-connection(provider)` with NO explicit key argument tests the path the app will actually use (gateway placeholder when routed, else stored key); an EXPLICIT key argument always tests that key directly (the user is validating their key).

Deliberate non-goal (documented in the QA checklist's known-limits): `modelFetcher.ts` model-discovery axios calls stay stored-key — with no stored key, model dropdowns fall back to curated registry defaults exactly as today. Model discovery is not an LLM call path.

- [ ] **Step 1: Write the failing guard test**

Create `electron/services/__tests__/OneCLIKeyProbes.test.mjs`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findSafeHandle } from './ipcTestUtils.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');
const source = fs.readFileSync(path.join(root, 'electron/ipcHandlers.ts'), 'utf8');
const start = findSafeHandle(source, 'test-llm-connection');
const handler = source.slice(start, start + 6000);

test('probe uses the gateway (placeholder + agent) only when no explicit key was passed and the provider is routed', () => {
  assert.match(handler, /explicitKey/);
  assert.match(handler, /isProviderRouted\(provider\)/);
  assert.match(handler, /ONECLI_PLACEHOLDER_KEY/);
  assert.match(handler, /httpsAgent/);
  // axios must not fall back to env-proxy behavior on gateway requests
  assert.match(handler, /proxy:\s*false/);
});

test('gateway probes work with NO stored key (missing-key early return only applies off-gateway)', () => {
  // The "no key" rejection must be conditioned on not-via-gateway.
  const noKeyIdx = handler.search(/[Nn]o API key/);
  assert.ok(noKeyIdx >= 0, 'missing-key message should still exist');
  assert.match(handler, /viaGateway/);
});
```

- [ ] **Step 2: Run the test to verify it fails**

```bash
node --test electron/services/__tests__/OneCLIKeyProbes.test.mjs
```
Expected: FAIL.

- [ ] **Step 3: Implement in `electron/ipcHandlers.ts`**

In the `test-llm-connection` handler (`:3782`), after the existing signature `async (_, provider, apiKey?)` and BEFORE the CredentialsManager fallback (`:3788-3794`), establish gateway context:

```ts
      const explicitKey = typeof apiKey === 'string' && apiKey.trim().length > 0;
      const { OneCLIGatewayService } = require('./services/OneCLIGatewayService');
      const { ONECLI_PLACEHOLDER_KEY } = require('./services/onecliTransport');
      const oneCli = OneCLIGatewayService.getInstance();
      // Gateway-first (user decision): with no explicit key to validate, test
      // the transport the app will actually use.
      const viaGateway = !explicitKey && oneCli.isProviderRouted(provider);
      const gatewayAxiosOpts = viaGateway ? { httpsAgent: oneCli.nodeHttpsAgent(), proxy: false as const } : {};
      if (viaGateway) apiKey = ONECLI_PLACEHOLDER_KEY;
```

Then:
- Keep the CredentialsManager fallback for the non-gateway case (guard it with `if (!viaGateway && !explicitKey)`).
- Find the existing "no API key" early return and condition it: `if (!apiKey && !viaGateway) return { success: false, error: ... }` (preserve the original message text).
- In each of the five provider axios calls (`:3808-3883`), spread the gateway opts into the axios config object, e.g. the OpenAI probe becomes:

```ts
          response = await axios.post(
            'https://api.openai.com/v1/chat/completions',
            {
              model: 'gpt-5.6-luna',
              messages: [{ role: 'user', content: 'Hello' }],
              reasoning_effort: 'none',
            },
            {
              headers: { Authorization: `Bearer ${apiKey}` },
              timeout: 15000,
              ...gatewayAxiosOpts,
            },
          );
```

Apply the same `...gatewayAxiosOpts` spread to the groq/claude/deepseek probe configs. The gemini probe gets it too for uniformity — `isProviderRouted('gemini')` is always false, so `viaGateway` can never be true for gemini and the spread is inert there.

- [ ] **Step 4: Verify**

```bash
npm run typecheck:electron && npm run build:electron
node --test electron/services/__tests__/OneCLIKeyProbes.test.mjs
```
Expected: PASS (2 tests).

- [ ] **Step 5: Run the SUITE REGRESSION PROTOCOL.** Expected: no NEW failures (several existing tests slice this handler; if one now fails, adjust ONLY formatting/placement to keep prior assertions true — do not change prior behavior for the explicit-key path).

- [ ] **Step 6: Commit**

```bash
git add electron/ipcHandlers.ts electron/services/__tests__/OneCLIKeyProbes.test.mjs
git commit -m "feat(onecli): test-llm-connection probes via gateway when routed and no explicit key given"
```

---

### Task 9: Embeddings path (OpenAIEmbeddingProvider) via gateway

**Files:**
- Modify: `electron/services/onecliTransport.ts` (add `resolveOpenAIDirectFetch`)
- Modify: `electron/rag/providers/OpenAIEmbeddingProvider.ts` (both request methods, `:24-36` and `:42-54`)
- Modify: `electron/main.ts` (RAG key resolution, `:1186-1187` and `:1206-1208`)
- Test: `electron/services/__tests__/OneCLIEmbeddings.test.mjs`

**Interfaces:**
- Consumes: `OneCLIGatewayService` (lazy require to avoid an import cycle: transport ← service).
- Produces: `resolveOpenAIDirectFetch(): { fetchFn: typeof globalThis.fetch; placeholderKey: string | null }` — resolved PER REQUEST so embeddings adapt live to gateway activation/death.

- [ ] **Step 1: Write the failing test**

Create `electron/services/__tests__/OneCLIEmbeddings.test.mjs`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveOpenAIDirectFetch } from '../../../dist-electron/electron/services/onecliTransport.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('resolveOpenAIDirectFetch falls back to global fetch + stored key when the gateway is inactive', () => {
  // Fresh singleton in this process: gateway never configured => inactive.
  const resolved = resolveOpenAIDirectFetch();
  assert.equal(typeof resolved.fetchFn, 'function');
  assert.equal(resolved.placeholderKey, null);
});

test('OpenAIEmbeddingProvider resolves its transport per request and prefers the gateway placeholder', () => {
  const source = read('electron/rag/providers/OpenAIEmbeddingProvider.ts');
  assert.match(source, /resolveOpenAIDirectFetch\(\)/);
  // Gateway-first precedence: placeholder wins over the stored key when present.
  assert.match(source, /placeholderKey \|\| this\.apiKey/);
  // Both embed() and embedBatch() must use the resolved fetch, not bare global fetch.
  assert.doesNotMatch(source, /await fetch\('https:\/\/api\.openai\.com/);
});

test('RAG bootstrap key resolution treats an active gateway as an OpenAI key source', () => {
  const source = read('electron/main.ts');
  const matches = source.match(/isProviderRouted\('openai'\)\s*\?\s*ONECLI_PLACEHOLDER_KEY/g) || [];
  assert.ok(matches.length >= 2, `expected both RAG init sites updated, found ${matches.length}`);
});
```

- [ ] **Step 2: Run the test to verify it fails**

```bash
node --test electron/services/__tests__/OneCLIEmbeddings.test.mjs
```
Expected: FAIL — `resolveOpenAIDirectFetch` is not exported.

- [ ] **Step 3: Implement**

3a. Append to `electron/services/onecliTransport.ts`:

```ts
/**
 * Per-request transport resolver for the direct-fetch OpenAI call sites
 * (embeddings). Resolved on EVERY request so routing follows gateway
 * activation/death live. Lazy require avoids the transport←service import
 * cycle (OneCLIGatewayService imports the factories above).
 */
export function resolveOpenAIDirectFetch(): { fetchFn: typeof globalThis.fetch; placeholderKey: string | null } {
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { OneCLIGatewayService } = require('./OneCLIGatewayService');
        const service = OneCLIGatewayService.getInstance();
        if (service.isProviderRouted('openai')) {
            const config = service.openAiStyleFetchConfig();
            if (config) return { fetchFn: config.fetch, placeholderKey: ONECLI_PLACEHOLDER_KEY };
        }
    } catch { /* service unavailable (unit tests) — fall through */ }
    return { fetchFn: globalThis.fetch.bind(globalThis) as typeof globalThis.fetch, placeholderKey: null };
}
```

3b. `electron/rag/providers/OpenAIEmbeddingProvider.ts` — add the import and rewrite both request methods:

```ts
import { resolveOpenAIDirectFetch } from '../../services/onecliTransport';
```

```ts
  async embed(text: string): Promise<number[]> {
    const { fetchFn, placeholderKey } = resolveOpenAIDirectFetch();
    const res = await fetchFn('https://api.openai.com/v1/embeddings', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${placeholderKey || this.apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ model: this.model, input: text })
    });
    if (!res.ok) throw new Error(`OpenAI embedding failed: ${res.statusText}`);
    const data = await res.json();
    return data.data[0].embedding;
  }
```

```ts
  async embedBatch(texts: string[]): Promise<number[][]> {
    const { fetchFn, placeholderKey } = resolveOpenAIDirectFetch();
    const res = await fetchFn('https://api.openai.com/v1/embeddings', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${placeholderKey || this.apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ model: this.model, input: texts })
    });
    if (!res.ok) throw new Error(`OpenAI batch embedding failed: ${res.statusText}`);
    const data = await res.json();
    return data.data.map((d: any) => d.embedding);
  }
```

3c. `electron/main.ts` — at BOTH RAG key-resolution sites (`:1186-1187` and `:1206-1208`), extend the OpenAI key expression so an active gateway counts as a key source (letting RAG construct the provider with zero stored keys when the gateway is already active):

```ts
        const { OneCLIGatewayService } = require('./services/OneCLIGatewayService');
        const { ONECLI_PLACEHOLDER_KEY } = require('./services/onecliTransport');
        const openaiKey = cm.getOpenaiApiKey() || process.env.OPENAI_API_KEY
          || (OneCLIGatewayService.getInstance().isProviderRouted('openai') ? ONECLI_PLACEHOLDER_KEY : undefined);
```

(Adapt variable names to each site; the gemini key expression stays untouched.)

- [ ] **Step 4: Verify**

```bash
npm run typecheck:electron && npm run build:electron
node --test electron/services/__tests__/OneCLIEmbeddings.test.mjs
```
Expected: PASS (3 tests).

- [ ] **Step 5: Run the SUITE REGRESSION PROTOCOL.** Expected: no NEW failures.

- [ ] **Step 6: Commit**

```bash
git add electron/services/onecliTransport.ts electron/rag/providers/OpenAIEmbeddingProvider.ts electron/main.ts electron/services/__tests__/OneCLIEmbeddings.test.mjs
git commit -m "feat(onecli): route OpenAI embeddings through the gateway with per-request transport resolution"
```

---

### Task 10: REST STT + whisper-1 key probe via gateway

**Files:**
- Modify: `electron/audio/RestSTT.ts` (upload configs at `:388-394` and `:403-409`, auth-key resolution)
- Modify: `electron/ipcHandlers.ts` (`test-stt-connection` openai/whisper probe at `:3580-3612`)
- Test: `electron/audio/__tests__/OneCLISttRest.test.mjs`

**Interfaces:**
- Consumes: `OneCLIGatewayService.isProviderRouted/nodeHttpsAgent`, `ONECLI_PLACEHOLDER_KEY`.
- Produces: behavior — RestSTT requests for providers whose API host is gateway-covered (`openai`, `groq`) carry the gateway agent + placeholder auth; all other REST STT providers (deepgram, elevenlabs, azure, ibm, soniox…) are untouched. The default STT (deepgram) is therefore unaffected — fixture-smoke stays green.

- [ ] **Step 1: Write the failing guard test**

Create `electron/audio/__tests__/OneCLISttRest.test.mjs`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('RestSTT resolves a gateway agent + placeholder key for openai/groq only', () => {
  const source = read('electron/audio/RestSTT.ts');
  assert.match(source, /gatewayTransportFor/);
  assert.match(source, /'openai' \|\| provider === 'groq'/);
  assert.match(source, /ONECLI_PLACEHOLDER_KEY/);
  // Both upload paths must spread the gateway axios options.
  const uploads = source.match(/\.\.\.this\.gatewayAxiosOpts/g) || [];
  assert.ok(uploads.length >= 2, `expected both upload methods patched, found ${uploads.length}`);
  // The placeholder must actually reach the wire: each upload overrides the
  // PREBAKED authHeader with a per-upload Authorization spread (order is
  // load-bearing — the override must come AFTER ...this.config.authHeader,
  // since the later spread wins).
  const overrides = source.match(/\.\.\.\(placeholderKey \? \{ Authorization: `Bearer \$\{placeholderKey\}` \} : \{\}\)/g) || [];
  assert.ok(overrides.length >= 2, `expected the Authorization override in both upload methods, found ${overrides.length}`);
  const authHeaderIdx = source.indexOf('...this.config.authHeader');
  const overrideIdx = source.indexOf('...(placeholderKey ?');
  assert.ok(authHeaderIdx >= 0 && overrideIdx > authHeaderIdx, 'override spread must follow the prebaked authHeader spread');
  // Env-proxy leakage guard.
  assert.match(source, /proxy:\s*false/);
});

test('whisper-1 STT key probe goes through the gateway when openai is routed and no key was provided', () => {
  const source = read('electron/ipcHandlers.ts');
  const start = source.indexOf("model = 'whisper-1'") >= 0
    ? source.indexOf("model = 'whisper-1'")
    : source.indexOf("'whisper-1'");
  assert.ok(start >= 0, 'whisper-1 probe should exist');
  const region = source.slice(Math.max(0, start - 4000), start + 3000);
  assert.match(region, /isProviderRouted\('openai'\)/);
  assert.match(region, /ONECLI_PLACEHOLDER_KEY/);
  assert.match(region, /httpsAgent/);
});
```

- [ ] **Step 2: Run the test to verify it fails**

```bash
node --test electron/audio/__tests__/OneCLISttRest.test.mjs
```
Expected: FAIL.

- [ ] **Step 3: Implement**

3a. `electron/audio/RestSTT.ts` — add near the top of the class (adapting the member syntax to the class's existing style):

```ts
  /**
   * OneCLI gateway transport for REST STT. Only providers whose API host has
   * gateway key-injection coverage (openai, groq — same hosts as chat) are
   * eligible; everything else (deepgram default included) is untouched.
   * Resolved per upload so routing follows the gateway live.
   */
  private gatewayAxiosOpts: Record<string, unknown> = {};

  private gatewayTransportFor(provider: string): { placeholderKey: string | null } {
    this.gatewayAxiosOpts = {};
    const eligible = provider === 'openai' || provider === 'groq';
    if (!eligible) return { placeholderKey: null };
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { OneCLIGatewayService } = require('../services/OneCLIGatewayService');
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { ONECLI_PLACEHOLDER_KEY } = require('../services/onecliTransport');
      const service = OneCLIGatewayService.getInstance();
      if (service.isProviderRouted(provider)) {
        const agent = service.nodeHttpsAgent();
        if (agent) {
          this.gatewayAxiosOpts = { httpsAgent: agent, proxy: false };
          return { placeholderKey: ONECLI_PLACEHOLDER_KEY };
        }
      }
    } catch { /* service unavailable — stored key path */ }
    return { placeholderKey: null };
  }
```

Then, in `uploadMultipart` (`:388-394`) and `uploadBinary` (`:403-409`): call `const { placeholderKey } = this.gatewayTransportFor(<the provider field used to pick PROVIDER_CONFIGS>);` before building the request. NOTE (verified against RestSTT.ts): neither method computes an auth value from the stored key — the auth header arrives as the PREBAKED `...this.config.authHeader` object spread, built once by `PROVIDER_CONFIGS` at construction/key-change time — so there is nothing inline to substitute `placeholderKey ||` into, and patching the `PROVIDER_CONFIGS` factory instead would freeze gateway state at construction (contradicting the per-upload resolution above). Instead, override the header per upload: in EACH method's request `headers` object, keep all existing entries and add the placeholder override spread AFTER `...this.config.authHeader` (spread order is load-bearing — the later spread wins):

```ts
        headers: {
          ...this.config.authHeader,
          ...(placeholderKey ? { Authorization: `Bearer ${placeholderKey}` } : {}),
          // ...keep the method's other existing header entries unchanged...
        },
        ...this.gatewayAxiosOpts,
```

Also spread `...this.gatewayAxiosOpts` into each axios config object (alongside the existing `timeout: 30000`), as shown. Only the Bearer-style providers can ever be routed (openai/groq per the eligibility gate), so the `Authorization` override never fires for non-Bearer header schemes.

3b. `electron/ipcHandlers.ts` — in the `test-stt-connection` handler's whisper/openai probe (`:3580-3612`), mirror Task 8: before the probe, compute

```ts
        const { OneCLIGatewayService } = require('./services/OneCLIGatewayService');
        const { ONECLI_PLACEHOLDER_KEY } = require('./services/onecliTransport');
        const oneCliStt = OneCLIGatewayService.getInstance();
        const sttViaGateway = !hasExplicitKey && oneCliStt.isProviderRouted('openai');
        const sttGatewayOpts = sttViaGateway ? { httpsAgent: oneCliStt.nodeHttpsAgent(), proxy: false as const } : {};
        const sttEffectiveKey = sttViaGateway ? ONECLI_PLACEHOLDER_KEY : apiKey;
```

where `hasExplicitKey` reflects whether the handler received a non-empty key argument (reuse the handler's existing variable if one exists; otherwise derive it the same way Task 8 did). Then use `sttEffectiveKey` in the `Authorization: Bearer` header and spread `...sttGatewayOpts` into the `axios.post` config of the whisper-1 probe. Do NOT touch the deepgram/soniox WS probes.

- [ ] **Step 4: Verify**

```bash
npm run typecheck:electron && npm run build:electron
node --test electron/audio/__tests__/OneCLISttRest.test.mjs
```
Expected: PASS (2 tests).

- [ ] **Step 5: Run the SUITE REGRESSION PROTOCOL.** Expected: no NEW failures.

- [ ] **Step 6: Commit**

```bash
git add electron/audio/RestSTT.ts electron/ipcHandlers.ts electron/audio/__tests__/OneCLISttRest.test.mjs
git commit -m "feat(onecli): REST STT and whisper-1 key probe route via gateway for covered hosts"
```

---

### Task 11: Streaming WS STT via gateway (runtime verify-or-defer)

**Files:**
- Modify: `electron/audio/OpenAIStreamingSTT.ts` (constructor `:147`, WS creation `:393-397`)
- Modify: `electron/main.ts` (`createSTTProvider`, `:2624-2734`)
- Test: `electron/audio/__tests__/OneCLISttWs.test.mjs`

**Interfaces:**
- Consumes: `OneCLIGatewayService.isRealtimeWsRoutable()/isProviderRouted('openai')/nodeHttpsAgent()/getCaCertificate()`, `ONECLI_PLACEHOLDER_KEY`.
- Produces: `OpenAIStreamingSTT` constructor gains a third optional parameter `gatewayTransport?: { agent: unknown; ca: string } | null` (default `null` — all existing 2-arg call sites keep compiling and behaving identically).

Design note (the "verify-or-defer" resolution): whether WS-through-gateway works on a machine is decided at RUNTIME by the service's realtime-WS probe (Task 3/4) — it already ran live in Task 5. If the probe passed there, this machine routes streaming STT via gateway; if it failed, `isRealtimeWsRoutable()` is false and streaming STT keeps stored keys with zero behavior change. Both outcomes ship the same code.

- [ ] **Step 1: Write the failing guard test**

Create `electron/audio/__tests__/OneCLISttWs.test.mjs`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('OpenAIStreamingSTT accepts an optional gateway transport and applies it to the WS handshake', () => {
  const source = read('electron/audio/OpenAIStreamingSTT.ts');
  assert.match(source, /gatewayTransport\?: \{ agent: unknown; ca: string \} \| null/);
  // The WS options must include agent + ca ONLY when the transport is present.
  assert.match(source, /this\.gatewayTransport\s*\?\s*\{ agent: this\.gatewayTransport\.agent, ca: this\.gatewayTransport\.ca \}/);
});

test('createSTTProvider gates the gateway WS path on the runtime realtime-WS probe', () => {
  const source = read('electron/main.ts');
  assert.match(source, /isRealtimeWsRoutable\(\)/);
  assert.match(source, /isProviderRouted\('openai'\)/);
  // Placeholder key is used for the WS auth header when routed.
  const idx = source.indexOf('isRealtimeWsRoutable()');
  const region = source.slice(Math.max(0, idx - 2000), idx + 2000);
  assert.match(region, /ONECLI_PLACEHOLDER_KEY/);
  // The stored-key gate is EXTENDED: gateway routability substitutes for a
  // stored key (Task 13 asserts streaming STT works with NO stored key).
  assert.match(region, /apiKey \|\| sttGatewayTransport/);
});

test('whisper-1 REST fallback rides the gateway transport (placeholder key must never go direct)', () => {
  const source = read('electron/audio/OpenAIStreamingSTT.ts');
  // _restUpload's axios options gain the agent + proxy:false ONLY when the
  // gateway transport is present; the direct path stays untouched.
  assert.match(source, /this\.gatewayTransport \? \{ httpsAgent: this\.gatewayTransport\.agent as any, proxy: false as const \} : \{\}/);
});

test('deepgram/soniox/elevenlabs streaming STT are untouched (fixture-smoke safety)', () => {
  for (const file of ['electron/audio/SonioxStreamingSTT.ts', 'electron/audio/ElevenLabsStreamingSTT.ts']) {
    assert.doesNotMatch(read(file), /OneCLI|onecli/i);
  }
});
```

- [ ] **Step 2: Run the test to verify it fails**

```bash
node --test electron/audio/__tests__/OneCLISttWs.test.mjs
```
Expected: FAIL.

- [ ] **Step 3: Implement**

3a. `electron/audio/OpenAIStreamingSTT.ts`:
- Extend the constructor signature (`:147`) from `(apiKey: string, baseUrl?: string)` to:

```ts
  constructor(apiKey: string, baseUrl?: string, gatewayTransport?: { agent: unknown; ca: string } | null) {
```

- Store it as a private field (declare next to the other private fields):

```ts
  /** OneCLI gateway WS transport (agent tunnels the upgrade; ca trusts the MITM cert). Null = direct. */
  private gatewayTransport: { agent: unknown; ca: string } | null = null;
```

  and in the constructor body: `this.gatewayTransport = gatewayTransport || null;`

- At the WS creation site (`:393-397`), thread the transport through the existing options helper:

```ts
        this.ws = new WebSocket(REALTIME_WS_URL, streamingStttWsOptions({
            headers: { Authorization: `Bearer ${this.apiKey}` },
            ...(this.gatewayTransport ? { agent: this.gatewayTransport.agent, ca: this.gatewayTransport.ca } : {}),
        }) as WebSocket.ClientOptions);
```

(Note: with an `agent` present, ws ignores its own `createConnection`, so the helper's `lookup`/`family: 4` pinning applies to the proxy host — which is 127.0.0.1, so IPv4 pinning is moot on the gateway path.)

- The class's built-in whisper-1 REST degradation ladder MUST ride the gateway too. When all WS models fail (`_handleWsClose` logs `'All WebSocket transcription models failed — falling back to whisper-1 REST'` at `:527` and calls `_switchToRest()`; REST is terminal per instance), every subsequent chunk goes through `_restUpload` (`:997-1021`), whose axios call today passes ONLY `headers` + `timeout` — a DIRECT request to `api.openai.com` with `Authorization: Bearer ${this.apiKey}` (`:1012`). With `this.apiKey` set to the placeholder, that direct call is a guaranteed 401: mid-meeting WS degradation would silently kill transcription. Thread the transport into the axios options at `:1005-1013`:

```ts
        const response = await axios.post(this.restEndpoint, form, {
            headers: {
                Authorization: `Bearer ${this.apiKey}`,
                ...form.getHeaders(),
            },
            timeout: 30_000,
            // OneCLI gateway path: tunnel via the gateway agent (it carries the
            // MITM CA on agent.options.ca — Task 2), so the placeholder key is
            // valid on the REST fallback too. `proxy: false` stops axios's own
            // env-proxy handling from fighting the explicit agent (same rule as
            // Task 10's RestSTT edit). Direct path (no transport): unchanged.
            ...(this.gatewayTransport ? { httpsAgent: this.gatewayTransport.agent as any, proxy: false as const } : {}),
        });
```

(adapt to the exact existing statement shape at `:1005-1013` — only the options object gains the conditional spread. The other `_switchToRest` caller, the custom-endpoint short-circuit at `:228`, never coexists with a gateway transport: 3b below refuses to engage the gateway when a custom baseUrl is set.)

3b. `electron/main.ts` — in `createSTTProvider` (`:2624-2734`), restructure the `'openai'` branch. Today it is gated on the stored key ALONE (`:2674-2686`):

```ts
        const apiKey = ...getOpenAiSttApiKey();
        const baseUrl = ...getOpenAiSttBaseUrl();
        if (apiKey) {
          stt = new OpenAIStreamingSTT(apiKey, baseUrl);
        } else {
          console.warn('[Main] No API key for OpenAI STT, falling back to GoogleSTT');
          stt = new GoogleSTT(speaker);
        }
```

`getOpenAiSttApiKey()` is a pure stored-credential read (no env fallback), so with no stored key that branch silently substitutes GoogleSTT — the gateway transport would never engage, and Task 13's checklist line "transcription works with no stored OpenAI key" would be unachievable. The gate must be EXTENDED so gateway-routability substitutes for a stored key:

```ts
        const { OneCLIGatewayService } = require('./services/OneCLIGatewayService');
        const { ONECLI_PLACEHOLDER_KEY } = require('./services/onecliTransport');
        const oneCliGw = OneCLIGatewayService.getInstance();
        let sttGatewayTransport: { agent: unknown; ca: string } | null = null;
        // A custom non-default baseUrl bypasses WS entirely today (the class
        // forces REST-only against that endpoint) — keep that behavior: never
        // engage the gateway when a custom endpoint is configured.
        const isDefaultSttEndpoint = !baseUrl || baseUrl === 'https://api.openai.com';
        if (isDefaultSttEndpoint && oneCliGw.isProviderRouted('openai') && oneCliGw.isRealtimeWsRoutable()) {
          const agent = oneCliGw.nodeHttpsAgent();
          const ca = oneCliGw.getCaCertificate();
          if (agent && ca) sttGatewayTransport = { agent, ca };
        }
        if (apiKey || sttGatewayTransport) {
          const effectiveSttKey = sttGatewayTransport ? ONECLI_PLACEHOLDER_KEY : apiKey;
          if (sttGatewayTransport) console.log('[STT] OpenAI streaming STT routed via OneCLI gateway');
          stt = new OpenAIStreamingSTT(effectiveSttKey, baseUrl, sttGatewayTransport);
        } else {
          console.warn('[Main] No API key for OpenAI STT, falling back to GoogleSTT');
          stt = new GoogleSTT(speaker);
        }
```

(adapt to the branch's exact local variable names and assignment shape — only the gate condition, the effective key, and the third constructor argument are new; the stored-key path and the GoogleSTT fallback are byte-identical to today's behavior when the gateway is not engaged.)

- [ ] **Step 4: Verify**

```bash
npm run typecheck:electron && npm run build:electron
node --test electron/audio/__tests__/OneCLISttWs.test.mjs
```
Expected: PASS (4 tests).

- [ ] **Step 5: Re-run the live script's WS check** (uses the real gateway; confirms this machine's verdict for the QA checklist):

```bash
env -u OPENAI_API_KEY node electron/services/__tests__/OneCLIGatewayLive.manual.mjs
```
Expected: exit 0; note the `realtime WS session.created via gateway` PASS/FAIL line — Task 13 writes the matching QA checklist entry. (Live-verified 2026-07-27: `session.created` was received through the gateway, so PASS is expected on this machine.)

- [ ] **Step 6: Run the SUITE REGRESSION PROTOCOL.** Expected: no NEW failures (existing OpenAIStreamingSTT tests construct with 1–2 args; the new param is optional).

- [ ] **Step 7: Commit**

```bash
git add electron/audio/OpenAIStreamingSTT.ts electron/main.ts electron/audio/__tests__/OneCLISttWs.test.mjs
git commit -m "feat(onecli): streaming STT WS routes via gateway when the runtime probe passes"
```

---

### Task 12: Settings UI — OneCLI section + per-provider routed hints

**Files:**
- Modify: `src/components/settings/ProviderCard.tsx` (props + hint render)
- Modify: `src/components/settings/AIProvidersSettings.tsx` (state, effect, new section after the Codex section `:914-1032`, `gatewayManaged` props on the five ProviderCards `:736-816`)
- Test: `electron/audio/__tests__/OneCLISettingsUi.test.mjs` (source-text guard tests on the tsx — house precedent: UI guard tests live in `electron/audio/__tests__/`)

**Interfaces:**
- Consumes: `window.electronAPI.getOneCLIGatewayConfig/setOneCLIGatewayConfig/getOneCLIGatewayStatus/onOneCLIGatewayStatusChanged` (Task 7).
- Produces: `ProviderCard` gains optional prop `gatewayManaged?: boolean`.

- [ ] **Step 1: Write the failing guard test**

Create `electron/audio/__tests__/OneCLISettingsUi.test.mjs`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('ProviderCard renders a gateway-managed hint without hiding or overwriting the stored key field', () => {
  const source = read('src/components/settings/ProviderCard.tsx');
  assert.match(source, /gatewayManaged\?: boolean/);
  assert.match(source, /Managed by OneCLI gateway/);
  // The hint must be additive: no conditional that disables/hides the key input.
  assert.doesNotMatch(source, /gatewayManaged\s*\?\s*null/);
  assert.doesNotMatch(source, /disabled=\{[^}]*gatewayManaged/);
});

test('AIProvidersSettings has the OneCLI section with mode select, status line, and live subscription', () => {
  const source = read('src/components/settings/AIProvidersSettings.tsx');
  assert.match(source, /OneCLI Credential Gateway/);
  for (const mode of ["'auto'", "'on'", "'off'"]) assert.ok(source.includes(mode));
  assert.match(source, /getOneCLIGatewayStatus/);
  assert.match(source, /onOneCLIGatewayStatusChanged/);
  assert.match(source, /setOneCLIGatewayConfig/);
  // 'on'-mode failure warning surfaces in the UI (optional-chained access).
  assert.match(source, /onecliStatus\?\.warning/);
});

test('the five provider cards receive gatewayManaged from live routing status', () => {
  const source = read('src/components/settings/AIProvidersSettings.tsx');
  for (const provider of ['openai', 'claude', 'groq', 'deepseek', 'gemini']) {
    assert.match(source, new RegExp(`onecliRouted\\.includes\\('${provider}'\\)`));
  }
});

test('the placeholder key never flows into any key-save path from the UI', () => {
  const source = read('src/components/settings/AIProvidersSettings.tsx');
  assert.doesNotMatch(source, /ApiKey\([^)]*onecli-managed/);
});
```

- [ ] **Step 2: Run the test to verify it fails**

```bash
node --test electron/audio/__tests__/OneCLISettingsUi.test.mjs
```
Expected: FAIL.

- [ ] **Step 3: Implement**

3a. `src/components/settings/ProviderCard.tsx` — add to the props interface (`providerId` union is at `:10`):

```tsx
    /** True when this provider's traffic is currently routed via the OneCLI gateway. */
    gatewayManaged?: boolean;
```

and render the hint directly below the API-key input field (additive — never hide/disable the field):

```tsx
            {gatewayManaged && (
                <p className="text-xs text-text-tertiary mt-1">
                    Managed by OneCLI gateway — requests use the local credential gateway. Your stored key is kept as the fallback.
                </p>
            )}
```

(Destructure `gatewayManaged` alongside the existing props.)

3b. `src/components/settings/AIProvidersSettings.tsx`:

State + lifecycle (near the other useState hooks, e.g. by `ollamaStatus` at `:174`):

```tsx
    type OneCLIStatusView = {
        mode: 'auto' | 'on' | 'off';
        detected: boolean;
        active: boolean;
        dashboardUrl: string;
        proxyUrl: string | null;
        routedProviders: string[];
        realtimeWsRoutable: boolean | null;
        warning: string | null;
        lastError: string | null;
    };
    const [onecliConfig, setOnecliConfig] = useState<{ mode: 'auto' | 'on' | 'off'; dashboardUrl: string }>({
        mode: 'auto',
        dashboardUrl: 'http://127.0.0.1:10254',
    });
    const [onecliStatus, setOnecliStatus] = useState<OneCLIStatusView | null>(null);

    useEffect(() => {
        let cancelled = false;
        (async () => {
            const config = await window.electronAPI?.getOneCLIGatewayConfig?.();
            if (config && !cancelled) setOnecliConfig(config);
            const status = await window.electronAPI?.getOneCLIGatewayStatus?.();
            if (status && !cancelled) setOnecliStatus(status as OneCLIStatusView);
        })();
        const unsubscribe = window.electronAPI?.onOneCLIGatewayStatusChanged?.((status) => {
            setOnecliStatus(status as OneCLIStatusView);
        });
        return () => { cancelled = true; unsubscribe?.(); };
    }, []);

    const saveOnecliConfig = async (next: { mode: 'auto' | 'on' | 'off'; dashboardUrl: string }) => {
        setOnecliConfig(next);
        const result = await window.electronAPI?.setOneCLIGatewayConfig?.(next);
        if (result?.config) setOnecliConfig(result.config);
        const status = await window.electronAPI?.getOneCLIGatewayStatus?.();
        if (status) setOnecliStatus(status as OneCLIStatusView);
    };

    const onecliRouted = onecliStatus?.active ? onecliStatus.routedProviders : [];
```

Section markup (insert after the Codex CLI section's closing wrapper, following the section-header + card convention at `:914-921`):

```tsx
            {/* OneCLI Credential Gateway */}
            <div className="space-y-5">
                <div>
                    <h3 className="text-sm font-bold text-text-primary mb-1">OneCLI Credential Gateway</h3>
                    <p className="text-xs text-text-secondary">Route cloud AI requests through a local credential gateway that injects API keys in transit. When active, gateway routing takes precedence over stored keys (stored keys remain the fallback).</p>
                </div>

                <div className="bg-bg-item-surface rounded-xl p-5 border border-border-subtle space-y-4">
                    <div>
                        <label className="block text-xs font-medium text-text-secondary mb-1">Mode</label>
                        <select
                            value={onecliConfig.mode}
                            onChange={(e) => saveOnecliConfig({ ...onecliConfig, mode: e.target.value as 'auto' | 'on' | 'off' })}
                            className="w-full bg-bg-input border border-border-subtle rounded-lg px-3 py-2 text-sm text-text-primary"
                        >
                            <option value="auto">Auto — use the gateway when detected</option>
                            <option value="on">On — require the gateway (warn if missing)</option>
                            <option value="off">Off — never use the gateway</option>
                        </select>
                    </div>

                    <div>
                        <label className="block text-xs font-medium text-text-secondary mb-1">Dashboard URL</label>
                        <input
                            type="text"
                            value={onecliConfig.dashboardUrl}
                            onChange={(e) => setOnecliConfig({ ...onecliConfig, dashboardUrl: e.target.value })}
                            onBlur={() => saveOnecliConfig(onecliConfig)}
                            className="w-full bg-bg-input border border-border-subtle rounded-lg px-3 py-2 text-sm text-text-primary"
                        />
                    </div>

                    {onecliStatus?.warning && (
                        <div className="text-xs text-amber-400">{onecliStatus.warning}</div>
                    )}
                    <div className="text-xs text-text-secondary">
                        {onecliConfig.mode === 'off' ? (
                            <span>Gateway disabled — all providers use stored keys.</span>
                        ) : onecliStatus?.active ? (
                            <span className="text-green-400">
                                Gateway active at {onecliStatus.proxyUrl} — routed: {onecliStatus.routedProviders.length > 0 ? onecliStatus.routedProviders.join(', ') : 'none'}; stored keys for the rest.
                            </span>
                        ) : onecliStatus?.detected ? (
                            <span>Gateway detected, activation incomplete{onecliStatus.lastError ? ` (${onecliStatus.lastError})` : ''}.</span>
                        ) : (
                            <span>No gateway detected — all providers use stored keys.</span>
                        )}
                    </div>
                </div>
            </div>
```

Provider cards (`:736-816`): add to each of the five `ProviderCard` usages, e.g.:

```tsx
gatewayManaged={onecliRouted.includes('openai')}
```

(and `'gemini'`, `'groq'`, `'claude'`, `'deepseek'` respectively — gemini's is always false at runtime; wiring it keeps the pattern uniform and future-proof.)

- [ ] **Step 4: Verify**

```bash
node --test electron/audio/__tests__/OneCLISettingsUi.test.mjs
npx tsc --noEmit          # renderer typecheck (root tsconfig; do NOT run `npm run build` — it cleans dist-electron)
npx vite build            # renderer bundle sanity
```
Expected: guard test PASS (4 tests); tsc and vite clean.

- [ ] **Step 5: Run the SUITE REGRESSION PROTOCOL.** Expected: no NEW failures.

- [ ] **Step 6: Commit**

```bash
git add src/components/settings/ProviderCard.tsx src/components/settings/AIProvidersSettings.tsx electron/audio/__tests__/OneCLISettingsUi.test.mjs
git commit -m "feat(onecli): settings UI — gateway section with mode/status + per-provider routed hints"
```

---

### Task 13: Windows manual QA checklist + final verification sweep

**Files:**
- Create: `docs/plans/verification/2026-07-27-onecli-gateway-manual-checklist.md`

**Interfaces:**
- Consumes: the live-script results recorded in Tasks 5 and 11 (fill the WS line accordingly).

- [ ] **Step 1: Write the checklist**

Create `docs/plans/verification/2026-07-27-onecli-gateway-manual-checklist.md` (if the Task 11 live WS probe FAILED on this machine, replace the WS item's expectation with: "streaming STT shows no gateway log line and uses the stored/selected STT key — deliberate: the runtime WS probe reported not-routable"):

```markdown
# OneCLI Credential Gateway — Manual Checklist (Windows build)

Build per AGENTS.md (commit in WSL → fetch/reset `%TEMP%\iago-build` → `npm run dist` → install). PRECONDITION after any Windows reboot: WSL AND docker (the OneCLI gateway container) must be running BEFORE launching the app — start WSL, confirm `curl http://127.0.0.1:10254/v1/health` and `curl -i http://127.0.0.1:10255/healthz` from WSL, then launch. Windows reaches the WSL-hosted gateway via 127.0.0.1 — live-verified on this machine (10254 HTTP 200, 10255 reachable at the HTTP level; WSL2 NAT mode with localhostForwarding=true). First run `npm run test:fixture-smoke` in the Windows checkout (audio→STT→mode pipeline, ~2-4 min) — the gateway WILL be active in auto mode on this machine; the default deepgram STT path must be unaffected.

- [ ] Gateway detected: Settings → AI Providers → OneCLI Credential Gateway shows "Gateway active at http://127.0.0.1:10255 — routed: openai, deepseek" within ~15s of app start (mode auto, OneCLI running in WSL).
- [ ] EARLY — packaged-app asar/undici check: the FIRST gateway-routed request from the packaged app (e.g. the first OpenAI chat below) is the decisive proof that npm-undici works from inside the asar on Windows — this is undici's first packaged execution in this app. The risk class was statically retired (llhttp WASM is base64-embedded JS: no fs reads, no Worker; https-proxy-agent already ships in this app's asar today), but confirm the request completes rather than failing with a module-load/WASM error. If it fails here, capture the main-process log before anything else.
- [ ] Gateway-first chat with NO stored key: remove the OpenAI API key from the app (Settings → OpenAI → Remove), restart, send a chat that uses OpenAI — it must succeed (placeholder key injected by the gateway). The OpenAI ProviderCard shows "Managed by OneCLI gateway".
- [ ] Key "Test" button with no stored OpenAI key: reports success while the gateway routes openai (it tests the path the app actually uses).
- [ ] Stored-key fallback with mode=off: set Mode to Off — status line reads "Gateway disabled…", the routed hints disappear, and OpenAI chat works ONLY after re-adding a stored key.
- [ ] mode=on warning: stop OneCLI in WSL (or set a bogus dashboard URL), set Mode to On — an amber warning appears instead of silent fallback; chat still works via stored keys.
- [ ] Mid-session gateway death: with gateway routing active, stop OneCLI mid-session — within ~60s the status line degrades, a single "reverting to stored keys" log appears, and subsequent chats succeed via stored keys (restart OneCLI: routing returns automatically).
- [ ] Non-covered providers untouched: Gemini/Claude/Groq chats work via stored keys and their cards show no gateway hint (DeepSeek IS routed on this machine and shows the hint); no card is hinted unless the status line lists that provider as routed.
- [ ] Streaming STT (openai provider selected): start a meeting with STT provider openai — if the status shows realtime WS routable, the log line "[STT] OpenAI streaming STT routed via OneCLI gateway" appears and transcription works with no stored OpenAI key; deepgram default meetings are unaffected either way.
- [ ] No token leakage: skim the main-process logs for `aoc_` — only `aoc_[REDACTED]` may ever appear; `settings.json` and credentials storage contain no `onecli-managed` and no agent token.

> Known limits / deliberate behavior: gateway coverage comes from `/v1/secrets` introspection (probe fallback) — on this machine openai, deepseek, and gemini secrets exist today, while anthropic and groq are absent, so claude/groq stay on stored keys until those secrets are configured in OneCLI (coverage is re-resolved on each gateway reconnect; OneCLI's CONNECT-policy cache means secret changes take up to ~60s). Model-dropdown discovery (modelFetcher) intentionally stays stored-key — with no stored key the dropdown shows curated registry defaults. RAG embeddings with ZERO stored OpenAI key require the gateway to be active at startup (it normally is; per-request routing covers all later traffic). Gemini can never be gateway-routed regardless of its configured secret (its SDK has no transport hook — the exclusion is transport-side, not coverage-side).
```

- [ ] **Step 2: Full final verification**

```bash
npm run typecheck:electron
npx tsc --noEmit
npm run build:electron
# SUITE REGRESSION PROTOCOL (Global Constraints) — expect: comm output empty, excluded file passes
# Full live proof once more, both runtimes:
env -u OPENAI_API_KEY -u ANTHROPIC_API_KEY -u CLAUDE_API_KEY node electron/services/__tests__/OneCLIGatewayLive.manual.mjs
env -u OPENAI_API_KEY -u ANTHROPIC_API_KEY -u CLAUDE_API_KEY ELECTRON_RUN_AS_NODE=1 ./node_modules/electron/dist/electron electron/services/__tests__/OneCLIGatewayLive.manual.mjs
# All new unit/guard tests in one pass:
node --test electron/services/__tests__/OneCLI*.test.mjs electron/audio/__tests__/OneCLI*.test.mjs
```
Expected: everything green; live script exit 0 in both runtimes.

- [ ] **Step 3: Commit**

```bash
git add docs/plans/verification/2026-07-27-onecli-gateway-manual-checklist.md
git commit -m "test(qa): manual Windows checklist for the OneCLI credential gateway"
```

---

## Self-Review (performed 2026-07-27, fixes applied inline; RE-RUN 2026-07-27 after the load-bearing-assumption validation pass — six falsified assumptions [A4 https-proxy-agent ctor-ca, A8 no-introspection-endpoint, A10 container-config shape, A12 dashboard-health-tracks-proxy, A15 close()-teardown, A16 WS-open-gate] incorporated into Tasks 2–5, 11, 13 and the global sections; RE-RUN 2026-07-27 over Tasks 4/11 after independent fresh-eyes review iteration 2 — three blockers fixed: [1] redetect() now queues exactly one follow-up pass when configure()/reconnect lands mid-detection, so mode `off` can never be swallowed by a stale in-flight pass (new unit test, Task 4 count 9→10); [2] Task 11 threads the gateway transport into OpenAIStreamingSTT's `_restUpload` so the placeholder key never rides a DIRECT whisper-1 REST fallback call (new guard test); [3] Task 11 3b extends createSTTProvider's stored-key-only gate to `apiKey || sttGatewayTransport`, making Task 13's "works with no stored OpenAI key" checklist line achievable (guard-test assertion added, Task 11 count 3→4))

**1. Spec coverage (still complete after the redesigns)** — detection precedence setting→env→probe (Tasks 1/4/7); aoc_ recognition + corporate-proxy rejection (Task 1); token via env or `/v1/agents` with graceful 401 (Task 4, incl. the NEXTAUTH_SECRET caveat comment); CA via `/v1/container-config` (single usable PEM — verified), memory-cached, backoff re-probe, container-perspective `host.docker.internal` proxy-host rewrite with a dedicated mock-dashboard test (Task 4); never auto-start / never persist token or placeholder (guard tests, Tasks 4/12); token scrubbing = regex + exact-match redaction of the in-memory token (Task 4); per-provider coverage via `/v1/secrets` introspection with probe fallback + verified gateway-body classifier + per-session cache + reconnect refresh (Tasks 3/4); CA plumbing on the https-proxy-agent family via post-construction `agent.options.ca` with the unit test asserting the socket that origin TLS actually reads (Task 2); destroy()-only teardown with the undici 6.25 rationale encoded in spec text + code comment (Task 4); health loop on the proxy's own `/healthz`, status-code-only (Task 4); LLMHelper constructor AND all setter construction sites for openai/claude/groq/deepseek incl. stream/vision/structured/meeting-summary (Task 6 — all those paths call the four rebuilt client fields); embeddings (Task 9); key-test probes (Task 8); REST STT + whisper probe (Task 10); streaming WS verify-or-defer as a runtime probe gated on `session.created` (model `gpt-realtime`, no beta header) with live verification (Tasks 3/5/11); UI mode select + status + per-provider hints, keys never hidden/overwritten (Task 12); `on`-mode visible warning (Tasks 4/12); mid-session death → revert with single log (Task 4 health loop + Task 6 applyGatewayRouting); Electron-Node undici/CA proof (Task 5 ELECTRON_RUN_AS_NODE run); missing-CA negative control (`SELF_SIGNED_CERT_IN_CHAIN`) + groq transport-vs-injection classification in the live script (Task 5); 60s CONNECT-cache comment (Task 4); fixture-smoke safety (Task 10/11 scoping + checklist preamble); QA checklist incl. the WSL-before-launch precondition and the early packaged-asar/undici item (Task 13); test protocol + baseline (Task 1 Step 0 + per-task sweeps); commits + trailer (Global Constraints). Out-of-scope items (Codex/custom/LiteLLM/Ollama/gemini-routing/OneCLI-repo) are explicitly excluded with guard assertions where cheap (Task 6); gemini's exclusion is documented as transport-side and coverage-independent (Task 3).

**1b. No silent deferrals** — no stubs/mocks stand in for production behavior: mock dashboards, live-shaped `/v1/secrets` fixtures, and injected coverage resolvers appear only in unit tests of decision logic, while the REAL gateway path is proven end-to-end by the committed live script (Task 5, re-run in Tasks 11/13) and by the Windows QA checklist. Every conditional path is specced with its real-world proof named: introspection-vs-probe-fallback (both branches unit-tested; the introspection branch is what the live script exercises against the real dashboard, and the fallback guards a future authenticated `/v1/secrets`); streaming WS verify-or-defer (runtime probe against the real gateway, both branches specced, checklist documents this machine's `session.created` outcome); groq transport-verified/injection-unconfigured (live-script leg classifies it explicitly; QA known-limits names it); indeterminate probe results are never a permanent verdict (bounded retry + service backoff re-probe, unit-tested). Residuals are NAMED, not hidden: A15a (SDK-level destroy-mid-stream surfacing) has a required implementation-phase integration test (Task 4 verification note); A14 (packaged-asar undici) is the early Windows QA item (Task 13). Model-discovery staying stored-key and RAG-bootstrap-with-zero-keys needing gateway-at-startup remain explicit, documented scope decisions (Task 8 note, Task 13 known-limits). **No unresolved coverage gaps.**

**2. Placeholder scan** — re-checked over the edited tasks: no TBD/TODO/"handle edge cases"/"similar to Task N" items; every edited code step still shows concrete code (Task 2 factory + test, Task 3 full module incl. classifier and WS probe, Task 4 service incl. healthz probe/host rewrite/scrub/destroy teardown, Task 5 full script incl. negative control and groq leg). Two steps intentionally describe anchored edits into files whose full bodies aren't reproduced here (RestSTT upload configs, whisper probe) — each gives the exact anchor lines, the complete new code being added, and a guard test that fails until the edit is correct.

**3. Type consistency** — re-checked after the redesigns: `OneCLIMode`/`CloudProvider` defined once (Tasks 1/3) and imported; service API names used identically in Tasks 4–12 (`isProviderRouted`, `isRealtimeWsRoutable`, `openAiStyleFetchConfig`, `nodeHttpsAgent`, `getCaCertificate`, `getStatus`, `onStatusChange`, `configure`, `start`, `redetect` — exported names deliberately kept stable; only their acquisition/semantics changed); the coverage seam is `coverageResolver` with the `resolveCoverage` options shape, consistent between Task 3's export, Task 4's deps/interface block, and the Task 4 tests; `ONECLI_PLACEHOLDER_KEY` single source (Task 2); LLMHelper method names in Task 6 match Task 7's wiring and the guard tests; `gatewayTransport` param shape in Task 11 matches both files; IPC channel names identical across handler/preload/renderer-type/UI (Tasks 7/12); dist-electron import paths follow `rootDir: ".."` → `dist-electron/electron/...` throughout.
