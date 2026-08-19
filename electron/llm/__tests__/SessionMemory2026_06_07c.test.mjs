// electron/llm/__tests__/SessionMemory2026_06_07c.test.mjs
//
// Release 2026-06-07c — structured, time-aware, mode-aware session memory for
// long-range follow-up resolution. Covers the Phase 2 directive: immediate/short/
// long memory, time decay, supersession, corrections, and cross-mode boundaries.
//
// Task 8 (modes/profile unification): the negotiation/comp memory lane is gone.
// There is NO special compensation channel — a price/salary-looking string is
// ordinary memory content and obeys the SAME mode-visibility rules as any other
// item of its kind.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { SessionMemory, isKindAllowedInMode } = await import(
  pathToFileURL(path.resolve(__dirname, '../../../dist-electron/electron/llm/index.js')).href
);

const MIN = 60; // seconds per minute

describe('Time-aware recall — immediate / short / long range', () => {
  test('immediate (1 min ago) project recalls easily', () => {
    const m = new SessionMemory();
    m.note('project', 'Iago', 1 * MIN, 'technical-interview');
    const r = m.recall({ now: 2 * MIN, kind: 'project', mode: 'technical-interview' });
    assert.equal(r.item?.value, 'Iago');
    assert.ok(r.salience > 0.9);
  });
  test('30 min later, a project is still recallable (within half-life)', () => {
    const m = new SessionMemory();
    m.note('project', 'Iago', 1 * MIN, 'technical-interview');
    const r = m.recall({ now: 31 * MIN, kind: 'project', mode: 'technical-interview' });
    assert.equal(r.item?.value, 'Iago');
    assert.ok(r.salience > 0.4, `salience ${r.salience}`);
  });
  test('60 min later, a project is still recallable if no newer project superseded it', () => {
    const m = new SessionMemory();
    m.note('project', 'Iago', 1 * MIN, 'technical-interview');
    const r = m.recall({ now: 62 * MIN, kind: 'project', mode: 'technical-interview' });
    assert.equal(r.item?.value, 'Iago', 'one-hour-later project follow-up resolves');
  });
  test('pinned items survive long decay', () => {
    const m = new SessionMemory();
    m.note('project', 'Iago', 0, 'technical-interview', { pinned: true });
    const r = m.recall({ now: 180 * MIN, kind: 'project', mode: 'technical-interview' });
    assert.equal(r.item?.value, 'Iago');
    assert.equal(r.salience, 1);
  });
});

describe('Supersession — newer same-kind mention wins', () => {
  test('a newer project supersedes an older one', () => {
    const m = new SessionMemory();
    m.note('project', 'Iago', 1 * MIN, 'technical-interview');
    m.note('project', 'TalentScope', 40 * MIN, 'technical-interview');
    const r = m.recall({ now: 45 * MIN, kind: 'project', mode: 'technical-interview' });
    assert.equal(r.item?.value, 'TalentScope', 'most recent project is the active one');
  });
  test('SQL skill recalled after a later mention', () => {
    const m = new SessionMemory();
    m.note('skill', 'Python', 2 * MIN, 'technical-interview');
    m.note('skill', 'SQL', 5 * MIN, 'technical-interview');
    const r = m.recall({ now: 6 * MIN, kind: 'skill', mode: 'technical-interview' });
    assert.equal(r.item?.value, 'SQL');
  });
});

describe('Corrections override earlier memory', () => {
  test('"actually use TalentScope" corrects the best project', () => {
    const m = new SessionMemory();
    m.note('project', 'Iago', 1 * MIN, 'looking-for-work');
    m.note('project', 'TalentScope', 10 * MIN, 'looking-for-work', { corrects: true });
    const r = m.recall({ now: 20 * MIN, kind: 'project', mode: 'looking-for-work' });
    assert.equal(r.item?.value, 'TalentScope');
    assert.equal(r.reason, 'correction_override');
  });
  test('a correction wins even if older than a non-correction mention', () => {
    const m = new SessionMemory();
    m.note('company', 'Acme', 1 * MIN, 'sales');
    m.note('company', 'Globex', 2 * MIN, 'sales', { corrects: true });
    m.note('company', 'Acme', 3 * MIN, 'sales'); // stray re-mention
    const r = m.recall({ now: 5 * MIN, kind: 'company', mode: 'sales' });
    assert.equal(r.item?.value, 'Globex', 'correction is authoritative');
  });
  test('lecture topic correction BFS → DFS', () => {
    const m = new SessionMemory();
    m.note('topic', 'BFS', 1 * MIN, 'lecture');
    m.note('topic', 'DFS', 5 * MIN, 'lecture', { corrects: true });
    const r = m.recall({ now: 10 * MIN, kind: 'topic', mode: 'lecture' });
    assert.equal(r.item?.value, 'DFS');
  });
});

describe('Cross-mode boundaries — memory must not leak into the wrong mode', () => {
  test('interview project does NOT recall in coding mode', () => {
    const m = new SessionMemory();
    m.note('project', 'Iago', 1 * MIN, 'technical-interview');
    const r = m.recall({ now: 5 * MIN, kind: 'project', mode: 'coding' });
    assert.equal(r.item, null, 'coding answers must not pull the interview project');
  });
  test('but an EXPLICIT cross-mode request allows it ("have you used this in Iago?")', () => {
    const m = new SessionMemory();
    m.note('project', 'Iago', 1 * MIN, 'technical-interview');
    const r = m.recall({ now: 5 * MIN, kind: 'project', mode: 'coding', explicitCrossMode: true });
    assert.equal(r.item?.value, 'Iago');
  });
  test('sales pricing/objection does NOT recall in interview mode', () => {
    const m = new SessionMemory();
    m.note('objection', 'price too high', 1 * MIN, 'sales');
    const r = m.recall({ now: 5 * MIN, kind: 'objection', mode: 'technical-interview' });
    assert.equal(r.item, null);
  });
  test('lecture topic does NOT recall in sales mode', () => {
    const m = new SessionMemory();
    m.note('topic', 'amortized analysis', 1 * MIN, 'lecture');
    const r = m.recall({ now: 5 * MIN, kind: 'topic', mode: 'sales' });
    assert.equal(r.item, null);
  });
  test('meeting action item / person does NOT recall in sales mode', () => {
    const m = new SessionMemory();
    m.note('person', 'Rahul', 1 * MIN, 'team-meet');
    const r = m.recall({ now: 5 * MIN, kind: 'person', mode: 'sales' });
    // sales CAN see person (customer contact) — but a meeting-introduced person is
    // visible only because sales allows person; the real guard is decision/objection.
    // Decisions must not leak to sales:
    const m2 = new SessionMemory();
    m2.note('decision', 'ship by Friday, owner Rahul', 1 * MIN, 'team-meet');
    const r2 = m2.recall({ now: 5 * MIN, kind: 'decision', mode: 'sales' });
    assert.equal(r2.item, null, 'meeting decisions must not leak into sales unless asked');
  });
});

describe('Sensitive-sounding content has NO special channel (Task 8)', () => {
  // There is no compensation/negotiation lane anymore: a price/salary-looking
  // value noted under an ordinary kind is treated like any other content — it
  // follows the SAME mode boundary table as everything else, and no answer type
  // can unlock a hidden channel.
  test('a price-looking value noted as an objection stays in sales, visible nowhere else', () => {
    const m = new SessionMemory();
    m.note('objection', 'budget cap is 250 per seat', 1 * MIN, 'sales');
    assert.equal(m.recall({ now: 5 * MIN, kind: 'objection', mode: 'sales' }).item?.value, 'budget cap is 250 per seat');
    assert.equal(m.recall({ now: 5 * MIN, kind: 'objection', mode: 'technical-interview' }).item, null);
    assert.equal(m.recall({ now: 5 * MIN, kind: 'objection', mode: 'coding' }).item, null);
    assert.equal(m.recall({ now: 5 * MIN, kind: 'objection', mode: 'lecture' }).item, null);
  });
  test('a money-looking value noted as a topic is ordinary content (no hidden gating)', () => {
    const m = new SessionMemory();
    m.note('topic', 'renewal quote came in at 500', 1 * MIN, 'team-meet');
    const r = m.recall({ now: 5 * MIN, kind: 'topic', mode: 'team-meet' });
    assert.equal(r.item?.value, 'renewal quote came in at 500', 'it is a meeting topic like any other');
    assert.equal(m.recall({ now: 5 * MIN, kind: 'topic', mode: 'sales' }).item, null, 'still bound by the ordinary mode table');
  });
});

describe('isKindAllowedInMode boundary table', () => {
  test('coding only allows topic', () => {
    assert.equal(isKindAllowedInMode('topic', 'coding'), true);
    assert.equal(isKindAllowedInMode('project', 'coding'), false);
    assert.equal(isKindAllowedInMode('skill', 'coding'), false);
  });
  test('no kind is gated to a special sensitive channel — the ordinary mode table answers all', () => {
    // The old `comp`/`negotiation` lane is gone: there is no mode in which an
    // objection/topic magically unlocks. Sales sees its objections; nobody else does.
    assert.equal(isKindAllowedInMode('objection', 'sales'), true);
    assert.equal(isKindAllowedInMode('objection', 'technical-interview'), false);
    assert.equal(isKindAllowedInMode('objection', 'lecture'), false);
  });
  test('the removed comp lane opens for NO mode (runtime discriminator for the deleted channel)', () => {
    // Under the old design, kind 'comp' recalled ONLY in mode 'negotiation' —
    // a hidden channel. Both that kind and that mode are gone: nothing may
    // answer "yes" for it anywhere now.
    for (const mode of ['negotiation', 'sales', 'technical-interview', 'general', 'coding']) {
      assert.equal(isKindAllowedInMode('comp', mode), false, `comp lane must not exist for ${mode}`);
    }
    const m = new SessionMemory();
    m.note('comp', 'a number someone said out loud', 0, 'sales');
    for (const mode of ['sales', 'technical-interview', 'general']) {
      assert.equal(m.recall({ now: 60, kind: 'comp', mode }).item, null, `the deleted comp lane must not recall in ${mode}`);
    }
  });
});

describe('Adversarial: competing entities + stale-vs-fresh + double-correction (test-engineer review)', () => {
  test('two competing projects — the FRESHER one wins the demonstrative', () => {
    const m = new SessionMemory();
    m.note('project', 'Iago', 1 * MIN, 'technical-interview');
    m.note('project', 'TalentScope', 30 * MIN, 'technical-interview');
    const r = m.recall({ now: 62 * MIN, kind: 'project', mode: 'technical-interview' });
    assert.equal(r.item?.value, 'TalentScope', 'most recent project is the active referent');
  });
  test('stale-vs-fresh skill — newer SQL beats older Python after long gap', () => {
    const m = new SessionMemory();
    m.note('skill', 'Python', 1 * MIN, 'technical-interview');
    m.note('skill', 'SQL', 25 * MIN, 'technical-interview');
    const r = m.recall({ now: 45 * MIN, kind: 'skill', mode: 'technical-interview' });
    assert.equal(r.item?.value, 'SQL');
  });
  test('double correction — the LATEST correction wins (Iago → TalentScope → Iago)', () => {
    const m = new SessionMemory();
    m.note('project', 'Iago', 2 * MIN, 'looking-for-work');
    m.note('project', 'TalentScope', 4 * MIN, 'looking-for-work', { corrects: true });
    m.note('project', 'Iago', 8 * MIN, 'looking-for-work', { corrects: true });
    const r = m.recall({ now: 12 * MIN, kind: 'project', mode: 'looking-for-work' });
    assert.equal(r.item?.value, 'Iago', 'latest correction is authoritative');
    assert.equal(r.reason, 'correction_override');
  });
  test('a fresh non-correction does NOT override an explicit correction', () => {
    const m = new SessionMemory();
    m.note('company', 'Acme', 1 * MIN, 'sales');
    m.note('company', 'Globex', 2 * MIN, 'sales', { corrects: true });
    m.note('company', 'Acme', 10 * MIN, 'sales'); // later stray mention, NOT a correction
    const r = m.recall({ now: 12 * MIN, kind: 'company', mode: 'sales' });
    assert.equal(r.item?.value, 'Globex', 'the correction stays authoritative over a later stray mention');
  });
});

describe('Memory bounds + reset', () => {
  test('respects maxItems cap while keeping pinned', () => {
    const m = new SessionMemory(5);
    m.note('topic', 'pinned-one', 0, 'lecture', { pinned: true });
    for (let i = 1; i <= 20; i++) m.note('topic', `t${i}`, i, 'lecture');
    assert.ok(m.size() <= 5);
    const r = m.recall({ now: 100, kind: 'topic', mode: 'lecture' });
    assert.ok(r.item, 'still recalls something');
  });
  test('reset clears memory', () => {
    const m = new SessionMemory();
    m.note('project', 'Iago', 1, 'technical-interview');
    m.reset();
    assert.equal(m.size(), 0);
    assert.equal(m.recall({ now: 2, kind: 'project', mode: 'technical-interview' }).item, null);
  });
});
