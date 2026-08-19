// electron/llm/__tests__/AnswerStyle2026_06_08.test.mjs
//
// Release 2026-06-08 — adaptive answer-style engine. Detects requested style/length
// from the question and shapes FORM only — never routing, voice, grounding, or leak
// boundaries.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { detectAnswerStyle, styleSuppressesScaffold, planAnswer, formatAnswerPlanForPrompt } = await import(
  pathToFileURL(path.resolve(__dirname, '../../../dist-electron/electron/llm/index.js')).href
);

describe('detectAnswerStyle — recognizes the requested style', () => {
  const cases = [
    ['quickly introduce yourself', 'short'],
    ['briefly, what are your skills', 'short'],
    ['give me the gist of your background', 'short'],
    ['walk me through your background', 'detailed'],
    ['explain your projects in detail', 'detailed'],
    ['why should we hire you in one line', 'one_liner'],
    ['tl;dr your experience', 'one_liner'],
    ['tell me about a time you handled conflict', 'star'],
    ['just give me the code', 'code_only'],
    ['code only please', 'code_only'],
    ['explain BFS to a beginner', 'beginner'],
    ['explain this in simple terms', 'beginner'],
    ['list your skills as bullet points', 'bullets'],
    ['explain your approach first', 'approach_first'],
    ['how would you approach this problem', 'approach_first'],
    ['write a 6 marks answer on TCP', 'exam'],
    ['make notes on this lecture', 'notes'],
  ];
  for (const [q, style] of cases) {
    test(`"${q}" → ${style}`, () => assert.equal(detectAnswerStyle(q).style, style, `got ${detectAnswerStyle(q).style}`));
  }
});

describe('detectAnswerStyle — normal questions stay default (no routing-affecting false positives)', () => {
  for (const q of ['what is your name', 'tell me about Iago', 'solve two sum', 'why should we hire you', 'rate your Python out of 10', 'what is eventual consistency']) {
    test(`"${q}" → default`, () => assert.equal(detectAnswerStyle(q).style, 'default'));
  }
});

describe('style is threaded into the AnswerPlan + prompt contract', () => {
  test('plan carries answerStyle + target seconds', () => {
    const p = planAnswer({ question: 'quickly introduce yourself', source: 'manual_input', speakerPerspective: 'user' });
    assert.equal(p.answerStyle, 'short');
    assert.ok(p.answerStyleTargetSeconds > 0);
  });
  test('the contract includes a STYLE directive for a styled question', () => {
    const p = planAnswer({ question: 'why should we hire you in one line', source: 'manual_input', speakerPerspective: 'user' });
    const contract = formatAnswerPlanForPrompt(p, false);
    assert.match(contract, /answerStyle: one_liner/);
    assert.match(contract, /STYLE: Answer in ONE short sentence/);
  });
  test('a default question gets NO style directive', () => {
    const p = planAnswer({ question: 'what is your name', source: 'manual_input', speakerPerspective: 'user' });
    const contract = formatAnswerPlanForPrompt(p, false);
    assert.match(contract, /answerStyle: default/);
    assert.doesNotMatch(contract, /STYLE:/);
  });
});

describe('SAFETY: style shapes FORM only — never routing or leak boundaries', () => {
  test('"just give me the code" stays a coding answer with documents FORBIDDEN', () => {
    const p = planAnswer({ question: 'just give me the code for two sum', source: 'manual_input', speakerPerspective: 'user' });
    assert.match(p.answerType, /coding_question_answer|dsa_question_answer/);
    // Task 8: the only leak boundary left is documents + user_prompt.
    assert.ok(p.forbiddenContextLayers.includes('documents'), 'documents must stay forbidden for coding');
    assert.ok(p.forbiddenContextLayers.includes('user_prompt'), 'mode user prompt must stay forbidden for coding');
  });
  test('code_only suppresses the coding scaffold (no six-section template for "code only")', () => {
    const p = planAnswer({ question: 'code only: reverse a linked list', source: 'manual_input', speakerPerspective: 'user' });
    assert.equal(p.answerStyle, 'code_only');
    assert.equal(p.shouldShowImmediateScaffold, false);
  });
  test('a normal coding question KEEPS the scaffold (style default)', () => {
    const p = planAnswer({ question: 'solve two sum', source: 'manual_input', speakerPerspective: 'user' });
    assert.equal(p.answerStyle, 'default');
    assert.equal(p.shouldShowImmediateScaffold, true);
  });
  test('"introduce yourself briefly" no longer claims a profile answer type (Task 8)', () => {
    const p = planAnswer({ question: 'introduce yourself briefly', source: 'manual_input', speakerPerspective: 'user' });
    // Task 8: identity_answer is deleted — the floor grounds on the mode's documents.
    assert.ok(!['identity_answer', 'profile_fact_answer'].includes(p.answerType));
    assert.equal('profileContextPolicy' in p, false);
    assert.equal(p.answerStyle, 'short');
  });
});

describe('styleSuppressesScaffold', () => {
  test('code_only + one_liner suppress; others do not', () => {
    assert.equal(styleSuppressesScaffold('code_only'), true);
    assert.equal(styleSuppressesScaffold('one_liner'), true);
    assert.equal(styleSuppressesScaffold('detailed'), false);
    assert.equal(styleSuppressesScaffold('default'), false);
  });
});
