// electron/llm/__tests__/ModeProfiles.test.mjs
//
// The active mode is a routing PRIOR on the classification FALLTHROUGH only.
// Invariants under test (Task 8 neutral):
//   1. Ambiguous turns route to the mode's fallback type (sales → sales_answer,
//      lecture → lecture_answer, team-meet/recruiting → general_meeting_answer).
//   2. Explicit signals ALWAYS win — coding/technical/stealth/meeting asks route
//      exactly as they do with no mode (leak invariant).
//   3. The rewritten fallback type carries its own layer rules (coding answers
//      forbid documents + user prompt).
//   4. No-mode / general mode behavior is byte-for-byte unchanged.
//
// Runs against the COMPILED dist-electron output (same pattern as the other
// planner tests) so it exercises exactly what ships.

import { test } from 'node:test';
import assert from 'node:assert/strict';

const { planAnswer } = await import('../../../dist-electron/electron/llm/AnswerPlanner.js');
const { applyModeFallback, MODE_CONTEXT_PROFILES } = await import('../../../dist-electron/electron/llm/modeProfiles.js');

const mode = (templateType, name = templateType, routingProfile = MODE_CONTEXT_PROFILES[templateType] ?? null) => ({
    id: `mode_${templateType}`, templateType, name, isCustom: false, routingProfile,
});

// An utterance that matches NO explicit pattern — the pure fallthrough case.
const AMBIGUOUS_LIVE = 'so, hmm, what do you think about all of this then?';

test('W1-1: ambiguous live turn in SALES mode routes to sales_answer', () => {
    const plan = planAnswer({
        question: AMBIGUOUS_LIVE,
        source: 'what_to_answer',
        speakerPerspective: 'interviewer',
        activeMode: mode('sales'),
    });
    assert.equal(plan.answerType, 'sales_answer');
    // The sales route grounds on mode documents (+ user prompt).
    assert.ok(plan.requiredContextLayers.includes('documents'));
    assert.ok(!plan.forbiddenContextLayers.includes('documents'));
});

test('W1-2: ambiguous live turn in LECTURE mode routes to lecture_answer (documents+mode in)', () => {
    const plan = planAnswer({
        question: AMBIGUOUS_LIVE,
        source: 'what_to_answer',
        speakerPerspective: 'interviewer',
        activeMode: mode('lecture'),
    });
    assert.equal(plan.answerType, 'lecture_answer');
    assert.ok(plan.requiredContextLayers.includes('documents'));
    assert.ok(plan.requiredContextLayers.includes('active_mode'));
});

test('W1-3: ambiguous live turn in TEAM-MEET / RECRUITING stays conversation-scoped', () => {
    for (const t of ['team-meet', 'recruiting']) {
        const plan = planAnswer({
            question: AMBIGUOUS_LIVE,
            source: 'what_to_answer',
            speakerPerspective: 'interviewer',
            activeMode: mode(t),
        });
        assert.equal(plan.answerType, 'general_meeting_answer', `mode=${t}`);
    }
});

test('W1-4: no mode / general / technical-interview keep the mode-blind fallthrough byte-for-byte', () => {
    const noMode = planAnswer({ question: AMBIGUOUS_LIVE, source: 'what_to_answer', speakerPerspective: 'interviewer' });
    for (const m of [null, mode('general'), mode('technical-interview'), mode('looking-for-work')]) {
        const plan = planAnswer({
            question: AMBIGUOUS_LIVE,
            source: 'what_to_answer',
            speakerPerspective: 'interviewer',
            activeMode: m,
        });
        assert.equal(plan.answerType, noMode.answerType, `mode=${m?.templateType ?? 'none'}`);
        assert.deepEqual(plan.forbiddenContextLayers, noMode.forbiddenContextLayers);
        assert.deepEqual(plan.requiredContextLayers, noMode.requiredContextLayers);
    }
});

// ── Invariant 2: explicit signals always win, in EVERY mode ────────────────
const EXPLICIT_CASES = [
    ['solve two sum in python', 'dsa_question_answer'],
    ['write a function to reverse a linked list', /coding|dsa/],
    ['explain BFS', 'technical_concept_answer'],
    ['how is it undetectable in a screen share interview?', 'ethical_usage_answer'],
    ['what were the action items from this conversation?', 'general_meeting_answer'],
];
const ALL_MODES = Object.keys(MODE_CONTEXT_PROFILES);

test('W1-5: explicit answer-type signals are NEVER overridden by any mode', () => {
    for (const m of ALL_MODES) {
        for (const [q, expected] of EXPLICIT_CASES) {
            const plan = planAnswer({
                question: q,
                source: 'what_to_answer',
                speakerPerspective: 'interviewer',
                activeMode: mode(m),
            });
            if (expected instanceof RegExp) {
                assert.match(plan.answerType, expected, `mode=${m} q="${q}" got=${plan.answerType}`);
            } else {
                assert.equal(plan.answerType, expected, `mode=${m} q="${q}"`);
            }
        }
    }
});

test('W1-6: coding in sales mode still forbids documents + user prompt (leak invariant)', () => {
    const plan = planAnswer({
        question: 'write a SQL query to find duplicate emails',
        source: 'what_to_answer',
        speakerPerspective: 'interviewer',
        activeMode: mode('sales'),
    });
    assert.ok(['coding_question_answer', 'dsa_question_answer'].includes(plan.answerType));
    assert.ok(plan.forbiddenContextLayers.includes('documents'));
    assert.ok(plan.forbiddenContextLayers.includes('user_prompt'));
});

test('W1-7: an EXPLICIT meeting-recap match is not rewritten by the sales prior (fellThrough=false)', () => {
    // "action items" matches MEETING_PATTERNS explicitly — not a fallthrough.
    const plan = planAnswer({
        question: 'what were the action items from this conversation?',
        source: 'what_to_answer',
        speakerPerspective: 'interviewer',
        activeMode: mode('sales'),
    });
    assert.equal(plan.answerType, 'general_meeting_answer');
});

// ── applyModeFallback unit contract ─────────────────────────────────────────
test('W1-8: applyModeFallback only rewrites floor types and only when fellThrough', () => {
    const sales = mode('sales');
    assert.equal(applyModeFallback('unknown_answer', true, 'manual_input', sales), 'sales_answer');
    assert.equal(applyModeFallback('general_meeting_answer', true, 'what_to_answer', sales), 'sales_answer');
    // Not a fallthrough → untouched.
    assert.equal(applyModeFallback('general_meeting_answer', false, 'what_to_answer', sales), 'general_meeting_answer');
    // Non-floor type → untouched even when fellThrough is (incorrectly) true.
    assert.equal(applyModeFallback('technical_concept_answer', true, 'what_to_answer', sales), 'technical_concept_answer');
    // No mode → untouched.
    assert.equal(applyModeFallback('unknown_answer', true, 'manual_input', null), 'unknown_answer');
    // Missing saved routing profile → no rewrite.
    assert.equal(applyModeFallback('unknown_answer', true, 'manual_input', mode('sales', 'sales', null)), 'unknown_answer');
});

test('W1-9: a rehearsally-phrased question in sales mode is answered by mode documents, not a removed type', () => {
    // Task 8: there is no candidate-directed profile claim anymore — a floor
    // question in sales mode becomes sales_answer, grounded by the mode's
    // documents. The plan must carry the NO-profile-vocabulary invariant: no layer
    // outside the neutral seven may appear anywhere in the plan.
    const NEUTRAL_LAYERS = new Set([
        'user_prompt', 'documents', 'live_transcript', 'prior_assistant_responses',
        'active_mode', 'screen_context', 'preferred_language',
    ]);
    const plan = planAnswer({
        question: 'what would you say is your background here?',
        source: 'what_to_answer',
        speakerPerspective: 'interviewer',
        activeMode: mode('sales'),
    });
    for (const l of [...plan.requiredContextLayers, ...plan.forbiddenContextLayers]) {
        assert.ok(NEUTRAL_LAYERS.has(l), `non-neutral layer ${l}`);
    }
    assert.ok(!('profileContextPolicy' in plan), 'profileContextPolicy field must not exist on an AnswerPlan');
});
