// Parser for Google-Meet reference transcripts:
//   Speaker (48s - 49s):\r\ntext...\r\n\r\n
// CRLF or LF line endings; ' - ' may be a hyphen or an en-dash.
// NOTE: these references are machine ASR — a comparative reference, not ground truth.

const HEADER_RE = /^(.+?)\s+\((\d+)s\s*[-–—]\s*(\d+)s\):$/;

export function parseReference(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const segments = [];
  let current = null;
  for (const line of lines) {
    const m = line.match(HEADER_RE);
    if (m) {
      if (current) segments.push(finish(current));
      current = { speaker: m[1], startS: Number(m[2]), endS: Number(m[3]), lines: [] };
    } else if (current && line.trim() !== '') {
      current.lines.push(line.trim());
    } else if (current && line.trim() === '' && current.lines.length > 0) {
      segments.push(finish(current));
      current = null;
    }
  }
  if (current && current.lines.length > 0) segments.push(finish(current));
  return segments;
}

function finish(c) {
  return { speaker: c.speaker, startS: c.startS, endS: c.endS, text: c.lines.join(' ') };
}

export function windowReference(segments, offsetS, durationS) {
  return segments
    .filter((s) => s.startS >= offsetS && s.startS < offsetS + durationS)
    .map((s) => s.text)
    .join(' ');
}
