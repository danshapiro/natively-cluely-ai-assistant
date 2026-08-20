// scripts/lib/modes-live/codexCapture.mjs
//
// Capture the exact Codex CLI request (spawn args/cwd/env-keys/stdin) produced
// by the production LLMHelper -> CodexCliService path, without a network call.
// Used by ModesLivePipelineFixture.test.mjs (fake binary) and by the live
// script (real binary, observe mode).
//
// The capture channel is the CodexCliService request observer:
// `globalThis.__iagoCodexCliRequestObserver`. esbuild bundles a PRIVATE copy of
// CodexCliService into each dist-electron entry point (including LLMHelper.js
// and IntelligenceEngine.js), so a module-level export could never observe the
// copy the answer path actually uses — only a guarded globalThis hook reaches
// every bundled copy in this process.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..');
const require = createRequire(import.meta.url);

export const OBSERVER_GLOBAL = '__iagoCodexCliRequestObserver';

/** A codex-binary double: drains stdin, emits one --json agent_message line, exits 0. */
export function writeFakeCodexBinary(text = '{"ok":true}') {
  const bin = path.join(os.tmpdir(), `iago-codex-fake-${process.pid}-${Math.floor(Math.random() * 1e9)}.sh`);
  const event = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } });
  fs.writeFileSync(bin, `#!/bin/sh\ncat >/dev/null 2>&1 || true\nprintf '%s\\n' '${event.replace(/'/g, `'\\''`)}'\n`, { mode: 0o755 });
  return bin;
}

let llmHelperCtor = null;
function loadLLMHelper() {
  if (!llmHelperCtor) {
    const mod = require(path.join(repoRoot, 'dist-electron', 'electron', 'LLMHelper.js'));
    llmHelperCtor = mod.LLMHelper;
  }
  return llmHelperCtor;
}

/**
 * Drive a real LLMHelper chat through the Codex CLI transport against a fake
 * binary and return the observer capture:
 *   { args, cwd, envKeys, model, usedCliDefaultModel, stdin, binPath, at }
 * `codexConfig.path` is overridden with the fake binary; every other field
 * flows through LLMHelper.setCodexCliConfig -> normalizeConfig untouched.
 */
export async function captureCodexCliArgsFromLLMHelper({ codexConfig, prompt }) {
  const LLMHelper = loadLLMHelper();
  const fakeBin = (codexConfig?.path && codexConfig.path.includes(path.sep)) ? null : writeFakeCodexBinary('{"ok":true}');
  const effectivePath = fakeBin ?? codexConfig.path;
  const llmHelper = new LLMHelper();
  llmHelper.setModel('codex-cli:');
  llmHelper.setCodexCliConfig({ ...codexConfig, path: effectivePath });

  let captured = null;
  const prevObserver = globalThis[OBSERVER_GLOBAL];
  globalThis[OBSERVER_GLOBAL] = (obs) => { captured = obs; };
  try {
    const answer = await llmHelper.chat(prompt, undefined, undefined, 'Return JSON only', true);
    if (!captured) {
      throw new Error(`codex request observer never fired (answer=${JSON.stringify(String(answer).slice(0, 120))})`);
    }
    return captured;
  } finally {
    if (prevObserver === undefined) delete globalThis[OBSERVER_GLOBAL];
    else globalThis[OBSERVER_GLOBAL] = prevObserver;
    if (fakeBin) { try { fs.unlinkSync(fakeBin); } catch { /* best effort */ } }
  }
}
