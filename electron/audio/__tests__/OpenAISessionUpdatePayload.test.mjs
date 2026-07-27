import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const compiledPath = path.resolve(__dirname, '../../../dist-electron/electron/audio/OpenAIStreamingSTT.js');
if (!fs.existsSync(compiledPath)) {
    throw new Error(
        `Compiled file not found: ${compiledPath}\n` +
        `Run 'npm run build:electron' before this test suite.`
    );
}
const { OpenAIStreamingSTT } = await import(pathToFileURL(compiledPath).href);

const VAD_MODEL = { id: 'gpt-4o-transcribe', turnDetection: true };
const NOVAD_MODEL = { id: 'gpt-realtime-whisper', turnDetection: false, delay: 'low' };

describe('per-model session.update payloads', () => {
    test('server-VAD model keeps the server_vad turn_detection block and sends no delay', () => {
        const stt = new OpenAIStreamingSTT('sk-test-key');
        const payload = stt._buildSessionUpdatePayload(VAD_MODEL);
        assert.strictEqual(payload.type, 'session.update');
        assert.strictEqual(payload.session.type, 'transcription');
        const input = payload.session.audio.input;
        assert.deepStrictEqual(input.format, { type: 'audio/pcm', rate: 24000 });
        assert.strictEqual(input.transcription.model, 'gpt-4o-transcribe');
        assert.deepStrictEqual(input.turn_detection, {
            type: 'server_vad', threshold: 0.5, prefix_padding_ms: 300, silence_duration_ms: 1000,
        });
        assert.strictEqual(input.transcription.delay, undefined,
            'BUG: delay is a no-VAD-model hint; VAD models must not send it');
    });

    test('no-VAD model omits turn_detection entirely, sends the delay hint, never sends prompt', () => {
        const stt = new OpenAIStreamingSTT('sk-test-key');
        const payload = stt._buildSessionUpdatePayload(NOVAD_MODEL);
        const input = payload.session.audio.input;
        assert.strictEqual(input.transcription.model, 'gpt-realtime-whisper');
        assert.ok(!('turn_detection' in input),
            'BUG: gpt-realtime-whisper rejects turn_detection ("Turn detection is not supported for this transcription model", live-verified 2026-07-24) — the key must be ABSENT, not null');
        assert.strictEqual(input.transcription.delay, 'low');
        assert.deepStrictEqual(input.noise_reduction, { type: 'near_field' });
        assert.doesNotMatch(JSON.stringify(payload), /"prompt"/,
            'BUG: gpt-realtime-whisper does not support prompt steering — never send it');
    });

    test('language key threads into transcription.language for both modes', () => {
        const stt = new OpenAIStreamingSTT('sk-test-key');
        // 'english-us' is a real RECOGNITION_LANGUAGES key (iso639 'en').
        // The brief's original 'en' is not a key in that table, so the lookup
        // would yield '' and omit language — same as production behavior.
        stt.languageKey = 'english-us';
        assert.strictEqual(
            stt._buildSessionUpdatePayload(NOVAD_MODEL).session.audio.input.transcription.language, 'en');
        assert.strictEqual(
            stt._buildSessionUpdatePayload(VAD_MODEL).session.audio.input.transcription.language, 'en');
    });
});

test('ladder order: gpt-realtime-whisper first (no-VAD + delay low), gpt-4o rungs keep server VAD', () => {
    const source = fs.readFileSync(
        path.resolve(__dirname, '../../audio/OpenAIStreamingSTT.ts'), 'utf8');
    const grw = source.indexOf("id: 'gpt-realtime-whisper'");
    const g4o = source.indexOf("id: 'gpt-4o-transcribe'");
    const g4om = source.indexOf("id: 'gpt-4o-mini-transcribe'");
    assert.ok(grw !== -1, 'gpt-realtime-whisper must be in the ladder');
    assert.ok(g4o !== -1 && g4om !== -1, 'gpt-4o fallback rungs must remain');
    assert.ok(grw < g4o && g4o < g4om,
        'BUG: ladder priority must be gpt-realtime-whisper → gpt-4o-transcribe → gpt-4o-mini-transcribe');
    assert.match(source, /id: 'gpt-realtime-whisper', turnDetection: false, delay: 'low'/);
    assert.match(source, /id: 'gpt-4o-transcribe', turnDetection: true/);
});
