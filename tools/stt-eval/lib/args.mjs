// CLI argument parsing for the STT eval harness (hand-rolled, audio-fixtures precedent).

export const USAGE = `Usage: node tools/stt-eval/run-eval.mjs [options]

Options:
  --sessions N            sessions to sample (default 4)
  --clips-per-session M   clips per session (default 2)
  --clip-seconds S        clip duration in seconds (default 180)
  --seed X                deterministic selection seed (default 42)
  --pace F                streaming pace factor; 1.0 = real time (default 1.0)
  --corpus-dir PATH       corpus directory (default: the summarize-dnd transcripts dir)
  --out-dir PATH          results root (default tools/stt-eval/results)
  --manifest-only         write manifest.json and exit (no audio, no network)
  --help                  show this help
`;

const DEFAULTS = {
  sessions: 4,
  clipsPerSession: 2,
  clipSeconds: 180,
  seed: 42,
  pace: 1.0,
  corpusDir: '/mnt/d/Users/Dan/GoogleDrivePersonal/code/summarize-dnd/transcripts',
  outDir: 'tools/stt-eval/results',
  manifestOnly: false,
  help: false,
};

const NUMERIC = {
  '--sessions': 'sessions',
  '--clips-per-session': 'clipsPerSession',
  '--clip-seconds': 'clipSeconds',
  '--seed': 'seed',
  '--pace': 'pace',
};
const STRINGS = { '--corpus-dir': 'corpusDir', '--out-dir': 'outDir' };
const BOOLS = { '--manifest-only': 'manifestOnly', '--help': 'help' };

export function parseArgs(argv) {
  const out = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag in NUMERIC) {
      const v = Number(argv[++i]);
      if (!Number.isFinite(v)) throw new Error(`Invalid number for ${flag}`);
      out[NUMERIC[flag]] = v;
    } else if (flag in STRINGS) {
      out[STRINGS[flag]] = argv[++i];
    } else if (flag in BOOLS) {
      out[BOOLS[flag]] = true;
    } else {
      throw new Error(`Unknown flag: ${flag}`);
    }
  }
  return out;
}
