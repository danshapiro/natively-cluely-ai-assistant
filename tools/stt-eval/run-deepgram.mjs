// tools/stt-eval/run-deepgram.mjs
// Deepgram nova-3: batch (accuracy) + streaming WS (latency leg).
// DEEPGRAM_API_KEY is read from ~/.iago-stt-eval-keys.env at runtime. NEVER print it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { streamPcm } from './lib/pacer.mjs';
import { outRoot, assertBudget, addSpend, DG_USD_PER_MIN } from './lib/spend.mjs';

const RATE = 24000;
const BUCKET_S = 30;

function readKey() {
  const p = process.env.STT_EVAL_KEYS_FILE || path.join(os.homedir(), '.iago-stt-eval-keys.env');
  const m = fs.readFileSync(p, 'utf8').match(/^DEEPGRAM_API_KEY=(\S+)\s*$/m);
  if (!m) throw new Error(`DEEPGRAM_API_KEY not found in ${p}`);
  return m[1];
}

function parseArgs(argv) {
  const a = { mode: null, clip: null, force: false };
  for (let i = 2; i < argv.length; i++) {
    const v = argv[i];
    if (v === '--mode') a.mode = argv[++i];
    else if (v === '--clip') a.clip = argv[++i];
    else if (v === '--force') a.force = true;
    else throw new Error(`unknown flag ${v}`);
  }
  if (!['batch', 'stream'].includes(a.mode)) throw new Error('--mode batch|stream');
  if (!a.clip) throw new Error('--clip required');
  return a;
}

function loadClip(args) {
  const OUT = outRoot();
  const manifest = JSON.parse(fs.readFileSync(path.join(OUT, 'audio', 'manifest.json'), 'utf8'));
  const clip = manifest.clips.find((c) => c.clipId === args.clip);
  if (!clip) throw new Error(`clip ${args.clip} not in manifest`);
  return { OUT, clip };
}

async function runBatch(args, key) {
  const { OUT, clip } = loadClip(args);
  const outDir = path.join(OUT, 'transcripts', 'deepgram');
  fs.mkdirSync(outDir, { recursive: true });
  const segPath = path.join(outDir, `${args.clip}.segments.jsonl`);
  if (fs.existsSync(segPath) && !args.force) {
    console.log(`deepgram batch ${args.clip}: output exists, skipping`);
    return;
  }
  const body = fs.readFileSync(clip.mp3);
  const audioMin = clip.durationS / 60;
  const estUsd = audioMin * DG_USD_PER_MIN;
  assertBudget(estUsd, `deepgram-batch-${args.clip}`);

  const t0 = Date.now();
  const res = await fetch('https://api.deepgram.com/v1/listen?model=nova-3&language=en&smart_format=true', {
    method: 'POST',
    headers: { Authorization: `Token ${key}`, 'Content-Type': 'audio/mpeg' },
    body,
  });
  if (!res.ok) throw new Error(`Deepgram batch HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  // Ledger must reflect money ACTUALLY spent (same principle as run-grw.mjs): once the
  // POST succeeded the audio is billed, so record spend BEFORE response parsing/writes -
  // a failure past this point must not lose the ledger entry.
  addSpend({ leg: `deepgram-batch-${args.clip}`, audioMin, estUsd: Number(estUsd.toFixed(4)) });
  const json = await res.json();
  const alt = json.results.channels[0].alternatives[0];
  const words = alt.words ?? [];

  // Bucket words into 30s segments by word start time.
  const nBuckets = Math.ceil(clip.durationS / BUCKET_S);
  const buckets = Array.from({ length: nBuckets }, () => []);
  for (const w of words) {
    const b = Math.min(nBuckets - 1, Math.floor(w.start / BUCKET_S));
    buckets[b].push(w.punctuated_word ?? w.word);
  }
  const segments = buckets.map((ws_, i) => ({
    startS: i * BUCKET_S, endS: Math.min((i + 1) * BUCKET_S, clip.durationS), text: ws_.join(' '),
  }));
  fs.writeFileSync(segPath, segments.map((s) => JSON.stringify(s)).join('\n') + '\n');
  fs.writeFileSync(path.join(outDir, `${args.clip}.txt`), alt.transcript + '\n');
  fs.writeFileSync(path.join(outDir, `${args.clip}.meta.json`), JSON.stringify({
    audioSeconds: clip.durationS, wallSeconds: (Date.now() - t0) / 1000,
  }, null, 2));
  console.log(`deepgram batch ${args.clip}: ${words.length} words, $${estUsd.toFixed(3)}`);
}

async function runStream(args, key) {
  const { OUT, clip } = loadClip(args);
  const traceDir = path.join(OUT, 'traces');
  fs.mkdirSync(traceDir, { recursive: true });
  const tracePath = path.join(traceDir, `deepgram-stream-${args.clip}.jsonl`);
  if (fs.existsSync(tracePath) && !args.force) {
    console.log(`deepgram stream ${args.clip}: trace exists, skipping (use --force to redo)`);
    return;
  }
  const pcm = fs.readFileSync(clip.pcm24k);
  const audioMin = pcm.length / (RATE * 2) / 60;
  const estUsd = audioMin * DG_USD_PER_MIN;
  assertBudget(estUsd, `deepgram-stream-${args.clip}`);

  const url = 'wss://api.deepgram.com/v1/listen?model=nova-3&language=en&encoding=linear16'
    + `&sample_rate=${RATE}&channels=1&smart_format=true&interim_results=true`
    + '&endpointing=300&utterance_end_ms=1000&vad_events=true';
  const ws = new WebSocket(url, { headers: { Authorization: `Token ${key}` } });
  // Trace goes to a .partial temp path and is renamed to the final path only on full
  // success: a failed run must never leave a file that the existsSync idempotency
  // guard above would treat as a completed leg.
  const partialPath = `${tracePath}.partial`;
  const trace = fs.createWriteStream(partialPath);
  const tr = (o) => trace.write(JSON.stringify({ tWall: Date.now(), ...o }) + '\n');
  let fatal = null;
  let closed = false;
  ws.on('message', (d) => {
    const msg = JSON.parse(d.toString());
    if (msg.type === 'Results') {
      const alt = msg.channel?.alternatives?.[0];
      tr({ type: 'result', startS: msg.start, durS: msg.duration,
           isFinal: !!msg.is_final, speechFinal: !!msg.speech_final,
           words: alt?.transcript ? alt.transcript.split(/\s+/).filter(Boolean).length : 0 });
    }
  });
  ws.on('error', (e) => { fatal = new Error(e.message.replace(/Token \S+/g, 'Token ***')); });
  ws.on('close', () => { closed = true; });

  // The ledger must reflect money ACTUALLY spent (same principle as run-grw.mjs):
  // Deepgram bills streamed audio as it is sent, so on ANY exit after streaming began,
  // record spend exactly once for the audio actually streamed; failed runs are marked
  // "failed": true. Nothing streamed (pre-connect failure / skip) = no entry.
  let audioMsStreamed = 0;
  let spendRecorded = false;
  const recordSpend = (failed) => {
    if (spendRecorded || audioMsStreamed <= 0) return;
    spendRecorded = true;
    const streamedMin = audioMsStreamed / 60000;
    addSpend({
      leg: `deepgram-stream-${args.clip}`,
      audioMin: Number(streamedMin.toFixed(2)),
      estUsd: Number((streamedMin * DG_USD_PER_MIN).toFixed(4)),
      ...(failed ? { failed: true } : {}),
    });
  };
  try {
    await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });

    await streamPcm(pcm, {
      rate: RATE, pace: 1, chunkMs: 100,
      onChunk: (chunk, audioMs) => {
        if (fatal) throw fatal;
        ws.send(chunk);
        audioMsStreamed += (chunk.length / (RATE * 2)) * 1000;
        tr({ type: 'send', audioMs });
      },
    });
    ws.send(JSON.stringify({ type: 'CloseStream' }));
    const deadline = Date.now() + 15000;
    while (!closed && Date.now() < deadline) {
      if (fatal) throw fatal;
      await new Promise((r) => setTimeout(r, 100));
    }
    // HARD integrity gate (same pattern as run-grw.mjs): a late WS error or a drain
    // timeout means the trace is (or may be) truncated - throw so the .partial is
    // removed, never renamed to the final path the idempotency guard above would
    // treat as a completed leg and make_report.py would consume as real latency data.
    if (fatal) throw fatal;
    if (!closed) {
      throw new Error(`deepgram stream ${args.clip}: 15s drain deadline expired before server close - ` +
        'trace may be truncated, no output written (retry with --force)');
    }
    await new Promise((res, rej) => { trace.on('finish', res); trace.on('error', rej); trace.end(); });
    fs.renameSync(partialPath, tracePath);
    recordSpend(false);
    console.log(`deepgram stream ${args.clip}: trace written, $${estUsd.toFixed(3)}`);
  } catch (e) {
    trace.destroy();
    try { fs.rmSync(partialPath, { force: true }); } catch {} // best-effort cleanup
    throw e;
  } finally {
    recordSpend(true); // no-op on success (already recorded) or if nothing streamed
  }
}

const args = parseArgs(process.argv);
const key = readKey();
(args.mode === 'batch' ? runBatch(args, key) : runStream(args, key))
  .catch((e) => { console.error(String(e.message).replace(/Token \S+/g, 'Token ***')); process.exit(1); });
