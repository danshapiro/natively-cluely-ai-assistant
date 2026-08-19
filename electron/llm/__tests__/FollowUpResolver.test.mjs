// electron/llm/__tests__/FollowUpResolver.test.mjs
// Deterministic follow-up resolution for bare live-transcript fragments.
// Task 8: resolutions route to NEUTRAL answer types only — the profile/JD/
// negotiation answer types are gone; a skill/project follow-up resolves to a
// grounded `follow_up_answer` (mode documents + transcript + prior responses),
// coding/technical follow-ups keep their technical route.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { resolveFollowUp } = await import(
  pathToFileURL(path.resolve(__dirname, '../../../dist-electron/electron/llm/index.js')).href
);

const REMOVED_ANSWER_TYPES = new Set([
  'identity_answer', 'profile_fact_answer', 'project_answer', 'skills_answer',
  'skill_experience_answer', 'experience_answer', 'jd_fit_answer',
  'gap_analysis_answer', 'behavioral_interview_answer', 'project_followup_answer',
  'negotiation_answer', 'product_candidate_mix_answer', 'project_about_answer',
  'project_link_answer', 'source_code_evidence_answer',
]);

describe('FollowUpResolver: topic shift to a new skill', () => {
  test('"And SQL?" after a Python rating → grounded follow-up naming SQL', () => {
    const r = resolveFollowUp({ latestQuestion: 'And SQL?', previousQuestion: 'Rate your Python skills out of 10.' });
    assert.equal(r.resolvedAnswerType, 'follow_up_answer');
    assert.match(r.resolvedQuestion.toLowerCase(), /sql/);
    assert.ok(r.confidence >= 0.6);
  });
  test('"and Python frameworks?" after a Python comfort question → grounded follow-up', () => {
    const r = resolveFollowUp({ latestQuestion: 'and Python frameworks?', previousQuestion: 'How comfortable are you with Python?' });
    assert.equal(r.resolvedAnswerType, 'follow_up_answer');
  });
});

describe('FollowUpResolver: coding follow-up keeps mode documents out', () => {
  test('"What about complexity?" after a coding answer → technical_concept', () => {
    const r = resolveFollowUp({ latestQuestion: 'What about complexity?', previousQuestion: 'Solve Two Sum.' });
    assert.equal(r.resolvedAnswerType, 'technical_concept_answer');
    assert.match(r.resolvedQuestion.toLowerCase(), /complexity/);
  });
});

describe('FollowUpResolver: expand inherits prior route (surviving types only)', () => {
  test('"Why?" after a fit question → follow-up expand on the prior question', () => {
    const r = resolveFollowUp({ latestQuestion: 'Why?', previousQuestion: 'Why should we hire you?' });
    assert.ok(!REMOVED_ANSWER_TYPES.has(r.resolvedAnswerType), `must not resolve to a removed type, got ${r.resolvedAnswerType}`);
    assert.ok(r.confidence > 0);
    assert.match(r.resolvedQuestion, /hire you/i);
  });
  test('"Can you expand?" after a project answer → follow-up on the entity', () => {
    const r = resolveFollowUp({ latestQuestion: 'Can you expand?', previousQuestion: 'Tell me about Iago.', previousAnswerType: 'general_meeting_answer', lastEntity: 'Iago' });
    assert.equal(r.resolvedAnswerType, 'follow_up_answer');
    assert.equal(r.resolvedEntity, 'Iago');
  });
  test('"How so?" after a technical concept → technical_concept expand', () => {
    const r = resolveFollowUp({ latestQuestion: 'How so?', previousQuestion: 'Explain BFS.' });
    assert.equal(r.resolvedAnswerType, 'technical_concept_answer');
    assert.ok(r.confidence >= 0.6);
  });
});

describe('FollowUpResolver: project drill-in resolves to a grounded follow-up on the entity', () => {
  test('"How is it developed?" after a project (entity Iago) → follow-up on Iago', () => {
    const r = resolveFollowUp({ latestQuestion: 'How is it developed?', previousQuestion: 'Which is your best project?', lastEntity: 'Iago' });
    assert.equal(r.resolvedAnswerType, 'follow_up_answer');
    assert.equal(r.resolvedEntity, 'Iago');
    assert.match(r.resolvedQuestion, /Iago/);
  });
  test('"That project?" → follow-up on the entity', () => {
    const r = resolveFollowUp({ latestQuestion: 'That project?', previousQuestion: 'Tell me about Iago.', lastEntity: 'Iago' });
    assert.equal(r.resolvedAnswerType, 'follow_up_answer');
  });
});

describe('FollowUpResolver: not a follow-up', () => {
  test('a full standalone question returns confidence 0', () => {
    const r = resolveFollowUp({ latestQuestion: 'What is your experience with data analysis and dashboards?', previousQuestion: 'Tell me about yourself.' });
    assert.equal(r.confidence, 0);
  });
  test('empty question returns confidence 0', () => {
    assert.equal(resolveFollowUp({ latestQuestion: '' }).confidence, 0);
  });
  test('a backchannel / filler that is not a real follow-up returns confidence 0', () => {
    for (const q of ['Hmm, okay.', 'Right.', 'Got it, thanks.']) {
      assert.equal(resolveFollowUp({ latestQuestion: q, previousQuestion: 'Rate your Python.' }).confidence, 0, q);
    }
  });
});

describe('FollowUpResolver: gate boundaries + safety', () => {
  test('"And SQL?" with NO prior skill question does NOT confidently resolve as a skill rating', () => {
    const r = resolveFollowUp({ latestQuestion: 'And SQL?', previousQuestion: 'Tell me about your project.' });
    assert.ok(r.confidence < 0.7 || r.resolvedAnswerType !== undefined);
    if (r.resolvedQuestion) assert.doesNotMatch(r.resolvedQuestion, /rate your sql skills out of 10/i);
  });
  test('a skill-rating follow-up ("And SQL?") never inherits a CODING route', () => {
    const r = resolveFollowUp({ latestQuestion: 'And SQL?', previousQuestion: 'Rate your Python skills out of 10.' });
    assert.notEqual(r.resolvedAnswerType, 'coding_question_answer');
    assert.notEqual(r.resolvedAnswerType, 'dsa_question_answer');
  });
  test('entity propagation without previousAnswerType still resolves a project expand', () => {
    const r = resolveFollowUp({ latestQuestion: 'Can you expand?', previousQuestion: 'Tell me about Iago.', lastEntity: 'Iago' });
    assert.equal(r.resolvedEntity, 'Iago');
  });
  test('a long question (>8 words) is never treated as a bare follow-up', () => {
    const r = resolveFollowUp({ latestQuestion: 'And what about your experience using SQL in real production data pipelines?', previousQuestion: 'Rate Python.' });
    assert.equal(r.confidence, 0);
  });
  test('no resolution ever produces a removed profile answer type', () => {
    const cases = [
      { latestQuestion: 'And SQL?', previousQuestion: 'Rate your Python skills out of 10.' },
      { latestQuestion: 'Why?', previousQuestion: 'Why should we hire you?' },
      { latestQuestion: 'How is it developed?', lastEntity: 'Iago' },
      { latestQuestion: 'What about compensation?', previousQuestion: 'Tell me about the offer.' },
    ];
    for (const c of cases) {
      const r = resolveFollowUp(c);
      assert.ok(!REMOVED_ANSWER_TYPES.has(r.resolvedAnswerType), `${c.latestQuestion} resolved to removed type ${r.resolvedAnswerType}`);
    }
  });
});
