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
