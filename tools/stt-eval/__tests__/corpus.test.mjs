import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mulberry32, extractDateKey, pairSessions, selectSessions, selectWindows, buildManifest,
} from '../lib/corpus.mjs';

test('mulberry32 is deterministic', () => {
  const a = mulberry32(42), b = mulberry32(42);
  const seqA = [a(), a(), a()], seqB = [b(), b(), b()];
  assert.deepEqual(seqA, seqB);
  seqA.forEach((v) => assert.ok(v >= 0 && v < 1));
});

test('extractDateKey handles en-dash and hyphen filenames', () => {
  assert.equal(
    extractDateKey('D&D Meet - 2024_11_12 19_51 PST - Recording.mp3'),
    '2024_11_12 19_51'
  );
  assert.equal(
    extractDateKey('D&D Meet – 2025_01_07 19_02 PST – Recording.mp3'),
    '2025_01_07 19_02'
  );
  // 2 real sessions use hyphenated dates — key is normalized to underscores
  assert.equal(
    extractDateKey('D&D Meet - 2025-06-10 19_30 GMT-7 - Recording.mp3'),
    '2025_06_10 19_30'
  );
  assert.equal(extractDateKey('unrelated.txt'), null);
});

test('pairSessions prefers Named > Raw > _Transcript > legacy Transcript', () => {
  const files = [
    'D&D Meet - 2024_11_12 19_51 PST - Recording.mp3',
    'D&D Meet - 2024_11_12 19_51 PST - Recording_Transcript_Raw.txt',
    'D&D Meet - 2024_11_12 19_51 PST - Recording_Transcript_Named.txt',
    'D&D Meet – 2023_05_02 19_00 PST – Recording.mp3',
    'D&D Meet – 2023_05_02 19_00 PST – Transcript.txt',
    'D&D Meet - 2025-06-10 19_30 GMT-7 - Recording.mp3',      // real corpus: hyphenated date
    'D&D Meet - 2025-06-10 19_30 GMT-7 - Recording_Transcript.txt', // real corpus: bare _Transcript variant
    'D&D Meet - 2022_01_01 10_00 PST - Recording.mp3', // no transcript -> dropped
  ];
  const pairs = pairSessions(files);
  assert.equal(pairs.length, 3);
  assert.equal(pairs[0].dateKey, '2023_05_02 19_00'); // sorted ascending
  assert.match(pairs[0].transcript, /– Transcript\.txt$/);
  assert.match(pairs[1].transcript, /_Transcript_Named\.txt$/);
  assert.equal(pairs[2].dateKey, '2025_06_10 19_30'); // normalized key
  assert.match(pairs[2].transcript, /Recording_Transcript\.txt$/);
});

test('selectSessions spreads across the date range', () => {
  const pairs = ['a', 'b', 'c', 'd', 'e'].map((k, i) => ({ dateKey: `${i}`, mp3: k }));
  const picked = selectSessions(pairs, 3);
  assert.deepEqual(picked.map((p) => p.dateKey), ['0', '2', '4']);
  assert.equal(selectSessions(pairs, 10).length, 5);
});

function synthSegments() {
  // Dense speech 700-1300s (a 5-word segment every 10s), sparse after.
  const segs = [];
  for (let t = 700; t < 1300; t += 10) {
    segs.push({ speaker: 'X', startS: t, endS: t + 8, text: 'one two three four five' });
  }
  for (let t = 1300; t < 2600; t += 120) {
    segs.push({ speaker: 'X', startS: t, endS: t + 5, text: 'hi' });
  }
  return segs;
}

test('selectWindows is deterministic for the same seed', () => {
  const opts = { clipSeconds: 180, clipsPerSession: 2, seed: 42 };
  const w1 = selectWindows(synthSegments(), opts);
  const w2 = selectWindows(synthSegments(), opts);
  assert.deepEqual(w1, w2);
  assert.equal(w1.length, 2);
});

test('selectWindows skips the first 10 minutes and prefers dense windows', () => {
  const w = selectWindows(synthSegments(), { clipSeconds: 180, clipsPerSession: 2, seed: 42 });
  for (const clip of w) {
    assert.ok(clip.offsetS >= 600, `offset ${clip.offsetS} must be >= 600`);
    assert.ok(clip.wordDensity > 0);
  }
  // non-overlapping
  const [a, b] = w;
  assert.ok(b.offsetS >= a.offsetS + a.durationS || a.offsetS >= b.offsetS + b.durationS);
});

// ---------------------------------------------------------------------------
// buildManifest — exercised via injected readDir/readFile fakes (no real fs).
// ---------------------------------------------------------------------------

// Synthetic reference transcript in the Google-Meet format the parser expects:
//   Speaker (48s - 49s):\ntext\n\n
function refText(segments) {
  return segments
    .map((s) => `${s.speaker ?? 'Alice'} (${s.startS}s - ${s.endS}s):\n${s.text}\n`)
    .join('\n');
}

// Dense speech across [fromS, toS): a 5-word segment every 10s. With the
// default skipFirstS=600, fixtures must span well past 600s to yield windows.
function denseRef(fromS = 0, toS = 1200) {
  const segs = [];
  for (let t = fromS; t < toS; t += 10) {
    segs.push({ startS: t, endS: t + 8, text: 'alpha bravo charlie delta echo' });
  }
  return refText(segs);
}

function sessionNames(dateKey) {
  return {
    mp3: `D&D Meet - ${dateKey} PST - Recording.mp3`,
    txt: `D&D Meet - ${dateKey} PST - Recording_Transcript_Named.txt`,
  };
}

// files: Map of fileName -> content (mp3 contents unused; a THROW sentinel
// makes readFile throw for that file, simulating an unreadable reference).
const THROW = Symbol('readFile throws');
function fakeIo(files) {
  return {
    readDir: () => [...files.keys()],
    readFile: (path) => {
      const name = path.split('/').pop();
      const content = files.get(name);
      if (content === undefined || content === THROW) throw new Error(`ENOENT: ${path}`);
      return content;
    },
  };
}

const ARGS = { sessions: 2, clipSeconds: 60, clipsPerSession: 2, seed: 42 };

test('buildManifest happy path: manifest shape, clipId format, unpairedMp3s', () => {
  const s1 = sessionNames('2024_01_02 19_00');
  const s2 = sessionNames('2024_02_02 19_00');
  const lonelyMp3 = 'D&D Meet - 2020_01_01 10_00 PST - Recording.mp3';
  const io = fakeIo(new Map([
    [s1.mp3, ''], [s1.txt, denseRef()],
    [s2.mp3, ''], [s2.txt, denseRef()],
    [lonelyMp3, ''], // mp3 with no transcript -> reported, never silently dropped
  ]));
  const manifest = buildManifest({ corpusDir: '/corpus', args: ARGS, ...io });

  assert.equal(manifest.seed, 42);
  assert.equal(manifest.clipSeconds, 60);
  assert.equal(manifest.corpusDir, '/corpus');
  assert.deepEqual(manifest.unpairedMp3s, [lonelyMp3]);
  assert.equal(manifest.sessions.length, 2);

  assert.deepEqual(
    manifest.sessions.map((s) => s.dateKey),
    ['2024_01_02 19_00', '2024_02_02 19_00'] // dateKey ascending
  );
  const [first, second] = manifest.sessions;
  assert.equal(first.mp3, s1.mp3);
  assert.equal(first.transcript, s1.txt);
  assert.deepEqual(first.clips.map((c) => c.clipId), ['s01c01', 's01c02']);
  assert.deepEqual(second.clips.map((c) => c.clipId), ['s02c01', 's02c02']);
  for (const clip of [...first.clips, ...second.clips]) {
    assert.ok(clip.offsetS >= 600, `offset ${clip.offsetS} must be >= 600`);
    assert.equal(clip.durationS, 60);
    assert.ok(clip.wordDensity > 0);
  }
});

test('buildManifest skip-and-replace: no-eligible-window session yields to next spread session', () => {
  const s1 = sessionNames('2024_01_02 19_00');
  const s2 = sessionNames('2024_02_02 19_00');
  const s3 = sessionNames('2024_03_02 19_00');
  // sessions=2 over 3 pairs spreads to [s1, s3]; s3's reference ends before
  // skipFirstS=600 so it has no eligible window -> replaced by remaining s2.
  const io = fakeIo(new Map([
    [s1.mp3, ''], [s1.txt, denseRef()],
    [s2.mp3, ''], [s2.txt, denseRef()],
    [s3.mp3, ''], [s3.txt, denseRef(0, 300)],
  ]));
  const manifest = buildManifest({ corpusDir: '/corpus', args: ARGS, ...io });

  assert.deepEqual(
    manifest.sessions.map((s) => s.dateKey),
    ['2024_01_02 19_00', '2024_02_02 19_00']
  );
  // clipIds stay contiguous after the skip (replacement session is s02, not s03)
  assert.deepEqual(manifest.sessions[1].clips.map((c) => c.clipId), ['s02c01', 's02c02']);
});

test('buildManifest skip-and-replace: unreadable reference is skipped, not fatal', () => {
  const s1 = sessionNames('2024_01_02 19_00');
  const s2 = sessionNames('2024_02_02 19_00');
  const s3 = sessionNames('2024_03_02 19_00');
  const io = fakeIo(new Map([
    [s1.mp3, ''], [s1.txt, denseRef()],
    [s2.mp3, ''], [s2.txt, denseRef()],
    [s3.mp3, ''], [s3.txt, THROW], // readFile throws for the spread session s3
  ]));
  const manifest = buildManifest({ corpusDir: '/corpus', args: ARGS, ...io });

  assert.deepEqual(
    manifest.sessions.map((s) => s.dateKey),
    ['2024_01_02 19_00', '2024_02_02 19_00']
  );
});

test('buildManifest throws when no mp3+transcript pairs exist', () => {
  const io = fakeIo(new Map([
    ['D&D Meet - 2024_01_02 19_00 PST - Recording.mp3', ''], // mp3 without transcript
    ['notes.txt', 'not a session file'],
  ]));
  assert.throws(
    () => buildManifest({ corpusDir: '/corpus', args: ARGS, ...io }),
    /No mp3\+transcript session pairs found in \/corpus/
  );
});

test('buildManifest is deterministic: same inputs + seed -> identical manifest', () => {
  const s1 = sessionNames('2024_01_02 19_00');
  const s2 = sessionNames('2024_02_02 19_00');
  const files = new Map([
    [s1.mp3, ''], [s1.txt, denseRef()],
    [s2.mp3, ''], [s2.txt, denseRef()],
  ]);
  const build = () => buildManifest({ corpusDir: '/corpus', args: ARGS, ...fakeIo(files) });
  assert.deepEqual(build(), build());
});
