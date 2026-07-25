// gpt-5.6 Chat Completions rejects any temperature other than the default 1
// (HTTP 400 "Only the default (1) value is supported" — live-verified
// 2026-07-24). openAiSupportsCustomTemperature gates the temperature param at
// the wire so the interactive streaming site never 400s on 5.6.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { openAiSupportsCustomTemperature } from '../../../dist-electron/electron/llm/modelCapabilities.js';

describe('openAiSupportsCustomTemperature', () => {
  test('gpt-5.6 family (any tier, any case, composite already split) does not support custom temperature', () => {
    assert.equal(openAiSupportsCustomTemperature('gpt-5.6-sol'), false);
    assert.equal(openAiSupportsCustomTemperature('gpt-5.6-terra'), false);
    assert.equal(openAiSupportsCustomTemperature('gpt-5.6-luna'), false);
    assert.equal(openAiSupportsCustomTemperature('GPT-5.6-SOL'), false);
  });

  test('earlier families keep custom temperature (works in production today)', () => {
    assert.equal(openAiSupportsCustomTemperature('gpt-5.4'), true);
    assert.equal(openAiSupportsCustomTemperature('gpt-5.5'), true);
    assert.equal(openAiSupportsCustomTemperature('gpt-4.1'), true);
    assert.equal(openAiSupportsCustomTemperature(''), true);
  });
});
