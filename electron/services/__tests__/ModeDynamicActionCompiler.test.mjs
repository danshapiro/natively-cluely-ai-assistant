import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const settingsPath = path.resolve(__dirname, '../../../dist-electron/electron/services/modes/ModeSettings.js');
const factoryPath = path.resolve(__dirname, '../../../dist-electron/electron/services/modes/factoryModePresets.js');
const detectorPath = path.resolve(__dirname, '../../../dist-electron/electron/services/dynamic-actions/DynamicActionDetector.js');
const enginePath = path.resolve(__dirname, '../../../dist-electron/electron/services/dynamic-actions/DynamicActionEngine.js');
const settings = await import(pathToFileURL(settingsPath).href);
const factory = await import(pathToFileURL(factoryPath).href);
const detectorMod = await import(pathToFileURL(detectorPath).href);
const engineMod = await import(pathToFileURL(enginePath).href);

describe('saved dynamic action compiler', () => {
  test('compiles phrase and regex patterns while skipping unsafe invalid patterns', () => {
    const { triggers, warnings } = settings.compileSavedDynamicActionTriggers([
      {
        id: 'scene-break',
        enabled: true,
        type: 'dm_scene_break',
        label: 'Scene break advice',
        priority: 0.91,
        promptInstruction: 'Offer a DM-facing scene transition suggestion.',
        patterns: [
          { kind: 'phrase', value: 'what do I see' },
          { kind: 'regex', value: '\\broll initiative\\b' },
          { kind: 'regex', value: '(' },
        ],
        answerStyle: { maxWords: 90, format: 'bullets', tone: 'helpful' },
      },
    ]);

    assert.equal(triggers.length, 1);
    assert.equal(triggers[0].patterns.length, 2);
    assert.equal(warnings.length, 1);

    const detector = new detectorMod.DynamicActionDetector({ 'dnd-dm-helper': triggers });
    const hits = detector.detectTriggers({
      modeTemplateType: 'dnd-dm-helper',
      transcript: 'The party opens the door. What do I see? Also, roll initiative.',
    });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].trigger.type, 'dm_scene_break');
  });

  test('runtime engine does not fall back to static trigger packs without saved settings', () => {
    const engine = new engineMod.DynamicActionEngine();
    const actions = engine.detectActions({
      transcript: 'The price is too expensive and the prospect asked for a discount.',
      modeTemplateType: 'sales',
      modeId: 'mode_sales',
      sessionId: 'session_1',
    });
    assert.equal(actions.length, 0);
  });

  test('factory presets preserve existing non-DM dynamic action packs as saved settings', () => {
    const salesPreset = factory.getFactoryPreset('sales');
    assert.ok(salesPreset.settings.dynamicActions.some(action => action.type === 'pricing_objection'));

    const { triggers, warnings } = settings.compileSavedDynamicActionTriggers(salesPreset.settings.dynamicActions);
    assert.equal(warnings.length, 0);

    const detector = new detectorMod.DynamicActionDetector({ sales: triggers });
    const hits = detector.detectTriggers({
      transcript: 'The price is too expensive and the prospect asked for a discount.',
      modeTemplateType: 'sales',
      modeId: 'mode_sales',
    });
    assert.ok(hits.some(hit => hit.trigger.type === 'pricing_objection'));
  });
});
