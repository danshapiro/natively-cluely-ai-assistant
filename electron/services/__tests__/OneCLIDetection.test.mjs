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
