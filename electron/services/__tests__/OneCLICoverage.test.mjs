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
