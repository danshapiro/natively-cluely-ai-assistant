import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const adapterPath = path.resolve(__dirname, '../../../dist-electron/electron/services/modes/ModeRuntimeAdapter.js');
const settingsPath = path.resolve(__dirname, '../../../dist-electron/electron/services/modes/ModeSettings.js');
const factoryPath = path.resolve(__dirname, '../../../dist-electron/electron/services/modes/factoryModePresets.js');
const adapter = await import(pathToFileURL(adapterPath).href);
const settings = await import(pathToFileURL(settingsPath).href);
const factory = await import(pathToFileURL(factoryPath).href);

const LEGACY_LAYER = /custom_context|reference_files|resume|jd|negotiation/;

describe('ModeRuntimeAdapter', () => {
  test('mode runtime exposes userPrompt as the saved user prompt primitive', () => {
    const snapshot = adapter.buildModeRuntimeSnapshot({
      modeRow: {
        id: 'mode_dm',
        name: 'Ravenloft',
        template_type: 'dnd-dm-helper',
        mode_kind: 'dnd-dm-helper',
        user_prompt: 'Use gothic tone and protect secrets.',
        settings_json: JSON.stringify({
          schemaVersion: 2,
          modeKind: 'dnd-dm-helper',
          templateType: 'dnd-dm-helper',
          systemPrompt: 'DM system',
          userPrompt: 'Use gothic tone and protect secrets.',
        }),
      },
    });

    assert.equal(snapshot.prompt.userPrompt, 'Use gothic tone and protect secrets.');
    assert.equal('customContext' in snapshot.prompt, false);
  });

  test('builds a DM Helper runtime snapshot from saved settings, note rows, and fallback preset', () => {
    const preset = factory.getFactoryPreset('dnd-dm-helper');
    const saved = settings.clonePresetToModeSettings(preset, {
      systemPrompt: 'CUSTOM DM SYSTEM PROMPT SENTINEL',
      userPrompt: 'Do not reveal the villain yet.',
      transcriptPolicy: {
        fastGateWindowSeconds: 45,
        answerContextWindowSeconds: 420,
        retrievalQueryWindowSeconds: 240,
      },
    });

    const snapshot = adapter.buildModeRuntimeSnapshot({
      modeRow: {
        id: 'mode_campaign',
        name: 'Ravenloft table',
        template_type: 'dnd-dm-helper',
        user_prompt: 'mirror should not win',
        settings_json: JSON.stringify(saved),
      },
      noteSections: [{ id: 'n1', title: 'Secrets', description: 'Hidden campaign details.', sort_order: 0 }],
      presetFallback: preset,
    });

    assert.equal(snapshot.modeKind, 'dnd-dm-helper');
    assert.equal(snapshot.templateType, 'dnd-dm-helper');
    assert.equal(snapshot.prompt.systemPrompt, 'CUSTOM DM SYSTEM PROMPT SENTINEL');
    assert.equal(snapshot.prompt.userPrompt, 'Do not reveal the villain yet.');
    assert.equal(snapshot.transcriptPolicy.answerContextWindowSeconds, 420);
    assert.equal(snapshot.transcriptPolicy.retrievalQueryWindowSeconds, 240);
    assert.equal(snapshot.summarySections[0].title, 'Secrets');
    assert.equal(snapshot.routingProfile.fallbackLiveAnswerType, 'dm_advice_answer');
  });

  test('empty saved userPrompt does not fall back to stale legacy row values', () => {
    const snapshot = adapter.buildModeRuntimeSnapshot({
      modeRow: {
        id: 'mode_empty',
        name: 'Quiet',
        template_type: 'general',
        user_prompt: 'stale row value',
        custom_context: 'legacy stale value',
        settings_json: JSON.stringify({
          schemaVersion: 2,
          modeKind: 'custom',
          templateType: 'general',
          systemPrompt: '',
          userPrompt: '',
        }),
      },
    });

    assert.equal(snapshot.prompt.userPrompt, '');
  });

  test('falls back safely on corrupt settings without mutating caller rows', () => {
    const preset = factory.getFactoryPreset('sales');
    const row = {
      id: 'mode_sales',
      name: 'Sales',
      template_type: 'sales',
      user_prompt: 'legacy mirror prompt',
      settings_json: '{bad json',
    };

    const snapshot = adapter.buildModeRuntimeSnapshot({
      modeRow: row,
      noteSections: [],
      presetFallback: preset,
    });

    assert.equal(snapshot.modeKind, 'sales');
    assert.equal(snapshot.prompt.userPrompt, 'legacy mirror prompt');
    assert.equal(row.settings_json, '{bad json');
    assert.ok(snapshot.warnings.some(w => w.code === 'invalid_settings_json'));
  });

  test('runtime snapshots have no legacyTriggerConfig bridge — trigger config comes from saved settings only', () => {
    const preset = factory.getFactoryPreset('sales');
    const saved = settings.clonePresetToModeSettings(preset);
    saved.triggerConfig.bigModel.transcriptWindow = 420;
    // The snapshot derives the big-model window from the saved transcript
    // policy (seed sync keeps them aligned), so set both like a real save does.
    saved.transcriptPolicy = { fastGateWindowSeconds: 60, answerContextWindowSeconds: 420, retrievalQueryWindowSeconds: 240 };

    const snapshot = adapter.buildModeRuntimeSnapshot({
      modeRow: {
        id: 'mode_sales',
        name: 'Sales',
        template_type: 'sales',
        settings_json: JSON.stringify(saved),
      },
      presetFallback: preset,
      // No legacyTriggerConfig field exists on the adapter API anymore —
      // saved settings_json is the only supported input.
    });

    assert.equal('legacyTriggerConfig' in snapshot, false);
    assert.equal(snapshot.triggerConfig.bigModel.transcriptWindow, 420);
    assert.equal(snapshot.transcriptPolicy.answerContextWindowSeconds, 420);
    assert.equal(snapshot.triggerConfig.fastModelGate.gatePrompt, saved.triggerConfig.fastModelGate.gatePrompt);
  });

  test('saved dnd routing profile is honored instead of replaced by hard-coded defaults', () => {
    const normalized = settings.normalizeModeSettings({
      modeKind: 'dnd-dm-helper',
      templateType: 'dnd-dm-helper',
      systemPrompt: '',
      userPrompt: '',
      routingProfile: {
        fallbackLiveAnswerType: 'general_meeting_answer',
        fallbackManualAnswerType: 'general_meeting_answer',
        requiredContextLayers: ['documents'],
        forbiddenContextLayers: [],
      },
    });

    assert.deepEqual(normalized.routingProfile.requiredContextLayers, ['documents']);
    assert.deepEqual(normalized.routingProfile.forbiddenContextLayers, []);
    assert.equal(normalized.routingProfile.fallbackLiveAnswerType, 'general_meeting_answer');
    assert.equal(normalized.routingProfile.fallbackManualAnswerType, 'general_meeting_answer');
  });

  test('factory routing profiles contain only neutral mode and document layers', () => {
    for (const preset of factory.getFactoryPresetLibrary()) {
      const layers = [
        ...(preset.settings.routingProfile.requiredContextLayers ?? []),
        ...(preset.settings.routingProfile.forbiddenContextLayers ?? []),
      ];
      assert.equal(layers.some(layer => LEGACY_LAYER.test(layer)), false,
        `${preset.id} must not carry profile-era layers: ${JSON.stringify(layers)}`);
    }
    const dnd = factory.getFactoryPreset('dnd-dm-helper');
    assert.ok(dnd.settings.routingProfile.requiredContextLayers.includes('documents'));
    assert.ok(dnd.settings.routingProfile.requiredContextLayers.includes('live_transcript'));
    assert.ok(dnd.settings.routingProfile.requiredContextLayers.includes('active_mode'));
  });

  test('dynamic action patterns get stable row-level ids and compile warnings name the pattern row', () => {
    const normalized = settings.normalizeDynamicActions([{
      id: 'act_secret_door',
      enabled: true,
      type: 'phrase',
      label: 'Secret door',
      priority: 0.8,
      promptInstruction: 'Advise on secret doors.',
      patterns: [
        { id: 'pattern_secret_phrase', kind: 'phrase', value: 'secret door' },
        { id: 'pattern_bad_regex', kind: 'regex', value: '[' },
      ],
    }]);

    assert.equal(normalized[0].patterns[0].id, 'pattern_secret_phrase');
    assert.equal(normalized[0].patterns[1].id, 'pattern_bad_regex');

    const generated = settings.normalizeDynamicActions([{
      id: 'act_gen',
      enabled: true,
      type: 'phrase',
      label: 'Generated ids',
      priority: 0.5,
      promptInstruction: '',
      patterns: [{ kind: 'phrase', value: 'one' }, { kind: 'phrase', value: 'two' }],
    }]);
    assert.ok(generated[0].patterns[0].id, 'missing id must be generated');
    assert.ok(generated[0].patterns[1].id, 'missing id must be generated');
    assert.notEqual(generated[0].patterns[0].id, generated[0].patterns[1].id);
    // Regenerating from the same input must be stable so renderer rows keep identity.
    const regenerated = settings.normalizeDynamicActions([{
      id: 'act_gen',
      enabled: true,
      type: 'phrase',
      label: 'Generated ids',
      priority: 0.5,
      promptInstruction: '',
      patterns: [{ kind: 'phrase', value: 'one' }, { kind: 'phrase', value: 'two' }],
    }]);
    assert.equal(regenerated[0].patterns[0].id, generated[0].patterns[0].id);

    const { warnings } = settings.compileSavedDynamicActionTriggers(normalized);
    assert.deepEqual(
      warnings.map(w => ({ actionId: w.actionId, patternId: w.patternId })),
      [{ actionId: 'act_secret_door', patternId: 'pattern_bad_regex' }],
    );
    assert.equal(warnings[0].code, 'invalid_dynamic_action_pattern');
    assert.equal(typeof warnings[0].message, 'string');
    assert.ok(warnings[0].message.length > 0);
  });
});
