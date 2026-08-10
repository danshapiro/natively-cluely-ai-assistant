import { test, describe } from 'node:test';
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

// ---------------------------------------------------------------------------
// A15a verification note (Task 4 Step 4): destroy-mid-stream semantics at the
// SDK consumption level. The teardown rule in OneCLIGatewayService.deactivate()
// relies on dispatcher.destroy() making an in-flight streaming consumer's
// for-await reject CATCHABLY (no unhandled rejection, no zombie stream).
// Verified here against a local mock server via npm-undici's fetch + Agent
// dispatcher — the exact fetch/dispatcher pairing the SDKs receive from
// openAiStyleFetchConfig(). No network access.
test('INTEGRATION: dispatcher.destroy() mid-stream rejects the consumer for-await catchably with no unhandled rejection', async () => {
  const { Agent, fetch: undiciFetch } = await import('undici');
  // Mock origin: sends one SSE chunk immediately, then keeps the response
  // open indefinitely with periodic chunks — it never ends on its own, so the
  // only way the consumer loop exits is the dispatcher teardown under test.
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"chunk":1}\n\n');
    const heartbeat = setInterval(() => { res.write('data: {"chunk":n}\n\n'); }, 50);
    res.on('close', () => clearInterval(heartbeat));
  });
  const url = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve(`http://127.0.0.1:${server.address().port}/v1/stream`);
  }));
  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  const dispatcher = new Agent();
  try {
    const res = await undiciFetch(url, { dispatcher });
    assert.equal(res.status, 200);
    let chunksSeen = 0;
    let caught = null;
    try {
      // SDK-style consumption: async-iterate the response body stream.
      for await (const chunk of res.body) {
        chunksSeen += 1;
        void chunk;
        if (chunksSeen === 1) {
          await dispatcher.destroy(); // teardown lands MID-stream
        }
      }
    } catch (err) {
      caught = err;
    }
    assert.ok(chunksSeen >= 1, 'stream yielded data before destroy()');
    assert.ok(caught instanceof Error, 'for-await must reject catchably, not hang or end cleanly');
    assert.equal(dispatcher.destroyed, true);
    // Let the event loop drain so any stray rejection would have surfaced.
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(unhandled, [], 'destroy() must not produce unhandled rejections');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    server.closeAllConnections();
    server.close();
  }
});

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

  test('resolves false when the in-flight pass completes not-detected inside the boot window', async () => {
    const svc = new OneCLIGatewayService({ env: {}, scheduleTimers: false, bootCoverageWindowMs: 60_000 });
    svc.configure({ mode: 'auto', dashboardUrl: 'http://127.0.0.1:1' });
    const pass = svc.redetect();                 // in flight (unreachable dashboard, completes not-detected)
    const waiting = svc.awaitCoverage(30_000);   // parked on the in-flight pass
    assert.strictEqual(await waiting, false,
        'pass completed not-detected within the window: provisional, not settled');
    await pass;
    assert.strictEqual(svc.isCoverageSettled(), false, 'synchronous companion agrees');
  });

  test('after a completed DETECTED pass resolves immediately true (sticky — reprobes never re-arm the wait)', async () => {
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

    test('REGRESSION: an early not-detected pass does NOT settle coverage while the boot window is open', async () => {
        // Unreachable dashboard: the pass completes fast as not-detected — but the
        // daemon may simply still be starting, so this must stay provisional.
        const svc = new OneCLIGatewayService({ env: {}, scheduleTimers: false, bootCoverageWindowMs: 60_000 });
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
        const svc = new OneCLIGatewayService({ env: {}, scheduleTimers: false, bootCoverageWindowMs: 0 });
        svc.configure({ mode: 'auto', dashboardUrl: 'http://127.0.0.1:1' });
        assert.strictEqual(svc.isCoverageSettled(), true, 'window elapsed: gateway treated as absent by policy');
        assert.strictEqual(await svc.awaitCoverage(50), true);
        await svc.redetect();
        assert.strictEqual(svc.isCoverageSettled(), true, 'still settled after a post-window not-detected pass');
    });
});

describe('boot detection window reprobe cadence', () => {
  test('a not-detected boot pass reprobes fast and settles once the daemon appears', async () => {
    // Simulate "daemon still starting": every endpoint 503s until healthy=true.
    let healthy = false;
    const server = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (!healthy) { res.writeHead(503); res.end('{\"status\":\"starting\"}'); return; }
      if (req.url === '/v1/health') { res.end('{\"status\":\"ok\"}'); return; }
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
