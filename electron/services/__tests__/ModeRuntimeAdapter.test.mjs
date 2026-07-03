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

describe('ModeRuntimeAdapter', () => {
  test('builds a DM Helper runtime snapshot from saved settings, note rows, and fallback preset', () => {
    const preset = factory.getFactoryPreset('dnd-dm-helper');
    const saved = settings.clonePresetToModeSettings(preset, {
      systemPrompt: 'CUSTOM DM SYSTEM PROMPT SENTINEL',
      customContext: 'Do not reveal the villain yet.',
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
        custom_context: 'mirror should not win',
        settings_json: JSON.stringify(saved),
      },
      noteSections: [{ id: 'n1', title: 'Secrets', description: 'Hidden campaign details.', sort_order: 0 }],
      presetFallback: preset,
    });

    assert.equal(snapshot.modeKind, 'dnd-dm-helper');
    assert.equal(snapshot.templateType, 'dnd-dm-helper');
    assert.equal(snapshot.prompt.systemPrompt, 'CUSTOM DM SYSTEM PROMPT SENTINEL');
    assert.equal(snapshot.prompt.customContext, 'Do not reveal the villain yet.');
    assert.equal(snapshot.transcriptPolicy.answerContextWindowSeconds, 420);
    assert.equal(snapshot.transcriptPolicy.retrievalQueryWindowSeconds, 240);
    assert.equal(snapshot.summarySections[0].title, 'Secrets');
    assert.equal(snapshot.routingProfile.fallbackLiveAnswerType, 'dm_advice_answer');
  });

  test('falls back safely on corrupt settings without mutating caller rows', () => {
    const preset = factory.getFactoryPreset('sales');
    const row = {
      id: 'mode_sales',
      name: 'Sales',
      template_type: 'sales',
      custom_context: 'legacy mirror context',
      settings_json: '{bad json',
    };

    const snapshot = adapter.buildModeRuntimeSnapshot({
      modeRow: row,
      noteSections: [],
      presetFallback: preset,
    });

    assert.equal(snapshot.modeKind, 'sales');
    assert.equal(snapshot.prompt.customContext, 'legacy mirror context');
    assert.equal(row.settings_json, '{bad json');
    assert.ok(snapshot.warnings.some(w => w.code === 'invalid_settings_json'));
  });
});
