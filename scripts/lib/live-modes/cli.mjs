// scripts/lib/live-modes/cli.mjs
//
// CLI shape + mode resolution for scripts/verify-modes-live-pipeline.mjs.
// Extracted from the verifier so the npm-script default contract is
// unit-testable without electron/dist bundles (the package.json
// `verify:modes-live` command line is parsed by THESE functions in the
// runner tests).
//
// Mode names are artifact-stable strings — run-config.mode and verdict.mode in
// artifacts/modes-live-pipeline/*.jsonl carry them verbatim:
//
//   liveRequired    the REAL provider leg (and the DEFAULT): ONE pass-through
//                   Codex CLI invocation, validated pre-spawn and byte-bound
//                   to the answer. The verifier exits non-zero when the Codex
//                   CLI is unavailable — the live call is never silently
//                   skipped.
//   preflightAnswer OFFLINE preflight (explicit --offline opt-OUT): capture+
//                   abort both legs pre-spawn, deterministic battery only; no
//                   codex binary or network.
//   verifyOnly      gate self-check over synthetic canaries (no electron/DB/
//                   codex).

export const MODE_LIVE = 'liveRequired';
export const MODE_OFFLINE = 'preflightAnswer';
export const MODE_VERIFY_ONLY = 'verifyOnly';

export const KNOWN_FLAGS = Object.freeze(['--liveRequired', '--offline', '--writeSession', '--verifyOnly', '--help']);

/**
 * Parse argv (already sliced). Returns { error } on an unknown flag or an
 * invalid combination; otherwise the flag bag. Precedence matches the
 * long-standing CLI contract: unknown flags are rejected before --help is
 * honored; --help wins over flag conflicts.
 */
export function parseCliArgs(argv) {
  const flags = new Set(argv.filter((a) => a.startsWith('--')));
  for (const f of flags) {
    if (!KNOWN_FLAGS.includes(f)) return { error: `unknown flag ${f}` };
  }
  const parsed = {
    help: flags.has('--help'),
    verifyOnly: flags.has('--verifyOnly'),
    liveRequired: flags.has('--liveRequired'),
    offline: flags.has('--offline'),
    writeSession: flags.has('--writeSession'),
  };
  if (parsed.help) return parsed;
  if (parsed.offline && parsed.liveRequired) {
    return { error: '--offline and --liveRequired are mutually exclusive' };
  }
  return parsed;
}

/**
 * Resolve the parsed flags to a run mode.
 * Round-14 realignment: the bare default (what `npm run verify:modes-live`
 * passes) is MODE_LIVE — the plan requires the real Codex CLI call by default
 * ("The live script should use Codex CLI by default"; "Do not skip the live
 * call when Codex is installed"). --offline is the explicit opt-OUT for
 * intentional preflight-only runs; --liveRequired remains accepted as an
 * explicit alias of the default so existing invocations keep working.
 */
export function resolveRunMode(cli) {
  if (cli.verifyOnly) return MODE_VERIFY_ONLY;
  if (cli.offline) return MODE_OFFLINE;
  return MODE_LIVE;
}
