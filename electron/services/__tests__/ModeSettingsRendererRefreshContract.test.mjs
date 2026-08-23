// Task 6 — Modes settings renderer → revisioned settings contract → runtime
// refresh, proven behaviorally.
//
// What this suite executes (no source-shape assertions — those are review-time
// acceptance greps per the plan):
//
//  1. The renderer save queue (src/components/settings/modeSettingsSaveQueue.ts,
//     transpiled in place and required as CJS) — the single settings-save path
//     ModesSettings.tsx uses for User Prompt / transcript windows / trigger
//     policy / dynamic actions:
//       a. near-simultaneous edits merge into ONE revision-checked save;
//       b. a stale settings_revision conflict refetches the revision and retries
//          with the fresh revision (never `undefined`), newer local edits win;
//       c. queued patches are keyed by the mode id captured at edit time — a
//          flush for mode A never applies A's patch to mode B;
//       d. edit-then-duplicate flushes the source mode's pending patch before
//          the duplicate call proceeds;
//       e. saves serialize per mode while a previous save is in flight;
//       f. the old 1200-char prompt cap is gone — a >1200-char userPrompt flows
//          through unchanged.
//
//  2. The runtime refresh path: a running IntelligenceEngine session bound to a
//     D&D mode observes a settings-path dynamic-action edit after
//     `refreshDynamicActionContextForActiveMode()` without a mode switch or a
//     new meeting, and `modesUpdateSettings` returns row-level regex warnings.
//     Uses the real bundled ModesManager + a real temp SQLite database.
//
//  3. The IntelligenceManager facade forwards
//     `refreshDynamicActionContextForActiveMode()` to its engine.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const cjsRequire = createRequire(import.meta.url);

// Stub `electron` in the CJS cache BEFORE importing any dist bundle so the
// lazily constructed DatabaseManager instances inside those bundles land on a
// throwaway temp userData dir (precedent: ModesManager.test.mjs).
const electronStub = {
  app: { getPath: () => electronStub.userData, isPackaged: false },
  userData: fs.mkdtempSync(path.join(os.tmpdir(), 'iago-task6-refresh-')),
  shell: { openPath: async () => '' },
  ipcMain: { on: () => {}, handle: () => {}, removeAllListeners: () => {} },
  BrowserWindow: { getAllWindows: () => [] },
};
const electronStubModule = new Module('electron');
electronStubModule.exports = electronStub;
electronStubModule.loaded = true;
cjsRequire.cache.electron = electronStubModule;
try { cjsRequire.cache[cjsRequire.resolve('electron')] = electronStubModule; } catch { /* no on-disk electron in this env */ }

const sqliteAvailable = (() => {
  try {
    const Database = cjsRequire('better-sqlite3');
    new Database(':memory:').close();
    return true;
  } catch { return false; }
})();

function distUrl(rel) {
  return pathToFileURL(path.resolve(repoRoot, 'dist-electron', rel)).href;
}

// ── Save-queue module loading (renders-side TS → CJS in a temp file) ───────

function loadQueueModule() {
  const ts = cjsRequire('typescript');
  const source = fs.readFileSync(path.join(repoRoot, 'src/components/settings/modeSettingsSaveQueue.ts'), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: 'modeSettingsSaveQueue.ts',
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iago-msq-'));
  const file = path.join(dir, 'modeSettingsSaveQueue.cjs');
  fs.writeFileSync(file, outputText);
  return cjsRequire(file);
}

function makeQueueHarness(overrides = {}) {
  const { createModeSettingsSaveQueue, mergeModeSettingsPatch } = loadQueueModule();
  const calls = { update: [], get: [], applied: [], errors: [] };
  const timers = [];
  let updateImpl = overrides.updateImpl ?? (async (modeId, patch, revision) => ({ success: true, revision: (revision ?? 0) + 1 }));
  let getImpl = overrides.getImpl ?? (async () => ({ success: true, revision: 0 }));
  // The consumer-facing queuePatch debounce fires a flush for a specific
  // modeId; we capture the modeId by wrapping queuePatch (the module-level
  // debounce callback carries it closed over).
  const queue = createModeSettingsSaveQueue({
    updateSettings: async (modeId, patch, revision) => {
      calls.update.push({ modeId, patch, revision });
      return updateImpl(modeId, patch, revision);
    },
    getSettings: async (modeId) => {
      calls.get.push(modeId);
      return getImpl(modeId);
    },
    onApplied: (modeId, result) => calls.applied.push({ modeId, result }),
    onError: (modeId, error) => calls.errors.push({ modeId, error }),
    debounceMs: 10,
    setTimer: (fn) => { const entry = { fn, modeId: undefined }; timers.push(entry); return entry; },
    clearTimer: (entry) => { const i = timers.indexOf(entry); if (i >= 0) timers.splice(i, 1); },
  });
  // Tag each timer entry with the mode whose patch scheduled it.
  const baseQueuePatch = queue.queuePatch;
  const wrappingQueue = {
    ...queue,
    queuePatch: (modeId, patch) => {
      const before = timers.length;
      baseQueuePatch(modeId, patch);
      if (timers.length > before) timers[timers.length - 1].modeId = modeId;
    },
  };
  const runDebounced = (modeId) => {
    const fired = [];
    for (let i = timers.length - 1; i >= 0; i--) {
      if (modeId === undefined || timers[i].modeId === modeId) {
        fired.push(timers[i]);
        timers.splice(i, 1);
      }
    }
    for (const entry of fired) entry.fn();
  };
  return { queue: wrappingQueue, mergeModeSettingsPatch, calls, runDebounced, setUpdateImpl: (fn) => { updateImpl = fn; }, setGetImpl: (fn) => { getImpl = fn; } };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// ── 1a. Merge semantics ────────────────────────────────────────────────────

test('mergeModeSettingsPatch deep-merges transcriptPolicy, replaces dynamicActions, preserves later user input', () => {
  const { mergeModeSettingsPatch } = loadQueueModule();
  const merged = mergeModeSettingsPatch(
    { userPrompt: 'first', transcriptPolicy: { fastGateWindowSeconds: 30 }, dynamicActions: [{ id: 'a1' }] },
    { transcriptPolicy: { answerContextWindowSeconds: 240 } },
  );
  assert.deepEqual(merged.transcriptPolicy, { fastGateWindowSeconds: 30, answerContextWindowSeconds: 240 });
  assert.equal(merged.userPrompt, 'first');
  assert.deepEqual(merged.dynamicActions, [{ id: 'a1' }]);

  const replaced = mergeModeSettingsPatch(
    { dynamicActions: [{ id: 'a1' }] },
    { dynamicActions: [{ id: 'a2' }, { id: 'a3' }] },
  );
  assert.deepEqual(replaced.dynamicActions, [{ id: 'a2' }, { id: 'a3' }], 'dynamicActions is replaced wholesale, never concatenated');

  // Later same-field user input wins (stale failed writes never clobber it).
  const laterWins = mergeModeSettingsPatch({ userPrompt: 'stale' }, { userPrompt: 'fresh' });
  assert.equal(laterWins.userPrompt, 'fresh');
});

test('near-simultaneous edits collapse into one revision-checked save and a >1200-char prompt persists unchanged', async () => {
  const { queue, calls, runDebounced } = makeQueueHarness();
  queue.setKnownRevision('m1', 3);
  const longPrompt = `DM guidance ${'x'.repeat(5000)}`;
  queue.queuePatch('m1', { userPrompt: longPrompt });
  queue.queuePatch('m1', { transcriptPolicy: { answerContextWindowSeconds: 240 } });
  assert.equal(calls.update.length, 0, 'debounce not yet fired — no write left the renderer');
  runDebounced();
  await queue.flushAllModeSettingsPatches('m1');

  assert.equal(calls.update.length, 1, 'both edits merged into ONE save');
  assert.equal(calls.update[0].modeId, 'm1');
  assert.equal(calls.update[0].revision, 3, 'save is revision-checked against the last known revision');
  assert.equal(calls.update[0].patch.userPrompt, longPrompt, 'prompt above the old 1200-char cap flows through unchanged');
  assert.deepEqual(calls.update[0].patch.transcriptPolicy, { answerContextWindowSeconds: 240 });
  assert.deepEqual(calls.applied, [{ modeId: 'm1', result: { success: true, revision: 4 } }]);
  assert.equal(queue.getKnownRevision('m1'), 4, 'applied revision becomes the new known revision');
});

test('stale-revision conflict refetches the revision and retries with it (never undefined); newer local edits win', async () => {
  const { queue, calls, setUpdateImpl, setGetImpl } = makeQueueHarness();
  queue.setKnownRevision('m1', 3);

  let resolveFirst;
  const firstCall = new Promise((resolve) => { resolveFirst = resolve; });
  let callCount = 0;
  setUpdateImpl(async (_modeId, _patch, _revision) => {
    callCount += 1;
    if (callCount === 1) {
      const release = await firstCall;
      if (release === 'conflict') return { success: false, conflict: true };
    }
    return { success: true, revision: 10 };
  });
  setGetImpl(async () => ({ success: true, settings: {}, revision: 9 }));

  queue.queuePatch('m1', { userPrompt: 'kept prompt' });
  const flushPromise = queue.flushAllModeSettingsPatches('m1');
  await tick();
  assert.equal(calls.update.length, 1, 'first save attempt in flight');
  assert.equal(calls.update[0].revision, 3);

  // A newer local edit lands while the conflicting save is being resolved.
  queue.queuePatch('m1', { transcriptPolicy: { fastGateWindowSeconds: 45 } });
  resolveFirst('conflict');
  await flushPromise;

  assert.equal(calls.update.length, 2, 'conflicted save is retried exactly once');
  assert.equal(calls.update[1].revision, 9, 'retry sends the refetched revision — never undefined');
  assert.equal(calls.update[1].patch.userPrompt, 'kept prompt');
  assert.deepEqual(calls.update[1].patch.transcriptPolicy, { fastGateWindowSeconds: 45 });
  assert.deepEqual(calls.applied, [{ modeId: 'm1', result: { success: true, revision: 10 } }]);
  assert.equal(queue.getKnownRevision('m1'), 10);
});

// ── 1c/1d. Mode-keyed queues + flush-before-duplicate ordering ─────────────

test('queued patches stay keyed by the mode captured at edit time; flushing mode A never writes mode B', async () => {
  const { queue, calls, runDebounced } = makeQueueHarness();
  queue.setKnownRevision('mA', 5);
  queue.setKnownRevision('mB', 7);
  queue.queuePatch('mA', { userPrompt: 'prompt for A' });
  queue.queuePatch('mB', { userPrompt: 'prompt for B' });
  runDebounced('mA'); // only mode A's debounce fires (mode B's edits are a separate queue)
  await tick();
  await queue.flushAllModeSettingsPatches('mA');

  assert.equal(calls.update.length, 1, 'only mode A flushed');
  assert.equal(calls.update[0].modeId, 'mA');
  assert.equal(calls.update[0].revision, 5, 'mode A save used mode A revision');
  assert.equal(calls.update[0].patch.userPrompt, 'prompt for A');
  assert.equal(queue.hasPendingOrInFlight('mB'), true, 'mode B patch untouched by the A flush');

  runDebounced('mB');
  await queue.flushAllModeSettingsPatches('mB');
  assert.equal(calls.update.length, 2);
  assert.equal(calls.update[1].modeId, 'mB');
  assert.equal(calls.update[1].revision, 7, 'mode B save used mode B revision — no cross-mode application');
});

test('edit-then-duplicate flushes the source mode pending patch before the duplicate runs', async () => {
  const order = [];
  let releaseSave;
  const gate = new Promise((resolve) => { releaseSave = resolve; });
  const { queue, calls } = makeQueueHarness({
    updateImpl: async () => {
      order.push('save');
      await gate; // hold the save in flight so the flush cannot resolve yet
      return { success: true, revision: 3 };
    },
  });
  queue.setKnownRevision('mA', 2);
  queue.queuePatch('mA', { userPrompt: 'latest unsaved prompt' });

  // The component's duplicate handler: flush the source mode, then duplicate.
  const duplicateFlow = (async () => {
    await queue.flushAllModeSettingsPatches('mA');
    order.push('duplicate');
  })();

  await tick();
  assert.deepEqual(order, ['save'], 'in-flight save started, flush not resolved');
  await tick();
  assert.ok(!order.includes('duplicate'), 'duplicate cannot proceed while the source flush is pending');

  releaseSave();
  await duplicateFlow;
  assert.deepEqual(order, ['save', 'duplicate'], 'duplicate proceeds only after the source flush resolved');
  assert.equal(calls.update[0].patch.userPrompt, 'latest unsaved prompt');
});

test('saves serialize per mode while a previous save is in flight; revision threads across retries', async () => {
  const { queue, calls, setUpdateImpl, runDebounced } = makeQueueHarness();
  queue.setKnownRevision('m1', 1);

  let releaseFirst;
  const gate = new Promise((resolve) => { releaseFirst = resolve; });
  let callCount = 0;
  setUpdateImpl(async (_modeId, _patch, revision) => {
    callCount += 1;
    if (callCount === 1) await gate;
    return { success: true, revision: (revision ?? 0) + 1 };
  });

  queue.queuePatch('m1', { userPrompt: 'one' });
  runDebounced();
  await tick();
  assert.equal(calls.update.length, 1, 'first save started');

  queue.queuePatch('m1', { transcriptPolicy: { answerContextWindowSeconds: 300 } });
  runDebounced();
  await tick();
  assert.equal(calls.update.length, 1, 'second save cannot overtake the in-flight one');

  releaseFirst();
  await queue.flushAllModeSettingsPatches('m1');
  assert.equal(calls.update.length, 2);
  assert.equal(calls.update[1].revision, 2, 'second save chains on the revision returned by the first');
  assert.deepEqual(calls.update[1].patch, { transcriptPolicy: { answerContextWindowSeconds: 300 } });
});

test('flush drains an already in-flight save and any queued retry before resolving', async () => {
  const { queue, calls, setUpdateImpl } = makeQueueHarness();
  queue.setKnownRevision('m1', 4);

  let callCount = 0;
  setUpdateImpl(async () => {
    callCount += 1;
    if (callCount === 1) return { success: false, conflict: true };
    return { success: true, revision: 8 };
  });
  queue.queuePatch('m1', { dynamicActions: [] });
  await queue.flushAllModeSettingsPatches('m1');

  assert.equal(calls.update.length, 2, 'conflict retry drained inside the flush');
  assert.equal(queue.hasPendingOrInFlight('m1'), false, 'nothing left pending after a successful drain');
});

// ── 1e+. Permanent-failure propagation: a failed flush must REJECT so a
// dependent duplicate / mode switch aborts instead of proceeding on stale data.

test('a permanent save failure rejects the flush: a dependent duplicate never proceeds', async () => {
  const { queue, calls } = makeQueueHarness({
    updateImpl: async () => ({ success: false, error: 'disk_full' }),
  });
  queue.setKnownRevision('mA', 2);
  queue.queuePatch('mA', { userPrompt: 'unsaved edit' });

  const order = [];
  const duplicateFlow = (async () => {
    await queue.flushAllModeSettingsPatches('mA');
    order.push('duplicate');
  })();
  await assert.rejects(duplicateFlow, /disk_full/, 'flush must reject on permanent save failure');
  assert.deepEqual(order, [], 'duplicate must not proceed after a failed flush');
  assert.deepEqual(calls.errors, [{ modeId: 'mA', error: 'disk_full' }], 'renderer error listener still fired');
});

test('a thrown save transport rejects the flush the same way', async () => {
  const { queue, calls } = makeQueueHarness({
    updateImpl: async () => { throw new Error('ipc_channel_closed'); },
  });
  queue.setKnownRevision('mB', 1);
  queue.queuePatch('mB', { systemPrompt: 's' });

  const order = [];
  const switchFlow = (async () => {
    await queue.flushAllModeSettingsPatches('mB');
    order.push('switch');
  })();
  await assert.rejects(switchFlow, /ipc_channel_closed/);
  assert.deepEqual(order, [], 'mode switch must not proceed after a failed flush');
  assert.deepEqual(calls.errors, [{ modeId: 'mB', error: 'ipc_channel_closed' }]);
});

test('persistent conflicts past the retry bound reject the flush instead of silently resolving', async () => {
  const { queue, calls } = makeQueueHarness({
    updateImpl: async () => ({ success: false, conflict: true }),
    getImpl: async () => ({ success: true, revision: 42 }),
  });
  queue.setKnownRevision('mC', 1);
  queue.queuePatch('mC', { userPrompt: 'x' });

  await assert.rejects(queue.flushAllModeSettingsPatches('mC'), /settings_save_conflict/);
  assert.equal(calls.update.length, 4, 'initial save + bounded conflict retries, then failure surfaces');
  assert.deepEqual(calls.errors.at(-1), { modeId: 'mC', error: 'settings_save_conflict' });
});

// ── 1f. Failed patches SURVIVE the rejected flush. The rejection contract
// alone (1e) is not enough: if the failure also drops the patch, the very
// next dependent action sees hasPendingOrInFlight() === false and proceeds —
// silently discarding an edit the user still sees on screen. The failed patch
// must be restored pending (newer local edits still winning field-wise), so
// navigation stays blocked and a recovered retry lands the same edit.

test('a failed flush keeps the patch pending: a recovered retry lands the same edit', async () => {
  const { queue, calls, setUpdateImpl } = makeQueueHarness({
    updateImpl: async () => { throw new Error('ipc_channel_closed'); },
  });
  queue.setKnownRevision('mF', 3);
  queue.queuePatch('mF', { userPrompt: 'unsaved edit' });

  await assert.rejects(queue.flushAllModeSettingsPatches('mF'), /ipc_channel_closed/,
    'the immediate-reject semantics from the round-2 contract must hold');
  assert.equal(queue.hasPendingOrInFlight('mF'), true,
    'the failed patch must remain pending after the rejected flush');

  setUpdateImpl(async (modeId, patch, revision) => ({ success: true, revision: (revision ?? 0) + 1 }));
  await queue.flushAllModeSettingsPatches('mF');
  assert.equal(calls.update.length, 2, 'the recovered flush retried the surviving patch');
  assert.equal(calls.update[1].patch.userPrompt, 'unsaved edit', 'the retry carried the same edit');
  assert.equal(calls.update[1].revision, 3, 'the retry reuses the last known revision');
  assert.equal(calls.applied.length, 1, 'the retried save reports applied');
  assert.equal(queue.hasPendingOrInFlight('mF'), false, 'clean after the recovered save');
});

test('a mode switch stays blocked while a failed patch is outstanding, until the retried flush succeeds', async () => {
  const { queue, calls, setUpdateImpl } = makeQueueHarness({
    updateImpl: async () => ({ success: false, error: 'disk_full' }),
  });
  queue.setKnownRevision('mA', 2);
  queue.queuePatch('mA', { systemPrompt: 's' });

  // Mirror handleSelectMode: flush first; only proceed when the flush resolved.
  const order = [];
  const attemptSwitch = async () => {
    await queue.flushAllModeSettingsPatches('mA');
    order.push('switch');
  };

  await assert.rejects(attemptSwitch());
  assert.deepEqual(order, [], 'first switch attempt blocked by the failure');
  assert.equal(queue.hasPendingOrInFlight('mA'), true, 'the failed edit is still outstanding');

  // A second attempt while the transport is still broken stays blocked — the
  // blocked state does not depend on the first rejection being remembered.
  await assert.rejects(attemptSwitch());
  assert.deepEqual(order, [], 'switch attempts keep blocking while the patch fails');

  setUpdateImpl(async () => ({ success: true, revision: 7 }));
  await attemptSwitch();
  assert.deepEqual(order, ['switch'], 'the retried flush clears the blocked switch');
  assert.equal(queue.hasPendingOrInFlight('mA'), false);
});

test('conflict-retry exhaustion also keeps the patch pending for a later successful retry', async () => {
  const { queue, calls, setUpdateImpl } = makeQueueHarness({
    updateImpl: async () => ({ success: false, conflict: true }),
    getImpl: async () => ({ success: true, revision: 42 }),
  });
  queue.setKnownRevision('mC2', 1);
  queue.queuePatch('mC2', { userPrompt: 'x' });

  await assert.rejects(queue.flushAllModeSettingsPatches('mC2'), /settings_save_conflict/);
  assert.equal(calls.update.length, 4, 'bounded retries attempted before surfacing');
  assert.equal(queue.hasPendingOrInFlight('mC2'), true,
    'the conflict-exhausted patch must remain pending');

  setUpdateImpl(async () => ({ success: true, revision: 43 }));
  await queue.flushAllModeSettingsPatches('mC2');
  assert.equal(calls.update.length, 5, 'the surviving patch retried after recovery');
  assert.equal(calls.update[4].revision, 42, 'retry threads the last refetched revision');
  assert.equal(queue.hasPendingOrInFlight('mC2'), false);
});

// ── 1h. Revision-guard (round-8 finding): applyModeSettingsMutation SKIPS
// its conflict check when expectedRevision is undefined (DatabaseManager
// `params.expectedRevision !== undefined && ...`). A save dispatched from a
// blank editor state after a failed settings load would therefore write
// unconditionally — permanently overwriting persisted settings with no
// conflict detection. The queue (the single save seam) must refuse to
// dispatch while no revision is known, surface a visible failure, and keep
// the edit outstanding so dependent actions (switch/duplicate) stay blocked.

test('a save is never dispatched with an undefined expectedRevision — the seam fails visibly instead', async () => {
  const { queue, calls } = makeQueueHarness();
  // No setKnownRevision: the mode's settings never loaded (or the load failed).
  queue.queuePatch('mU', { systemPrompt: 'blank-editor keystroke' });
  await assert.rejects(queue.flushAllModeSettingsPatches('mU'), /settings_revision_unknown/,
    'the flush must reject rather than dispatch a revisionless save');
  assert.equal(calls.update.length, 0, 'no save ever dispatches without a known revision');
  assert.deepEqual(calls.errors, [{ modeId: 'mU', error: 'settings_revision_unknown' }],
    'the inconsistent state surfaces on the renderer error listener');
  assert.equal(queue.hasPendingOrInFlight('mU'), true,
    'the edit stays outstanding — it is not silently discarded, and dependent actions stay blocked');
});

// ── 1g. Mode-level mutations (reset-to-preset / template change) rewrite the
// WHOLE saved settings row and bump the revision. Without a flush-first
// quiesce, a still-armed debounce timer (the user typed <800ms before clicking
// Reset) flushes AFTER the mutation and lands pre-mutation data on the fresh
// revision. The component-level discipline lives in ModesSettings.tsx
// (handleResetMode / handleSaveTemplate); these tests pin the QUEUE primitive
// that discipline is built on: quiesceForModeMutation.

// Hazard control (documents the queue mechanics the component fix relies on):
// an armed debounce timer left alone DOES flush onto the post-mutation
// revision — exactly the stale landing the quiesce removes.
test('hazard control: without the quiesce, an armed debounce timer lands a pre-mutation edit after the mutation', async () => {
  const { queue, calls, runDebounced } = makeQueueHarness();
  queue.setKnownRevision('mR', 5);
  queue.queuePatch('mR', { userPrompt: 'typed right before reset' });

  // Mutation happens with no queue discipline; the revision bumps.
  queue.setKnownRevision('mR', 6);
  runDebounced('mR');
  await tick();

  assert.equal(calls.update.length, 1, 'the armed timer still flushed');
  assert.equal(calls.update[0].revision, 6, 'the pre-mutation edit lands on the post-mutation revision');
  assert.equal(calls.update[0].patch.userPrompt, 'typed right before reset');
});

test('quiesceForModeMutation flushes queued edits BEFORE the mutation and disarms the pending debounce timer', async () => {
  const { queue, calls, runDebounced } = makeQueueHarness();
  queue.setKnownRevision('mR', 5);
  queue.queuePatch('mR', { transcriptPolicy: { answerContextWindowSeconds: 600 } });

  // Mirror ModesSettings.handleResetMode / handleSaveTemplate ordering.
  let updatesAtMutationStart = -1;
  await queue.quiesceForModeMutation('mR');
  updatesAtMutationStart = calls.update.length;
  // …mutation runs here (reset bumps the revision; template change rewrites settings)…
  queue.setKnownRevision('mR', 6);

  assert.equal(updatesAtMutationStart, 1, 'the queued edit flushed before the mutation began');
  assert.equal(calls.update[0].revision, 5, 'the pre-mutation flush threads the pre-mutation revision');
  assert.equal(queue.hasPendingOrInFlight('mR'), false, 'nothing pending across the mutation boundary');

  // The captured debounce timer (armed at edit time, now past the mutation)
  // must have been disarmed — firing the harness slot is a no-op.
  runDebounced('mR');
  await tick();
  assert.equal(calls.update.length, 1, 'no post-mutation flush can land stale data');
});

test('a failed pre-mutation flush aborts the mutation (banner path) and leaves the edit outstanding', async () => {
  const { queue, calls } = makeQueueHarness({
    updateImpl: async () => { throw new Error('disk_full'); },
  });
  queue.setKnownRevision('mR', 5);
  queue.queuePatch('mR', { userPrompt: 'x' });

  // The component catches this rejection into the error banner and returns
  // before ever calling modesResetToPreset / modesUpdate.
  await assert.rejects(queue.quiesceForModeMutation('mR'), /disk_full/);
  assert.equal(queue.hasPendingOrInFlight('mR'), true,
    'the edit stays outstanding for the retry (finding-2 restore semantics compose)');
  assert.equal(calls.update.length, 1, 'no hidden duplicate save attempts');
});

// ── 2. Runtime refresh through the real settings path ──────────────────────

class StubLLMHelper {
  getActiveModel() { return { provider: 'gemini', model: 'gemini-3-flash' }; }
  isStreamingSupported() { return true; }
  getGeminiClient() { return null; }
  getOpenAIClient() { return null; }
  getClaudeClient() { return null; }
  getGroqClient() { return null; }
  getOllamaClient() { return null; }
  getModesManager() { return { getActiveMode: () => null, getActiveModeSystemPromptSuffix: () => '' }; }
  getSettingsManager() { return { get: () => null, set: () => {} }; }
}

test('settings-path dynamic action edit refreshes the running session detector without a mode switch', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');

  const { ModesManager } = await import(distUrl('electron/services/ModesManager.js'));
  const { IntelligenceEngine } = await import(distUrl('electron/IntelligenceEngine.js'));
  const { SessionTracker } = await import(distUrl('electron/SessionTracker.js'));

  const mgr = ModesManager.getInstance();
  mgr.ensureSeeded();
  const mode = mgr.createModeFromPreset({ presetId: 'dnd-dm-helper', name: 'Task6 Refresh Harness' });
  mgr.setActiveMode(mode.id);

  const engine = new IntelligenceEngine(new StubLLMHelper(), new SessionTracker());
  const emitted = [];
  engine.on('dynamic_action_emitted', (action) => emitted.push(action));

  engine.setDynamicActionContext({
    sessionId: 'sess-task6',
    modeId: mode.id,
    modeTemplateType: mode.templateType,
  });

  const sentinel = 'zelphor quenching lunar table';
  const feed = () => engine.handleTranscript(
    { speaker: 'user', text: `and then the DM says ${sentinel} to the party`, timestamp: Date.now(), final: true },
    /* skipRefinementCheck */ true,
  );

  feed();
  assert.equal(emitted.filter((a) => a.type === 'dm_refresh_sentinel').length, 0,
    'baseline: no saved trigger matches the sentinel phrase');

  // Save the new trigger through the revisioned settings contract — the same
  // call modesUpdateSettings makes (jump-in trigger editor save path).
  const loaded = mgr.getModeSettings(mode.id);
  const newAction = {
    id: 'act_sentinel',
    enabled: true,
    type: 'dm_refresh_sentinel',
    label: 'Sentinel probe',
    priority: 0.7,
    promptInstruction: 'Answer the sentinel probe.',
    patterns: [{ id: 'pat_ok', kind: 'phrase', value: sentinel }],
  };
  const badAction = {
    id: 'act_bad_regex',
    enabled: true,
    type: 'dm_bad_regex',
    label: 'Broken regex row',
    priority: 0.5,
    promptInstruction: 'Never fires.',
    patterns: [{ id: 'pat_bad', kind: 'regex', value: '([unclosed' }],
  };
  const saved = mgr.updateModeSettings(mode.id, { dynamicActions: [newAction, badAction] }, loaded.revision);
  assert.equal(saved.success, true);
  assert.ok(Array.isArray(saved.dynamicActionWarnings),
    'settings saves return row-level dynamic-action warnings (empty or populated)');
  const badWarning = saved.dynamicActionWarnings.find((w) => w.actionId === 'act_bad_regex' && w.patternId === 'pat_bad');
  assert.ok(badWarning, 'the invalid regex row produces a warning keyed by actionId + patternId');
  assert.ok(!saved.dynamicActionWarnings.some((w) => w.actionId === 'act_sentinel'),
    'the valid phrase row produces no warning');

  // The running session refreshes WITHOUT a mode switch or new meeting.
  engine.refreshDynamicActionContextForActiveMode();
  feed();

  const hit = emitted.find((a) => a.type === 'dm_refresh_sentinel');
  assert.ok(hit, 'edited phrase trigger fires in the current session after refresh');
  assert.equal(hit.sessionId, 'sess-task6', 'session id preserved — no new meeting was started');
  assert.equal(hit.modeId, mode.id, 'mode id preserved');
  assert.equal(hit.modeTemplateType, mode.templateType, 'template type preserved');
  assert.equal(emitted.filter((a) => a.type === 'dm_bad_regex').length, 0,
    'invalid regex stays inert — it never crashes or blocks the valid sibling trigger');
});

test('a saved config with zero dynamic actions is authoritative: no hidden MODE_TRIGGERS fallback on initial bind', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const { ModesManager } = await import(distUrl('electron/services/ModesManager.js'));
  const { IntelligenceEngine } = await import(distUrl('electron/IntelligenceEngine.js'));
  const { SessionTracker } = await import(distUrl('electron/SessionTracker.js'));

  const mgr = ModesManager.getInstance();
  mgr.ensureSeeded();
  const mode = mgr.createModeFromPreset({ presetId: 'sales', name: 'Empty Actions Harness' });
  mgr.setActiveMode(mode.id);

  // Saved settings are AVAILABLE but the user deleted every dynamic action.
  const loaded = mgr.getModeSettings(mode.id);
  const saved = mgr.updateModeSettings(mode.id, { dynamicActions: [] }, loaded.revision);
  assert.equal(saved.success, true, 'delete-all-actions save succeeds');
  assert.deepEqual(mgr.getModeSettings(mode.id).settings.dynamicActions, [], 'saved action set is empty');

  const engine = new IntelligenceEngine(new StubLLMHelper(), new SessionTracker());
  const emitted = [];
  engine.on('dynamic_action_emitted', (a) => emitted.push(a));
  engine.setDynamicActionContext({
    sessionId: 'sess-empty-actions',
    modeId: mode.id,
    modeTemplateType: mode.templateType,
  });

  engine.handleTranscript(
    { speaker: 'interviewer', text: 'Honestly, this product is too expensive for my team', timestamp: Date.now(), final: true },
    true,
  );
  assert.equal(emitted.length, 0,
    'a saved-empty action set must not install the static MODE_TRIGGERS pack (no hidden jump-ins)');
});

test('same-session refresh replaces the detector when the saved set leaves zero compiled triggers', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const { ModesManager } = await import(distUrl('electron/services/ModesManager.js'));
  const { IntelligenceEngine } = await import(distUrl('electron/IntelligenceEngine.js'));
  const { SessionTracker } = await import(distUrl('electron/SessionTracker.js'));

  const mgr = ModesManager.getInstance();
  mgr.ensureSeeded();
  const mode = mgr.createModeFromPreset({ presetId: 'dnd-dm-helper', name: 'Refresh To Invalid Harness' });
  mgr.setActiveMode(mode.id);

  const loaded0 = mgr.getModeSettings(mode.id);
  const ok = mgr.updateModeSettings(mode.id, {
    dynamicActions: [
      {
        id: 'act_alpha', enabled: true, type: 'dm_alpha_probe', label: 'Alpha probe',
        priority: 0.7, promptInstruction: 'Answer the alpha probe.',
        patterns: [{ id: 'pat_alpha', kind: 'phrase', value: 'zelphor alpha marker' }],
      },
      // A second action of a DIFFERENT type — the store dedups by (session,
      // mode, type), so a stale post-refresh detector emitting this type is
      // observable even though a same-type repeat would dedup away.
      {
        id: 'act_beta', enabled: true, type: 'dm_beta_probe', label: 'Beta probe',
        priority: 0.7, promptInstruction: 'Answer the beta probe.',
        patterns: [{ id: 'pat_beta', kind: 'phrase', value: 'lunar beta marker' }],
      },
    ],
  }, loaded0.revision);
  assert.equal(ok.success, true);

  const engine = new IntelligenceEngine(new StubLLMHelper(), new SessionTracker());
  const emitted = [];
  engine.on('dynamic_action_emitted', (a) => emitted.push(a));
  engine.setDynamicActionContext({
    sessionId: 'sess-refresh-invalid',
    modeId: mode.id,
    modeTemplateType: mode.templateType,
  });
  engine.handleTranscript(
    { speaker: 'user', text: 'and then the DM says zelphor alpha marker to the party', timestamp: Date.now(), final: true },
    true,
  );
  assert.equal(emitted.length, 1, 'baseline: saved valid trigger fires before the disabling edit');
  assert.equal(emitted[0].type, 'dm_alpha_probe');

  // Save leaves only an invalid pattern — zero compiled triggers. The running
  // session refreshes WITHOUT a mode switch and must stop firing immediately.
  const loaded1 = mgr.getModeSettings(mode.id);
  const invalidOnly = mgr.updateModeSettings(mode.id, {
    dynamicActions: [{
      id: 'act_bad', enabled: true, type: 'dm_bad', label: 'Broken', priority: 0.5,
      promptInstruction: 'Never fires.',
      patterns: [{ id: 'pat_bad', kind: 'regex', value: '([unclosed' }],
    }],
  }, loaded1.revision);
  assert.equal(invalidOnly.success, true);

  engine.refreshDynamicActionContextForActiveMode();
  engine.handleTranscript(
    { speaker: 'user', text: 'and then the DM says lunar beta marker to the party', timestamp: Date.now(), final: true },
    true,
  );
  assert.equal(emitted.filter((a) => a.type === 'dm_beta_probe').length, 0,
    'refresh to an invalid-only saved set must replace the detector (zero compiled triggers = no detection), not leave the previous detector active');
});

// ── 1b. Stale-load guard (modeStateLoader.ts): out-of-order load completion ─
// Mode-specific documents / note sections / settings load through
// modeStateLoader. Switching A→B must (a) synchronously notify onSwitch so the
// panel clears mode-A state, and (b) discard a LATE mode-A response so it can
// never overwrite B's editor. Before this module existed, ModesSettings.tsx
// wired raw unguarded promises, so a slower A response landed on B.

function loadModeStateLoaderModule() {
  const ts = cjsRequire('typescript');
  const source = fs.readFileSync(path.join(repoRoot, 'src/components/settings/modeStateLoader.ts'), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: 'modeStateLoader.ts',
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iago-msl-'));
  const file = path.join(dir, 'modeStateLoader.cjs');
  fs.writeFileSync(file, outputText);
  return cjsRequire(file);
}

function makeLoaderHarness() {
  const { createModeStateLoader } = loadModeStateLoaderModule();
  const deferred = new Map();
  const gate = (key) => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    // Every load issues fresh promises; resolve() answers ALL pending promises
    // for the key so repeated loads of the same mode (A→B→A) resolve together.
    if (!deferred.has(key)) deferred.set(key, []);
    deferred.get(key).push(resolve);
    return promise;
  };
  const api = {
    modesGetDocuments: (id) => gate(`${id}:docs`),
    modesGetNoteSections: (id) => gate(`${id}:sections`),
    modesGetSettings: (id) => gate(`${id}:settings`),
  };
  const sinkCalls = [];
  const loader = createModeStateLoader(api, {
    onSwitch: (modeId) => sinkCalls.push({ kind: 'switch', modeId }),
    onDocuments: (modeId, files) => sinkCalls.push({ kind: 'docs', modeId, payload: files }),
    onNoteSections: (modeId, sections) => sinkCalls.push({ kind: 'sections', modeId, payload: sections }),
    onSettings: (modeId, result) => sinkCalls.push({ kind: 'settings', modeId, payload: result }),
  });
  const resolve = (key, value) => { for (const r of deferred.get(key) ?? []) r(value); };
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return { loader, sinkCalls, resolve, settle };
}

test('mode switch discards late mode-A load responses; B stays authoritative', async () => {
  const { loader, sinkCalls, resolve, settle } = makeLoaderHarness();

  loader.load('A');
  loader.load('B');
  await settle(); // let the API calls of both loads issue before resolving

  // B's responses land first (fast), then A's STALE responses resolve late.
  resolve('B:docs', ['b-doc']);
  resolve('B:settings', { success: true, settings: { userPrompt: 'B prompt' }, revision: 7 });
  resolve('A:docs', ['a-doc-stale']);
  resolve('A:settings', { success: true, settings: { userPrompt: 'A prompt' }, revision: 3 });
  resolve('B:sections', ['b-sec']);
  resolve('A:sections', ['a-sec-stale']);
  await settle();

  assert.deepEqual(
    sinkCalls.filter((c) => c.kind === 'switch').map((c) => c.modeId),
    ['A', 'B'],
    'onSwitch fires synchronously per load so the panel clears the previous mode state',
  );
  const payloads = sinkCalls.filter((c) => c.kind !== 'switch');
  assert.deepEqual(
    payloads.map((c) => c.modeId),
    ['B', 'B', 'B'],
    'every delivered payload belongs to the currently selected mode B',
  );
  assert.deepEqual(
    payloads.filter((c) => c.modeId === 'A'),
    [],
    'a late A response is discarded, never overwriting B state',
  );
  assert.deepEqual(payloads.find((c) => c.kind === 'settings')?.payload?.revision, 7,
    'B settings (revision 7) delivered; A revision 3 never applied');
});

test('A→B→A rapid re-switch delivers only the latest A load', async () => {
  const { loader, sinkCalls, resolve, settle } = makeLoaderHarness();

  loader.load('A');
  loader.load('B');
  loader.load('A');
  await settle(); // let the API calls of all three loads issue before resolving
  // The FIRST A load's responses resolve after the re-switch — stale. So does B's.
  // resolve() answers BOTH pending A loads; only the latest may deliver.
  resolve('A:settings', { success: true, settings: { userPrompt: 'latest A' }, revision: 9 });
  resolve('B:settings', { success: true, settings: { userPrompt: 'B prompt' }, revision: 4 });
  await settle();

  const settingsDeliveries = sinkCalls.filter((c) => c.kind === 'settings');
  assert.equal(settingsDeliveries.length, 1,
    'exactly one settings payload delivers: the first A load and the B load are both stale');
  assert.equal(settingsDeliveries[0].modeId, 'A');
  assert.equal(settingsDeliveries[0].payload?.revision, 9);
});

// Round-8 finding: a settings load that fails MUST surface through the sink
// (ModesSettings renders it on the inline error banner and keeps the editing
// controls inert until a successful load). A silently swallowed failure —
// structured {success:false,error} resolution or a transport throw — leaves
// blank/default controls editable with settingsRevision === undefined, and
// the DB conflict check is skipped for undefined revisions, so a keystroke
// then permanently overwrites persisted settings.

test('a failed settings load surfaces onSettingsError — structured failure and transport throw; a stale failure is discarded', async () => {
  const { createModeStateLoader } = loadModeStateLoaderModule();
  const sinkCalls = [];
  let settingsImpl = async () => ({ success: false, error: 'simulated_settings_load_failed' });
  const loader = createModeStateLoader({
    modesGetDocuments: async () => [],
    modesGetNoteSections: async () => [],
    modesGetSettings: (modeId) => settingsImpl(modeId),
  }, {
    onSwitch: (modeId) => sinkCalls.push({ kind: 'switch', modeId }),
    onDocuments: () => {},
    onNoteSections: () => {},
    onSettings: (modeId, result) => sinkCalls.push({ kind: 'settings', modeId, payload: result }),
    onSettingsError: (modeId, error) => sinkCalls.push({ kind: 'settingsError', modeId, error }),
  });
  const settle = () => new Promise((r) => setTimeout(r, 0));

  // A structured {success:false,error} resolution delivers the failure.
  loader.load('A');
  await settle();
  assert.deepEqual(sinkCalls.filter((c) => c.kind === 'settings'), [],
    'no settings delivery on a failed load');
  assert.deepEqual(sinkCalls.filter((c) => c.kind === 'settingsError'),
    [{ kind: 'settingsError', modeId: 'A', error: 'simulated_settings_load_failed' }],
    'the structured load failure surfaces through the sink');

  // A transport throw surfaces too.
  settingsImpl = async () => { throw new Error('ipc_channel_closed'); };
  loader.load('A');
  await settle();
  assert.deepEqual(sinkCalls.filter((c) => c.kind === 'settingsError').map((c) => c.error),
    ['simulated_settings_load_failed', 'ipc_channel_closed'],
    'a rejected settings load surfaces instead of being swallowed');

  // A late failure from a superseded load is discarded exactly like a late
  // success — it must never stomp the newly selected mode's state.
  let rejectStale;
  settingsImpl = (modeId) => modeId === 'A'
    ? new Promise((_, reject) => { rejectStale = reject; })
    : new Promise(() => {});
  loader.load('A');
  loader.load('B');
  await settle();
  rejectStale(new Error('stale_failure'));
  await settle();
  assert.deepEqual(sinkCalls.filter((c) => c.kind === 'settingsError').map((c) => c.error),
    ['simulated_settings_load_failed', 'ipc_channel_closed'],
    'a superseded load failure is discarded like a superseded success');
});

// Round-8 finding: dynamic-action validation warnings previously lived ONLY
// in the update response, so a settings load (mode switch, preset reload,
// restart) cleared them from the editor even though the on-disk regex was
// still invalid. getModeSettings must RECOMPUTE row-level warnings from the
// persisted settings on every READ, using the exact update-time logic
// (compileSavedDynamicActionTriggers).

test('getModeSettings recomputes dynamic-action validation warnings on READ — no update call needed', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const { ModesManager } = await import(distUrl('electron/services/ModesManager.js'));

  const mgr = ModesManager.getInstance();
  mgr.ensureSeeded();
  const mode = mgr.createModeFromPreset({ presetId: 'dnd-dm-helper', name: 'Read Warnings Harness' });

  // Baseline: factory preset actions compile — a fresh read carries no warnings.
  const baseline = mgr.getModeSettings(mode.id);
  assert.deepEqual(baseline.dynamicActionWarnings, [],
    'valid saved actions produce an unconditionally empty warning list on read');

  const saved = mgr.updateModeSettings(mode.id, {
    dynamicActions: [{
      id: 'act_bad', enabled: true, type: 'dm_bad', label: 'Broken', priority: 0.5,
      promptInstruction: 'Never fires.',
      patterns: [{ id: 'pat_bad', kind: 'regex', value: '([unclosed' }],
    }],
  }, baseline.revision);
  assert.equal(saved.success, true);

  // The restart-equivalent fresh read (switch away+back hits exactly this
  // path) must surface the persisted invalid regex WITHOUT an update call.
  const fresh = mgr.getModeSettings(mode.id);
  const warning = (fresh.dynamicActionWarnings ?? []).find((w) => w.actionId === 'act_bad' && w.patternId === 'pat_bad');
  assert.ok(warning, 'the on-disk invalid regex surfaces its warning from a fresh read');
  assert.match(String(warning.message), /not valid regex|never fire/i);
});

test('a single-window transcriptPolicy patch composes with the mode current windows server-side', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const { ModesManager } = await import(distUrl('electron/services/ModesManager.js'));

  const mgr = ModesManager.getInstance();
  mgr.ensureSeeded();
  const mode = mgr.createModeFromPreset({ presetId: 'dnd-dm-helper', name: 'Task6 Policy Composition' });
  const before = mgr.getModeSettings(mode.id).settings.transcriptPolicy;
  const loaded = mgr.getModeSettings(mode.id);

  // The renderer writes one window per slider move — a partial patch.
  const saved = mgr.updateModeSettings(mode.id, { transcriptPolicy: { answerContextWindowSeconds: 240 } }, loaded.revision);
  assert.equal(saved.success, true);

  const after = mgr.getModeSettings(mode.id).settings.transcriptPolicy;
  assert.equal(after.answerContextWindowSeconds, 240, 'edited window persisted');
  assert.equal(after.fastGateWindowSeconds, before.fastGateWindowSeconds, 'untouched quick-check window preserved');
  assert.equal(after.retrievalQueryWindowSeconds, before.retrievalQueryWindowSeconds, 'untouched retrieval window preserved');
});

test('refreshDynamicActionContextForActiveMode is a safe no-op before any session is bound', async (t) => {
  if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
  const { IntelligenceEngine } = await import(distUrl('electron/IntelligenceEngine.js'));
  const { SessionTracker } = await import(distUrl('electron/SessionTracker.js'));
  const engine = new IntelligenceEngine(new StubLLMHelper(), new SessionTracker());
  assert.doesNotThrow(() => engine.refreshDynamicActionContextForActiveMode());
});

// ── 3. Facade forwarding ───────────────────────────────────────────────────

test('IntelligenceManager.refreshDynamicActionContextForActiveMode forwards to the engine', async () => {
  const { IntelligenceManager } = await import(distUrl('electron/IntelligenceManager.js'));
  const manager = Object.create(IntelligenceManager.prototype);
  const calls = [];
  manager.engine = { refreshDynamicActionContextForActiveMode: () => calls.push('refresh') };
  manager.refreshDynamicActionContextForActiveMode();
  assert.deepEqual(calls, ['refresh'], 'production IPC reaches the engine through the manager facade');
});
