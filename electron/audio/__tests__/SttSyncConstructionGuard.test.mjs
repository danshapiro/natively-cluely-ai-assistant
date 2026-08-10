// Amputation guard (docs/plans/2026-08-09-stt-boot-race-repair.md): STT provider
// construction must stay SYNCHRONOUS. The reverted branch made createSTTProvider
// async (awaited gateway coverage); only 2 of its 6 call sites re-validated the
// slot/epoch after the await, so a reconfigure landing during the wait could
// overwrite a STARTED provider with a never-started stale build -> silent
// transcript death for a whole meeting. This encodes the council's
// interleaving (ii) as a standing regression guard.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mainSrc = fs.readFileSync(path.resolve(__dirname, '../../main.ts'), 'utf8');

describe('STT construction stays synchronous (boot-race amputation guard)', () => {
    test('createSTTProvider is synchronous', () => {
        assert.match(
            mainSrc,
            /private createSTTProvider\(speaker: 'interviewer' \| 'user'\): STTProvider \| null \{/,
            'createSTTProvider must keep its synchronous signature'
        );
        assert.doesNotMatch(
            mainSrc,
            /async createSTTProvider\(/,
            'async construction is forbidden: a reconfigure during an await can clobber a started provider'
        );
    });

    test('no call site awaits construction', () => {
        assert.doesNotMatch(
            mainSrc,
            /await this\.createSTTProvider\(/,
            'no call site may await construction (4 of 6 sites had no post-await slot/epoch guard)'
        );
    });

    test('prewarm is synchronous', () => {
        assert.match(
            mainSrc,
            /public prewarmSttProviders\(\): void \{/,
            'prewarmSttProviders must stay synchronous'
        );
    });
});

describe('bounded first-connect deferral arming (synchronous)', () => {
    test('openai branch consults isCoverageSettled() and arms awaitCoverage as the 4th ctor arg', () => {
        const openaiIdx = mainSrc.indexOf("} else if (sttProvider === 'openai') {");
        assert.notStrictEqual(openaiIdx, -1, 'anchor: the openai branch must exist in createSTTProvider');
        const branch = mainSrc.slice(openaiIdx, openaiIdx + 6000);
        assert.match(branch, /isCoverageSettled\(\)/,
            'must use the SYNCHRONOUS settled probe (never await) to decide whether to arm the hook');
        assert.match(branch, /new OpenAIStreamingSTT\([\s\S]{0,500}?awaitCoverage\(/,
            'the constructor call must arm an awaitCoverage-backed deferral hook');
    });
});
