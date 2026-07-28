// Regression coverage for the "silent deletion and false splice across a
// repeated phrase" bug (2026-07-27 transcript-loss investigation): during a
// real meeting, Deepgram (nova-3 streaming) stopped emitting is_final results
// for ~35s of continuous speech while its INTERIM results kept growing
// (35 -> 445 chars). It then silently reset its interim window and emitted a
// single 106-char is_final covering the whole ~34s audio window -- the head
// and tail of the window spliced together across two acoustically similar
// anchors ("customers" / "40 customers"), with ~66 words of the middle
// dropped. Because DeepgramStreamingSTT trusts is_final text exclusively
// (partials are display-only), the loss propagated silently into the
// persisted transcript.
//
// The client cannot fix Deepgram's server-side re-decode, but it CAN:
//   Layer 1 (prevention)  -- force-finalize when finals stall while interims
//                            keep growing, so the server flushes its buffer
//                            while its hypothesis still contains the words.
//   Layer 2 (recovery)    -- detect a final that is drastically SHORTER than
//                            the longest interim of its own window (proof the
//                            server dropped content it had transcribed) and
//                            substitute the interim text.
//
// This module holds ONLY the pure decision logic (no EventEmitter, no SDK,
// no timers) -- DeepgramStreamingSTT.ts owns feeding it real events, running
// the real watchdog interval, calling finalize(), and swapping fragment text
// before the coalescer. Mirrors the utteranceCoalescer.mjs precedent.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  FinalizationGuard,
  DEFAULT_FINALIZE_WATCHDOG_MS,
  FINAL_SHRINK_RATIO,
  FINAL_SHRINK_MIN_DROP_CHARS,
} from '../finalizationGuard.mjs';

/** Deterministic unique text of an exact length (length-labeled, padded). */
const textOfLength = (len) => `L${len}:`.padEnd(len, 'x');

describe('FinalizationGuard', () => {
  test('INCIDENT REPLAY: 30s interim growth with no final -> watchdog forces finalize at ~10s; 106-char final after 445-char interim -> FINAL_SHRINK substitutes interim text', () => {
    // Exact interim-length sequence observed in the failing meeting's log
    // (system channel, 16:02:11Z -> 16:02:41Z), spread evenly over 30s.
    const interimLengths = [
      35, 53, 73, 101, 109, 115, 127, 149, 153, 176, 191, 205, 220,
      240, 252, 266, 268, 270, 296, 322, 343, 358, 380, 392, 423, 445,
    ];
    const maxInterimText = textOfLength(445);

    /** @type {{at: number, e: any}[]} */
    const events = [];
    interimLengths.forEach((len, i) => {
      const at = Math.round((i * 30000) / (interimLengths.length - 1));
      events.push({ at, e: { type: 'interim', text: textOfLength(len), nowMs: at } });
    });
    // Host watchdog ticks every 2.5s throughout the window.
    for (let t = 0; t <= 34000; t += 2500) {
      events.push({ at: t, e: { type: 'timeoutTick', nowMs: t } });
    }
    // Stable sort by time; on ties, interims (pushed first) precede ticks.
    events.sort((a, b) => a.at - b.at);

    const g = new FinalizationGuard();
    const forcedAt = [];
    for (const { at, e } of events) {
      const out = g.handle(e);
      if (out.forceFinalize) forcedAt.push(at);
    }

    assert.equal(forcedAt.length, 1, `watchdog must force finalize exactly once per stalled window, got ${forcedAt.length} (${forcedAt.join(',')})`);
    assert.equal(forcedAt[0], 10000, 'watchdog must fire at the ~10s mark -- while Deepgram\'s hypothesis still contains the words');

    // The spliced 106-char final arrives at +34s (16:02:45.288 in the log).
    const finalOut = g.handle({ type: 'final', text: textOfLength(106), nowMs: 34000 });
    assert.equal(
      finalOut.substituteText,
      maxInterimText,
      'a 106-char final after a 445-char interim window (24%) is a demonstrable content drop -- must recover the interim text',
    );
  });

  test('normal operation: interims grow, final of comparable length arrives at ~4s -> no forceFinalize, no substitution', () => {
    const g = new FinalizationGuard();
    assert.deepEqual(g.handle({ type: 'interim', text: textOfLength(30), nowMs: 0 }), {});
    assert.deepEqual(g.handle({ type: 'timeoutTick', nowMs: 2500 }), {});
    assert.deepEqual(g.handle({ type: 'interim', text: textOfLength(60), nowMs: 1500 }), {});
    assert.deepEqual(g.handle({ type: 'interim', text: textOfLength(90), nowMs: 3000 }), {});
    const out = g.handle({ type: 'final', text: textOfLength(85), nowMs: 4000 });
    assert.equal(out.forceFinalize, undefined);
    assert.equal(out.substituteText, undefined, 'a final ~ the size of its interim window is healthy -- must pass through untouched');
  });

  test('idle: no interims pending -> timeoutTicks never request finalize', () => {
    const g = new FinalizationGuard();
    for (const t of [0, 10000, 20000, 60000]) {
      const out = g.handle({ type: 'timeoutTick', nowMs: t });
      assert.equal(out.forceFinalize, undefined, `idle silence is normal -- tick at ${t}ms must not force finalize`);
    }
  });

  test('rate limiting: one forced finalize per stalled window; re-arms only after an is_final arrives', () => {
    const g = new FinalizationGuard();
    g.handle({ type: 'interim', text: textOfLength(100), nowMs: 0 });

    const first = g.handle({ type: 'timeoutTick', nowMs: DEFAULT_FINALIZE_WATCHDOG_MS });
    assert.equal(first.forceFinalize, true, 'stalled window must trigger a forced finalize');

    for (const t of [12500, 15000, 20000, 30000]) {
      const out = g.handle({ type: 'timeoutTick', nowMs: t });
      assert.equal(out.forceFinalize, undefined, `must NOT re-force within the same stalled window (tick at ${t}ms)`);
    }

    // An is_final arrives (comparable size -> no substitution) and re-arms the watchdog.
    const fin = g.handle({ type: 'final', text: textOfLength(95), nowMs: 31000 });
    assert.equal(fin.substituteText, undefined);

    // A new stall must be able to fire again.
    g.handle({ type: 'interim', text: textOfLength(50), nowMs: 32000 });
    const beforeThreshold = g.handle({ type: 'timeoutTick', nowMs: 32000 + DEFAULT_FINALIZE_WATCHDOG_MS - 1 });
    assert.equal(beforeThreshold.forceFinalize, undefined, 'new window\'s clock starts at its first interim, not the old window\'s');
    const second = g.handle({ type: 'timeoutTick', nowMs: 32000 + DEFAULT_FINALIZE_WATCHDOG_MS });
    assert.equal(second.forceFinalize, true, 'after a final re-arms the watchdog, a fresh stall must force finalize again');
  });

  test('small-content guard: maxInterim <= 80 chars never triggers substitution, even at extreme shrink ratio', () => {
    const g = new FinalizationGuard();
    g.handle({ type: 'interim', text: textOfLength(80), nowMs: 0 });
    const out = g.handle({ type: 'final', text: '', nowMs: 1000 });
    assert.equal(out.substituteText, undefined, 'short windows (silence/noise scale) must never be "recovered" -- 80-char interim + empty final stays empty');

    const g2 = new FinalizationGuard();
    g2.handle({ type: 'interim', text: textOfLength(80), nowMs: 0 });
    const out2 = g2.handle({ type: 'final', text: textOfLength(10), nowMs: 1000 });
    assert.equal(out2.substituteText, undefined);
  });

  test('maxInterim resets after each final -- the next window is judged independently', () => {
    const g = new FinalizationGuard();
    // Window 1: big interim, healthy big final -> no substitution, resets tracking.
    g.handle({ type: 'interim', text: textOfLength(445), nowMs: 0 });
    const fin1 = g.handle({ type: 'final', text: textOfLength(430), nowMs: 1000 });
    assert.equal(fin1.substituteText, undefined);

    // Window 2: small interim, small final. If maxInterim had NOT reset, the
    // stale 445 would make this 25-char final look like a 94% drop and
    // wrongly inject window-1 text into a window-2 row.
    g.handle({ type: 'interim', text: textOfLength(30), nowMs: 2000 });
    const fin2 = g.handle({ type: 'final', text: textOfLength(25), nowMs: 3000 });
    assert.equal(fin2.substituteText, undefined, 'a stale maxInterim from a previous (already finalized) window must never leak into the next window\'s judgment');
  });

  test('empty interims are ignored (no window start, no maxInterim poisoning); empty final after a large interim window triggers recovery', () => {
    // Empty interims must not arm the watchdog.
    const g = new FinalizationGuard();
    g.handle({ type: 'interim', text: '', nowMs: 0 });
    g.handle({ type: 'interim', text: '   ', nowMs: 1000 });
    const tick = g.handle({ type: 'timeoutTick', nowMs: 20000 });
    assert.equal(tick.forceFinalize, undefined, 'empty interims are common (silence) and must not start a stall window');

    // Empty interims around a real one must not disturb maxInterim tracking.
    const g2 = new FinalizationGuard();
    g2.handle({ type: 'interim', text: '', nowMs: 0 });
    g2.handle({ type: 'interim', text: textOfLength(445), nowMs: 1000 });
    g2.handle({ type: 'interim', text: '', nowMs: 2000 });
    const out = g2.handle({ type: 'final', text: textOfLength(106), nowMs: 3000 });
    assert.equal(out.substituteText, textOfLength(445), 'trailing empty interims must not erase the 445-char maxInterim');

    // An EMPTY final after a large interim window is exactly the loss case:
    // the server transcribed 445 chars and finalized nothing. Recover it.
    const g3 = new FinalizationGuard();
    g3.handle({ type: 'interim', text: textOfLength(445), nowMs: 0 });
    const emptyFin = g3.handle({ type: 'final', text: '', nowMs: 1000 });
    assert.equal(emptyFin.substituteText, textOfLength(445), 'empty final after 445 chars of interim = total content drop -- must recover');

    // ...and after recovery, the window resets like any other final.
    g3.handle({ type: 'interim', text: textOfLength(90), nowMs: 2000 });
    const nextFin = g3.handle({ type: 'final', text: textOfLength(85), nowMs: 3000 });
    assert.equal(nextFin.substituteText, undefined);
  });

  test('exported thresholds match the agreed spec', () => {
    assert.equal(DEFAULT_FINALIZE_WATCHDOG_MS, 10000);
    assert.equal(FINAL_SHRINK_RATIO, 0.6);
    assert.equal(FINAL_SHRINK_MIN_DROP_CHARS, 80);
  });

  test('forceFinalize decision reports how long the window has been stalled (for the host\'s log line)', () => {
    const g = new FinalizationGuard();
    g.handle({ type: 'interim', text: textOfLength(100), nowMs: 5000 });
    const out = g.handle({ type: 'timeoutTick', nowMs: 5000 + DEFAULT_FINALIZE_WATCHDOG_MS + 2000 });
    assert.equal(out.forceFinalize, true);
    assert.equal(out.stalledForMs, DEFAULT_FINALIZE_WATCHDOG_MS + 2000);
  });
});
