// Keyless STT boot-race banner wiring (docs/plans/2026-08-09-stt-boot-race-repair.md).
// House convention: main.ts/preload wiring is pinned by source-text (AppState cannot
// be instantiated headlessly); the service-level behavior (awaitCoverage,
// isCoverageSettled) is covered behaviorally in OneCLIGatewayService.test.mjs.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mainSrc = fs.readFileSync(path.resolve(__dirname, '../../main.ts'), 'utf8');
const ipcSrc = fs.readFileSync(path.resolve(__dirname, '../../ipcHandlers.ts'), 'utf8');
const preloadSrc = fs.readFileSync(path.resolve(__dirname, '../../preload.ts'), 'utf8');

describe('stt-openai-key-missing banner wiring (main process)', () => {
    test('evaluator exists, targets meeting surfaces, is answer-gated and idempotent', () => {
        const idx = mainSrc.indexOf('public evaluateSttOpenAiKeyMissing(');
        assert.notStrictEqual(idx, -1, 'evaluateSttOpenAiKeyMissing must exist');
        const end = mainSrc.indexOf('public getSttOpenAiKeyMissing(', idx);
        assert.notStrictEqual(end, -1, 'pull-side getter must follow the evaluator');
        const body = mainSrc.slice(idx, end);
        assert.match(body, /this\.sendToMeetingSurfaces\('stt-openai-key-missing'/,
            'must emit to meeting surfaces (same invariant as sendSttStatus/sendAudioCaptureFailed)');
        assert.doesNotMatch(body, /this\.broadcast\(/, 'must not leak into settings/model-selector windows');
        assert.doesNotMatch(body, /getAllWindows\(/, 'must not use getAllWindows');
        assert.match(body, /if \(!this\.sttCoverageAnswerDue\) return;/,
            'must never fire before the boot coverage answer is due');
        assert.match(body, /if \(active === this\.sttOpenAiKeyMissing\) return;/,
            'must be idempotent (transition-only emits — no double-fire alongside the push fix)');
    });

    test('one-shot boot arming waits for the coverage answer (or its bound) before evaluating', () => {
        assert.match(
            mainSrc,
            /awaitCoverage\(STT_GATEWAY_COVERAGE_WAIT_MS\)\.then\(\(\) => \{[\s\S]{0,200}?this\.sttCoverageAnswerDue = true;[\s\S]{0,200}?this\.evaluateSttOpenAiKeyMissing\(\);/,
            'constructor must arm the one-shot awaitCoverage evaluation'
        );
    });

    test('re-evaluated on gateway status changes, AFTER the routing push', () => {
        const hookIdx = mainSrc.indexOf('oneCliGateway.onStatusChange(');
        assert.notStrictEqual(hookIdx, -1);
        const hookBody = mainSrc.slice(hookIdx, hookIdx + 900);
        const pushIdx = hookBody.indexOf('this.applySttGatewayRouting();');
        const evalIdx = hookBody.indexOf('this.evaluateSttOpenAiKeyMissing();');
        assert.ok(pushIdx !== -1 && evalIdx !== -1 && evalIdx > pushIdx,
            'onStatusChange must re-evaluate the banner AFTER pushing routing (the push may clear the condition)');
    });

    test('reconfigure tail and key-save handler both re-evaluate (clear-on-key-saved)', () => {
        const reconfIdx = mainSrc.indexOf("this.broadcast('stt-config-changed'");
        assert.notStrictEqual(reconfIdx, -1);
        assert.match(mainSrc.slice(reconfIdx, reconfIdx + 300), /this\.evaluateSttOpenAiKeyMissing\(\);/,
            'reconfigure tail must re-evaluate (provider/key/base-url changes funnel here)');
        const saveIdx = ipcSrc.indexOf("safeHandle('set-openai-stt-api-key'");
        assert.notStrictEqual(saveIdx, -1);
        const saveBody = ipcSrc.slice(saveIdx, saveIdx + 1400);
        assert.match(saveBody, /await appState\.reconfigureSttProvider\(\);/,
            'key save must APPLY the key via the serialized main-side reconfigure (ledger A7: persist-only never restores transcription)');
        assert.match(saveBody, /appState\.evaluateSttOpenAiKeyMissing\(\);/,
            'key save must clear the banner without a renderer-side second reconfigure');
        assert.ok(saveBody.indexOf('await appState.reconfigureSttProvider();')
                < saveBody.indexOf('appState.evaluateSttOpenAiKeyMissing();'),
            'banner re-evaluation must run AFTER the key is applied');
    });

    test('pull-on-mount IPC + preload bridge exist', () => {
        assert.match(ipcSrc, /safeHandle\('get-stt-openai-key-missing'/);
        assert.match(preloadSrc, /ipcRenderer\.on\('stt-openai-key-missing', subscription\)/);
        assert.match(preloadSrc, /getSttOpenAiKeyMissing: \(\) => ipcRenderer\.invoke\('get-stt-openai-key-missing'\)/);
    });
});
