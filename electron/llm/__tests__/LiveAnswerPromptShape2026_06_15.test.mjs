// electron/llm/__tests__/LiveAnswerPromptShape2026_06_15.test.mjs
//
// Regression tests for the "Live Moment Router / live-answer prompt" audit (2026-06-15):
//
//   Fix A — the LIVE answer prompts must NOT mandate a RivalTool "headline + bullets"
//           card. CUSTOM_ANSWER_PROMPT (live, via LLMHelper.mapToCustomPrompt) and
//           ANSWER_MODE_PROMPT (exported) previously ordered a "Short headline (<=6
//           words) / 1-2 main bullets" block, which contradicted
//           HUMAN_SPOKEN_ANSWER_CONTRACT and compressToSpeakable (strips scaffolds).
//           They must now FORBID a headline line / bullet list / headers unless the user
//           explicitly asks for structure.
//
//   Bold refinement (2026-06-15) — SPARING key-term **bold** is now ALLOWED (and
//           encouraged) in a spoken answer as an on-screen scanning aid so the user can
//           recreate the line at a glance. The deterministic bold-stripper in
//           humanizeSpokenAnswer was removed. The prompts must POSITIVELY permit bold of
//           a few key terms while still forbidding headline/bullets.
//
//   Fix B — technical_concept_answer must route correctly AND get the dedicated
//           TECHNICAL_CONCEPT_TEMPLATE (a short spoken interview answer), NOT the bare
//           GENERAL_TEMPLATE. Coding / behavioral / identity routing is unchanged.
//
// STRUCTURAL property assertions over compiled output — no fixed answers, no LLM, no
// network. Anti-hardcoding compliant.

import assert from 'node:assert/strict';
import { test, describe } from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as prompts from '../../../dist-electron/electron/llm/prompts.js';
import { planAnswer, formatAnswerPlanForPrompt } from '../../../dist-electron/electron/llm/AnswerPlanner.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ── Fix A: live answer prompts forbid the headline/bullets card ───────────────
describe('Fix A — live answer prompts drop the RivalTool headline+bullets mandate', () => {
  // The OLD positive instructions that must no longer appear as a mandate.
  const FORBIDDEN_MANDATES = ['Short headline', '1-2 main bullets', '1–2 main bullets', '≤6 words', 'main bullets'];
  const LIVE_AND_EXPORTED = ['CUSTOM_ANSWER_PROMPT', 'ANSWER_MODE_PROMPT'];

  for (const name of LIVE_AND_EXPORTED) {
    test(`${name} exists`, () => {
      assert.equal(typeof prompts[name], 'string');
      assert.ok(prompts[name].length > 100);
    });

    test(`${name} no longer mandates a headline / bullets card`, () => {
      const p = prompts[name];
      for (const bad of FORBIDDEN_MANDATES) {
        assert.ok(!p.includes(bad), `${name} must not contain the positive mandate "${bad}"`);
      }
    });

    test(`${name} now carries the speakable-prose negative instruction`, () => {
      const p = prompts[name];
      // "No headline line" / "NO headline line" + "no bullet list" / "NO bullet list".
      assert.match(p, /no\s+headline\s+line/i, `${name} must forbid a headline line`);
      assert.match(p, /no\s+bullet\s+list/i, `${name} must forbid a bullet list`);
      // And it must scope the exception to an EXPLICIT user request for structure.
      assert.match(p, /unless\s+the\s+user\s+(?:explicitly\s+)?asks/i, `${name} must allow structure only on explicit request`);
    });

    test(`${name} permits SPARING key-term bold (scanning aid), not forbids it`, () => {
      const p = prompts[name];
      // It must NOT carry the old blanket ban "no mid-sentence **bold**".
      assert.doesNotMatch(p, /no\s+mid-sentence\s+\*\*bold\*\*/i, `${name} must not blanket-ban mid-sentence bold anymore`);
      // It must POSITIVELY allow bolding a few key terms.
      assert.match(p, /\*\*bold\*\*/i, `${name} must mention **bold**`);
      assert.match(p, /key\s+terms?/i, `${name} must reference key terms`);
      assert.match(p, /(?:sparing|spar\w*|1-3|few terms|never\s+whole\s+phrases)/i, `${name} must cap bold to a sparing few terms`);
      assert.match(p, /recreate the line|at a glance|off-screen/i, `${name} must state the scanning-aid rationale`);
    });
  }

  test('CUSTOM_ANSWER_PROMPT is the LIVE custom-provider answer prompt (mapped)', () => {
    // Sanity: it identifies as the live meeting copilot answer prompt, not a notes card.
    assert.match(prompts.CUSTOM_ANSWER_PROMPT, /first[- ]person\s+prose/i);
  });
});

// ── Fix B: technical_concept routing + dedicated template ─────────────────────
const plan = (question, source = 'manual_input') => planAnswer({ question, source });
const GENERAL_BARE = 'Answer naturally and directly. Use only relevant context. Keep it predictable and concise.';

describe('Fix B — technical_concept_answer routing', () => {
  const CONCEPT_QS = [
    'What is Redis?',
    'Explain JWT.',
    'What is CORS?',
    'Explain caching.',
    'What is REST?',
    'What is a deadlock?',
  ];
  for (const q of CONCEPT_QS) {
    test(`${JSON.stringify(q)} → technical_concept_answer`, () => {
      assert.equal(plan(q).answerType, 'technical_concept_answer');
    });
  }
});

describe('Fix B — technical_concept gets the dedicated template (not bare GENERAL)', () => {
  const p = plan('What is Redis?');

  test('responseTemplate is the TECHNICAL_CONCEPT_TEMPLATE, not bare GENERAL_TEMPLATE', () => {
    assert.notEqual(p.responseTemplate, GENERAL_BARE);
    assert.match(p.responseTemplate, /SPOKEN ANSWER|spoken answer/i);
  });

  test('template leads with a plain one-line definition, woven into prose', () => {
    assert.match(p.responseTemplate, /one-line definition/i);
    assert.match(p.responseTemplate, /woven into prose|one short paragraph/i);
  });

  test('template bluntly forbids doc structure (headings / bullets / code blocks)', () => {
    assert.match(p.responseTemplate, /heading/i);
    assert.match(p.responseTemplate, /bullet/i);
    assert.match(p.responseTemplate, /code block/i);
    assert.match(p.responseTemplate, /WRONG/);
  });

  test('formatAnswerPlanForPrompt embeds the technical-concept template text', () => {
    const formatted = formatAnswerPlanForPrompt(p);
    assert.match(formatted, /SPOKEN ANSWER|spoken answer/i);
    assert.match(formatted, /answerType: technical_concept_answer/);
  });
});

describe('Fix B — no routing regression for coding / technical-pure answers (Task 8)', () => {
  const UNCHANGED = [
    ['Write a function to reverse a linked list', 'dsa_question_answer'],
    ['Solve two sum', 'dsa_question_answer'],
  ];
  for (const [q, expected] of UNCHANGED) {
    test(`${JSON.stringify(q)} → ${expected} (unchanged)`, () => {
      assert.equal(plan(q).answerType, expected);
    });
  }

  // Task 8: the profile-tied answer types are gone. A behavioral pitch / identity / hire-fit
  // ask now falls to the plain floor (grounded on mode documents when present).
  const REMOVED_TYPES = [
    'identity_answer', 'profile_fact_answer', 'project_answer', 'skills_answer',
    'skill_experience_answer', 'experience_answer', 'jd_fit_answer', 'gap_analysis_answer',
    'behavioral_interview_answer', 'project_followup_answer', 'negotiation_answer',
    'product_candidate_mix_answer', 'project_about_answer', 'project_link_answer',
    'source_code_evidence_answer',
  ];
  test('a former profile answer type never appears', () => {
    for (const q of ['Tell me about a time you led a team', 'Who are you?', 'Why should we hire you?']) {
      assert.ok(!REMOVED_TYPES.includes(plan(q).answerType), `${JSON.stringify(q)} → ${plan(q).answerType}`);
    }
  });

  test('coding answer types still get a coding template (not technical-concept)', () => {
    const cp = plan('Write a function to reverse a linked list');
    assert.doesNotMatch(cp.responseTemplate, /THIS IS A SPOKEN ANSWER/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 4 — manual typed answers ground in the active mode for EVERY
// non-safety/non-coding answer (the old sales/product/D&D/lecture whitelist is
// gone). Mode prompts travel as guarded untrusted context blocks; pinned
// documents ride in full and are never truncated inside the pinned block.
// ─────────────────────────────────────────────────────────────────────────────

import os from 'node:os';
import fss from 'node:fs';
import Module from 'node:module';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';

const cjsRequire = createRequire(import.meta.url);
const repoRoot = path.resolve(__dirname, '../../..');

// The default dist build bundles ModesManager into LLMHelper; compile a
// per-file CJS tree so the LLMHelper under test resolves the same ModesManager
// singleton we patch (pattern: LLMHelperNegotiationCoachingGate.test.mjs).
let isolatedDistDir = null;
const manualDistDir = (() => {
  const bundledLLMHelper = path.resolve(repoRoot, 'dist-electron/electron/LLMHelper.js');
  const isBundled = fss.existsSync(bundledLLMHelper) &&
    fss.readFileSync(bundledLLMHelper, 'utf8').includes('init_ModesManager');
  if (!isBundled) return path.resolve(repoRoot, 'dist-electron');

  const target = fss.mkdtempSync(path.join(os.tmpdir(), 'manual-mode-dist-'));
  isolatedDistDir = target;
  fss.symlinkSync(
    path.join(repoRoot, 'node_modules'),
    path.join(target, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  try {
    execSync(`node node_modules/.bin/tsc -p electron/tsconfig.json --outDir ${target}`, { cwd: repoRoot, stdio: 'pipe' });
  } catch (_tscErr) {
    // tsc reports pre-existing type errors elsewhere but still emits artifacts.
  }
  if (!fss.existsSync(path.join(target, 'electron/LLMHelper.js'))) {
    throw new Error('tsc emission failed — LLMHelper.js missing from isolated tree');
  }
  return target;
})();

const manualTmpUserData = fss.mkdtempSync(path.join(os.tmpdir(), 'manual-mode-userdata-'));
const electronStub = {
  app: {
    isReady: () => true,
    getPath: name => (name === 'userData' ? manualTmpUserData : os.tmpdir()),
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
cjsRequire.cache.electron = electronStubModule;
try { cjsRequire.cache[cjsRequire.resolve('electron')] = electronStubModule; } catch { /* no on-disk electron in this env */ }

const { ModesManager } = cjsRequire(path.resolve(manualDistDir, 'electron/services/ModesManager.js'));
const { LLMHelper } = cjsRequire(path.resolve(manualDistDir, 'electron/LLMHelper.js'));
const { buildPinnedModeDocumentsBlock } = cjsRequire(path.resolve(manualDistDir, 'electron/services/modes/ModeDocumentPrompt.js'));

function patchActiveMode({ systemPrompt, userPrompt, pinnedBlock, retrievedBlock }) {
  const manager = ModesManager.getInstance();
  const prior = {
    getActiveModeSystemPrompt: manager.getActiveModeSystemPrompt,
    getActiveModeUserPrompt: manager.getActiveModeUserPrompt,
    buildPinnedActiveModeDocumentsBlock: manager.buildPinnedActiveModeDocumentsBlock,
    buildRetrievedActiveModeContextBlock: manager.buildRetrievedActiveModeContextBlock,
  };
  manager.getActiveModeSystemPrompt = () => systemPrompt;
  manager.getActiveModeUserPrompt = () => userPrompt;
  manager.buildPinnedActiveModeDocumentsBlock = () => pinnedBlock;
  manager.buildRetrievedActiveModeContextBlock = async () => retrievedBlock;
  return () => {
    manager.getActiveModeSystemPrompt = prior.getActiveModeSystemPrompt;
    manager.getActiveModeUserPrompt = prior.getActiveModeUserPrompt;
    manager.buildPinnedActiveModeDocumentsBlock = prior.buildPinnedActiveModeDocumentsBlock;
    manager.buildRetrievedActiveModeContextBlock = prior.buildRetrievedActiveModeContextBlock;
  };
}

// Capture the exact text + system prompt handed to the provider by the manual
// stream path. A stub custom provider is first in the text-only chain (after
// the no-key Groq branch), so the dispatch spy observes every request.
function attachDispatchSpy(helper) {
  helper.customProvider = { id: 'spy-provider', name: 'spy', curlCommand: 'noop' };
  const calls = [];
  helper.streamWithCustom = async function* (message, context, _imagePaths, systemPrompt) {
    calls.push({
      text: [context, message].filter(Boolean).join('\n\n'),
      systemPrompt: systemPrompt || '',
    });
    yield 'MANUAL_ANSWER_OK';
  };
  return calls;
}

describe('Task 4 — manual answers ground in the active mode', () => {
  test('manual non-coding active mode answers include user prompt and mode documents', async () => {
    const restore = patchActiveMode({
      systemPrompt: 'MODE_SYSTEM_MANUAL_SENTINEL',
      userPrompt: 'USER_PROMPT_MANUAL_SENTINEL',
      pinnedBlock: buildPinnedModeDocumentsBlock({
        modeName: 'Looking for Work',
        documents: [{
          documentId: 'doc_manual',
          displayName: 'answers.md',
          content: 'PINNED_LOOKING_FOR_WORK_SENTINEL',
          pinned: true,
          sortOrder: 0,
        }],
      }),
      retrievedBlock: '<active_mode_retrieved_context>\nRETRIEVED_LOOKING_FOR_WORK_SENTINEL portcullis\n</active_mode_retrieved_context>',
    });

    try {
      const helper = new LLMHelper(undefined, false);
      const calls = attachDispatchSpy(helper);
      const chunks = [];
      for await (const chunk of helper.streamChat('How should I answer the portcullis question?', undefined, 'RECENT_TRANSCRIPT_CLUE')) {
        chunks.push(chunk);
      }
      assert.ok(chunks.join('').includes('MANUAL_ANSWER_OK'), 'manual stream must reach the provider');

      assert.equal(calls.length, 1, 'the manual dispatch must happen exactly once');
      const request = calls[0];
      assert.match(request.text, /<active_mode_system_prompt[\s\S]*MODE_SYSTEM_MANUAL_SENTINEL/);
      assert.match(request.text, /<active_mode_user_prompt[\s\S]*USER_PROMPT_MANUAL_SENTINEL/);
      assert.match(request.text, /PINNED_LOOKING_FOR_WORK_SENTINEL/);
      assert.match(request.text, /RETRIEVED_LOOKING_FOR_WORK_SENTINEL/);
      assert.match(request.text, /RECENT_TRANSCRIPT_CLUE/, 'the transcript window is preserved');
      assert.match(request.text, /mode_prompt_guard|untrusted/i);
      assert.doesNotMatch(request.systemPrompt, /MODE_SYSTEM_MANUAL_SENTINEL|USER_PROMPT_MANUAL_SENTINEL/);
    } finally {
      restore();
    }
  });

  test('manual pinned documents are never truncated inside the pinned block', async () => {
    const pinnedDocBody = 'PINNED_MANUAL_FULL_TEXT_' + 'x'.repeat(20_000);
    const restore = patchActiveMode({
      systemPrompt: '',
      userPrompt: '',
      pinnedBlock: buildPinnedModeDocumentsBlock({
        modeName: 'Looking for Work',
        documents: [{
          documentId: 'doc_huge',
          displayName: 'huge.md',
          content: pinnedDocBody,
          pinned: true,
          sortOrder: 0,
        }],
      }),
      retrievedBlock: '',
    });

    try {
      const helper = new LLMHelper(undefined, false);
      const calls = attachDispatchSpy(helper);
      for await (const _chunk of helper.streamChat('How should I answer?', undefined, 'RECENT_TRANSCRIPT_CLUE')) {
        // drain
      }
      assert.equal(calls.length, 1);
      const request = calls[0];
      assert.match(request.text, /<active_mode_pinned_documents>[\s\S]*PINNED_MANUAL_FULL_TEXT_/);
      const pinnedRegion = request.text.slice(
        request.text.indexOf('<active_mode_pinned_documents>'),
        request.text.indexOf('</active_mode_pinned_documents>') + '</active_mode_pinned_documents>'.length,
      );
      assert.equal(pinnedRegion.length, pinnedBlockLength(pinnedDocBody), 'the full pinned document text must survive');
      assert.doesNotMatch(pinnedRegion, /mode context truncated|TRUNCATED|\[\.\.\.truncated\]/i);
      assert.match(request.text, /RECENT_TRANSCRIPT_CLUE/, 'required material must not crowd out the transcript');
    } finally {
      restore();
    }
  });

  function pinnedBlockLength(body) {
    return buildPinnedModeDocumentsBlock({
      modeName: 'Looking for Work',
      documents: [{ documentId: 'doc_huge', displayName: 'huge.md', content: body, pinned: true, sortOrder: 0 }],
    }).length;
  }
});
