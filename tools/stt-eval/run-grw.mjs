// tools/stt-eval/run-grw.mjs
// gpt-realtime-whisper via the OneCLI gateway. Session shape mirrors
// electron/audio/OpenAIStreamingSTT.ts exactly (repo-verified). Manual commits
// every ~9s of audio emulate iago's VAD cadence; >=100ms commit guard.
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { getGatewayContext, buildWsOptions, scrub } from './lib/gateway.mjs';
import { streamPcm } from './lib/pacer.mjs';
import { outRoot, assertBudget, addSpend, GRW_USD_PER_MIN } from './lib/spend.mjs';

const RATE = 24000;

export function makeCommitter({ intervalMs = 9000, minCommitMs = 100 } = {}) {
  let sinceCommit = 0;
  return {
    onAppend(chunkMs) {
      sinceCommit += chunkMs;
      if (sinceCommit >= intervalMs) { sinceCommit = 0; return 'commit'; }
      return null;
    },
    flush() {
      if (sinceCommit >= minCommitMs) { sinceCommit = 0; return 'commit'; }
      return null;
    },
  };
}

function parseArgs(argv) {
  const a = { clip: null, mode: 'accuracy', pace: null, maxSeconds: null, force: false };
  for (let i = 2; i < argv.length; i++) {
    const v = argv[i];
    if (v === '--clip') a.clip = argv[++i];
    else if (v === '--mode') a.mode = argv[++i];
    else if (v === '--pace') a.pace = Number(argv[++i]);
    else if (v === '--maxSeconds') a.maxSeconds = Number(argv[++i]);
    else if (v === '--force') a.force = true;
    else throw new Error(`unknown flag ${v}`);
  }
  if (!a.clip) throw new Error('--clip required (e.g. --clip clip1)');
  if (!['accuracy', 'latency'].includes(a.mode)) throw new Error('--mode accuracy|latency');
  if (a.pace === null) a.pace = a.mode === 'latency' ? 1 : 8;
  if (a.mode === 'latency') a.pace = 1; // latency leg is always real-time
  return a;
}

async function main() {
  const args = parseArgs(process.argv);
  const OUT = outRoot();
  const smoke = args.maxSeconds !== null;
  // Mode-scoped output dirs: the latency leg must NEVER overwrite the accuracy
  // artifacts (Task 8 adjudication and the Step 2b pace guard read transcripts/grw/,
  // which stays pace-8 accuracy output only).
  const grwDir = args.mode === 'latency' ? 'grw-latency' : 'grw';
  const outDir = path.join(smoke ? path.join(OUT, 'smoke') : OUT, 'transcripts', grwDir);
  const traceDir = path.join(smoke ? path.join(OUT, 'smoke') : OUT, 'traces');
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(traceDir, { recursive: true });
  const segPath = path.join(outDir, `${args.clip}.segments.jsonl`);
  if (fs.existsSync(segPath) && !args.force) {
    console.log(`grw ${args.clip}: output exists, skipping (use --force to redo)`);
    return;
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(OUT, 'audio', 'manifest.json'), 'utf8'));
  const clip = manifest.clips.find((c) => c.clipId === args.clip);
  if (!clip) throw new Error(`clip ${args.clip} not in manifest`);
  let pcm = fs.readFileSync(clip.pcm24k);
  if (smoke) pcm = pcm.subarray(0, RATE * 2 * args.maxSeconds);
  const audioMin = pcm.length / (RATE * 2) / 60;
  const estUsd = audioMin * GRW_USD_PER_MIN;
  const leg = `grw-${args.mode}-${args.clip}${smoke ? '-smoke' : ''}`;
  assertBudget(estUsd, leg);

  const ctx = await getGatewayContext();
  const ws = new WebSocket('wss://api.openai.com/v1/realtime?intent=transcription', buildWsOptions(ctx));
  const tracePath = path.join(traceDir, `grw-${args.mode}-${args.clip}.jsonl`);
  // Trace goes to a .partial temp path and is renamed to the final path only on full
  // success (same pattern as run-deepgram.mjs): idempotency is keyed on segments.jsonl,
  // not the trace, so a failed run must never leave a truncated trace at the final path
  // for make_report.py's latency_stats() to consume as real data.
  const partialPath = `${tracePath}.partial`;
  const trace = fs.createWriteStream(partialPath);
  const tr = (o) => trace.write(JSON.stringify({ tWall: Date.now(), ...o }) + '\n');

  // Commit/segment bookkeeping (validated against the realtime spec + a live probe):
  // - transcription completions arrive OUT of order across items -> key text strictly
  //   by item_id, NEVER by arrival order (matches production OpenAIStreamingSTT.ts)
  // - a rejected commit produces an error event echoing our event_id and NO committed
  //   ack -> reconcile NACKs by event_id; never assume commits and acks pair 1:1
  // - a segment can terminate as completed | failed | missing-at-drain; anything but
  //   completed HARD-FAILS the run before any output is written
  const pendingCommits = [];   // {eventId, audioMs, tWall} awaiting committed ack (FIFO)
  const ackedCommits = [];     // {audioMs, tWall, itemId} in committed-ack order
  const nacked = [];           // rejected commits {eventId, audioMs}
  const textForItem = new Map();   // item_id -> transcript (completed only, never deltas)
  const failedItems = new Map();   // item_id -> scrubbed error
  let commitSeq = 0;
  let fatal = null;

  ws.on('message', (d) => {
    const msg = JSON.parse(d.toString());
    if (msg.type === 'conversation.item.input_audio_transcription.delta') {
      tr({ type: 'delta', itemId: msg.item_id });
    } else if (msg.type === 'conversation.item.input_audio_transcription.completed') {
      tr({ type: 'completed', itemId: msg.item_id });
      textForItem.set(msg.item_id, msg.transcript ?? '');
    } else if (msg.type === 'conversation.item.input_audio_transcription.failed') {
      tr({ type: 'failed', itemId: msg.item_id });
      failedItems.set(msg.item_id, scrub(JSON.stringify(msg.error ?? {})));
    } else if (msg.type === 'input_audio_buffer.committed') {
      tr({ type: 'committed', itemId: msg.item_id });
      const c = pendingCommits.shift(); // committed acks arrive in commit order
      if (c) ackedCommits.push({ audioMs: c.audioMs, tWall: c.tWall, itemId: msg.item_id });
    } else if (msg.type === 'session.updated') {
      // Defensive assertion only: we OMIT turn_detection in session.update (see below),
      // and repo ground truth says manual commit is the ONLY finalization path for this
      // model. If the server ever echoes turn_detection enabled anyway, auto-commits
      // would corrupt segment boundaries - refuse to run.
      const td = msg.session?.audio?.input?.turn_detection;
      if (td != null) {
        fatal = new Error(`GRW session came back with turn_detection ENABLED (${scrub(JSON.stringify(td))}) - refusing to run`);
      }
    } else if (msg.type === 'error') {
      // A commit rejection echoes the client event_id: NACK that commit, keep going.
      const idx = pendingCommits.findIndex((c) => c.eventId === msg.error?.event_id);
      if (idx !== -1) {
        const [c] = pendingCommits.splice(idx, 1);
        nacked.push(c);
        tr({ type: 'nack', audioMs: c.audioMs });
      } else {
        fatal = new Error(`GRW server error: ${scrub(JSON.stringify(msg.error))}`);
      }
    }
  });
  ws.on('error', (e) => { fatal = new Error(scrub(e.message)); });

  const sendCommit = (audioMs) => {
    const eventId = `commit_${++commitSeq}`;
    ws.send(JSON.stringify({ type: 'input_audio_buffer.commit', event_id: eventId }));
    pendingCommits.push({ eventId, audioMs, tWall: Date.now() });
    tr({ type: 'commit', audioMs });
  };

  const committer = makeCommitter();
  // The ledger must reflect money ACTUALLY spent: once any audio has streamed to the
  // WS, real OpenAI cost was incurred whether or not the run later fails (integrity
  // gate, late fatal). Record spend exactly once on EVERY exit path for the audio
  // actually sent; failed runs are marked "failed": true so --force retries stay
  // visible against the hard $5 cap. Nothing streamed (early failure / skip) = no entry.
  let audioMsStreamed = 0;
  let spendRecorded = false;
  const recordSpend = (failed) => {
    if (spendRecorded || audioMsStreamed <= 0) return;
    spendRecorded = true;
    const streamedMin = audioMsStreamed / 60000;
    addSpend({
      leg,
      audioMin: Number(streamedMin.toFixed(2)),
      estUsd: Number((streamedMin * GRW_USD_PER_MIN).toFixed(4)),
      ...(failed ? { failed: true } : {}),
    });
  };
  try {
    await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
    ws.send(JSON.stringify({
      type: 'session.update',
      session: {
        type: 'transcription',
        audio: {
          input: {
            format: { type: 'audio/pcm', rate: RATE },
            transcription: { model: 'gpt-realtime-whisper', language: 'en', delay: 'low' },
            noise_reduction: { type: 'near_field' },
            // turn_detection is deliberately ABSENT - NOT null. LIVE-VERIFIED ground truth
            // (docs/plans/2026-07-27-stt-gpt-realtime-whisper.md:29,258-264): sending the
            // key in ANY form (even null) is rejected with code:'invalid_value' on
            // 'session.audio.input.turn_detection' and NO session.updated ack; the key
            // must be OMITTED. Production OpenAIStreamingSTT.ts omits it too. With it
            // omitted there is no server VAD for this model; manual commit is the only
            // finalization path (which is exactly what this harness emulates).
          },
        },
      },
    }));

    const tStart = Date.now();
    await streamPcm(pcm, {
      rate: RATE, pace: args.pace, chunkMs: 100,
      onChunk: (chunk, audioMs) => {
        if (fatal) throw fatal;
        ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: chunk.toString('base64') }));
        audioMsStreamed += (chunk.length / (RATE * 2)) * 1000;
        tr({ type: 'send', audioMs });
        if (committer.onAppend(100) === 'commit') sendCommit(audioMs + 100);
      },
    });
    if (committer.flush() === 'commit') sendCommit((pcm.length / (RATE * 2)) * 1000);

    // Drain: wait until every commit is acked/nacked AND every acked item reached a
    // terminal state (completed or failed).
    const deadline = Date.now() + 90000;
    const unresolved = () =>
      pendingCommits.length > 0 ||
      ackedCommits.some((c) => !textForItem.has(c.itemId) && !failedItems.has(c.itemId));
    while (unresolved() && Date.now() < deadline) {
      if (fatal) throw fatal;
      await new Promise((r) => setTimeout(r, 250));
    }
    if (fatal) throw fatal;
    ws.close();
    await new Promise((res, rej) => { trace.on('finish', res); trace.on('error', rej); trace.end(); });
    const wallSeconds = (Date.now() - tStart) / 1000;

    // HARD integrity gate: on ANY mismatch write NO transcript output (idempotent reruns
    // must never lock in silently-corrupt segments) and exit non-zero.
    const missing = ackedCommits.filter((c) => !textForItem.has(c.itemId) && !failedItems.has(c.itemId));
    const problems = [];
    if (commitSeq !== ackedCommits.length + nacked.length + pendingCommits.length) {
      problems.push(`commit accounting broken: ${commitSeq} sent != ${ackedCommits.length} acked + ${nacked.length} nacked + ${pendingCommits.length} pending`);
    }
    if (pendingCommits.length) problems.push(`${pendingCommits.length} commits never acked`);
    if (nacked.length) problems.push(`${nacked.length} commits rejected by the server`);
    if (failedItems.size) problems.push(`${failedItems.size} segments FAILED: ${[...failedItems.values()].slice(0, 2).join('; ')}`);
    if (missing.length) problems.push(`${missing.length} segments never completed within the 90s drain`);
    if (problems.length) {
      throw new Error(`GRW ${args.clip} integrity failure - no output written: ${problems.join(' | ')} ` +
        `(retry with --force and a lower --pace, e.g. 4)`);
    }

    // Segments: acked commit k covers (audioMs of acked commit k-1, audioMs of commit k].
    const segments = ackedCommits.map((c, k) => ({
      startS: (k === 0 ? 0 : ackedCommits[k - 1].audioMs) / 1000,
      endS: c.audioMs / 1000,
      text: textForItem.get(c.itemId),
    }));
    fs.writeFileSync(segPath, segments.map((s) => JSON.stringify(s)).join('\n') + '\n');
    fs.writeFileSync(path.join(outDir, `${args.clip}.txt`), segments.map((s) => s.text).join('\n') + '\n');
    fs.writeFileSync(path.join(outDir, `${args.clip}.meta.json`), JSON.stringify({
      audioSeconds: pcm.length / (RATE * 2), wallSeconds, pace: args.pace, mode: args.mode,
    }, null, 2));
    fs.renameSync(partialPath, tracePath);
    recordSpend(false);
    console.log(`grw ${args.mode} ${args.clip}: ${segments.length} segments, ` +
      `${segments.reduce((n, s) => n + s.text.split(/\s+/).filter(Boolean).length, 0)} words, ` +
      `$${estUsd.toFixed(3)}, wall ${wallSeconds.toFixed(0)}s`);
  } catch (e) {
    trace.destroy();
    try { fs.rmSync(partialPath, { force: true }); } catch {} // best-effort cleanup
    throw e;
  } finally {
    recordSpend(true); // no-op on success (already recorded) or if nothing streamed
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((e) => { console.error(scrub(e.message)); process.exit(1); });
}
