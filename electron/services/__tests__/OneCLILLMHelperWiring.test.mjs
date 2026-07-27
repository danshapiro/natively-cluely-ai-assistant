import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');
const source = fs.readFileSync(path.join(root, 'electron/LLMHelper.ts'), 'utf8');

function methodBody(name) {
  const start = source.indexOf(`${name}(`);
  assert.ok(start >= 0, `${name} should exist in LLMHelper`);
  // Slice a generous window; guard regexes below anchor within it.
  return source.slice(start, start + 2000);
}

test('all four cloud providers have gateway-aware rebuild methods', () => {
  for (const name of ['rebuildOpenaiClient', 'rebuildClaudeClient', 'rebuildGroqClient', 'rebuildDeepseekClient']) {
    assert.ok(source.includes(`private ${name}(`), `${name} missing`);
  }
});

test('gateway routing takes precedence over stored keys, and the placeholder is only used behind isProviderRouted', () => {
  const openai = methodBody('private rebuildOpenaiClient');
  assert.match(openai, /isProviderRouted\('openai'\)/);
  assert.match(openai, /ONECLI_PLACEHOLDER_KEY/);
  // The gateway branch must come BEFORE the stored-key branch.
  assert.ok(
    openai.indexOf('ONECLI_PLACEHOLDER_KEY') < openai.indexOf('this.openaiApiKey'),
    'gateway branch must precede stored-key branch (gateway-first precedence)',
  );
  const claude = methodBody('private rebuildClaudeClient');
  assert.match(claude, /isProviderRouted\('claude'\)/);
  const deepseek = methodBody('private rebuildDeepseekClient');
  assert.match(deepseek, /isProviderRouted\('deepseek'\)/);
  assert.match(deepseek, /DEEPSEEK_BASE_URL/); // baseURL preserved in BOTH branches
  const groq = methodBody('private rebuildGroqClient');
  assert.match(groq, /isProviderRouted\('groq'\)/);
  assert.match(groq, /httpAgent/); // groq-sdk uses httpAgent, not fetchOptions
});

test('OpenAI-style gateway clients pass BOTH the gateway fetch and the dispatcher', () => {
  const openai = methodBody('private rebuildOpenaiClient');
  assert.match(openai, /fetch:/);
  assert.match(openai, /fetchOptions:/);
});

test('every key setter routes through its rebuild method (no direct construction left in setters)', () => {
  assert.match(methodBody('public setOpenaiApiKey'), /rebuildOpenaiClient\(\)/);
  assert.match(methodBody('public setClaudeApiKey'), /rebuildClaudeClient\(\)/);
  assert.match(methodBody('public setGroqApiKey'), /rebuildGroqClient\(\)/);
  assert.match(methodBody('public setDeepseekApiKey'), /rebuildDeepseekClient\(\)/);
});

test('constructor uses the rebuild methods for the four cloud clients', () => {
  const ctorStart = source.indexOf('constructor(apiKey?: string');
  const ctorEnd = source.indexOf('public setApiKey', ctorStart);
  const ctor = source.slice(ctorStart, ctorEnd);
  for (const name of ['rebuildOpenaiClient', 'rebuildClaudeClient', 'rebuildGroqClient', 'rebuildDeepseekClient']) {
    assert.match(ctor, new RegExp(`this\\.${name}\\(\\)`));
  }
  // No stray direct constructions remain in the constructor for these four.
  assert.doesNotMatch(ctor, /new OpenAI\(\{ apiKey: openaiApiKey \}\)/);
  assert.doesNotMatch(ctor, /new Anthropic\(/);
  assert.doesNotMatch(ctor, /new Groq\(/);
});

test('setOneCLIGateway + applyGatewayRouting exist and applyGatewayRouting rebuilds all four', () => {
  const apply = methodBody('public applyGatewayRouting');
  for (const name of ['rebuildOpenaiClient', 'rebuildClaudeClient', 'rebuildGroqClient', 'rebuildDeepseekClient']) {
    assert.match(apply, new RegExp(`${name}\\(\\)`));
  }
  assert.ok(source.includes('public setOneCLIGateway('));
});

test('gemini and litellm are NOT gateway-routed (out of scope / transport-unsupported)', () => {
  assert.doesNotMatch(source, /GoogleGenAI\([^)]*ONECLI/);
  assert.doesNotMatch(source, /litellmClient[^\n]*ONECLI_PLACEHOLDER_KEY/);
  // switchToCustom keeps its existing null-out behavior
  assert.ok(source.includes('switchToCustom'));
});
