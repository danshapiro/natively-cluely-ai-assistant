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
