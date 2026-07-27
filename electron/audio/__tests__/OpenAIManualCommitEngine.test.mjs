import { test, describe, after } from 'node:test';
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

const WS_OPEN = 1;

function makeStubWs() {
    const sent = [];
    return {
        readyState: WS_OPEN,
        sent,
        send(payload) {
            let parsed = null;
            try { parsed = JSON.parse(payload); } catch { /* not JSON */ }
            sent.push(parsed ?? { raw: payload });
        },
        on() {},
        removeAllListeners() {},
        close() { this.readyState = 3; },
    };
}

const _liveSttInstances = [];
function trackStt(stt) { _liveSttInstances.push(stt); return stt; }
after(() => {
    for (const stt of _liveSttInstances) {
        try { if (stt.keepAliveTimer) { clearInterval(stt.keepAliveTimer); stt.keepAliveTimer = null; } } catch { /* noop */ }
        try { if (stt.reconnectTimer) { clearTimeout(stt.reconnectTimer); stt.reconnectTimer = null; } } catch { /* noop */ }
        try { if (stt.sessionRestartTimer) { clearTimeout(stt.sessionRestartTimer); stt.sessionRestartTimer = null; } } catch { /* noop */ }
        try { stt.shouldReconnect = false; stt.isActive = false; } catch { /* noop */ }
        try { stt._closeWs?.(false); } catch { /* noop */ }
    }
});

/** Ready STT pinned to the no-VAD (manual commit) model. */
function makeManualModeSTT(ws) {
    const stt = trackStt(new OpenAIStreamingSTT('sk-test-key'));
    stt.isActive = true;
    stt.shouldReconnect = false;
    stt.mode = 'ws';
    stt.isSessionReady = true;
    stt.ws = ws;
    stt.activeModelCfg = { id: 'gpt-realtime-whisper', turnDetection: false, delay: 'low' };
    return stt;
}

function appendSamples(stt, samples) {
    stt.pcmAccumulator = [new Int16Array(samples)];
    stt.pcmAccumulatorLen = samples;
    stt._flushPcmAccumulator();
}

describe('manual commit engine (no-VAD models)', () => {
    test('notifySpeechEnded commits when >=100ms of real audio was appended', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        appendSamples(stt, 6000); // 250ms @24kHz
        stt.notifySpeechEnded();
        const types = ws.sent.map(m => m.type);
        assert.ok(types.includes('input_audio_buffer.commit'),
            'native speech_ended is the primary commit trigger for no-VAD models');
    });

    test('notifySpeechEnded DROPS the trigger under 100ms — audio stays counted for the next trigger', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        appendSamples(stt, 1200); // 50ms
        stt.notifySpeechEnded();
        const types = ws.sent.map(m => m.type);
        assert.ok(!types.includes('input_audio_buffer.commit'),
            'BUG: committing <100ms hard-errors (input_audio_buffer_commit_empty)');
        assert.strictEqual(stt.msAppendedSinceCommit, 50,
            'sub-threshold audio must stay counted — nothing is lost');
    });

    test('commit synthesizes the coalesced final immediately (onSpeechStopped)', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        const finals = [];
        stt.on('transcript', t => { if (t.isFinal) finals.push(t.text); });
        appendSamples(stt, 6000);
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', delta: 'hello world' });
        stt.notifySpeechEnded();
        assert.deepStrictEqual(finals, ['hello world'],
            'no server speech_stopped exists on this model — commit must close the turn');
    });

    test('first real append after a commit re-opens the turn (onSpeechStarted orphan flush)', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        const finals = [];
        stt.on('transcript', t => { if (t.isFinal) finals.push(t.text); });
        stt.turnCoalescer.onDelta('stale tail');
        stt.speechOpenSinceCommit = false;
        appendSamples(stt, 2400);
        assert.deepStrictEqual(finals, ['stale tail'], 'orphaned prior-turn text must flush as final');
        assert.strictEqual(stt.speechOpenSinceCommit, true);
    });

    test('force-commit fires at the next append once uncommitted audio exceeds ~30s', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        stt.msAppendedSinceCommit = 29_900;
        appendSamples(stt, 6000); // pushes past 30_000
        const types = ws.sent.map(m => m.type);
        assert.ok(types.includes('input_audio_buffer.commit'),
            'BUG: unbounded items risk the 16k-context/2k-output per-item ceiling and unbounded row latency');
        assert.strictEqual(stt.msAppendedSinceCommit, 0);
    });

    test('completed reconciliation is item_id-keyed even out of order: identical text deduped, differing text upgrades exactly once', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        const finals = [];
        stt.on('transcript', t => { if (t.isFinal) finals.push({ text: t.text, up: t.upgradeOfItemId ?? null }); });
        // Utterance A (deltas carry the server-PRE-ASSIGNED item_id before any ack)
        appendSamples(stt, 6000);
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_A', delta: 'first turn' });
        stt.notifySpeechEnded();
        // Utterance B
        appendSamples(stt, 6000);
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_B', delta: 'second turn' });
        stt.notifySpeechEnded();
        // Acks arrive in commit order...
        stt._handleWsMessage({ type: 'input_audio_buffer.committed', item_id: 'item_A' });
        stt._handleWsMessage({ type: 'input_audio_buffer.committed', item_id: 'item_B' });
        // ...but completed events arrive OUT OF ORDER (documented API caveat).
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_B', transcript: 'second turn (authoritative)' });
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_A', transcript: 'first turn' });
        assert.deepStrictEqual(finals, [
            { text: 'first turn', up: null },
            { text: 'second turn', up: null },
            { text: 'second turn (authoritative)', up: 'item_B' },
        ], 'identical completed is dropped (per-item compare; FINAL_DEDUPE_MS also suppresses identical re-emits); differing completed upgrades the SAME item exactly once, never a brand-new turn');
    });

    test('completed is the fallback final when the commit closed an empty coalescer (deltas raced)', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        const finals = [];
        stt.on('transcript', t => { if (t.isFinal) finals.push(t.text); });
        appendSamples(stt, 6000);
        stt.notifySpeechEnded(); // no deltas arrived yet → onSpeechStopped() === null
        assert.deepStrictEqual(finals, []);
        stt._handleWsMessage({ type: 'input_audio_buffer.committed', item_id: 'item_C' });
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_C', transcript: 'late authoritative text' });
        assert.deepStrictEqual(finals, ['late authoritative text'],
            'the authoritative transcript must not be lost when deltas raced the commit');
    });

    test('server-VAD mode is untouched: notifySpeechEnded stays a WS no-op and completed stays interim', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        stt.activeModelCfg = { id: 'gpt-4o-transcribe', turnDetection: true };
        stt.msAppendedSinceCommit = 5000;
        stt.notifySpeechEnded();
        assert.ok(!ws.sent.map(m => m.type).includes('input_audio_buffer.commit'),
            'server VAD owns turn boundaries on this model');
        const interims = [];
        stt.on('transcript', t => { if (!t.isFinal) interims.push(t.text); });
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_z', transcript: 'vad segment' });
        assert.deepStrictEqual(interims, ['vad segment'],
            'VAD-mode completed events remain interim (final comes from speech_stopped)');
    });

    test('end-to-end no-VAD flow: appends → deltas → speech_ended → committed → completed, one final per utterance (+ upgrade)', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        const finals = [];
        const interims = [];
        stt.on('transcript', t => (t.isFinal ? finals : interims).push({ text: t.text, up: t.upgradeOfItemId ?? null }));

        appendSamples(stt, 6000);
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_1', delta: 'hello' });
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_1', delta: ' there' });
        assert.deepStrictEqual(interims.map(i => i.text), ['hello', 'hello there']);

        stt.notifySpeechEnded();
        assert.deepStrictEqual(finals, [{ text: 'hello there', up: null }]);

        stt._handleWsMessage({ type: 'input_audio_buffer.committed', item_id: 'item_1' });
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_1', transcript: 'hello there.' });
        assert.deepStrictEqual(finals, [
            { text: 'hello there', up: null },
            { text: 'hello there.', up: 'item_1' },
        ], 'a DIFFERING authoritative completed upgrades the commit-time final (item_id-keyed), never a brand-new turn');

        appendSamples(stt, 6000);
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_2', delta: 'second utterance' });
        stt.notifySpeechEnded();
        assert.deepStrictEqual(finals.at(-1), { text: 'second utterance', up: null });

        const commits = ws.sent.map(m => m.type).filter(t => t === 'input_audio_buffer.commit');
        assert.strictEqual(commits.length, 2, 'exactly one commit per utterance');
    });

    test('late deltas for an already-committed item do not pollute the next turn (item_id-keyed accumulation)', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        const finals = [];
        stt.on('transcript', t => { if (t.isFinal) finals.push(t.text); });
        appendSamples(stt, 6000);
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_A', delta: 'first turn' });
        stt.notifySpeechEnded();
        assert.deepStrictEqual(finals, ['first turn']);
        // LATE delta for item_A: transcription continues ~0.4s after the commit,
        // so stragglers can arrive before AND after the committed ack.
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_A', delta: ' (late tail)' });
        stt._handleWsMessage({ type: 'input_audio_buffer.committed', item_id: 'item_A' });
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_A', delta: ' (later tail)' });
        appendSamples(stt, 6000);
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_B', delta: 'second turn' });
        stt.notifySpeechEnded();
        assert.deepStrictEqual(finals, ['first turn', 'second turn'],
            'BUG: a late delta for a committed item must not leak stale text into the next turn — its .completed reconciles that item instead');
    });

    test('an ineligible sub-100ms commit attempt leaves the turn open without corrupting bookkeeping', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        const finals = [];
        stt.on('transcript', t => { if (t.isFinal) finals.push(t.text); });
        appendSamples(stt, 1200); // 50ms — below MIN_COMMIT_MS
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_A', delta: 'short' });
        stt.notifySpeechEnded(); // trigger dropped
        assert.deepStrictEqual(finals, [], 'no commit → the turn must not close');
        assert.strictEqual(stt.pendingCommitFinals.length, 0, 'a dropped trigger must not enqueue a pending-commit entry');
        assert.strictEqual(stt.speechOpenSinceCommit, true, 'the turn stays open');
        // More audio makes the next trigger eligible; the whole utterance emits as ONE final.
        appendSamples(stt, 6000);
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_A', delta: ' utterance' });
        stt.notifySpeechEnded();
        assert.deepStrictEqual(finals, ['short utterance']);
        assert.strictEqual(stt.pendingCommitFinals.length, 1, 'exactly one pending entry for the one commit actually sent');
    });

    test('deltas for a not-yet-committed (unknown) item_id are accepted and bound at the committed ack', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        const finals = [];
        stt.on('transcript', t => { if (t.isFinal) finals.push(t.text); });
        appendSamples(stt, 6000);
        // The server PRE-assigns item_ids: deltas name an item no committed ack has named yet.
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_new', delta: 'pre-ack text' });
        stt.notifySpeechEnded();
        assert.deepStrictEqual(finals, ['pre-ack text'], 'deltas for unknown item_ids must be accepted, not dropped');
        stt._handleWsMessage({ type: 'input_audio_buffer.committed', item_id: 'item_new' });
        assert.strictEqual(stt.committedItemFinals.get('item_new'), 'pre-ack text',
            'the commit→item binding is established at the ack, not assumed at accumulation time');
    });

    test('a commit-scoped error (input_audio_buffer_commit_empty) NACKs the pending FIFO entry', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        // Commit 1 gets rejected server-side (emits error, NO committed ack).
        appendSamples(stt, 6000);
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_A', delta: 'rejected turn' });
        stt.notifySpeechEnded();
        stt._handleWsMessage({ type: 'error', error: { type: 'invalid_request_error', code: 'input_audio_buffer_commit_empty', message: 'buffer too small. Expected at least 100ms of audio.' } });
        // Commit 2 succeeds; its ack must pair with commit 2's final, not commit 1's.
        appendSamples(stt, 6000);
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_B', delta: 'good turn' });
        stt.notifySpeechEnded();
        stt._handleWsMessage({ type: 'input_audio_buffer.committed', item_id: 'item_B' });
        assert.strictEqual(stt.committedItemFinals.get('item_B'), 'good turn',
            'BUG: a rejected commit emits NO committed ack — without a NACK pop, every later commit→item pairing shifts by one');
        assert.strictEqual(stt.pendingCommitFinals.length, 0);
    });

    test('stray server VAD events are inert on no-VAD models (model-conditional gate)', () => {
        const ws = makeStubWs();
        const stt = makeManualModeSTT(ws);
        const finals = [];
        stt.on('transcript', t => { if (t.isFinal) finals.push(t.text); });
        appendSamples(stt, 6000);
        stt._handleWsMessage({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_A', delta: 'mid-utterance' });
        // speech_started/speech_stopped are documented as server_vad-mode-only, but
        // the guarantee is MODEL-conditional — a stray event must not close the open turn.
        stt._handleWsMessage({ type: 'input_audio_buffer.speech_stopped' });
        stt._handleWsMessage({ type: 'input_audio_buffer.speech_started' });
        assert.deepStrictEqual(finals, [], 'stray VAD events must not close the turn on a no-VAD model');
        stt.notifySpeechEnded();
        assert.deepStrictEqual(finals, ['mid-utterance'], 'the commit engine still owns the turn boundary');
    });
});
