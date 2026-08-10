# Verification checklist: segment end timestamps (2026-08-09)

WSL-side verification already done on branch `segment-end-timestamps`
(typecheck electron + renderer, build:electron, full node:test sweep diffed
clean against the recorded pre-existing-failure baseline — the suite's ~147
pre-existing failures and its known hang are unchanged; DB suites green under
the Electron-ABI runner). The items below can only be proven on the Windows
build — run them there.

## Windows build

- [ ] Sync the build checkout, `npm install`, `npm run dist` (per AGENTS.md).
- [ ] Stale-native-binary pitfall: confirm
      `node_modules/better-sqlite3/build/Release/better_sqlite3.node` is not
      shadowing the Electron-ABI prebuilt (AGENTS.md known pitfall) — a stale
      binary makes the DB silently no-op, which would mask the migration.

## Fixture smoke (audio → STT → persistence pipeline)

- [ ] `npm run test:fixture-smoke` passes.
- [ ] After a fixture (or real) meeting, inspect the DB
      (`%APPDATA%/<app>/…` userData sqlite file):
      `SELECT timestamp_ms, end_timestamp_ms, content FROM transcripts ORDER BY id DESC LIMIT 10;`
      Expect: `end_timestamp_ms` non-NULL on new rows, `>= timestamp_ms`, and
      for Deepgram utterances the span should look like a plausible speech
      duration (roughly text length / speaking rate), not 0 and not minutes.
- [ ] Startup log shows
      `[DatabaseManager] Applying migration v19 → v20: Add transcripts.end_timestamp_ms column`
      exactly once on the first run against an existing DB, and old meetings
      still open fine in Meeting Details (legacy rows have NULL end — nothing
      breaks, UI falls back to start times).

## ElevenLabs live check (needs an ElevenLabs key; optional but recommended)

- [ ] With ElevenLabs selected, watch the console for
      `[ElevenLabsStreaming] RAW[n]:` lines — confirm whether
      `committed_transcript_with_timestamps` messages arrive alongside or
      instead of plain `committed_transcript`. NOTE: RAW logging caps at the
      first 10 WS messages (`ElevenLabsStreamingSTT.ts:269-272`), so speak
      IMMEDIATELY after connecting (or temporarily raise the cap) — a commit
      arriving after 10 partials would be invisible and could fake a "never
      arrives" conclusion.
- [ ] Confirm finals still appear exactly once each (no duplicates, none
      missing) and new DB rows get end timestamps. (The commit gate's sibling
      dedup assumes plain/timestamped sibling texts are identical — a
      duplicate here would falsify that residual assumption; report it.)
- [ ] Param hygiene note: the connect URL passes `sample_rate=`, which is NOT
      in the current docs' URL-param list (`audio_format=` is; default
      pcm_16000). Audio works today by default-coincidence — while watching
      the RAW logs, confirm commits arrive; consider a follow-up migrating to
      `audio_format=` if ElevenLabs tightens param validation.

## Fidelity expectations (documented approximations — not bugs)

- Deepgram: start & end share the same receipt-latency bias; (end − start) is
  a true word-derived audio duration.
- ElevenLabs: end = commit receipt time; start back-dated by the word span.
- Whisper/Google/OpenAI/Soniox/Rest: end = wall-clock at finalization
  (receipt time in main.ts) — overshoots the true end by the provider's
  finalization latency. Rows are still ordered and end >= start.
