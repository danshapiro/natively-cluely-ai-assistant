// scripts/lib/live-modes/runner.mjs
//
// Leg runner for the modes live pipeline verifier. Owns the process-global
// CodexCliService request observer (the only seam that reaches every bundled
// copy of the service) and enforces the binding contract:
//
//   * Preflight legs (offline) capture the exact outbound packet and ABORT
//     pre-spawn — the provider is never invoked.
//   * The live leg is exactly ONE pass-through invocation: validatePacket runs
//     INSIDE the observer (pre-spawn), so the bytes that pass the gate are the
//     bytes sent. A veto throws before the spawn — nothing is sent, and the
//     graceful-fallback answer path never fires ahead of a validated send.
//     A second invocation inside the live leg is an unbindable send and is
//     vetoed/fatal (PacketBindingError).
//
// The captured packet is RETAINED in full (observation incl. stdin) so the
// caller can assert byte-binding and compute live-packet evidence post-hoc.

import { OBSERVER_GLOBAL } from '../modes-live/codexCapture.mjs';
import { PacketBindingError, computePacketDigest, assertPacketBinding } from './gate.mjs';

export { PacketBindingError, assertPacketBinding };

export const ABORT_SENTINEL = 'IAGO_VERIFY_CAPTURE_ABORT';

/** Install the guarded-global observer for the duration of `work()`, restoring the prior value. */
async function withObserver(handler, work) {
  const prev = globalThis[OBSERVER_GLOBAL];
  globalThis[OBSERVER_GLOBAL] = handler;
  try {
    return await work();
  } finally {
    if (prev === undefined) delete globalThis[OBSERVER_GLOBAL];
    else globalThis[OBSERVER_GLOBAL] = prev;
  }
}

/**
 * Offline preflight leg: capture the exact packet, abort pre-spawn. The engine
 * degrades the aborted call to its graceful fallback internally (work() may
 * still resolve); only a non-abort error from work() propagates.
 * Returns { packet, result } — packet is the FULL retained observation.
 */
export async function runPreflightCaptureLeg({ label, work }) {
  let packet = null;
  let result = null;
  let workError = null;
  try {
    result = await withObserver((obs) => {
      if (!packet) packet = obs; // first fire = the captured request
      throw new Error(ABORT_SENTINEL);
    }, work);
  } catch (e) {
    if (e?.message !== ABORT_SENTINEL) workError = e;
  }
  if (workError) throw workError;
  if (!packet) {
    throw new Error(`${label}: observer never fired — the provider request never reached CodexCliService`);
  }
  return { packet, result };
}

/**
 * Live leg: ONE provider invocation. validatePacket(obs) runs pre-spawn inside
 * the observer; a throw vetoes the send. After work() settles the leg asserts
 * exactly one invocation occurred (zero = never reached the provider; two+ =
 * the answer could not be bound to a single validated packet).
 * Returns { packet, result, invocationCount }.
 */
export async function runLiveLeg({ label, work, validatePacket }) {
  const packets = [];
  let validationError = null;
  let result = null;
  let workError = null;
  try {
    result = await withObserver((obs) => {
      packets.push(obs);
      if (packets.length > 1) {
        // The answer must bind to exactly one validated packet — a later
        // invocation is by definition a different, unvalidated request.
        throw new PacketBindingError(`${label}: live leg fired a second provider invocation — the answer cannot be bound to one validated packet`, {
          phase: label,
          invocationCount: packets.length,
          digests: packets.map((p) => computePacketDigest(p.stdin)),
        });
      }
      try {
        validatePacket?.(obs);
      } catch (e) {
        validationError = e;
        throw e; // pre-spawn abort: the vetoed packet is never sent
      }
    }, work);
  } catch (e) {
    workError = e;
  }
  if (packets.length === 0) {
    if (workError) throw workError;
    throw new PacketBindingError(`${label}: live leg produced no provider invocation — the request never reached CodexCliService`, { phase: label });
  }
  if (packets.length !== 1) {
    throw workError instanceof PacketBindingError
      ? workError
      : new PacketBindingError(`${label}: live leg fired ${packets.length} provider invocations; exactly one is bindable`, {
        phase: label,
        invocationCount: packets.length,
        digests: packets.map((p) => computePacketDigest(p.stdin)),
      });
  }
  if (validationError) throw validationError;
  if (workError) throw workError;
  return { packet: packets[0], result, invocationCount: 1 };
}
