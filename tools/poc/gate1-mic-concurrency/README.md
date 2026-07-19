# Gate 1: Concurrent CPAL Mic-Open Spike

⚠️ **NON-PRODUCTION. THROWAWAY SPIKE CODE. DO NOT SHIP.**

Answers the question in
[`docs/designs/audio-device-auto-selection.md`](../../../docs/designs/audio-device-auto-selection.md),
Section 7.1: can we open ALL input devices concurrently on Windows with no
contention?

## Run (Windows only)

```powershell
cd tools\poc\gate1-mic-concurrency
cargo run --release
```

While it runs, **make noise near several of your microphones during the 10
second window** so each device's callback has real audio to count samples
from.

## PASS criteria

- The final `VERDICT:` line printed is `PASS`.
- Every opened stream reports a nonzero `samples=` count.
- No `build_input_stream` or `play` errors were logged for real (connected)
  devices.
- Task Manager shows CPU usage under ~15% of one core while all streams run
  concurrently.

Some contention above a given N of concurrently-open devices is expected and
is treated as a **prioritized cap**, not an automatic fail — see the `VERDICT`
logic in `src/main.rs` for how zero-sample streams vs. open-time errors are
distinguished.

## FALLBACK if this does not PASS

Per design Section 7.1: **sequential OS-default-first probing with pre-roll**
— open the OS-default input device first, capture a short pre-roll buffer,
and only then probe additional devices one at a time instead of opening all
of them concurrently.

Note: **macOS uses the sequential path directly** and does not attempt
concurrent mic-open at all — this gate and its fallback are Windows-only
concerns.
