# POC: Audio Device Auto-Selection Gates

> ⚠️ NON-PRODUCTION. THROWAWAY SPIKE CODE. DO NOT SHIP.

This directory holds throwaway proof-of-concept spikes that gate three risky,
platform-dependent assumptions in
[`docs/designs/audio-device-auto-selection.md`](../../docs/designs/audio-device-auto-selection.md),
Section 7 ("Proof-of-Concept Gates"). Full implementation of the design does
not proceed until each gate passes.

Code here is **committed as evidence that the gates were run**, not as
maintained production code. It is not covered by the repo's normal quality
bar, is not kept in sync with the main codebase, and should never be wired
into the shipping app.

## Gates

| Gate | Directory | Question | Fallback if it fails |
|------|-----------|----------|-----------------------|
| 1 | `gate1-mic-concurrency/` | Can we open all input devices concurrently on Windows with no contention? | Sequential OS-default-first probing with pre-roll |
| 2 | `gate2-stt-burst-then-live/` | Does each STT backend accept buffered-burst-then-live with correct word order? | (No fallback — this must pass; core to no-lost-words) |
| 3 | `gate3-loopback-keepalive/` | Can N WASAPI loopback candidates each with a silent keepalive run without starvation? | Windows speaker auto = follow OS default (no loopback race) |

Gate results are recorded in the design doc's
[Open Questions](../../docs/designs/audio-device-auto-selection.md#open-questions)
section, not in this directory.

## Build / Run

Windows only. Per this repo's `AGENTS.md`, editing happens in WSL but
building and running happens on Windows — these spikes are Rust
`cfg`-gated to Windows targets. Gate 2 additionally needs STT provider API
keys supplied via `.env`.
