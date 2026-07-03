import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const modulePath = path.resolve(__dirname, '../../../dist-electron/electron/services/modes/ModeKind.js');
const mod = await import(pathToFileURL(modulePath).href);

describe('ModeKind', () => {
  test('normalizes legacy aliases and dynamic-action pack ids to canonical kinds', () => {
    assert.equal(mod.normalizeModeKind('team_meeting'), 'team-meet');
    assert.equal(mod.normalizeModeKind('team-meet'), 'team-meet');
    assert.equal(mod.normalizeModeKind('technical_interview'), 'technical-interview');
    assert.equal(mod.normalizeModeKind('technical-interview'), 'technical-interview');
    assert.equal(mod.normalizeModeKind('interview'), 'looking-for-work');
    assert.equal(mod.normalizeModeKind('dnd_dm_helper'), 'dnd-dm-helper');
    assert.equal(mod.normalizeModeKind('dm-helper'), 'dnd-dm-helper');
    assert.equal(mod.normalizeModeKind('unknown-mode'), 'custom');
  });

  test('keeps compatibility template types explicit during cutover', () => {
    assert.equal(mod.modeKindToTemplateType('dnd-dm-helper'), 'dnd-dm-helper');
    assert.equal(mod.modeKindToTemplateType('custom'), 'general');
    assert.equal(mod.modeKindToTemplateType('negotiation'), 'general');
    assert.equal(mod.modeKindToTemplateType('sales'), 'sales');
  });

  test('classifies ambiguous legacy rows as user-owned unless stable metadata proves builtin', () => {
    assert.equal(mod.classifyLegacyModeRow({ id: 'mode_renamed_sales', template_type: 'sales', name: 'Enterprise Deals' }).ownership, 'user');
    assert.equal(mod.classifyLegacyModeRow({ id: 'mode_builtin_sales', template_type: 'sales', preset_id: 'sales', is_builtin: 1 }).ownership, 'builtin');
    assert.equal(mod.classifyLegacyModeRow({ id: 'mode_general_default', template_type: 'general', name: 'General' }).ownership, 'builtin');
  });
});
