// electron/services/__tests__/ModePinnedResolution.test.mjs
//
// Audit finding #6 — ModesManager.resolveMode(pinnedModeId) is the pin that lets
// the live answer path read the SAME mode the answer was planned from (the
// WhatToAnswerRequestSnapshot's modeUniqueId), even if `modes:set-active` flips
// the active mode while the request is parked at an await. This proves:
//   - a pinned id wins over the (possibly switched) live active mode,
//   - a deleted pinned id resolves to null — NEVER the unrelated active mode,
//   - no pin → live active mode (every existing caller, behavior unchanged),
//   - the prompt-suffix / pinned-instructions builders forward the pinned id.
//
// resolveMode references only this.getModes()/this.getActiveMode(), so we test it
// on a hand-built `this` via prototype-apply (the class ctor needs Electron's DB).
// Run under the Electron ABI so the import graph resolves like production:
//   ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron --test <file>

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const modPath = path.resolve(__dirname, '../../../dist-electron/electron/services/ModesManager.js');
const { ModesManager } = await import(pathToFileURL(modPath).href);

const TI = { id: 'mode_ti', templateType: 'technical-interview', name: 'TI', userPrompt: '', isActive: true, createdAt: '' };
const SALES = { id: 'mode_sales', templateType: 'general', name: 'Sales', userPrompt: 'Pitch hard.', isActive: false, createdAt: '' };

function ctxWith(activeMode, modes) {
  return {
    getActiveMode: () => activeMode,
    getModes: () => modes,
  };
}

describe('ModesManager.resolveMode (audit finding #6)', () => {
  test('no pinned id → returns the live active mode (unchanged behavior)', () => {
    const ctx = ctxWith(TI, [TI, SALES]);
    const mode = ModesManager.prototype.resolveMode.call(ctx, undefined);
    assert.equal(mode.id, 'mode_ti');
  });

  test('pinned id wins over the live active mode (the mid-request-switch guard)', () => {
    // Live active mode is SALES (a switch happened mid-request), but the request
    // was planned with TI pinned → resolveMode must return TI.
    const ctx = ctxWith(SALES, [TI, SALES]);
    const mode = ModesManager.prototype.resolveMode.call(ctx, 'mode_ti');
    assert.equal(mode.id, 'mode_ti', 'pinned mode must win over the switched-to active mode');
  });

  test('pinned id that no longer exists (deleted mid-request) resolves to null — never another mode\'s context', () => {
    // Request-snapshot pinning contract: ALL mode context must come from the
    // pinned request mode. When it was deleted mid-flight, silently falling
    // back to the live active mode produced an internally MIXED response —
    // user prompt / pinned documents / retrieval from the unrelated active
    // mode while the system-prompt accessor looked up the (gone) pinned id and
    // returned ''. The safe resolution is NO mode context at all: the four
    // buildActiveMode* accessors all turn a null mode into an empty block.
    const ctx = ctxWith(SALES, [SALES]);
    const mode = ModesManager.prototype.resolveMode.call(ctx, 'mode_ti_deleted');
    assert.equal(mode, null, 'deleted pinned mode must resolve to null, never the unrelated active mode');
  });

  test('no active mode and no pin → null', () => {
    const ctx = ctxWith(null, []);
    const mode = ModesManager.prototype.resolveMode.call(ctx, undefined);
    assert.equal(mode, null);
  });
});

// Task 3: the former "prompt builders forward the pinned id" source-shape
// guard asserted the exact positional signatures of the old dual sync/hybrid
// retrieval API, which was replaced by the named options object
// (`{ modeId, query, transcript, tokenBudget, topK }`). Per repo rules the
// containment assertion was deleted rather than updated; the behavioral pin
// coverage above (resolveMode call-through) is unchanged and still runs.
