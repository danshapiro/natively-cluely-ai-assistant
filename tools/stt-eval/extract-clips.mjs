// tools/stt-eval/extract-clips.mjs
// Deterministic 3-clip selection + one-time extraction to $OUT/audio.
// PRIVACY: source paths/filenames may contain private names — they go only to
// $OUT (never into the repo or commit messages).
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { extractClipPcm } from './lib/audio.mjs';
import { outRoot } from './lib/spend.mjs';

const pExecFile = promisify(execFile);
const OFFSET_S = 600;   // skip first 10 min (joining noise buffer, per approved design)
const DURATION_S = 900; // 15-minute excerpts
const MIN_SOURCE_S = OFFSET_S + DURATION_S + 60; // need >= 26 min of audio

export function extractDateKey(name) {
  const m = name.match(/(\d{4})[_-](\d{2})[_-](\d{2})[ _](\d{2})[_-](\d{2})/);
  return m ? `${m[1]}_${m[2]}_${m[3]}_${m[4]}_${m[5]}` : null;
}

const TRANSCRIPT_PREFERENCE = ['_Transcript_Named.txt', '_Transcript_Raw.txt'];

export function pairSessions(fileNames) {
  const byKey = new Map();
  for (const name of fileNames) {
    const key = extractDateKey(name);
    if (!key) continue;
    const entry = byKey.get(key) ?? { dateKey: key };
    if (name.toLowerCase().endsWith('.mp3')) entry.mp3 = name;
    else {
      const rank = TRANSCRIPT_PREFERENCE.findIndex((s) => name.endsWith(s));
      if (rank !== -1 && (entry.tRank === undefined || rank < entry.tRank)) {
        entry.transcript = name;
        entry.tRank = rank;
      }
    }
    byKey.set(key, entry);
  }
  return [...byKey.values()]
    .filter((e) => e.mp3 && e.transcript)
    .sort((x, y) => x.dateKey.localeCompare(y.dateKey))
    .map(({ dateKey, mp3, transcript }) => ({ dateKey, mp3, transcript }));
}

export function candidateOrder(n) {
  const asc = Array.from({ length: n }, (_, i) => i);
  const mid = Math.floor(n / 2);
  const fromMid = asc.map((i) => (mid + i) % n);
  const desc = [...asc].reverse();
  return [asc, fromMid, desc];
}

async function probeDurationS(file) {
  const { stdout } = await pExecFile('ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
  return parseFloat(stdout.trim());
}

async function main() {
  const corpusDir = process.env.STT_EVAL_AUDIO_DIR
    || '/mnt/d/Users/Dan/GoogleDrivePersonal/code/summarize-dnd/transcripts';
  const OUT = outRoot();
  const audioDir = path.join(OUT, 'audio');
  const refDir = path.join(OUT, 'reference');
  fs.mkdirSync(audioDir, { recursive: true });
  fs.mkdirSync(refDir, { recursive: true });

  const pairs = pairSessions(fs.readdirSync(corpusDir));
  if (pairs.length < 3) throw new Error(`corpus at ${corpusDir}: only ${pairs.length} paired sessions`);

  // Pick one session per era slot, first candidate long enough, all distinct.
  const slots = candidateOrder(pairs.length);
  const chosen = [];
  for (const order of slots) {
    let picked = null;
    for (const idx of order) {
      if (chosen.some((c) => c.idx === idx)) continue;
      const p = pairs[idx];
      const dur = await probeDurationS(path.join(corpusDir, p.mp3));
      if (dur >= MIN_SOURCE_S) { picked = { idx, ...p, sourceDurationS: dur }; break; }
      console.log(`skip (too short: ${Math.round(dur)}s): index ${idx}`);
    }
    if (!picked) throw new Error('no eligible session for a slot (need >=26 min of audio)');
    chosen.push(picked);
  }

  const clips = [];
  for (let i = 0; i < 3; i++) {
    const clipId = `clip${i + 1}`;
    const src = path.join(corpusDir, chosen[i].mp3);
    const mp3 = path.join(audioDir, `${clipId}.mp3`);
    const pcm24k = path.join(audioDir, `${clipId}.o0.d${DURATION_S}.r24000.pcm`);
    const wav16k = path.join(audioDir, `${clipId}.16k.wav`);
    const referenceTxt = path.join(refDir, `${clipId}.source.txt`);

    if (!fs.existsSync(mp3) || fs.statSync(mp3).size === 0) {
      console.log(`${clipId}: stream-copying ${DURATION_S}s @ ${OFFSET_S}s from slow mount...`);
      await pExecFile('ffmpeg', ['-nostdin', '-v', 'error', '-ss', String(OFFSET_S),
        '-t', String(DURATION_S), '-i', src, '-c', 'copy', '-y', mp3]);
    }
    // 24kHz raw PCM (GRW + Deepgram streaming). Cache path encodes offset/dur/rate.
    await extractClipPcm({ mp3Path: mp3, offsetS: 0, durationS: DURATION_S, rate: 24000, cachePath: pcm24k });
    if (!fs.existsSync(wav16k) || fs.statSync(wav16k).size === 0) {
      await pExecFile('ffmpeg', ['-nostdin', '-v', 'error', '-i', mp3,
        '-ac', '1', '-ar', '16000', '-y', wav16k]);
    }
    if (!fs.existsSync(referenceTxt)) {
      fs.copyFileSync(path.join(corpusDir, chosen[i].transcript), referenceTxt);
    }
    clips.push({ clipId, sourceMp3: src, sourceOffsetS: OFFSET_S, durationS: DURATION_S,
                 mp3, pcm24k, wav16k, referenceTxt });
    console.log(`${clipId}: ready (source era ${chosen[i].dateKey})`);
  }
  fs.writeFileSync(path.join(audioDir, 'manifest.json'),
    JSON.stringify({ createdAt: new Date().toISOString(), clips }, null, 2));
  console.log(`manifest written: ${path.join(audioDir, 'manifest.json')}`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
