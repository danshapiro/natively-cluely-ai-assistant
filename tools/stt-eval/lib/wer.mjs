// WER = word-level Levenshtein distance / reference word count, after normalization.
// Normalization policy (documented, applied identically to reference and hypothesis):
//   lowercase; dashes -> space; keep only [a-z0-9'] within words; drop stray apostrophes;
//   standalone single digits 0-9 spelled out; multi-digit numbers left as digits;
//   whitespace collapsed.

const DIGIT_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];

export function normalizeText(s) {
  const words = s
    .toLowerCase()
    .replace(/[\u2013\u2014-]/g, ' ')
    .replace(/[^a-z0-9' ]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.replace(/^'+|'+$/g, ''))
    .filter(Boolean)
    .map((w) => (/^[0-9]$/.test(w) ? DIGIT_WORDS[Number(w)] : w));
  return words.join(' ');
}

export function wordErrorRate(refText, hypText) {
  const ref = normalizeText(refText).split(' ').filter(Boolean);
  const hyp = normalizeText(hypText).split(' ').filter(Boolean);
  if (ref.length === 0) {
    return {
      wer: hyp.length > 0 ? 1 : 0,
      substitutions: 0, insertions: hyp.length, deletions: 0, refWords: 0,
    };
  }
  // DP over (ref x hyp) tracking operation counts.
  const rows = ref.length + 1;
  const cols = hyp.length + 1;
  // cell: [cost, subs, ins, dels]
  let prev = new Array(cols);
  for (let j = 0; j < cols; j++) prev[j] = [j, 0, j, 0];
  for (let i = 1; i < rows; i++) {
    const cur = new Array(cols);
    cur[0] = [i, 0, 0, i];
    for (let j = 1; j < cols; j++) {
      if (ref[i - 1] === hyp[j - 1]) {
        cur[j] = [...prev[j - 1]];
      } else {
        const sub = prev[j - 1], ins = cur[j - 1], del = prev[j];
        if (sub[0] <= ins[0] && sub[0] <= del[0]) {
          cur[j] = [sub[0] + 1, sub[1] + 1, sub[2], sub[3]];
        } else if (ins[0] <= del[0]) {
          cur[j] = [ins[0] + 1, ins[1], ins[2] + 1, ins[3]];
        } else {
          cur[j] = [del[0] + 1, del[1], del[2], del[3] + 1];
        }
      }
    }
    prev = cur;
  }
  const [cost, substitutions, insertions, deletions] = prev[cols - 1];
  return { wer: cost / ref.length, substitutions, insertions, deletions, refWords: ref.length };
}
