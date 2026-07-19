# Gate 3: Parallel WASAPI Loopback + Per-Candidate Keepalive Spike

⚠️ **NON-PRODUCTION. THROWAWAY SPIKE CODE. DO NOT SHIP.**

Answers the question in
[`docs/designs/audio-device-auto-selection.md`](../../../docs/designs/audio-device-auto-selection.md),
Section 7, Gate 3: can N WASAPI loopback candidates, each paired with its own
silent shared-mode keepalive render client, run concurrently on Windows
without any candidate starving?

The loopback-open sequence is ported directly from the proven implementation
in `native-module/src/speaker/windows.rs`. The per-candidate silent keepalive
render client is the fix that file documents (around lines 312-337) as the
starvation workaround but does not implement — this spike is what proves it
out before it's built for real.

## Run (Windows only)

```powershell
cd tools\poc\gate3-loopback-keepalive
cargo run --release
```

While it runs, **play audio on exactly ONE output device during the 15
second window**. Every enumerated Render endpoint is opened as a loopback
capture candidate plus its own silent keepalive render client, all running
concurrently for that window.

## PASS criteria

- No candidate's loopback-capture frame count is starved to ~0 (proves the
  per-candidate keepalive is working — without it, endpoints receiving no
  real audio would eventually stop signaling entirely).
- No candidate's keepalive-render frame count is ~0 either (proves the
  keepalive client itself is alive and pumping silence for every candidate).
- The candidate with the clearly-highest peak-to-peak energy (the spike's
  threshold: at least 3x the runner-up) is the endpoint you actually played
  audio on. The program prints its verdict computed from the >=3x threshold,
  but **you must visually confirm** the named "highest-energy candidate" is
  the device you played on, not an artifact of the keepalive.
- The final `VERDICT:` line printed is `PASS`.

## FALLBACK if this does not PASS

Per design Section 7, Gate 3: **Windows speaker auto-selection falls back to
follow-OS-default** — latch the `'default'` sentinel / `DefaultOutputWatcher`,
the same mechanism the macOS speaker path already uses — instead of racing
loopback candidates. No parallel loopback discovery on the speaker side.
