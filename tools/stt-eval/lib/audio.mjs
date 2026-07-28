// ffmpeg mp3 -> PCM16 mono extraction with a per-run cache.
// execFile with array args: corpus filenames contain '&', spaces, parens,
// and en-dashes — never build a shell string from them.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';

const execFileP = promisify(execFile);

export async function extractClipPcm({ mp3Path, offsetS, durationS, rate, cachePath }) {
  if (fs.existsSync(cachePath) && fs.statSync(cachePath).size > 0) {
    return fs.readFileSync(cachePath);
  }
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  try {
    await execFileP('ffmpeg', [
      '-nostdin', '-v', 'error',
      '-ss', String(offsetS), '-t', String(durationS),
      '-i', mp3Path,
      '-ac', '1', '-ar', String(rate),
      '-f', 's16le', '-acodec', 'pcm_s16le',
      '-y', cachePath,
    ]);
  } catch (err) {
    // Remove partial cache file to prevent poisoning subsequent calls.
    fs.rmSync(cachePath, { force: true });
    throw new Error(`ffmpeg failed for clip at ${offsetS}s of ${path.basename(mp3Path)}: ${err.stderr || err.message}`);
  }
  return fs.readFileSync(cachePath);
}
