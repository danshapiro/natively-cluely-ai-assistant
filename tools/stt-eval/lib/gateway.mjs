// tools/stt-eval/lib/gateway.mjs
// OneCLI gateway plumbing for OpenAI access. There is deliberately NO
// OPENAI_API_KEY in this environment — if the gateway is down, FAIL LOUDLY.
// Never log aoc_ tokens: pass every error/message through scrub().
import { HttpsProxyAgent } from 'https-proxy-agent';

const DASHBOARD = process.env.STT_EVAL_GATEWAY_URL || 'http://127.0.0.1:10254';
const PROXY = process.env.STT_EVAL_GATEWAY_PROXY || 'http://127.0.0.1:10255';

export function scrub(s) {
  return String(s).replace(/aoc_[A-Za-z0-9._-]+/g, 'aoc_***');
}

async function getJson(url) {
  let res;
  try {
    res = await fetch(url);
  } catch (e) {
    throw new Error(`OneCLI gateway unreachable at ${url} (is OneCLI running?): ${scrub(e.message)}`);
  }
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
  return res.json();
}

export async function getGatewayContext() {
  const agents = await getJson(`${DASHBOARD}/v1/agents`);
  const agent = (Array.isArray(agents) ? agents : []).find((a) => a.isDefault) ?? agents[0];
  if (!agent?.accessToken?.startsWith('aoc_')) {
    throw new Error('OneCLI gateway: /v1/agents returned no usable accessToken');
  }
  const cfg = await getJson(`${DASHBOARD}/v1/container-config`);
  if (!cfg?.caCertificate) {
    throw new Error('OneCLI gateway: /v1/container-config returned no caCertificate');
  }
  return { token: agent.accessToken, ca: cfg.caCertificate, proxyUrl: PROXY };
}

export function buildWsOptions(ctx) {
  const u = new URL(ctx.proxyUrl);
  u.username = 'x';
  u.password = ctx.token;
  const agent = new HttpsProxyAgent(u.toString());
  agent.options.ca = ctx.ca; // load-bearing: must be set post-construction
  return {
    agent,
    family: 4,
    handshakeTimeout: 15000,
    headers: { Authorization: 'Bearer onecli-managed' },
  };
}

// --- CLI probe -------------------------------------------------------------
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href
    && process.argv.includes('--probe')) {
  const { default: WebSocket } = await import('ws');
  try {
    const ctx = await getGatewayContext();
    console.log(`gateway context OK (token ${scrub(ctx.token)}, CA ${ctx.ca.length} bytes)`);
    const ws = new WebSocket('wss://api.openai.com/v1/realtime?intent=transcription', buildWsOptions(ctx));
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout waiting for session.created')), 20000);
      ws.on('message', (d) => {
        const msg = JSON.parse(d.toString());
        if (msg.type === 'session.created') { clearTimeout(t); resolve(); }
        if (msg.type === 'error') { clearTimeout(t); reject(new Error(scrub(JSON.stringify(msg.error)))); }
      });
      ws.on('error', (e) => { clearTimeout(t); reject(new Error(scrub(e.message))); });
    });
    ws.close();
    console.log('GATEWAY PROBE OK');
  } catch (e) {
    console.error(`GATEWAY PROBE FAILED: ${scrub(e.message)}`);
    process.exit(1);
  }
}
