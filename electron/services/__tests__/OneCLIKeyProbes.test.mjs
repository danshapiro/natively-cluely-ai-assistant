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
