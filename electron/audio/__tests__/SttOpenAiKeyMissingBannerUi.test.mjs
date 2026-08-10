// Renderer wiring pins for the keyless STT boot-race banner
// (docs/plans/2026-08-09-stt-boot-race-repair.md). House convention: UI wiring
// is pinned by source-text (no renderer test runner in this repo).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ui = fs.readFileSync(path.resolve(__dirname, '../../../src/components/IagoInterface.tsx'), 'utf8');
const dts = fs.readFileSync(path.resolve(__dirname, '../../../src/types/electron.d.ts'), 'utf8');

describe('keyless STT boot-race banner (renderer)', () => {
    test('pull-on-mount + push subscription both present', () => {
        assert.match(ui, /getSttOpenAiKeyMissing\?\.\(\)/,
            'must pull current state on mount (the overlay can mount after the push fired)');
        assert.match(ui, /onSttOpenAiKeyMissing\?\.\(/,
            'must subscribe to live pushes');
    });

    test('banner renders on the shared warning surface with actionable copy', () => {
        const idx = ui.indexOf('Transcription needs an OpenAI API key');
        assert.notStrictEqual(idx, -1, 'banner title copy must exist');
        const region = ui.slice(Math.max(0, idx - 2500), idx + 2500);
        assert.match(region, /warning-banner-surface/,
            'must use the opacity-independent warning surface (stays legible at low overlay opacity)');
        assert.match(region, /Open Settings/, 'must offer a settings affordance');
        assert.match(region, /setSttKeyMissing\(false\)/, 'must be dismissable');
    });

    test('preload API declared for the renderer', () => {
        assert.match(dts, /onSttOpenAiKeyMissing: \(callback: \(data: \{ active: boolean \}\) => void\) => \(\) => void/);
        assert.match(dts, /getSttOpenAiKeyMissing: \(\) => Promise<boolean>/);
    });
});
