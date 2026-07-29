#!/usr/bin/env bash
# tools/stt-eval/setup.sh — one-time environment setup + sanity checks. Idempotent.
set -euo pipefail
OUT="${STT_EVAL_OUT:-/tmp/stt-eval}"
mkdir -p "$OUT"/{audio,reference,transcripts,traces,gold/cache,smoke,tmp}

command -v ffmpeg >/dev/null || { echo "FATAL: ffmpeg not found"; exit 1; }
command -v ffprobe >/dev/null || { echo "FATAL: ffprobe not found"; exit 1; }
KEYS="${STT_EVAL_KEYS_FILE:-$HOME/.iago-stt-eval-keys.env}"
grep -q '^DEEPGRAM_API_KEY=' "$KEYS" || { echo "FATAL: DEEPGRAM_API_KEY missing in $KEYS"; exit 1; }
node -e "import('ws').then(()=>import('https-proxy-agent'))" 2>/dev/null \
  || { echo "FATAL: ws/https-proxy-agent not resolvable — run from the repo root"; exit 1; }

if [ ! -x "$OUT/venv/bin/python" ]; then
  python3 -m venv "$OUT/venv"
fi
"$OUT/venv/bin/pip" install --quiet --upgrade 'onnx-asr[cpu,hub]' jiwer requests
echo "setup OK: venv at $OUT/venv"
