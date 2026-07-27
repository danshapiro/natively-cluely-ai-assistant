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
