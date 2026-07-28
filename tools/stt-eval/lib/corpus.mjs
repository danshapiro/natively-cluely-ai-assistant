// Deterministic clip sampling over the meeting-audio corpus.
// Sessions are paired mp3<->reference by a date key extracted from the filename
// (robust to en-dash vs hyphen variance), spread across the corpus date range,
// and windows are chosen by reference-transcript word density (cheaper and more
// robust than audio analysis). All randomness flows through mulberry32(seed).

import { parseReference } from './referenceParser.mjs';

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Real corpus census (2026-07-27): 38 sessions use '2024_11_12 19_51' keys,
// 2 use hyphenated dates '2025-06-10 19_30' — accept both, normalize to '_'
// so keys stay uniform and date-sortable.
const DATE_KEY_RE = /(\d{4}[_-]\d{2}[_-]\d{2} \d{2}_\d{2})/;

export function extractDateKey(name) {
  const m = name.match(DATE_KEY_RE);
  return m ? m[1].replace(/-/g, '_') : null;
}

// All four variants exist in the real corpus (incl. 2 bare '..._Transcript.txt').
const TRANSCRIPT_PREFERENCE = [
  /_Transcript_Named\.txt$/,
  /_Transcript_Raw\.txt$/,
  /_Transcript\.txt$/,
  /[-–—]\s*Transcript\.txt$/,
];

export function pairSessions(fileNames) {
  const byKey = new Map();
  for (const name of fileNames) {
    const key = extractDateKey(name);
    if (!key) continue;
    if (!byKey.has(key)) byKey.set(key, { mp3: null, transcripts: [] });
    const entry = byKey.get(key);
    if (name.endsWith('.mp3')) entry.mp3 = name;
    else if (name.endsWith('.txt')) entry.transcripts.push(name);
  }
  const pairs = [];
  for (const [dateKey, { mp3, transcripts }] of byKey) {
    if (!mp3) continue;
    let transcript = null;
    for (const re of TRANSCRIPT_PREFERENCE) {
      transcript = transcripts.find((t) => re.test(t)) ?? null;
      if (transcript) break;
    }
    if (transcript) pairs.push({ dateKey, mp3, transcript });
  }
  return pairs.sort((a, b) => a.dateKey.localeCompare(b.dateKey));
}

export function selectSessions(pairs, n) {
  if (n >= pairs.length) return [...pairs];
  if (n === 1) return [pairs[0]];
  const idxs = new Set();
  for (let i = 0; i < n; i++) idxs.add(Math.round((i * (pairs.length - 1)) / (n - 1)));
  return [...idxs].sort((a, b) => a - b).map((i) => pairs[i]);
}

export function selectWindows(segments, { clipSeconds, clipsPerSession, seed, skipFirstS = 600 }) {
  if (segments.length === 0) return [];
  const lastEnd = segments[segments.length - 1].endS;
  const candidates = [];
  for (const seg of segments) {
    const start = seg.startS;
    if (start < skipFirstS) continue;
    if (start + clipSeconds > lastEnd) continue;
    const words = segments
      .filter((s) => s.startS >= start && s.startS < start + clipSeconds)
      .reduce((n, s) => n + s.text.split(/\s+/).filter(Boolean).length, 0);
    candidates.push({ offsetS: start, durationS: clipSeconds, wordDensity: words / clipSeconds });
  }
  candidates.sort((a, b) => b.wordDensity - a.wordDensity || a.offsetS - b.offsetS);
  // Build a MUTUALLY NON-OVERLAPPING pool of the densest windows (up to 3*M),
  // so any M drawn from it are valid; then seeded-shuffle and take the first M.
  // This guarantees M windows whenever the session has room for them, while the
  // seed still meaningfully varies WHICH dense windows are chosen.
  const pool = [];
  for (const c of candidates) {
    if (pool.length >= 3 * clipsPerSession) break;
    const overlaps = pool.some(
      (p) => c.offsetS < p.offsetS + p.durationS && p.offsetS < c.offsetS + c.durationS
    );
    if (!overlaps) pool.push(c);
  }
  const rand = mulberry32(seed);
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, clipsPerSession).sort((a, b) => a.offsetS - b.offsetS);
}

// I/O wrapper. readDir(dir) -> string[] names; readFile(path) -> string.
export function buildManifest({ corpusDir, args, readDir, readFile }) {
  const names = readDir(corpusDir);
  const pairs = pairSessions(names);
  if (pairs.length === 0) {
    throw new Error(`No mp3+transcript session pairs found in ${corpusDir}`);
  }
  const pairedMp3 = new Set(pairs.map((p) => p.mp3));
  const unpairedMp3s = names.filter((n) => n.endsWith('.mp3') && !pairedMp3.has(n));
  const spread = selectSessions(pairs, args.sessions);
  const remaining = pairs.filter((p) => !spread.includes(p));
  const sessions = [];
  const queue = [...spread, ...remaining];
  for (const pair of queue) {
    if (sessions.length >= Math.min(args.sessions, pairs.length)) break;
    let segments;
    try {
      segments = parseReference(readFile(`${corpusDir}/${pair.transcript}`));
    } catch {
      continue;
    }
    const windows = selectWindows(segments, {
      clipSeconds: args.clipSeconds,
      clipsPerSession: args.clipsPerSession,
      seed: args.seed,
    });
    if (windows.length === 0) continue;
    const sIdx = sessions.length + 1;
    sessions.push({
      dateKey: pair.dateKey,
      mp3: pair.mp3,
      transcript: pair.transcript,
      clips: windows.map((w, i) => ({
        clipId: `s${String(sIdx).padStart(2, '0')}c${String(i + 1).padStart(2, '0')}`,
        ...w,
      })),
    });
  }
  return {
    seed: args.seed,
    clipSeconds: args.clipSeconds,
    corpusDir,
    unpairedMp3s, // dropped mp3s stay visible, never silent (real corpus has >=1)
    sessions,
  };
}
