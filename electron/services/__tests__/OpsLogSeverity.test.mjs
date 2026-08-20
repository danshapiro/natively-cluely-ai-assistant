// electron/services/__tests__/OpsLogSeverity.test.mjs
//
// opsLog is the structured JSONL/severity logging path for new product
// operational logs (the plan's delta-logging bar: no new product console.*).
// Proves, against the real TelemetryService file sink: (1) every record lands
// as a JSONL line, (2) severity is present as `status`, (3) free-text-keyed
// properties are redacted and no raw error message text escapes.
//
// Note on the harness: esbuild bundles each dist entry's imports, so the
// opsLog.js bundle holds TelemetryService with its default cwd-relative sink.
// chdir to a temp dir BEFORE importing opsLog so the sink lands there (this
// file has its own runner process — the cwd change cannot leak).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
function distUrl(rel) { return pathToFileURL(path.resolve(repoRoot, 'dist-electron', rel)).href; }

test('opsLog writes JSONL records with status severity through the real telemetry sink', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iago-opslog-'));
  process.chdir(dir);
  const { opsLog, opsErrorClass } = await import(distUrl('electron/services/telemetry/opsLog.js'));
  opsLog({ event: 'ops_log_selftest', severity: 'error', properties: { component: 'selftest', errorClass: 'TypeError' } });
  opsLog({ event: 'ops_log_selftest', severity: 'warn', properties: { component: 'selftest', errorMessage: 'raw user secret text here' } });

  const logFile = path.join(dir, 'logs', 'telemetry.jsonl');
  assert.ok(fs.existsSync(logFile), 'local JSONL sink file written');
  const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const mine = lines.filter((r) => r.name === 'ops_log_selftest');
  assert.equal(mine.length, 2);
  assert.equal(mine[0].status, 'error', 'severity rides the record as status');
  assert.equal(mine[1].status, 'warn', 'severity rides the record as status');
  assert.equal(mine[0].properties.component, 'selftest');
  assert.equal(mine[0].properties.errorClass, 'TypeError');
  assert.ok(mine[0].timestamp, 'structured timestamp present');

  // Sanitizer + error-class discipline: free-text-keyed values are redacted.
  assert.notEqual(mine[1].properties.errorMessage, 'raw user secret text here', 'free-text property redacted');
  assert.equal(opsErrorClass(new TypeError('user secret text here')), 'TypeError');
});
