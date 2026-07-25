// Source-text guard (repoint-test style): every OpenAI wire site in
// LLMHelper.ts must split '#'-composite ids before the request body, and the
// two api.openai.com image sites must request detail:'high' (on gpt-5.6,
// omitted detail = 'original' = full-resolution patch billing; a 2560x1440
// screenshot bills ~3,600 patches).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.join(here, '..', '..', 'LLMHelper.ts'), 'utf8');

describe('LLMHelper composite-id wire split', () => {
  test('all three OpenAI request sites derive wireModel via splitEffortSelector', () => {
    const splits = src.match(/const \{ wireId: wireModel \} = splitEffortSelector\(model\);/g) || [];
    assert.equal(splits.length, 3, 'expected exactly 3 wire-site splits');
  });

  test('request bodies send the wire id, never the composite', () => {
    const bodyModels = src.match(/^\s*model: wireModel,$/gm) || [];
    assert.equal(bodyModels.length, 3, 'expected model: wireModel in all 3 OpenAI bodies');
    const maxOut = src.match(/getOpenAiMaxOutput\(wireModel, MAX_OUTPUT_TOKENS\)/g) || [];
    assert.equal(maxOut.length, 3, 'expected max_completion_tokens computed from wireModel');
  });

  test('openaiReasoningParam prefers the composite effort', () => {
    assert.match(src, /function openaiReasoningParam[\s\S]{0,400}splitEffortSelector\(model\)/);
  });

  test("exactly the two api.openai.com image sites request detail: 'high'", () => {
    const details = src.match(/image_url: \{ url: `data:\$\{mimeType\};base64,\$\{data\}`, detail: 'high' \}/g) || [];
    assert.equal(details.length, 2, "expected detail: 'high' on exactly the 2 OpenAI image parts");
  });

  test('streamWithOpenai temperature is family-gated (gpt-5.6 400-rejects non-default temperature)', () => {
    assert.match(
      src,
      /\.\.\.\(openAiSupportsCustomTemperature\(wireModel\) \? \{ temperature: INTERACTIVE_TEMPERATURE \} : \{\}\),/
    );
    // Scope the bare-line check to the streamWithOpenai method body ONLY.
    // Groq (~4029), DeepSeek (~4205), and Gemini's buildConfig (~4436) all
    // legitimately keep bare `temperature: INTERACTIVE_TEMPERATURE,` lines —
    // they are not api.openai.com wires and this plan does not touch them.
    const start = src.indexOf('private async * streamWithOpenai(');
    const end = src.indexOf('private async * streamWithClaude(');
    assert.ok(start !== -1 && end > start, 'expected streamWithOpenai to precede streamWithClaude');
    const openaiSlice = src.slice(start, end);
    const bare = openaiSlice.match(/^\s*temperature: INTERACTIVE_TEMPERATURE,$/gm) || [];
    assert.equal(bare.length, 0, 'no ungated INTERACTIVE_TEMPERATURE may remain in streamWithOpenai');
  });
});
