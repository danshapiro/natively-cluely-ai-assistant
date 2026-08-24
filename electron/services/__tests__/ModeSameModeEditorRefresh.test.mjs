// electron/services/__tests__/ModeSameModeEditorRefresh.test.mjs
//
// Delta-round-5 finding (ModesSettings.tsx): a template change
// (handleSaveTemplate) or preset reset (handleResetMode) replaces the mode's
// COMPLETE saved settings and note-section rows — but the success path only
// called fetchModes(). The editor state-loading effect is keyed solely on
// selectedModeId (unchanged for a same-mode mutation), so system/user prompts,
// trigger configuration, transcript policy, dynamic actions, validation
// warnings, documents and note sections stayed from the PREVIOUS template —
// and a later edit could write those stale values back over the new preset.
//
// The fix re-drives the SAME full state-loading path a mode switch uses (the
// modeStateLoader seam), fed with the fresh post-mutation mode row, via
// reloadSelectedModeAfterMutation(). The reset handler's old partial inline
// reload (prompts/transcript policy/dynamic actions only — never trigger
// config, warnings, note sections, or documents) is removed entirely.
//
// Behavioral: emulates the ModesSettings wiring exactly — the sink callbacks
// mirror the component's onSwitch/onDocuments/onNoteSections/onSettings state
// setters, and loadModeState mirrors the component callback (row name/template
// capture + loader.load) — driving the REAL createModeStateLoader and the REAL
// reloadSelectedModeAfterMutation seam (modeStateLoader.ts, transpiled and
// required as CJS; precedent: ModeSettingsRendererRefreshContract).
//
// Round-8 follow-up: the warning-reset behavior the component previously had
// ("every settings load clears dynamic-action warnings") is GONE. The panel's
// onSettings sink now consumes the warnings RECOMPUTED ON READ by the service
// (getModeSettings runs the exact update-time validation,
// compileSavedDynamicActionTriggers, over the persisted settings). The
// harness below mirrors that fixed wiring: the fake backend recomputes
// warnings per read via the REAL compiler from the built bundle, and the
// editor sheet applies result.dynamicActionWarnings instead of clearing.
// The OLD-settings action is a valid phrase row (empty warnings); the
// post-mutation settings carry an invalid regex row that must surface its
// warning from the reload read WITHOUT any update call.
//
// Round-16 follow-up: the post-mutation reload is only safe while the mutated
// mode REMAINS the live selection. A template change / reset whose flush+IPC+
// refresh window spans a selection switch must NO-OP when the refresh resolves
// (never driving loadModeState, never earning the loader's newest token) — a
// stale reload would populate the editor with mode A's state while
// selectedModeId/selectedModeRef identify mode B, and a follow-up edit would
// save A's displayed settings into B. The seam therefore takes a
// selection-consistency probe (isStillSelected) — the same selectedModeRef
// discipline the panel uses for its other async writes — and the panel
// emulator mirrors that wiring via a selection sheet + select() helper below.
//
// Pre-fix (red): the seam export does not exist — the template-change scenario
// fails because nothing re-drives the same-mode editor state load.
//
// Run: npm run build:electron && ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron --test electron/services/__tests__/ModeSameModeEditorRefresh.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const cjsRequire = createRequire(import.meta.url);

// The REAL row-level validation used by the service at update time AND on
// read — imported from the built bundle (leaf module, no electron imports).
const { compileSavedDynamicActionTriggers } = await import(
  pathToFileURL(path.resolve(repoRoot, 'dist-electron/electron/services/modes/ModeSettings.js')).href
);

function loadModeStateLoaderModule() {
  const ts = cjsRequire('typescript');
  const source = fs.readFileSync(path.join(repoRoot, 'src/components/settings/modeStateLoader.ts'), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: 'modeStateLoader.ts',
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iago-msse-'));
  const file = path.join(dir, 'modeStateLoader.cjs');
  fs.writeFileSync(file, outputText);
  return cjsRequire(file);
}

const OLD_SETTINGS = {
  systemPrompt: 'OLD_SYSTEM_PROMPT',
  userPrompt: 'OLD_USER_PROMPT',
  triggerConfig: { enabled: true, criteria: [], fastModelGate: { transcriptWindow: 111 }, bigModel: { transcriptWindow: 222 }, debounceMs: 1 },
  transcriptPolicy: { fastGateWindowSeconds: 111, answerContextWindowSeconds: 222, retrievalQueryWindowSeconds: 333 },
  dynamicActions: [{
    id: 'old-action', type: 'old_type', enabled: true, label: 'Old trigger', priority: 0.5,
    promptInstruction: 'Answer the old probe.',
    patterns: [{ id: 'old-pattern-ok', kind: 'phrase', value: 'zelphor old marker' }],
  }],
};
const NEW_SETTINGS = {
  systemPrompt: 'NEW_PRESET_SYSTEM_PROMPT',
  userPrompt: 'NEW_PRESET_USER_PROMPT',
  triggerConfig: { enabled: false, criteria: [], fastModelGate: { transcriptWindow: 60 }, bigModel: { transcriptWindow: 420 }, debounceMs: 5 },
  transcriptPolicy: { fastGateWindowSeconds: 60, answerContextWindowSeconds: 420, retrievalQueryWindowSeconds: 240 },
  // The post-mutation preset ships an INVALID regex row: the row stays saved
  // but never compiles, and its warning must surface from every fresh read.
  dynamicActions: [{
    id: 'new-action', type: 'new_type', enabled: true, label: 'Broken regex row', priority: 0.5,
    promptInstruction: 'Never fires.',
    patterns: [{ id: 'new-pattern-bad', kind: 'regex', value: '([unclosed' }],
  }],
};

// Mode B's sheets for the selection-switch scenarios: distinct name, prompts,
// revision, sections and documents so "editor bound to B" is unambiguous.
const B_SETTINGS = {
  systemPrompt: 'B_SYSTEM_PROMPT',
  userPrompt: 'B_USER_PROMPT',
  triggerConfig: null,
  transcriptPolicy: { fastGateWindowSeconds: 10, answerContextWindowSeconds: 20, retrievalQueryWindowSeconds: 30 },
  dynamicActions: [],
};

// A panel emulator whose sheets of state + sink wiring mirror ModesSettings.tsx
// 1:1, driving the REAL loader seam against a mutable fake backend.
function makePanelHarness() {
  const { createModeStateLoader, reloadSelectedModeAfterMutation } = loadModeStateLoaderModule();
  assert.equal(typeof reloadSelectedModeAfterMutation, 'function',
    'modeStateLoader must export reloadSelectedModeAfterMutation — the same-mode post-mutation editor refresh seam (delta round 5)');

  const backend = {
    rows: {
      'mode-1': { id: 'mode-1', name: 'Sales-ish', templateType: 'sales', userPrompt: OLD_SETTINGS.userPrompt },
      'mode-2': { id: 'mode-2', name: 'Interview-2', templateType: 'technical-interview', userPrompt: B_SETTINGS.userPrompt },
    },
    data: {
      'mode-1': {
        settings: OLD_SETTINGS,
        revision: 10,
        sections: [{ id: 'old-sec', modeId: 'mode-1', title: 'Old section', description: 'old', sortOrder: 0 }],
        docs: [{ id: 'old-doc', modeId: 'mode-1' }],
      },
      'mode-2': {
        settings: B_SETTINGS,
        revision: 7,
        sections: [{ id: 'b-sec', modeId: 'mode-2', title: 'B section', description: 'b', sortOrder: 0 }],
        docs: [{ id: 'b-doc', modeId: 'mode-2' }],
      },
    },
    get modeRows() { return Object.values(this.rows); },
    // The wholesale mutation: template change or reset rewrites EVERYTHING (mode-1).
    applyWholesalePreset() {
      this.rows['mode-1'] = { id: 'mode-1', name: 'Sales-ish', templateType: 'dnd-dm-helper', userPrompt: NEW_SETTINGS.userPrompt };
      this.data['mode-1'] = {
        settings: NEW_SETTINGS,
        revision: 11,
        sections: [{ id: 'new-sec', modeId: 'mode-1', title: 'Scene state', description: 'new preset section', sortOrder: 0 }],
        docs: [{ id: 'new-doc', modeId: 'mode-1' }],
      };
    },
    deleteMode() { delete this.rows['mode-1']; delete this.data['mode-1']; },
  };

  // Editor state sheets, shaped exactly like the component's.
  const editor = {
    editName: '', editTemplate: '', editUserPrompt: '', editSystemPrompt: '',
    settingsRevision: undefined, triggerConfig: null, transcriptPolicy: null,
    dynamicActions: null, dynamicActionWarnings: ['stale-warning-sentinel'],
    documents: [], noteSections: [], error: 'stale-error-sentinel',
    knownRevisions: {},
  };
  const events = [];

  const loader = createModeStateLoader({
    modesGetDocuments: (id) => Promise.resolve(backend.data[id]?.docs),
    modesGetNoteSections: (id) => Promise.resolve(backend.data[id]?.sections),
    // Mirrors the fixed getModeSettings service read: row-level dynamic-action
    // validation warnings are RECOMPUTED from the persisted settings on EVERY
    // read (the exact update-time compiler), so an on-disk invalid regex
    // surfaces its warning without any update call.
    modesGetSettings: (id) => {
      const d = backend.data[id];
      if (!d) return Promise.resolve({ success: false, error: 'mode_not_found' });
      return Promise.resolve({
        success: true,
        settings: d.settings,
        revision: d.revision,
        dynamicActionWarnings: compileSavedDynamicActionTriggers(d.settings.dynamicActions).warnings,
      });
    },
  }, {
    // Mirrors the component's onSwitch: clear mode-async state before fresh data lands.
    onSwitch: () => {
      editor.documents = []; editor.noteSections = []; editor.editSystemPrompt = '';
      editor.settingsRevision = undefined; editor.triggerConfig = null; editor.transcriptPolicy = null;
      editor.dynamicActions = []; editor.dynamicActionWarnings = [];
    },
    onDocuments: (_id, files) => { editor.documents = files; },
    onNoteSections: (_id, sections) => { editor.noteSections = sections; },
    // Mirrors the component's onSettings: prompts, revision (+ save-queue known
    // revision), trigger config, transcript policy, dynamic actions, and the
    // warnings RECOMPUTED on read (the old `[]` clear is gone).
    onSettings: (id, result) => {
      const s = result.settings;
      editor.editSystemPrompt = String(s.systemPrompt ?? '');
      editor.settingsRevision = result.revision;
      editor.knownRevisions[id] = result.revision;
      editor.triggerConfig = s.triggerConfig ?? null;
      editor.transcriptPolicy = s.transcriptPolicy;
      editor.dynamicActions = Array.isArray(s.dynamicActions) ? s.dynamicActions : [];
      editor.dynamicActionWarnings = Array.isArray(result.dynamicActionWarnings) ? result.dynamicActionWarnings : [];
      if (typeof s.userPrompt === 'string') editor.editUserPrompt = s.userPrompt;
    },
  });

  // Mirrors the component's loadModeState callback (row-scoped header fields +
  // the guarded full-state load) — the SAME path the selection effect drives.
  const loadModeState = (mode) => {
    events.push(`load:${mode.id}:${mode.templateType}`);
    editor.editName = mode.name;
    editor.editTemplate = mode.templateType;
    editor.editUserPrompt = String(mode.userPrompt ?? '');
    editor.error = null;
    loader.load(mode.id);
  };
  // Mirrors the component's fetchModes: refreshes rows, resolves with them.
  const refreshModes = async () => { events.push('fetchModes'); return backend.modeRows; };

  // Live-selection sheet mirroring the component's selectedModeId /
  // selectedModeRef discipline: select() is the selection-effect path (the id
  // changes, then the full state load is driven) — exactly the ordering the
  // real panel follows.
  const selection = { selectedId: null };
  const select = (row) => { selection.selectedId = row.id; loadModeState(row); };
  // Mirrors the component call sites 1:1: refresh + load + the
  // selection-consistency probe (`() => selectedModeRef.current?.id === modeId`
  // in ModesSettings.tsx). `refresh` is overridable so a test can hold the
  // post-mutation refresh leg in flight across a selection switch.
  const reloadPostMutation = (modeId, { refresh = refreshModes } = {}) =>
    reloadSelectedModeAfterMutation(modeId, {
      refreshModes: refresh,
      loadModeState,
      isStillSelected: () => selection.selectedId === modeId,
    });

  const settle = () => new Promise((r) => setTimeout(r, 0));
  return { backend, editor, events, loader, loadModeState, refreshModes, reloadSelectedModeAfterMutation, selection, select, reloadPostMutation, settle };
}

test('template change / reset re-drives the full same-mode editor load with the fresh row', async () => {
  const { backend, editor, events, select, reloadPostMutation, settle } = makePanelHarness();

  // Initial selection: editor loads the OLD preset state (mode-switch path).
  select(backend.modeRows[0]);
  await settle();
  assert.equal(editor.editSystemPrompt, 'OLD_SYSTEM_PROMPT');
  assert.equal(editor.editTemplate, 'sales');
  assert.equal(editor.settingsRevision, 10);
  assert.deepEqual(editor.noteSections.map((s) => s.title), ['Old section']);
  assert.deepEqual(editor.documents.map((d) => d.id), ['old-doc']);
  assert.deepEqual(editor.dynamicActions.map((a) => a.id), ['old-action']);
  assert.deepEqual(editor.transcriptPolicy, OLD_SETTINGS.transcriptPolicy);
  assert.deepEqual(editor.dynamicActionWarnings, [],
    'real recalculation on read: a valid saved action set yields an empty warning list');

  // Wholesale mutation succeeds (template change OR preset reset — identical
  // refresh contract), then the handler's success path runs.
  backend.applyWholesalePreset();
  const reloaded = await reloadPostMutation('mode-1');
  assert.equal(reloaded, true, 'the same-mode refresh must run after the mutation');
  await settle();

  // Fresh rows fetched BEFORE the state load is driven (ordering proof).
  const fetchIdx = events.indexOf('fetchModes');
  const reloadIdx = events.lastIndexOf('load:mode-1:dnd-dm-helper');
  assert.ok(fetchIdx > -1 && reloadIdx > fetchIdx,
    `the fresh mode row must be fetched before re-driving the state load (events=${JSON.stringify(events)})`);

  // EVERY editor sheet now reflects the NEW preset, not the previous template.
  assert.equal(editor.editTemplate, 'dnd-dm-helper', 'template picker shows the new preset');
  assert.equal(editor.editSystemPrompt, 'NEW_PRESET_SYSTEM_PROMPT', 'system prompt reloaded');
  assert.equal(editor.editUserPrompt, 'NEW_PRESET_USER_PROMPT', 'user prompt reloaded');
  assert.equal(editor.settingsRevision, 11, 'editor revision reloaded');
  assert.equal(editor.knownRevisions['mode-1'], 11, 'save-queue known revision reloaded — a later edit cannot conflict-loop or write stale values back');
  assert.deepEqual(editor.triggerConfig, NEW_SETTINGS.triggerConfig, 'trigger configuration reloaded (reset previously never refreshed this)');
  assert.deepEqual(editor.transcriptPolicy, NEW_SETTINGS.transcriptPolicy, 'transcript policy reloaded');
  assert.deepEqual(editor.dynamicActions.map((a) => a.id), ['new-action'], 'dynamic actions reloaded');
  const regexWarning = editor.dynamicActionWarnings.find(
    (w) => w.actionId === 'new-action' && w.patternId === 'new-pattern-bad');
  assert.ok(regexWarning,
    'the on-disk invalid regex surfaces its warning from the fresh reload read — no update call involved (was: every settings load unconditionally cleared warnings)');
  assert.match(String(regexWarning.message), /not valid regex|never fire/i);
  assert.equal(editor.dynamicActionWarnings.some((w) => w.patternId === 'old-pattern-ok'), false,
    'no warning lingers for the previous preset valid action');
  assert.deepEqual(editor.noteSections.map((s) => s.title), ['Scene state'], 'note sections reloaded (reset previously never refreshed this)');
  assert.deepEqual(editor.documents.map((d) => d.id), ['new-doc'], 'documents reloaded');
  assert.equal(editor.error, null, 'stale error banner cleared by the load path');
});

test('a mode that vanished mid-mutation (deleted concurrently) drives no load', async () => {
  const { backend, editor, events, select, reloadPostMutation, settle } = makePanelHarness();
  select(backend.modeRows[0]);
  await settle();
  backend.deleteMode();
  const reloaded = await reloadPostMutation('mode-1');
  assert.equal(reloaded, false, 'no state load for a mode that no longer exists');
  await settle();
  assert.deepEqual(events.filter((e) => e.startsWith('load:')).length, 1,
    'only the initial selection load ran — the refresh did not resurrect the deleted mode');
  assert.equal(editor.editSystemPrompt, 'OLD_SYSTEM_PROMPT', 'editor untouched');
});

test('a post-mutation reload for a mode deselected mid-flight no-ops and never steals the newest load token', async () => {
  const { backend, editor, events, select, reloadPostMutation, settle } = makePanelHarness();

  // Selection on mode-1; its full load settles (OLD preset sheets).
  select(backend.modeRows[0]);
  await settle();
  assert.equal(editor.editName, 'Sales-ish');
  assert.equal(editor.editSystemPrompt, 'OLD_SYSTEM_PROMPT');

  // The wholesale mutation (template change / preset reset) succeeds; the
  // post-mutation reload's refresh leg is HELD in flight…
  backend.applyWholesalePreset();
  let releaseRefresh;
  const heldRefresh = () => new Promise((resolve) => { releaseRefresh = () => resolve(backend.modeRows); });
  const reloadedPromise = reloadPostMutation('mode-1', { refresh: heldRefresh });

  // …and the user switches to mode-2 MID-FLIGHT: mode-2's own state load runs
  // through the SAME loader seam and fully settles while mode-1's refresh is
  // still parked.
  select(backend.rows['mode-2']);
  await settle();
  assert.equal(editor.editName, 'Interview-2');
  assert.equal(editor.editTemplate, 'technical-interview');
  assert.equal(editor.editSystemPrompt, 'B_SYSTEM_PROMPT');
  assert.equal(editor.editUserPrompt, 'B_USER_PROMPT');
  assert.equal(editor.settingsRevision, 7);
  assert.deepEqual(editor.noteSections.map((s) => s.title), ['B section']);
  assert.deepEqual(editor.documents.map((d) => d.id), ['b-doc']);
  assert.equal(editor.knownRevisions['mode-2'], 7);

  // The held refresh resolves LATE, when mode-1 is no longer the live
  // selection: the stale post-mutation reload must NO-OP — no load driven,
  // no newest-token earned, every editor sheet stays bound to mode-2.
  releaseRefresh();
  const reloaded = await reloadedPromise;
  assert.equal(reloaded, false, 'a stale post-mutation reload must report that no load ran');
  await settle();

  assert.deepEqual(events.filter((e) => e.startsWith('load:')),
    ['load:mode-1:sales', 'load:mode-2:technical-interview'],
    'the stale reload must never drive a third load — driving loader.load here would steal the newest token from mode-2');
  assert.equal(editor.editName, 'Interview-2', 'name field stays bound to mode-2, not the reloaded mode-1 row');
  assert.equal(editor.editTemplate, 'technical-interview');
  assert.equal(editor.editSystemPrompt, 'B_SYSTEM_PROMPT');
  assert.equal(editor.editUserPrompt, 'B_USER_PROMPT');
  assert.equal(editor.settingsRevision, 7,
    'editor revision stays mode-2\u2019s — a follow-up edit saves against mode-2, never mode-1\u2019s reloaded state');
  assert.equal(editor.knownRevisions['mode-2'], 7, 'save-queue known revision for mode-2 intact');
  assert.deepEqual(editor.noteSections.map((s) => s.title), ['B section']);
  assert.deepEqual(editor.documents.map((d) => d.id), ['b-doc']);
});
