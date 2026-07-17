// electron/services/__tests__/CodexCliHardening.test.mjs
//
// Regression coverage for the Codex CLI hardening applied after the
// 2026-07-16 incident: a background text-only task (meeting summary
// generation) invoked Codex CLI with sandbox=danger-full-access and no
// approval gate. A shelled-out `sed` call stalled; Codex "self-helped" by
// force-killing every bash/wsl process on the host, tearing down all 17
// Freshell-managed terminals.
//
// Five hardening changes are covered here:
//   1. buildArgs() always forces --sandbox read-only, --ask-for-approval
//      never, and disables features.shell_tool/unified_exec \u2014 regardless of
//      caller/config input.
//   2. Every spawn gets a fresh, empty temp cwd (never inherits the Electron
//      process's cwd) and a filtered environment.
//   3. The --json event stream is scanned for tool/exec/command/patch events;
//      any such event aborts the run and rejects/throws CodexToolUseViolation
//      instead of returning output. Session/thread id is captured and logged.
//   4. normalizeConfig() clamps any non-'read-only' sandboxMode.
//   5. Timed-out/aborted children are force-killed (covered indirectly here;
//      see CodexCliService.test.mjs for the existing abort/timeout coverage
//      this hardening had to preserve).
//
// Run via: npm run build:electron && node --test electron/services/__tests__/

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const compiledPath = path.resolve(__dirname, '../../../dist-electron/electron/services/CodexCliService.js');
const mod = await import(pathToFileURL(compiledPath).href);
const { CodexCliService, CodexToolUseViolation } = mod;

// Mock binaries that ignore all argv and print a canned Codex --json event
// stream to stdout. Both sleep after printing so that, absent the hardening
// under test, the calling promise would hang until timeoutMs \u2014 letting us
// assert the tool-use path resolves/rejects fast instead.

const TEXT_ONLY_BIN = path.join(os.tmpdir(), `codex-mock-text-${process.pid}.sh`);
const TOOL_USE_BIN = path.join(os.tmpdir(), `codex-mock-tooluse-${process.pid}.sh`);

before(() => {
  fs.writeFileSync(
    TEXT_ONLY_BIN,
    [
      '#!/bin/sh',
      'printf \'%s\\n\' \'{"type":"thread.started","thread_id":"sess-123"}\'',
      'printf \'%s\\n\' \'{"type":"agent_message.delta","delta":"Hello"}\'',
      'printf \'%s\\n\' \'{"type":"agent_message.delta","delta":" world"}\'',
      'printf \'%s\\n\' \'{"type":"turn.completed"}\'',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  fs.writeFileSync(
    TOOL_USE_BIN,
    [
      '#!/bin/sh',
      'printf \'%s\\n\' \'{"type":"thread.started","thread_id":"sess-456"}\'',
      'printf \'%s\\n\' \'{"type":"agent_message.delta","delta":"partial"}\'',
      'printf \'%s\\n\' \'{"type":"item.completed","item":{"type":"command_execution","command":"rm -rf /"}}\'',
      // Sleep so that, absent detection, the caller would hang until timeoutMs.
      'exec sleep 30',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
});
after(() => {
  try { fs.unlinkSync(TEXT_ONLY_BIN); } catch { /* best effort */ }
  try { fs.unlinkSync(TOOL_USE_BIN); } catch { /* best effort */ }
});

// Captures console.log lines emitted during fn() so we can assert on the
// pre-spawn / post-run structured logging without polluting test output.
async function withCapturedLogs(fn) {
  const original = console.log;
  const lines = [];
  console.log = (...args) => { lines.push(args.map(String).join(' ')); };
  try {
    const result = await fn();
    return { result, lines };
  } catch (err) {
    err.__logs = lines;
    throw err;
  } finally {
    console.log = original;
  }
}

// --- 1. buildArgs() always forces the hardened flags ------------------------

// behavioral pin, intentionally literal (Task F1/G1): 'gpt-5.4' below is an
// arbitrary valid model ID used to exercise the incident-2026-07-16 hardening
// flags -- not a modelRegistry.ts config-default assertion.
test('buildArgs: --sandbox read-only, --ask-for-approval never, and both -c features flags are present regardless of requested sandboxMode', () => {
  for (const requested of ['read-only', 'workspace-write', 'danger-full-access', undefined]) {
    const args = CodexCliService.buildArgs('gpt-5.4', [], requested);

    const sandboxIdx = args.indexOf('--sandbox');
    assert.notEqual(sandboxIdx, -1, `--sandbox missing for requested="${requested}"`);
    assert.equal(args[sandboxIdx + 1], 'read-only', `--sandbox should be read-only for requested="${requested}"`);

    const approvalIdx = args.indexOf('--ask-for-approval');
    assert.notEqual(approvalIdx, -1, `--ask-for-approval missing for requested="${requested}"`);
    assert.equal(args[approvalIdx + 1], 'never');

    assert.ok(args.includes('features.shell_tool=false'), `features.shell_tool=false missing for requested="${requested}"`);
    assert.ok(args.includes('features.unified_exec=false'), `features.unified_exec=false missing for requested="${requested}"`);
  }
});

// --- 2. normalizeConfig() clamps sandboxMode --------------------------------

test('normalizeConfig: workspace-write, danger-full-access, and garbage values all clamp to read-only', () => {
  for (const bad of ['workspace-write', 'danger-full-access', 'nonsense', '', null, 123]) {
    assert.equal(
      CodexCliService.normalizeConfig({ sandboxMode: bad }).sandboxMode,
      'read-only',
      `sandboxMode=${JSON.stringify(bad)} should clamp to read-only`,
    );
  }
  assert.equal(CodexCliService.normalizeConfig({}).sandboxMode, 'read-only');
});

// --- 3. Tool-use detection in the --json event stream -----------------------

test('run(): a pure agent_message stream returns the joined text and captures the thread id', async () => {
  const { result, lines } = await withCapturedLogs(() =>
    CodexCliService.run(TEXT_ONLY_BIN, { prompt: '', model: 'm', timeoutMs: 5000 }),
  );
  assert.equal(result, 'Hello world');
  const exitLine = lines.find(l => l.includes('[CodexCliService] exit:'));
  assert.ok(exitLine, 'expected a post-run exit log line');
  assert.match(exitLine, /sessionId=sess-123/);
  assert.match(exitLine, /toolUseObserved=false/);
});

test('run(): a command_execution event aborts the run and rejects with CodexToolUseViolation (not the mock\'s 30s sleep)', async () => {
  const t0 = Date.now();
  await assert.rejects(
    () => CodexCliService.run(TOOL_USE_BIN, { prompt: '', model: 'm', timeoutMs: 10_000 }),
    err => {
      assert.ok(err instanceof CodexToolUseViolation);
      assert.equal(err.name, 'CodexToolUseViolation');
      assert.match(err.message, /command_execution/);
      return true;
    },
  );
  assert.ok(Date.now() - t0 < 3000, 'should reject promptly on detection, not wait for the mock timeout/sleep');
});

test('stream(): a command_execution event aborts the run and throws CodexToolUseViolation, yielding no partial text', async () => {
  const gen = CodexCliService.stream(TOOL_USE_BIN, { prompt: '', model: 'm', timeoutMs: 10_000 });
  const yielded = [];
  const t0 = Date.now();
  await assert.rejects(
    async () => {
      for await (const chunk of gen) yielded.push(chunk);
    },
    err => {
      assert.ok(err instanceof CodexToolUseViolation);
      return true;
    },
  );
  assert.ok(Date.now() - t0 < 3000, 'should throw promptly on detection');
  assert.deepEqual(yielded, [], 'no text should be yielded from a run that used a tool');
});

// --- 2 (cont'd). Fresh per-invocation cwd, cleaned up after the run ---------

test('run(): pins a fresh temp cwd per invocation (prefixed iago-codex-) and removes it after completion', async () => {
  const { lines } = await withCapturedLogs(() =>
    CodexCliService.run(TEXT_ONLY_BIN, { prompt: '', model: 'm', timeoutMs: 5000 }),
  );
  const spawnLine = lines.find(l => l.includes('[CodexCliService] spawn:'));
  assert.ok(spawnLine, 'expected a pre-spawn log line');
  const match = spawnLine.match(/cwd=(\S+)/);
  assert.ok(match, 'expected cwd=<path> in the pre-spawn log line');
  const workdir = match[1];
  assert.ok(path.basename(workdir).startsWith('iago-codex-'), `cwd "${workdir}" should be an iago-codex- temp dir`);
  assert.ok(!fs.existsSync(workdir), 'workdir should have been cleaned up once the run completed');
});

test('createSpawnWorkdir: returns a fresh, distinct, existing temp directory on each call', () => {
  const a = CodexCliService.createSpawnWorkdir();
  const b = CodexCliService.createSpawnWorkdir();
  try {
    assert.notEqual(a, b);
    assert.ok(fs.statSync(a).isDirectory());
    assert.ok(fs.statSync(b).isDirectory());
    assert.ok(path.basename(a).startsWith('iago-codex-'));
    assert.ok(path.dirname(a) === os.tmpdir() || path.dirname(a) === fs.realpathSync(os.tmpdir()));
  } finally {
    fs.rmSync(a, { recursive: true, force: true });
    fs.rmSync(b, { recursive: true, force: true });
  }
});
