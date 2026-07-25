// Guard: generateMeetingSummary must try OpenAI after Groq and before the
// Gemini rungs, so post-call summaries work without a Gemini key. Source-text
// test (repoint style) because the ladder is hand-rolled straight-line code.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.join(here, '..', '..', 'LLMHelper.ts'), 'utf8');

describe('generateMeetingSummary OpenAI rung', () => {
  test('OpenAI rung sits between the Groq rung and the Gemini Flash-Lite rung', () => {
    const groq = src.indexOf('Attempting Groq for summary');
    const openai = src.indexOf('Attempting OpenAI for summary');
    const flashLite = src.indexOf('Attempting Gemini Flash-Lite for summary');
    assert.ok(groq !== -1, 'Groq rung marker missing');
    assert.ok(openai !== -1, 'OpenAI rung marker missing');
    assert.ok(flashLite !== -1, 'Gemini Flash-Lite rung marker missing');
    assert.ok(groq < openai && openai < flashLite, 'rung order must be Groq -> OpenAI -> Gemini');
  });

  test('the rung uses the registry default via OPENAI_MODEL, gated on the client', () => {
    const rung = src.slice(src.indexOf('Attempting OpenAI for summary') - 400, src.indexOf('Attempting Gemini Flash-Lite for summary'));
    assert.ok(rung.includes('this.openaiClient'), 'rung must be gated on openaiClient');
    assert.ok(
      rung.includes('generateWithOpenai(`Context:\\n${context}`, systemPrompt, undefined, OPENAI_MODEL)'),
      'rung must call generateWithOpenai with the OPENAI_MODEL override'
    );
  });
});
