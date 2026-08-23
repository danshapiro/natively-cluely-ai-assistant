// electron/llm/__tests__/ManualScopeMixedGroundingNonStreaming.test.mjs
//
// Non-streaming twin of ManualScopeMixedGrounding.test.mjs. The non-streaming
// provider path (LLMHelper.chatWithGemini — used by generateSuggestion when
// Codex CLI is enabled and by the gemini-chat IPC surface) implemented scope
// denial as a WHOLE-CONTEXT drop (`shouldOmitContext ? undefined : context`):
// denying documents also removed the allowed mode prompts and transcript (and
// vice versa) — silently ungrounding cloud answers and contradicting the
// additive per-layer scope contract that _streamChatInner already honors.
//
// Behavioral, sentinel-based (same harness as the streaming twin): drives the
// REAL LLMHelper.chatWithGemini from an isolated tsc-emitted tree (the bundled
// dist copy inlines ModesManager) and captures the outbound payload at the
// custom-provider execution seam.
//
// Context shapes mirror production: tagged mode prompt/document blocks
// (PromptAssembler) + SessionTracker production transcript lines
// ([INTERVIEWER]: / [ME]: / [ASSISTANT (PREVIOUS SUGGESTION)]:).
//
// Run: node --test electron/llm/__tests__/ManualScopeMixedGroundingNonStreaming.test.mjs

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const require = createRequire(import.meta.url);

let isolatedDistDir = null;
const distDir = (() => {
  const bundledLLMHelper = path.resolve(repoRoot, 'dist-electron/electron/LLMHelper.js');
  const isBundled = fs.existsSync(bundledLLMHelper) &&
    fs.readFileSync(bundledLLMHelper, 'utf8').includes('init_ModesManager');
  if (!isBundled) return path.resolve(repoRoot, 'dist-electron');

  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'scopemix-ns-dist-'));
  isolatedDistDir = target;
  fs.symlinkSync(
    path.join(repoRoot, 'node_modules'),
    path.join(target, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  try {
    execSync(`node node_modules/.bin/tsc -p electron/tsconfig.json --outDir ${target}`, {
      cwd: repoRoot,
      stdio: 'pipe',
    });
  } catch (_tscErr) {
    // tsc reports pre-existing type errors elsewhere but still emits artifacts.
  }
  if (!fs.existsSync(path.join(target, 'electron/LLMHelper.js'))) {
    throw new Error('tsc emission failed — LLMHelper.js missing from isolated tree');
  }
  return target;
})();

const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'scopemix-ns-userdata-'));
const electronStub = {
  app: {
    isReady: () => true,
    getPath: name => (name === 'userData' ? tmpUserData : os.tmpdir()),
    getName: () => 'iago-test',
    getVersion: () => '0.0.0-test',
  },
  shell: { openPath: async () => '' },
  ipcMain: { on: () => {}, handle: () => {}, removeAllListeners: () => {} },
  BrowserWindow: { getAllWindows: () => [] },
};
const electronStubModule = new Module('electron');
electronStubModule.exports = electronStub;
electronStubModule.loaded = true;
require.cache.electron = electronStubModule;
try { require.cache[require.resolve('electron')] = electronStubModule; } catch { /* no on-disk electron in this env */ }

const { LLMHelper } = require(path.resolve(distDir, 'electron/LLMHelper.js'));

after(() => {
  if (isolatedDistDir) fs.rmSync(isolatedDistDir, { recursive: true, force: true });
});

// Mixed-layer context exactly as generateSuggestion assembles it: guarded mode
// prompt blocks + pinned documents + the production conversation transcript.
const MODE_SYSTEM_BLOCK = [
  '<active_mode_system_prompt>',
  '  <mode_prompt_guard>guard</mode_prompt_guard>',
  '  <text>MODE_SYSTEM_NS_SENTINEL</text>',
  '</active_mode_system_prompt>',
].join('\n');
const PINNED_BLOCK = '<active_mode_pinned_documents>\nPINNED_NS_SENTINEL\n</active_mode_pinned_documents>';
const TRANSCRIPT_LINES = [
  '[INTERVIEWER]: Tell me about INTERVIEWER_NS_SENTINEL.',
  '[ME]: My ME_NS_SENTINEL project.',
  '[ASSISTANT (PREVIOUS SUGGESTION)]: Mention PRIOR_NS_SENTINEL.',
].join('\n');
const MIXED_CONTEXT = [MODE_SYSTEM_BLOCK, PINNED_BLOCK, TRANSCRIPT_LINES].join('\n\n');

// Drives chatWithGemini to the custom-provider execution seam and captures the
// outbound payload. Ollama unselected (this is the cloud path); the seam
// replaces executeCustomProvider so no network happens.
async function captureNonStreaming(scopePolicy, context = MIXED_CONTEXT) {
  const helper = new LLMHelper(undefined, false);
  helper.getProviderScopePolicy = () => scopePolicy;
  helper.customProvider = { id: 'spy-provider', name: 'spy', curlCommand: 'noop' };
  const captured = [];
  helper.executeCustomProvider = async (_curl, combinedMessage, _systemPrompt, _raw, ctx) => {
    captured.push({ combinedMessage, ctx });
    return 'NS_OK';
  };
  const result = await helper.chatWithGemini('What should I say next?', undefined, context, true);
  return { result, outbound: captured[0]?.combinedMessage ?? '', ctxParam: captured[0]?.ctx ?? '' };
}

describe('non-streaming cloud path drops ONLY the denied scope layers (additive scope controls)', () => {
  test('documents denied + transcript allowed: mode prompts + transcript reach the provider, documents do not', async () => {
    const { result, outbound, ctxParam } = await captureNonStreaming({ documents: false });
    assert.equal(result, 'NS_OK');
    assert.match(outbound, /MODE_SYSTEM_NS_SENTINEL/, 'mode prompt blocks are mode content — never dropped by a data-scope control');
    assert.match(outbound, /INTERVIEWER_NS_SENTINEL/, 'allowed transcript layer must survive a documents-only denial');
    assert.match(outbound, /ME_NS_SENTINEL/, 'allowed transcript layer must survive a documents-only denial');
    assert.match(outbound, /PRIOR_NS_SENTINEL/, 'allowed prior-suggestion layer must survive a documents-only denial');
    assert.doesNotMatch(outbound, /PINNED_NS_SENTINEL/, 'denied pinned documents must not reach the cloud');
    assert.doesNotMatch(ctxParam, /PINNED_NS_SENTINEL/, 'denied layer must not leak via the raw context parameter either');
  });

  test('transcript denied: production transcript lines dropped, mode prompts + documents + prior suggestions retained', async () => {
    const { result, outbound } = await captureNonStreaming({ transcript: false });
    assert.equal(result, 'NS_OK');
    assert.doesNotMatch(outbound, /INTERVIEWER_NS_SENTINEL/, 'denied transcript layer must not reach the cloud');
    assert.doesNotMatch(outbound, /ME_NS_SENTINEL/, 'denied transcript layer must not reach the cloud');
    assert.match(outbound, /MODE_SYSTEM_NS_SENTINEL/, 'mode prompt blocks must survive a transcript-only denial');
    assert.match(outbound, /PINNED_NS_SENTINEL/, 'allowed documents layer must survive a transcript-only denial');
    assert.match(outbound, /PRIOR_NS_SENTINEL/, 'allowed prior-suggestion layer must survive a transcript-only denial');
  });

  test('prior_assistant_responses denied: production prior-suggestion lines dropped, transcript + mode prompts retained', async () => {
    const { result, outbound } = await captureNonStreaming({ prior_assistant_responses: false });
    assert.equal(result, 'NS_OK');
    assert.doesNotMatch(outbound, /PRIOR_NS_SENTINEL/, 'denied prior-suggestion layer must not reach the cloud');
    assert.match(outbound, /INTERVIEWER_NS_SENTINEL/, 'allowed transcript layer must survive a prior-only denial');
    assert.match(outbound, /MODE_SYSTEM_NS_SENTINEL/, 'mode prompt blocks must survive a prior-only denial');
    assert.match(outbound, /PINNED_NS_SENTINEL/, 'allowed documents layer must survive a prior-only denial');
  });

  test('all content scopes denied: only mode content (prompts) reaches the provider', async () => {
    const { result, outbound } = await captureNonStreaming({ documents: false, transcript: false, prior_assistant_responses: false });
    assert.equal(result, 'NS_OK');
    assert.match(outbound, /MODE_SYSTEM_NS_SENTINEL/, 'mode prompts have no scope toggle — they are the grounding contract minimum');
    assert.doesNotMatch(outbound, /PINNED_NS_SENTINEL/);
    assert.doesNotMatch(outbound, /INTERVIEWER_NS_SENTINEL/);
    assert.doesNotMatch(outbound, /ME_NS_SENTINEL/);
    assert.doesNotMatch(outbound, /PRIOR_NS_SENTINEL/);
  });

  test('no scopes denied (control): every layer reaches the provider', async () => {
    const { result, outbound } = await captureNonStreaming({});
    assert.equal(result, 'NS_OK');
    assert.match(outbound, /MODE_SYSTEM_NS_SENTINEL/);
    assert.match(outbound, /PINNED_NS_SENTINEL/);
    assert.match(outbound, /INTERVIEWER_NS_SENTINEL/);
    assert.match(outbound, /ME_NS_SENTINEL/);
    assert.match(outbound, /PRIOR_NS_SENTINEL/);
  });

  test('unmarked conversation context with transcript denied is still dropped entirely (regression guard: retention must not leak)', async () => {
    const { result, outbound } = await captureNonStreaming({ transcript: false }, 'my manager asked about ROADMAP_SENTINEL yesterday');
    assert.equal(result, 'NS_OK');
    assert.doesNotMatch(outbound, /ROADMAP_SENTINEL/, 'unmarked transcript material must never ride a transcript-denied cloud payload');
  });

  // Round-9 finding (Minor): the transcript-denied retention parser ended an
  // allowed outer block at the FIRST closing tag of ANY name. Mode prompt
  // blocks (</text>, </mode_prompt_guard>) and production pinned-document
  // blocks (</document>) contain NESTED closing tags, so retention stopped
  // early and the outer closing tag was dropped — malformed, unbalanced
  // grounding boundaries rode the transcript-denied non-streaming dispatch.
  test('transcript denied: retained mode/document blocks are well-formed (balanced XML tags — actual nesting check, not sentinel presence only)', async () => {
    // Production pinned-document shape: a nested <document>…</document>
    // wrapper inside the outer pinned-documents block.
    const nestedPinned = [
      '<active_mode_pinned_documents>',
      '  <document>',
      'PINNED_NESTED_NS_SENTINEL',
      '  </document>',
      '</active_mode_pinned_documents>',
    ].join('\n');
    const context = [MODE_SYSTEM_BLOCK, nestedPinned, TRANSCRIPT_LINES].join('\n\n');
    const { result, outbound } = await captureNonStreaming({ transcript: false }, context);
    assert.equal(result, 'NS_OK');
    const opensOf = (tag) => (outbound.match(new RegExp(`<${tag}(?=[\\s/>])`, 'g')) || []).length;
    const closesOf = (tag) => (outbound.match(new RegExp(`</${tag}\\s*>`, 'g')) || []).length;
    assert.ok(
      opensOf('active_mode_system_prompt') >= 1 &&
      opensOf('active_mode_system_prompt') === closesOf('active_mode_system_prompt'),
      `the retained mode system prompt block must keep its MATCHING closing tag — nested </text>/</mode_prompt_guard> must not end retention early (opens=${opensOf('active_mode_system_prompt')} closes=${closesOf('active_mode_system_prompt')})`,
    );
    assert.ok(
      opensOf('active_mode_pinned_documents') >= 1 &&
      opensOf('active_mode_pinned_documents') === closesOf('active_mode_pinned_documents'),
      `the retained pinned documents block must keep its MATCHING closing tag — nested </document> must not end retention early (opens=${opensOf('active_mode_pinned_documents')} closes=${closesOf('active_mode_pinned_documents')})`,
    );
    assert.match(outbound, /MODE_SYSTEM_NS_SENTINEL/);
    assert.match(outbound, /PINNED_NESTED_NS_SENTINEL/);
    assert.match(outbound, /PRIOR_NS_SENTINEL/, 'allowed prior-suggestion layer still survives');
    assert.doesNotMatch(outbound, /INTERVIEWER_NS_SENTINEL/, 'denied transcript layer still never rides the cloud packet');
  });

  test('unmarked conversation context without denials flows unchanged (control)', async () => {
    const { result, outbound } = await captureNonStreaming({}, 'my manager asked about ROADMAP_SENTINEL yesterday');
    assert.equal(result, 'NS_OK');
    assert.match(outbound, /ROADMAP_SENTINEL/);
  });
});

// Round-8 finding (Major): the SMART DYNAMIC FALLBACK router received
// `dataScopes` inferred from the ORIGINAL pre-strip payload. After the
// additive per-layer rebuild produced cloudContext/cloudUserContent with the
// denied layers already excised, the router was still told the packet
// contained the denied scope — so it disabled EVERY cloud provider and the
// request returned "No AI providers configured" instead of sending the
// allowed layers. The router must see the truth of what will egress: the
// scopes of the STRIPPED payload actually being dispatched.
describe('fallback router is given the scopes of the STRIPPED outbound packet, not the pre-strip original', () => {
  // Default Gemini config: only the Gemini client set; the request falls
  // through direct routing to the ProviderRouter fallback. The capture seam
  // replaces tryGenerateResponse (the Gemini rung executor) so the exact
  // cloud-bound combined message is asserted and no network happens.
  async function captureFallback(scopePolicy, { withGemini = true } = {}) {
    const helper = new LLMHelper(undefined, false);
    helper.getProviderScopePolicy = () => scopePolicy;
    if (withGemini) helper.client = {}; // truthy: hasGemini availability
    const captured = [];
    helper.tryGenerateResponse = async (fullMessage) => {
      captured.push(fullMessage);
      return 'CLOUD_OK';
    };
    const result = await helper.chatWithGemini('What should I say next?', undefined, MIXED_CONTEXT, true);
    return { result, outbound: captured[0] ?? '' };
  }

  test('documents denied + transcript allowed, default Gemini config: a cloud provider IS selected and receives the stripped packet', async () => {
    const { result, outbound } = await captureFallback({ documents: false });
    assert.equal(result, 'CLOUD_OK', 'an allowed-layer-only request must still route to a cloud provider — not dead-end as "No AI providers configured"');
    assert.match(outbound, /MODE_SYSTEM_NS_SENTINEL/, 'mode prompts reach the cloud provider');
    assert.match(outbound, /INTERVIEWER_NS_SENTINEL/, 'allowed transcript layer reaches the cloud provider');
    assert.match(outbound, /ME_NS_SENTINEL/, 'allowed transcript layer reaches the cloud provider');
    assert.doesNotMatch(outbound, /PINNED_NS_SENTINEL/, 'denied pinned documents must never ride the cloud packet');
  });

  // Round-9 finding (Major, converse of the round-8 fix): after the additive
  // per-layer strip, cloudOutboundScopes re-added 'transcript' unconditionally
  // whenever ANY allowed context remained. With transcript denied but a
  // permitted mode prompt/document present, the router saw the STRIPPED packet
  // as transcript-bearing and disabled every cloud provider — dead-ending an
  // allowed-layer-only request instead of sending the stripped packet. The
  // router's scope view must reflect the layers the stripped payload ACTUALLY
  // carries: transcript only when a transcript layer survived the strip.
  test('transcript denied + mode prompts/documents allowed, default Gemini config: a cloud provider IS selected and receives the stripped packet (no transcript lines)', async () => {
    const { result, outbound } = await captureFallback({ transcript: false });
    assert.equal(result, 'CLOUD_OK', 'an allowed-layer-only request must still route to a cloud provider — not dead-end as "No AI providers configured"');
    assert.match(outbound, /MODE_SYSTEM_NS_SENTINEL/, 'mode prompts are mode content — they survive a transcript-only denial and must reach the cloud provider');
    assert.match(outbound, /PINNED_NS_SENTINEL/, 'the allowed documents layer survives a transcript-only denial and must reach the cloud provider');
    assert.match(outbound, /PRIOR_NS_SENTINEL/, 'the allowed prior-suggestion layer survives a transcript-only denial');
    assert.doesNotMatch(outbound, /INTERVIEWER_NS_SENTINEL/, 'the denied transcript layer must never ride the cloud packet');
    assert.doesNotMatch(outbound, /ME_NS_SENTINEL/, 'the denied transcript layer must never ride the cloud packet');
  });

  test('all content scopes denied + NO providers configured: "No AI providers configured" message preserved', async () => {
    const { result, outbound } = await captureFallback(
      { documents: false, transcript: false, prior_assistant_responses: false, screenshots: false },
      { withGemini: false },
    );
    assert.equal(outbound, '', 'no provider rung may execute when nothing is configured');
    assert.match(result, /No AI providers configured/, 'the no-providers guidance message is unchanged');
  });
});
