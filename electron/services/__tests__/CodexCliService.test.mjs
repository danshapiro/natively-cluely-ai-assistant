// Tests run against the esbuild-compiled CodexCliService in dist-electron/.
// Run via: npm run build:electron && node --test electron/services/__tests__/

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const compiledPath = path.resolve(__dirname, '../../../dist-electron/electron/services/CodexCliService.js');
const mod = await import(pathToFileURL(compiledPath).href);
const { CodexCliService, DEFAULT_CODEX_CLI_CONFIG, CODEX_SANDBOX_MODES } = mod;

const registryPath = path.resolve(__dirname, '../../../dist-electron/electron/llm/modelRegistry.js');
const { CODEX } = await import(pathToFileURL(registryPath).href);

// Mock binary that ignores all argv and sleeps 30s — used for in-flight abort/timeout tests.
// /bin/sleep rejects codex's argv, so we need a script that swallows args.
const MOCK_HANG_BIN = path.join(os.tmpdir(), `codex-mock-hang-${process.pid}.sh`);
before(() => {
  fs.writeFileSync(MOCK_HANG_BIN, '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
});
after(() => {
  try { fs.unlinkSync(MOCK_HANG_BIN); } catch {}
});

test('DEFAULT_CODEX_CLI_CONFIG has expected shape', () => {
  assert.equal(DEFAULT_CODEX_CLI_CONFIG.enabled, false);
  assert.equal(DEFAULT_CODEX_CLI_CONFIG.path, 'codex');
  // Config-default assertions sourced from the registry (Task F1) so a future
  // model bump in modelRegistry.ts doesn't require touching this test.
  assert.equal(DEFAULT_CODEX_CLI_CONFIG.model, CODEX.default);
  assert.equal(DEFAULT_CODEX_CLI_CONFIG.fastModel, CODEX.fast);
  assert.equal(DEFAULT_CODEX_CLI_CONFIG.timeoutMs, 60_000);
  assert.equal(DEFAULT_CODEX_CLI_CONFIG.sandboxMode, 'read-only');
});

test('CODEX_SANDBOX_MODES enumerates the three valid modes', () => {
  assert.deepEqual([...CODEX_SANDBOX_MODES], ['read-only', 'workspace-write', 'danger-full-access']);
});

test('normalizeConfig: empty input returns defaults', () => {
  assert.deepEqual(CodexCliService.normalizeConfig({}), DEFAULT_CODEX_CLI_CONFIG);
});

test('normalizeConfig: invalid timeouts fall back to default', () => {
  assert.equal(CodexCliService.normalizeConfig({ timeoutMs: null }).timeoutMs, 60_000);
  assert.equal(CodexCliService.normalizeConfig({ timeoutMs: -1 }).timeoutMs, 60_000);
  assert.equal(CodexCliService.normalizeConfig({ timeoutMs: 0 }).timeoutMs, 60_000);
  assert.equal(CodexCliService.normalizeConfig({ timeoutMs: 'abc' }).timeoutMs, 60_000);
  assert.equal(CodexCliService.normalizeConfig({ timeoutMs: 30_000 }).timeoutMs, 30_000);
});

test('normalizeConfig: whitespace path falls back to default', () => {
  assert.equal(CodexCliService.normalizeConfig({ path: '   ' }).path, 'codex');
  assert.equal(CodexCliService.normalizeConfig({ path: '/usr/local/bin/codex' }).path, '/usr/local/bin/codex');
});

test('normalizeConfig: enabled is coerced to boolean', () => {
  assert.equal(CodexCliService.normalizeConfig({ enabled: 1 }).enabled, true);
  assert.equal(CodexCliService.normalizeConfig({ enabled: 0 }).enabled, false);
  assert.equal(CodexCliService.normalizeConfig({ enabled: 'yes' }).enabled, true);
  assert.equal(CodexCliService.normalizeConfig({ enabled: undefined }).enabled, false);
});

test('normalizeConfig: invalid sandboxMode falls back to read-only', () => {
  assert.equal(CodexCliService.normalizeConfig({ sandboxMode: 'evil' }).sandboxMode, 'read-only');
  assert.equal(CodexCliService.normalizeConfig({ sandboxMode: undefined }).sandboxMode, 'read-only');
});

// SECURITY (incident 2026-07-16): danger-full-access + a stalled tool call
// let Codex force-kill every bash/wsl process on the host. sandboxMode is now
// ALWAYS clamped to read-only for Iago-spawned Codex CLI processes, no matter
// what a caller or persisted settings.json requests.
test('normalizeConfig: legacy sandboxModes (workspace-write, danger-full-access) are clamped to read-only', () => {
  assert.equal(CodexCliService.normalizeConfig({ sandboxMode: 'workspace-write' }).sandboxMode, 'read-only');
  assert.equal(CodexCliService.normalizeConfig({ sandboxMode: 'danger-full-access' }).sandboxMode, 'read-only');
});

test('buildArgs: argv ordering and fixed flags', () => {
  const args = CodexCliService.buildArgs('gpt-5.4');
  assert.equal(args[0], 'exec');
  assert.ok(args.includes('--json'));
  assert.ok(args.includes('--color') && args[args.indexOf('--color') + 1] === 'never');
  assert.ok(args.includes('--skip-git-repo-check'));
  assert.equal(args[args.length - 2], '--model');
  assert.equal(args[args.length - 1], 'gpt-5.4');
});

test('buildArgs: defaults sandbox to read-only', () => {
  const args = CodexCliService.buildArgs('gpt-5.4');
  const idx = args.indexOf('--sandbox');
  assert.notEqual(idx, -1);
  assert.equal(args[idx + 1], 'read-only');
});

// SECURITY (incident 2026-07-16): every Iago-spawned Codex CLI invocation is
// hard-locked to read-only + never-approval + no shell/exec tools, no matter
// what sandboxMode a caller passes. See CodexCliService.buildArgs comment.
test('buildArgs: IGNORES caller-supplied sandboxMode and always forces read-only', () => {
  for (const requested of ['workspace-write', 'danger-full-access', 'read-only', undefined]) {
    const args = CodexCliService.buildArgs('gpt-5.4', [], requested);
    const idx = args.indexOf('--sandbox');
    assert.notEqual(idx, -1);
    assert.equal(args[idx + 1], 'read-only', `sandboxMode="${requested}" should still force read-only`);
  }
});

// codex-cli 0.144.x removed the `--ask-for-approval` flag from `codex exec`
// (rejected at argv parse: "unexpected argument '--ask-for-approval'"). The
// config-layer equivalent, `-c approval_policy="never"`, is still accepted.
// See CodexCliService.buildArgs comment.
test('buildArgs: always emits -c approval_policy="never" and never emits --ask-for-approval', () => {
  const args = CodexCliService.buildArgs('gpt-5.4');
  assert.ok(args.includes('approval_policy="never"'));
  const idx = args.indexOf('approval_policy="never"');
  assert.equal(args[idx - 1], '-c');
  assert.equal(args.indexOf('--ask-for-approval'), -1, 'removed flag must never be emitted (codex-cli 0.144.x rejects it)');
  assert.equal(args.indexOf('--dangerously-bypass-approvals-and-sandbox'), -1);
});

test('buildArgs: always disables shell_tool and unified_exec features', () => {
  const args = CodexCliService.buildArgs('gpt-5.4');
  assert.ok(args.includes('features.shell_tool=false'));
  assert.ok(args.includes('features.unified_exec=false'));
  // Both must be passed via -c (config override), not as bare flags.
  const shellIdx = args.indexOf('features.shell_tool=false');
  const execIdx = args.indexOf('features.unified_exec=false');
  assert.equal(args[shellIdx - 1], '-c');
  assert.equal(args[execIdx - 1], '-c');
});

test('buildArgs: image paths are repeated as --image, empties skipped', () => {
  const args = CodexCliService.buildArgs('gpt-5.4', ['/tmp/a.png', '', '/tmp/b.png']);
  const imageFlags = args.filter(a => a === '--image');
  assert.equal(imageFlags.length, 2);
  assert.ok(args.includes('/tmp/a.png'));
  assert.ok(args.includes('/tmp/b.png'));
});

describe('buildArgs — composite model ids ("#effort")', () => {
  test('splits the composite: --model gets the wire id only', () => {
    const args = CodexCliService.buildArgs('gpt-5.6-luna#max');
    const mi = args.indexOf('--model');
    assert.notEqual(mi, -1);
    assert.equal(args[mi + 1], 'gpt-5.6-luna');
    assert.ok(!args.includes('gpt-5.6-luna#max'), 'composite must never reach argv');
  });

  test('composite effort is emitted and overrides the standalone setting', () => {
    const args = CodexCliService.buildArgs('gpt-5.6-sol#xhigh', [], 'read-only', undefined, 'low');
    assert.ok(args.includes('model_reasoning_effort="xhigh"'));
    assert.ok(!args.includes('model_reasoning_effort="low"'));
  });

  test("standalone 'max' still applies when the id has no suffix", () => {
    const args = CodexCliService.buildArgs('gpt-5.6-sol', [], 'read-only', undefined, 'max');
    assert.ok(args.includes('model_reasoning_effort="max"'));
  });

  test('unknown composite effort is ignored; standalone setting wins', () => {
    const args = CodexCliService.buildArgs('gpt-5.6-sol#banana', [], 'read-only', undefined, 'high');
    const mi = args.indexOf('--model');
    assert.equal(args[mi + 1], 'gpt-5.6-sol');
    assert.ok(args.includes('model_reasoning_effort="high"'));
    assert.ok(!args.some((a) => a.includes('banana')));
  });

  test("every shipped CODEX preset builds a valid argv (wire id + its pinned effort)", () => {
    for (const preset of CODEX.presets) {
      const args = CodexCliService.buildArgs(preset.id);
      const mi = args.indexOf('--model');
      assert.ok(!String(args[mi + 1]).includes('#'), `${preset.id}: wire id must not contain '#'`);
      assert.ok(args.includes(`model_reasoning_effort="${preset.effort}"`), `${preset.id}: effort must be emitted`);
    }
  });

  test("normalizeConfig accepts 'max' for the standalone setting", () => {
    assert.equal(CodexCliService.normalizeConfig({ modelReasoningEffort: 'max' }).modelReasoningEffort, 'max');
  });
});

test('extractText: parses Codex --json delta event stream', () => {
  const sample = [
    '{"type":"thread.started","thread_id":"abc"}',
    '{"type":"agent_message.delta","delta":"Hello"}',
    '{"type":"agent_message.delta","delta":" world"}',
    '{"type":"turn.completed"}',
  ].join('\n');
  assert.equal(CodexCliService.extractText(sample), 'Hello world');
});

test('extractText: passes through plain text untouched', () => {
  assert.equal(CodexCliService.extractText('plain hi'), 'plain hi');
});

test('extractText: strips markdown json fence', () => {
  assert.equal(CodexCliService.extractText('```json\n{"x":1}\n```'), '{"x":1}');
});

test('extractText: lifecycle-only events return empty string', () => {
  assert.equal(
    CodexCliService.extractText('{"type":"turn.started"}\n{"type":"turn.completed"}'),
    '',
  );
});

test('extractText: agent_message item with text payload', () => {
  assert.equal(
    CodexCliService.extractText('{"item":{"type":"agent_message","text":"hi there"}}'),
    'hi there',
  );
});

test('extractText: error item is suppressed', () => {
  assert.equal(
    CodexCliService.extractText('{"item":{"type":"error","message":"boom"}}'),
    '',
  );
});

test('extractText: walks output_text key', () => {
  assert.equal(CodexCliService.extractText('{"output_text":"OK"}'), 'OK');
});

test('extractText: joins content arrays', () => {
  assert.equal(CodexCliService.extractText('{"content":["a","b","c"]}'), 'abc');
});

test('extractText: empty input returns empty', () => {
  assert.equal(CodexCliService.extractText(''), '');
  assert.equal(CodexCliService.extractText('   '), '');
});

test('extractCodexError: pulls message from stringified error envelope', () => {
  const sample = [
    '{"type":"thread.started","thread_id":"abc"}',
    '{"type":"turn.started"}',
    '{"type":"error","message":"{\\"type\\":\\"error\\",\\"status\\":400,\\"error\\":{\\"type\\":\\"invalid_request_error\\",\\"message\\":\\"The \'gpt-5.3-codex-spark\' model is not supported when using Codex with a ChatGPT account.\\"}}"}',
    '{"type":"turn.failed"}',
  ].join('\n');
  const msg = CodexCliService.extractCodexError(sample);
  assert.match(msg, /not supported when using Codex with a ChatGPT account/);
});

test('extractCodexError: returns empty when no error events present', () => {
  const sample = '{"type":"agent_message.delta","delta":"hi"}';
  assert.equal(CodexCliService.extractCodexError(sample), '');
});

test('extractCodexError: handles plain string error message', () => {
  assert.equal(
    CodexCliService.extractCodexError('{"type":"error","message":"network unreachable"}'),
    'network unreachable',
  );
});

test('getCandidatePaths: includes /Applications/Codex.app on macOS', () => {
  const candidates = CodexCliService.getCandidatePaths();
  assert.ok(Array.isArray(candidates));
  assert.ok(candidates.length > 0);
  if (process.platform === 'darwin') {
    assert.ok(candidates.includes('/Applications/Codex.app/Contents/Resources/codex'));
  }
});

test('autoDetectPath: returns null or a real, existing executable file', () => {
  const detected = CodexCliService.autoDetectPath();
  if (detected !== null) {
    const stat = fs.statSync(detected);
    assert.ok(stat.isFile(), `${detected} should be a file`);
    if (process.platform !== 'win32') {
      assert.ok((stat.mode & 0o111) !== 0, `${detected} should be executable`);
    }
  }
});

test('validateExecutable: returns resolvedPath on success', async () => {
  // process.execPath (node itself) is a cross-platform "known good executable
  // that supports --version" stand-in for the POSIX-only /bin/echo. It's
  // always an absolute path (contains path.sep on any OS), so this exercises
  // the first-try success branch without triggering autoDetectPath fallback.
  const r = await CodexCliService.validateExecutable(process.execPath, 2000);
  assert.equal(r.success, true);
  assert.equal(r.resolvedPath, process.execPath);
});

test('validateExecutable: bare unfound name falls back to auto-detection if available', async () => {
  // Use a fake bare name that won't exist; if autoDetectPath finds a real
  // codex on this machine, we should get success. Otherwise, expect failure.
  const r = await CodexCliService.validateExecutable('definitely-not-a-real-binary-xyz', 5000);
  const detected = CodexCliService.autoDetectPath();
  if (detected) {
    assert.equal(r.success, true);
    assert.equal(r.resolvedPath, detected);
  } else {
    assert.equal(r.success, false);
    assert.ok(typeof r.error === 'string');
  }
});

test('validateExecutable: missing binary returns success=false with error string', async () => {
  // Must be an absolute path built with the platform's own separator so
  // validateExecutable's "looksBare" check (input.includes(path.sep)) is
  // false on every OS \u2014 otherwise Windows treats a POSIX-style '/nonexistent/...'
  // path as bare (no '\\') and falls back to autoDetectPath(), which can find
  // a real installed codex.cmd and turn this into a false success.
  const missingPath = path.join(os.tmpdir(), 'iago-test-does-not-exist-xyz', 'codex-bin');
  const r = await CodexCliService.validateExecutable(missingPath, 2000);
  assert.equal(r.success, false);
  assert.equal(typeof r.error, 'string');
  assert.ok(r.error.length > 0);
});

test('validateExecutable: real --version-capable binary returns success=true', async () => {
  // process.execPath (node itself) instead of POSIX-only /bin/echo: cross-platform,
  // and immune to autoDetectPath() masking a bad path on machines with codex installed.
  const r = await CodexCliService.validateExecutable(process.execPath, 2000);
  assert.equal(r.success, true);
});

test('run: timeout is enforced (binary outlives timeoutMs)', async () => {
  const t0 = Date.now();
  await assert.rejects(
    () => CodexCliService.run(MOCK_HANG_BIN, { prompt: '', model: 'm', timeoutMs: 500 }),
    err => /timed out/i.test(err.message),
  );
  assert.ok(Date.now() - t0 < 2500);
});

test('run: AbortSignal pre-aborted rejects without spawning', async () => {
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => CodexCliService.run(MOCK_HANG_BIN, { prompt: '', model: 'm', timeoutMs: 60_000, signal: ac.signal }),
    err => /aborted/i.test(err.message),
  );
});

test('run: AbortSignal aborts an in-flight call quickly', async () => {
  const ac = new AbortController();
  const promise = CodexCliService.run(MOCK_HANG_BIN, { prompt: '', model: 'm', timeoutMs: 60_000, signal: ac.signal });
  setTimeout(() => ac.abort(), 150);
  const t0 = Date.now();
  await assert.rejects(promise, err => /aborted/i.test(err.message));
  assert.ok(Date.now() - t0 < 2000);
});

test('stream: AbortSignal pre-aborted throws on first iteration', async () => {
  const ac = new AbortController();
  ac.abort();
  const gen = CodexCliService.stream(MOCK_HANG_BIN, { prompt: '', model: 'm', timeoutMs: 60_000, signal: ac.signal });
  await assert.rejects(async () => {
    for await (const _ of gen) { /* drain */ }
  }, err => /aborted/i.test(err.message));
});

test('stream: AbortSignal aborts an in-flight stream and returns without throwing', async () => {
  const ac = new AbortController();
  const gen = CodexCliService.stream(MOCK_HANG_BIN, { prompt: '', model: 'm', timeoutMs: 60_000, signal: ac.signal });
  setTimeout(() => ac.abort(), 150);
  const t0 = Date.now();
  // After abort the generator should complete without throwing (partials surfaced as-is).
  for await (const _ of gen) { /* drain */ }
  assert.ok(Date.now() - t0 < 2000);
});

// ── Live-verifier preflight seam (scripts/verify-modes-live-pipeline.mjs) ────
// The verifier captures the exact Codex request packet by THROWING from
// __iagoCodexCliRequestObserver (pre-spawn abort). The spawn workdir was
// created before the observer ran, so every preflight capture leaked an empty
// iago-codex-* temp dir. The observer abort must leave no directory behind.
test('a throwing request observer aborts pre-spawn WITHOUT leaking the spawn workdir', async () => {
  const OBSERVER = '__iagoCodexCliRequestObserver';
  const SENTINEL = 'iago-test-preflight-abort';
  const listSpawnDirs = () => fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('iago-codex-'));
  const prev = globalThis[OBSERVER];
  let observations = 0;
  globalThis[OBSERVER] = () => { observations += 1; throw new Error(SENTINEL); };
  try {
    // collect() path (run() delegates to collect()).
    const beforeCollect = new Set(listSpawnDirs());
    await assert.rejects(
      () => CodexCliService.run(MOCK_HANG_BIN, { prompt: 'p', model: 'm', timeoutMs: 60_000 }),
      err => err.message.includes(SENTINEL),
    );
    assert.equal(observations, 1, 'observer fired exactly once for collect()');
    assert.deepEqual(listSpawnDirs().filter(d => !beforeCollect.has(d)), [],
      'collect() must not leave its spawn workdir behind when the observer aborts pre-spawn');

    // stream() path.
    const beforeStream = new Set(listSpawnDirs());
    await assert.rejects(async () => {
      for await (const _ of CodexCliService.stream(MOCK_HANG_BIN, { prompt: 'p', model: 'm', timeoutMs: 60_000 })) { /* drain */ }
    }, err => err.message.includes(SENTINEL));
    assert.equal(observations, 2, 'observer fired exactly once for stream()');
    assert.deepEqual(listSpawnDirs().filter(d => !beforeStream.has(d)), [],
      'stream() must not leave its spawn workdir behind when the observer aborts pre-spawn');
  } finally {
    if (prev === undefined) delete globalThis[OBSERVER];
    else globalThis[OBSERVER] = prev;
  }
});
