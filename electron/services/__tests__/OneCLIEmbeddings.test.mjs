import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EmbeddingProviderResolver } from '../../../dist-electron/electron/rag/EmbeddingProviderResolver.js';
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

test('gateway-only boot resolves OpenAI before starting a local embedding server', async t => {
  let covered = false;
  const openaiGateway = {
    async awaitCoverage(timeout) {
      assert.ok(timeout > 0 && Number.isFinite(timeout));
      covered = true;
    },
    isProviderRouted(provider) { return covered && provider === 'openai'; },
  };
  const start = t.mock.fn();
  t.mock.method(EmbeddingProviderResolver, 'probeAvailable', async () => true);
  const selected = await EmbeddingProviderResolver.resolve({ openaiGateway, prepareOllama: start });
  assert.equal(selected.name, 'openai');
  assert.equal(start.mock.callCount(), 0);
});
