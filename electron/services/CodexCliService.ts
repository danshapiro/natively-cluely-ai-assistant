import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CODEX } from '../llm/modelRegistry';
import { splitEffortSelector } from '../llm/modelRegistry';

// Only 'read-only' is ever actually used by buildArgs/normalizeConfig \u2014 see
// the 2026-07-16 incident note below. The wider union stays around only so
// legacy persisted settings.json values and older renderer builds can be
// *read* and coerced instead of throwing.
export type CodexSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export type CodexServiceTier = 'default' | 'fast' | 'flex';
export type CodexModelReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export const CODEX_SANDBOX_MODES: readonly CodexSandboxMode[] = ['read-only', 'workspace-write', 'danger-full-access'] as const;
export const CODEX_SERVICE_TIERS: readonly CodexServiceTier[] = ['default', 'fast', 'flex'] as const;
export const CODEX_MODEL_REASONING_EFFORTS: readonly CodexModelReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

// Thrown when the Codex CLI's --json event stream reveals a tool/exec/patch
// event despite --sandbox read-only, -c approval_policy="never", and both
// features.shell_tool/unified_exec=false flags being forced on every spawn.
// This should be unreachable given those flags, but the 2026-07-16 incident
// (see buildArgs below) showed that trusting a single enforcement layer isn't
// enough. Callers must treat this like any other provider failure and fall
// through to the next provider \u2014 the run is aborted and no output is kept.
export class CodexToolUseViolation extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodexToolUseViolation';
  }
}

// Environment variables passed through to spawned Codex CLI processes.
// Intentionally NOT the full Electron process env (which may carry API keys
// for other providers, app secrets, etc.) \u2014 only what Codex plausibly needs
// to resolve itself, write temp files, and behave sanely on the host OS.
// CODEX_*-prefixed vars pass through too (explicit opt-in namespace).
const CODEX_ENV_ALLOWLIST = [
  'PATH', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'SystemRoot', 'SystemDrive', 'windir', 'ComSpec',
  'TEMP', 'TMP', 'TMPDIR',
  'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)',
  'LANG', 'LC_ALL', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
];

// Matches any command/exec/shell/patch/tool-shaped event in the Codex --json
// stream. Matched generously on purpose \u2014 we don't rely on knowing Codex's
// exact event taxonomy, only on excluding the known-safe agent_message shape
// (see isToolUseEvent). Prefer a false positive (an extra fallback to the
// next provider) over a false negative (silently trusting a tool call).
const TOOL_USE_TYPE_PATTERN = /(command|exec|shell|patch|tool)/i;

export interface CodexCliConfig {
  enabled: boolean;
  path: string;
  model: string;
  fastModel: string;
  timeoutMs: number;
  sandboxMode: CodexSandboxMode;
  serviceTier: CodexServiceTier;
  modelReasoningEffort?: CodexModelReasoningEffort;
  // Explicit opt-in (verification scripting only): when true AND model is
  // empty, buildArgs omits `--model` entirely so the Codex CLI's own default
  // (~/.codex/config.toml) applies. Ordinary app settings never set this —
  // their empty model still falls back to the app default in normalizeConfig.
  useCliDefaultModel?: boolean;
}

export interface CodexCliRunOptions {
  prompt: string;
  model: string;
  timeoutMs: number;
  imagePaths?: string[];
  sandboxMode?: CodexSandboxMode;
  serviceTier?: CodexServiceTier;
  modelReasoningEffort?: CodexModelReasoningEffort;
  useCliDefaultModel?: boolean;
  signal?: AbortSignal;
}

/** True when `--model` should be omitted from argv: explicit CLI-default
 * opt-in with an empty effective model. Used identically by buildArgs and the
 * spawn-time observer payload so they can never disagree. */
export function shouldOmitModelArg(model: string | undefined, useCliDefaultModel?: boolean): boolean {
  return useCliDefaultModel === true && (model ?? '').trim() === '';
}

/**
 * What the observer receives at spawn time. The prompt travels on STDIN (not
 * argv) for `codex exec`, so the capture includes the exact stdin write.
 */
export interface CodexCliRequestObservation {
  binPath: string;
  args: string[];
  cwd: string;
  /** Names only — the env is allowlist-filtered and may carry CODEX_* values. */
  envKeys: string[];
  model: string;
  usedCliDefaultModel: boolean;
  stdin: string;
  at: number;
}

export type CodexCliRequestObserver = (observation: CodexCliRequestObservation) => void;

/**
 * Optional process-global request observer (verification/test seam). esbuild
 * bundles a PRIVATE copy of this module into every dist-electron entry point
 * (LLMHelper.js included), so a module-level setter could never observe the
 * copy the answer path actually uses — the guarded globalThis hook reaches
 * every bundled copy in the process. A throwing observer aborts the run BEFORE
 * spawn(), which is how deterministic pre-flight verification captures the
 * exact provider request without paying for the live call.
 */
export function getCodexCliRequestObserver(): CodexCliRequestObserver | null {
  const observer = (globalThis as { __iagoCodexCliRequestObserver?: unknown }).__iagoCodexCliRequestObserver;
  return typeof observer === 'function' ? (observer as CodexCliRequestObserver) : null;
}

// Default fast model: gpt-5.3-codex works with both ChatGPT-account and API-key
// auth. The faster gpt-5.3-codex-spark is API-key-only and 400s on ChatGPT auth.
export const DEFAULT_CODEX_CLI_CONFIG: CodexCliConfig = {
  enabled: false,
  path: 'codex',
  model: CODEX.default,
  fastModel: CODEX.fast,
  timeoutMs: 60_000,
  sandboxMode: 'read-only',
  serviceTier: 'default',
  modelReasoningEffort: undefined,
  useCliDefaultModel: false,
};

export class CodexCliService {
  // Builds the argv for every `codex exec` invocation Iago spawns.
  //
  // SECURITY (incident 2026-07-16): a background text-only task (meeting
  // summary generation) invoked Codex CLI with sandbox=danger-full-access and
  // no approval gate. A shelled-out `sed` call stalled; Codex could not
  // cancel it and "self-helped" by force-killing every bash/wsl process on
  // the host, which tore down all 17 Freshell-managed terminals. Root cause:
  // a text-in/JSON-out workload was given unrestricted host authority it
  // never needed.
  //
  // Fix: every spawn Iago makes is hard-coded to the most restrictive posture
  // Codex supports, regardless of what any caller or persisted config passes
  // in. These are per-invocation CLI flags \u2014 the highest-precedence config
  // layer \u2014 so they override the user's own ~/.codex/config.toml for THESE
  // spawns only. The user's own interactive `codex` sessions (run directly
  // from their terminal, not through Iago) are completely unaffected.
  public static buildArgs(
    model: string,
    imagePaths: string[] = [],
    _sandboxMode: CodexSandboxMode = 'read-only',
    serviceTier?: CodexServiceTier,
    modelReasoningEffort?: CodexModelReasoningEffort,
    useCliDefaultModel: boolean = false,
  ): string[] {
    // '#'-composite preset ids pin a reasoning effort (e.g. 'gpt-5.6-luna#max').
    // Only the wire id goes to --model; a valid pinned effort overrides the
    // standalone modelReasoningEffort setting.
    const omitModel = shouldOmitModelArg(model, useCliDefaultModel);
    const { wireId, effort } = omitModel ? { wireId: '', effort: null } : splitEffortSelector(model);
    const args = [
      'exec',
      '--json',
      '--color',
      'never',
      // Always read-only, regardless of `_sandboxMode` \u2014 that parameter is
      // retained only for call-site/type compatibility and is intentionally
      // ignored here. See class-level comment above.
      '--sandbox',
      'read-only',
      // codex-cli 0.144.x removed the `--ask-for-approval` flag from `codex
      // exec` (argv parse error: "unexpected argument '--ask-for-approval'").
      // The config-layer equivalent is still accepted and forces the same
      // never-prompt behavior.
      '-c',
      'approval_policy="never"',
      // Belt-and-suspenders: even if sandbox/approval enforcement has a gap,
      // these disable the tool surfaces that could execute anything at all.
      '-c',
      'features.shell_tool=false',
      '-c',
      'features.unified_exec=false',
      '--skip-git-repo-check',
    ];
    if (!omitModel) {
      args.push('--model', wireId);
    }
    if (serviceTier && serviceTier !== 'default') {
      args.push('-c', `service_tier="${serviceTier}"`);
    }
    const presetEffort = effort && (CODEX_MODEL_REASONING_EFFORTS as readonly string[]).includes(effort)
      ? (effort as CodexModelReasoningEffort)
      : undefined;
    const effectiveEffort = presetEffort ?? modelReasoningEffort;
    if (effectiveEffort) {
      args.push('-c', `model_reasoning_effort="${effectiveEffort}"`);
    }
    for (const imagePath of imagePaths) {
      if (!imagePath) continue;
      args.push('--image', imagePath);
    }
    return args;
  }

  public static spawnCmd(binPath: string): string {
    return process.platform === 'win32' && binPath.includes(' ')
      ? `"${binPath}"`
      : binPath;
  }

  // sandboxMode is ALWAYS forced to 'read-only' regardless of input \u2014 see the
  // incident note on buildArgs. We still accept and coerce legacy/unknown
  // values (persisted settings.json, older renderer builds) instead of
  // throwing, so a stale on-disk value self-heals rather than crashing.
  public static normalizeConfig(config: Partial<CodexCliConfig> = {}): CodexCliConfig {
    const timeoutMs = Number(config.timeoutMs);
    const rawSandboxMode = (config as Record<string, unknown>).sandboxMode;
    if (rawSandboxMode !== undefined && rawSandboxMode !== 'read-only') {
      console.warn(
        `[CodexCliService] sandboxMode "${String(rawSandboxMode)}" is no longer permitted for Iago-spawned Codex CLI processes ` +
        '(disabled after the 2026-07-16 incident: danger-full-access + a stalled tool call led Codex to force-kill every ' +
        'bash/wsl process on the host). Clamping to "read-only".'
      );
    }
    const sandboxMode: CodexSandboxMode = 'read-only';
    const serviceTier = (config.serviceTier && (CODEX_SERVICE_TIERS as readonly string[]).includes(config.serviceTier))
      ? config.serviceTier
      : DEFAULT_CODEX_CLI_CONFIG.serviceTier;
    const modelReasoningEffort = (config.modelReasoningEffort && (CODEX_MODEL_REASONING_EFFORTS as readonly string[]).includes(config.modelReasoningEffort))
      ? config.modelReasoningEffort
      : DEFAULT_CODEX_CLI_CONFIG.modelReasoningEffort;
    // CLI-default opt-in is the ONLY path that may keep an empty model (argv
    // then omits `--model`; the CLI's own configured default applies). Every
    // other config — ordinary app settings with an empty model — falls back to
    // the app default here, before args are ever built.
    const useCliDefaultModel = config.useCliDefaultModel === true;
    const model = useCliDefaultModel
      ? (config.model ?? '').trim()
      : ((config.model || DEFAULT_CODEX_CLI_CONFIG.model).trim() || DEFAULT_CODEX_CLI_CONFIG.model);
    return {
      enabled: !!config.enabled,
      path: (config.path || DEFAULT_CODEX_CLI_CONFIG.path).trim() || DEFAULT_CODEX_CLI_CONFIG.path,
      model,
      fastModel: (config.fastModel || DEFAULT_CODEX_CLI_CONFIG.fastModel).trim() || DEFAULT_CODEX_CLI_CONFIG.fastModel,
      timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_CODEX_CLI_CONFIG.timeoutMs,
      sandboxMode,
      serviceTier,
      modelReasoningEffort,
      useCliDefaultModel,
    };
  }

  // Common install locations checked when the configured path doesn't resolve.
  // Order matters: explicit installs (npm/brew/cargo) outrank app-bundled CLIs
  // because the latter ship inside an app the user may not realize is "Codex".
  public static getCandidatePaths(): string[] {
    const home = os.homedir();
    if (process.platform === 'win32') {
      const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
      const programs = process.env['ProgramFiles'] || 'C:\\Program Files';
      return [
        path.join(local, 'Programs', 'Codex', 'codex.exe'),
        path.join(programs, 'Codex', 'codex.exe'),
        path.join(home, '.cargo', 'bin', 'codex.exe'),
        path.join(home, 'AppData', 'Roaming', 'npm', 'codex.cmd'),
        path.join(programs, 'nodejs', 'codex.cmd'),
      ];
    }
    return [
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex',
      path.join(home, '.cargo', 'bin', 'codex'),
      path.join(home, '.local', 'bin', 'codex'),
      path.join(home, '.bun', 'bin', 'codex'),
      // Codex desktop app bundles the CLI inside Resources/.
      '/Applications/Codex.app/Contents/Resources/codex',
      path.join(home, 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex'),
    ];
  }

  // Returns the first candidate that exists on disk and is executable.
  // Does NOT shell out \u2014 purely a filesystem check, safe to call frequently.
  public static autoDetectPath(): string | null {
    for (const candidate of this.getCandidatePaths()) {
      try {
        const stat = fs.statSync(candidate);
        if (stat.isFile()) {
          // On POSIX, also check exec bit; on Windows, presence is enough.
          if (process.platform === 'win32') return candidate;
          // eslint-disable-next-line no-bitwise
          if ((stat.mode & 0o111) !== 0) return candidate;
        }
      } catch { /* not present, continue */ }
    }
    return null;
  }

  // Environment passed to every spawned Codex CLI process \u2014 an allowlist,
  // not the full Electron process env. See CODEX_ENV_ALLOWLIST above.
  private static buildFilteredEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue;
      const isAllowlisted = CODEX_ENV_ALLOWLIST.some(name => name.toLowerCase() === key.toLowerCase());
      const isCodexVar = key.toUpperCase().startsWith('CODEX_');
      if (isAllowlisted || isCodexVar) env[key] = value;
    }
    return env;
  }

  // A fresh, empty per-invocation working directory. Prevents the child from
  // inheriting the Electron process's cwd, which is how the incident's
  // `cwd=C:\Windows` happened (spawn() never passed a cwd, so the child
  // inherited whatever the Electron main process happened to be running in).
  public static createSpawnWorkdir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'iago-codex-'));
  }

  private static cleanupSpawnWorkdir(dir: string | null | undefined): void {
    if (!dir) return;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
  }

  // Kills a spawned Codex child, hardened for the shell:true wrapper used on
  // Windows. On POSIX: SIGTERM, then SIGKILL after a 5s grace period if still
  // alive. On Windows: spawn() uses shell:true, so the child is actually
  // cmd.exe wrapping the real codex.exe \u2014 a bare child.kill() only signals
  // cmd.exe and can leave codex.exe (and anything it launched) running
  // unsupervised. `taskkill /T /F` force-kills the whole process tree
  // immediately; there's no meaningful "graceful" signal to a shell-wrapped
  // child on Windows, so a delayed follow-up buys nothing there.
  private static terminateChild(child: ChildProcess): void {
    if (!child || child.pid == null) return;
    if (child.exitCode !== null || child.signalCode !== null) return;
    try { child.kill('SIGTERM'); } catch { /* already exited between the checks above and here */ }
    if (process.platform === 'win32') {
      const pid = child.pid;
      try {
        // spawn() reports missing-executable failures via the async 'error'
        // EVENT, not a sync throw \u2014 swallow it so a taskkill hiccup can't
        // crash the main process during the panic kill path.
        spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }).on('error', () => { /* best effort */ });
      } catch { /* best effort */ }
      return;
    }
    const graceTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* already exited */ }
      }
    }, 5000);
    graceTimer.unref?.();
    (child as unknown as { __iagoGraceTimer?: NodeJS.Timeout }).__iagoGraceTimer = graceTimer;
  }

  private static clearGraceTimer(child: ChildProcess): void {
    const timer = (child as unknown as { __iagoGraceTimer?: NodeJS.Timeout }).__iagoGraceTimer;
    if (timer) clearTimeout(timer);
  }

  // EPIPE / destroyed-stream errors on the child's stdin just mean the child
  // exited (fast, or because we killed it \u2014 timeout, abort, tool-use
  // violation) before or while the prompt was being written. They race the
  // 'close' event and must not be allowed to preempt the real run outcome.
  private static isBenignStdinError(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED' || code === 'ERR_STREAM_WRITE_AFTER_END';
  }

  // True for any command/exec/shell/patch/tool-shaped event, excluding plain
  // agent_message text output. See TOOL_USE_TYPE_PATTERN above.
  private static isToolUseEvent(value: any): boolean {
    if (!value || typeof value !== 'object') return false;
    const type = typeof value.type === 'string' ? value.type : '';
    const itemType = typeof value.item?.type === 'string' ? value.item.type : '';
    if (type.startsWith('agent_message') || itemType === 'agent_message') return false;
    return TOOL_USE_TYPE_PATTERN.test(type) || TOOL_USE_TYPE_PATTERN.test(itemType);
  }

  private static extractThreadId(value: any): string | null {
    if (!value || typeof value !== 'object') return null;
    if (value.type === 'thread.started' && typeof value.thread_id === 'string') return value.thread_id;
    return null;
  }

  // Single construction point for the violation error so the stream() and
  // collect() messages can't drift apart. Prefers the specific item type
  // (e.g. "command_execution") over the generic envelope type ("item.completed").
  private static toolUseViolation(value: any): CodexToolUseViolation {
    return new CodexToolUseViolation(
      `Codex CLI attempted to use a tool (event type "${value?.item?.type ?? value?.type}") ` +
      'despite --sandbox read-only, -c approval_policy="never", and features.shell_tool/unified_exec disabled. ' +
      'Aborting the run and discarding any output.'
    );
  }

  // Validate the given path; if it ENOENTs and looks bare (no path separator,
  // i.e. depends on $PATH), fall back to auto-detection and validate that.
  // Returns the resolved path on success so callers can persist it.
  public static async validateExecutable(input: string, timeoutMs = 10_000): Promise<{ success: boolean; error?: string; resolvedPath?: string }> {
    const tryOne = (binPath: string): Promise<{ success: boolean; error?: string }> => new Promise((resolve) => {
      const child = spawn(this.spawnCmd(binPath), ['--version'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: process.platform === 'win32',
        // Pinned cwd (this only ever runs --version, but there's no reason to
        // inherit the Electron process's cwd here either) and a filtered env.
        cwd: os.tmpdir(),
        env: this.buildFilteredEnv(),
      });
      let stderr = '';
      const timer = setTimeout(() => {
        this.terminateChild(child);
        resolve({ success: false, error: `Codex CLI validation timed out for "${binPath}".` });
      }, timeoutMs);
      child.stderr.on('data', chunk => { stderr += chunk.toString(); });
      child.on('error', error => {
        clearTimeout(timer);
        this.clearGraceTimer(child);
        resolve({ success: false, error: `Codex CLI was not found at "${binPath}". ${error.message}` });
      });
      child.on('close', code => {
        clearTimeout(timer);
        this.clearGraceTimer(child);
        if (code === 0) resolve({ success: true });
        else resolve({ success: false, error: `Codex CLI validation failed for "${binPath}"${stderr ? `: ${this.sanitize(stderr)}` : '.'}` });
      });
    });

    const first = await tryOne(input);
    if (first.success) return { success: true, resolvedPath: input };

    // Bare command (relies on $PATH) or empty \u2014 try filesystem auto-detection.
    const looksBare = !input || !input.includes(path.sep);
    if (looksBare) {
      const detected = this.autoDetectPath();
      if (detected && detected !== input) {
        const second = await tryOne(detected);
        if (second.success) return { success: true, resolvedPath: detected };
      }
    }
    return { success: false, error: first.error };
  }

  public static async run(path: string, options: CodexCliRunOptions): Promise<string> {
    const result = await this.collect(path, options);
    const normalized = this.extractText(result.stdout);
    if (normalized) return normalized;
    const codexError = this.extractCodexError(result.stdout);
    throw new Error(codexError || result.stderr || 'Codex CLI returned an empty response.');
  }

  public static async *stream(path: string, options: CodexCliRunOptions): AsyncGenerator<string, void, unknown> {
    if (options.signal?.aborted) throw new Error('Codex CLI request aborted before start.');

    const workdir = this.createSpawnWorkdir();
    const startedAt = Date.now();
    let sessionId: string | null = null;
    let toolUseObserved = false;

    console.log(`[CodexCliService] spawn: bin=${path} model=${options.model} sandbox=read-only cwd=${workdir} timeoutMs=${options.timeoutMs}`);

    const args = this.buildArgs(options.model, options.imagePaths, options.sandboxMode, options.serviceTier, options.modelReasoningEffort, options.useCliDefaultModel);
    const env = this.buildFilteredEnv();
    // Verification seam: report the exact spawn packet (argv/cwd/env-keys/stdin)
    // BEFORE spawning. A throwing observer aborts the run pre-spawn — the
    // live-verification pre-flight uses this to assert the provider request
    // deterministically without paying for the model round-trip. A throw here
    // is before the cleanup-protected portion below, so remove the already-
    // created workdir first — the abort must leave no directory behind.
    const observer = getCodexCliRequestObserver();
    if (observer) {
      try {
        observer({
          binPath: path,
          args: [...args],
          cwd: workdir,
          envKeys: Object.keys(env).sort(),
          model: options.model,
          usedCliDefaultModel: shouldOmitModelArg(options.model, options.useCliDefaultModel),
          stdin: options.prompt,
          at: Date.now(),
        });
      } catch (observerErr) {
        this.cleanupSpawnWorkdir(workdir);
        throw observerErr;
      }
    }
    const child = spawn(this.spawnCmd(path), args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
      cwd: workdir,
      env,
    });
    let stdout = '';
    let stderr = '';
    let lineBuffer = '';
    let emitted = false;
    let aborted = false;

    const timer = setTimeout(() => this.terminateChild(child), options.timeoutMs);

    const queue: string[] = [];
    let finished = false;
    let failure: Error | null = null;
    let notify: (() => void) | null = null;
    const wake = () => {
      if (notify) {
        notify();
        notify = null;
      }
    };

    const onAbort = () => {
      aborted = true;
      this.terminateChild(child);
      if (!failure) failure = new Error('Codex CLI request aborted.');
      wake();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', chunk => {
      // Once a tool-use violation is flagged, the run is being torn down;
      // ignore any further data rather than keep scanning/queueing it.
      if (failure instanceof CodexToolUseViolation) return;

      const text = chunk.toString();
      stdout += text;
      lineBuffer += text;
      const lines = lineBuffer.split(/\r?\n/);
      lineBuffer = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) {
          const parsed = this.tryParseJson(trimmed);
          if (parsed.ok) {
            const tid = this.extractThreadId(parsed.value);
            if (tid && !sessionId) sessionId = tid;
            if (this.isToolUseEvent(parsed.value)) {
              toolUseObserved = true;
              failure = this.toolUseViolation(parsed.value);
              this.terminateChild(child);
              // Discard anything queued-but-not-yet-yielded from this run;
              // we never harvest text from a run that used a tool.
              queue.length = 0;
              finished = true;
              wake();
              return;
            }
          }
        }
        const extracted = this.extractText(line);
        if (extracted) {
          emitted = true;
          queue.push(extracted);
        }
      }
      wake();
    });

    child.stderr.on('data', chunk => {
      stderr += chunk.toString();
    });

    child.stdin.on('error', error => {
      // EPIPE just means the child exited (or was killed \u2014 e.g. the tool-use
      // violation teardown) before/while the prompt was being written. The
      // authoritative run outcome comes from the 'close' handler; don't turn
      // a benign broken pipe into a run failure.
      if (this.isBenignStdinError(error)) return;
      if (!failure) {
        failure = new Error(`Codex CLI stdin failed for "${path}". ${error.message}`);
      }
      wake();
    });

    child.on('error', error => {
      clearTimeout(timer);
      this.clearGraceTimer(child);
      failure = new Error(`Codex CLI was not found at "${path}". ${error.message}`);
      finished = true;
      wake();
    });

    child.on('close', code => {
      clearTimeout(timer);
      this.clearGraceTimer(child);
      const durationMs = Date.now() - startedAt;
      console.log(`[CodexCliService] exit: code=${code} durationMs=${durationMs} sessionId=${sessionId ?? 'unknown'} toolUseObserved=${toolUseObserved}`);
      if (code !== 0 && !failure && !aborted) {
        const codexError = this.extractCodexError(stdout);
        const detail = codexError || (stderr ? this.sanitize(stderr) : '');
        failure = new Error(detail ? `Codex CLI: ${detail}` : `Codex CLI exited with code ${code}.`);
      }
      finished = true;
      wake();
    });

    try {
      child.stdin.write(options.prompt);
      child.stdin.end();
    } catch (error: any) {
      failure = new Error(`Codex CLI stdin failed for "${path}". ${error.message}`);
      wake();
    }

    try {
      while (!finished || queue.length > 0) {
        while (queue.length > 0) yield queue.shift()!;
        if (finished) break;
        await new Promise<void>(resolve => { notify = resolve; });
      }
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
      this.cleanupSpawnWorkdir(workdir);
    }

    if (aborted) {
      // Caller asked us to stop; surface partials as-is, do not throw.
      return;
    }
    if (failure) {
      // A run that used a tool is NEVER allowed to surface partial output,
      // even if some text was emitted before the violating event arrived.
      if (emitted && !(failure instanceof CodexToolUseViolation)) {
        console.warn('[CodexCliService] Codex CLI stream ended after emitting partial output:', failure.message);
        return;
      }
      throw failure;
    }
    if (!emitted) {
      const normalized = this.extractText(stdout);
      if (normalized) { yield normalized; return; }
      const codexError = this.extractCodexError(stdout);
      throw new Error(codexError || (stderr ? this.sanitize(stderr) : 'Codex CLI returned an empty response.'));
    }
  }

  private static async collect(path: string, options: CodexCliRunOptions): Promise<{ stdout: string; stderr: string }> {
    if (options.signal?.aborted) throw new Error('Codex CLI request aborted before start.');

    const workdir = this.createSpawnWorkdir();
    const startedAt = Date.now();
    let sessionId: string | null = null;
    let toolUseObserved = false;

    console.log(`[CodexCliService] spawn: bin=${path} model=${options.model} sandbox=read-only cwd=${workdir} timeoutMs=${options.timeoutMs}`);

    return new Promise((resolve, reject) => {
      const args = this.buildArgs(options.model, options.imagePaths, options.sandboxMode, options.serviceTier, options.modelReasoningEffort, options.useCliDefaultModel);
      const env = this.buildFilteredEnv();
      // Verification seam (same as stream()): the observer sees the exact spawn
      // packet before the child exists and may throw to abort pre-spawn. A
      // throw also skips settle()'s cleanup, so remove the already-created
      // workdir first — the abort must leave no directory behind.
      const observer = getCodexCliRequestObserver();
      if (observer) {
        try {
          observer({
            binPath: path,
            args: [...args],
            cwd: workdir,
            envKeys: Object.keys(env).sort(),
            model: options.model,
            usedCliDefaultModel: shouldOmitModelArg(options.model, options.useCliDefaultModel),
            stdin: options.prompt,
            at: Date.now(),
          });
        } catch (observerErr) {
          this.cleanupSpawnWorkdir(workdir);
          throw observerErr;
        }
      }
      const child = spawn(this.spawnCmd(path), args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: process.platform === 'win32',
        cwd: workdir,
        env,
      });
      let stdout = '';
      let stderr = '';
      let lineBuffer = '';
      let settled = false;
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.clearGraceTimer(child);
        options.signal?.removeEventListener('abort', onAbort);
        this.cleanupSpawnWorkdir(workdir);
        const durationMs = Date.now() - startedAt;
        console.log(`[CodexCliService] exit: code=${child.exitCode ?? 'n/a'} durationMs=${durationMs} sessionId=${sessionId ?? 'unknown'} toolUseObserved=${toolUseObserved}`);
        fn();
      };
      const onAbort = () => {
        this.terminateChild(child);
        settle(() => reject(new Error('Codex CLI request aborted.')));
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        this.terminateChild(child);
        settle(() => reject(new Error(`Codex CLI timed out after ${options.timeoutMs}ms.`)));
      }, options.timeoutMs);

      child.stdout.on('data', chunk => {
        if (settled) return;
        const text = chunk.toString();
        stdout += text;
        lineBuffer += text;
        const lines = lineBuffer.split(/\r?\n/);
        lineBuffer = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const parsed = this.tryParseJson(trimmed);
          if (!parsed.ok) continue;
          const tid = this.extractThreadId(parsed.value);
          if (tid && !sessionId) sessionId = tid;
          if (this.isToolUseEvent(parsed.value)) {
            toolUseObserved = true;
            const violation = this.toolUseViolation(parsed.value);
            this.terminateChild(child);
            settle(() => reject(violation));
            return;
          }
        }
      });
      child.stderr.on('data', chunk => {
        stderr += chunk.toString();
      });
      child.on('error', error => {
        settle(() => reject(new Error(`Codex CLI was not found at "${path}". ${error.message}`)));
      });
      child.on('close', code => {
        settle(() => {
          if (code === 0) {
            resolve({ stdout, stderr: this.sanitize(stderr) });
          } else {
            // Prefer codex's own JSON error event over the bare exit code.
            const codexError = this.extractCodexError(stdout);
            const detail = codexError || (stderr ? this.sanitize(stderr) : '');
            reject(new Error(detail ? `Codex CLI: ${detail}` : `Codex CLI exited with code ${code}.`));
          }
        });
      });
      child.stdin.on('error', error => {
        // EPIPE = child already exited/was killed before the prompt write
        // flushed. Do NOT settle here \u2014 that would race the 'close' handler
        // and could reject a run that actually completed successfully. The
        // 'close' handler reports the real outcome (and the timeout bounds
        // the wait if close never arrives).
        if (this.isBenignStdinError(error)) return;
        settle(() => reject(new Error(`Codex CLI stdin failed for "${path}". ${error.message}`)));
      });

      try {
        child.stdin.write(options.prompt);
        child.stdin.end();
      } catch (error: any) {
        settle(() => reject(new Error(`Codex CLI stdin failed for "${path}". ${error.message}`)));
      }
    });
  }

  public static extractText(raw: string): string {
    const text = raw.trim();
    if (!text) return '';

    const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    let sawJson = false;
    const extracted = lines.map(line => {
      const parsed = this.tryParseJson(line);
      if (parsed.ok) {
        sawJson = true;
        return this.findText(parsed.value);
      }
      return '';
    }).filter(Boolean).join('');
    if (extracted.trim()) return extracted.trim();
    if (sawJson && lines.every(line => this.tryParseJson(line).ok)) return '';

    return text
      .replace(/^\s*```(?:json)?/i, '')
      .replace(/```\s*$/i, '')
      .trim();
  }

  private static tryParseJson(line: string): { ok: true; value: any } | { ok: false } {
    try {
      return { ok: true, value: JSON.parse(line) };
    } catch {
      return { ok: false };
    }
  }

  // Walks the JSON event stream for error/turn.failed events and pulls the
  // human-readable message. Used to surface server-side rejections (e.g.
  // "model not supported when using Codex with a ChatGPT account") instead
  // of a generic "empty response" fallback.
  public static extractCodexError(raw: string): string {
    if (!raw) return '';
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = this.tryParseJson(trimmed);
      if (!parsed.ok) continue;
      const v = parsed.value;
      if (!v || typeof v !== 'object') continue;
      const isError = v.type === 'error' || v.type === 'turn.failed' || v.item?.type === 'error';
      if (!isError) continue;
      const candidates = [v.error?.message, v.error?.error?.message, v.message, v.item?.message];
      for (const c of candidates) {
        if (typeof c !== 'string' || !c) continue;
        // The message is often a stringified JSON envelope; try to peel it.
        const inner = this.tryParseJson(c);
        if (inner.ok && inner.value?.error?.message) return this.sanitize(inner.value.error.message);
        return this.sanitize(c);
      }
    }
    return '';
  }

  private static findText(value: any): string {
    if (!value) return '';
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(item => this.findText(item)).filter(Boolean).join('');
    if (typeof value !== 'object') return '';

    if (value.type === 'error' || value.type === 'thread.started' || value.type === 'turn.started' || value.type === 'turn.completed' || value.type === 'turn.failed') return '';
    if (value.item?.type === 'error') return '';
    if (value.item?.type === 'agent_message') return this.findText(value.item.text);
    if (value.type === 'agent_message') return this.findText(value.text);

    for (const key of ['delta', 'text', 'content', 'output_text', 'output', 'response']) {
      const candidate = this.findText(value[key]);
      if (candidate) return candidate;
    }
    if (value.message) return this.findText(value.message);
    if (value.item) return this.findText(value.item);
    if (value.data) return this.findText(value.data);
    return '';
  }

  private static sanitize(text: string): string {
    return text.replace(/\s+/g, ' ').trim().slice(0, 1000);
  }
}
