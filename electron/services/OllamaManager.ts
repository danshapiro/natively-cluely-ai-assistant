import { ChildProcess, spawn } from 'child_process';
import { setTimeout as delay } from 'node:timers/promises';
import treeKill from 'tree-kill';

const LOCAL_URL = 'http://127.0.0.1:11434';

export function isDefaultOllamaUrl(url: string): boolean {
  return /^http:\/\/(localhost|127\.0\.0\.1):11434\/?$/i.test(url);
}

/** Only an explicit local request can start a server. Discovery is read-only. */
export class OllamaManager {
  private static instance: OllamaManager;
  private ollamaProcess: ChildProcess | null = null;
  private starting: Promise<boolean> | null = null;
  private readonly shutdown = new AbortController();

  private constructor() {}

  public static getInstance(): OllamaManager {
    return this.instance ??= new OllamaManager();
  }

  public init(url = LOCAL_URL): Promise<boolean> {
    if (this.shutdown.signal.aborted) return Promise.resolve(false);
    if (!isDefaultOllamaUrl(url)) return this.checkIsRunning(url);
    // Share the initial probe as well as the spawn and readiness wait. A
    // successful subsequent probe must never relinquish an owned child.
    return this.starting ??= this.ensureLocalServer().finally(() => { this.starting = null; });
  }

  private async checkIsRunning(url: string): Promise<boolean> {
    try {
      const response = await fetch(`${url.replace(/\/$/, '')}/api/tags`, {
        signal: AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(1500)]),
      });
      await response.body?.cancel();
      return response.ok;
    } catch {
      return false;
    }
  }

  private async ensureLocalServer(): Promise<boolean> {
    const { signal } = this.shutdown;
    if (await this.checkIsRunning(LOCAL_URL)) return !signal.aborted;
    if (signal.aborted) return false;

    // Even after a timeout a slow server can still own the port.
    if (!this.ollamaProcess) {
      try {
        const child = spawn('ollama', ['serve'], { windowsHide: true, stdio: 'ignore' });
        this.ollamaProcess = child;
        const release = () => {
          if (this.ollamaProcess === child) this.ollamaProcess = null;
        };
        child.once('error', (error: NodeJS.ErrnoException) => {
          release();
          console.warn(JSON.stringify({ severity: 'warn', event: 'ollama_spawn_failed', code: error.code }));
        });
        child.once('close', code => {
          release();
          console.log(JSON.stringify({ severity: code ? 'warn' : 'info', event: 'ollama_exit', code }));
        });
        console.log(JSON.stringify({ severity: 'info', event: 'ollama_start', pid: child.pid }));
      } catch {
        console.warn(JSON.stringify({ severity: 'warn', event: 'ollama_spawn_failed' }));
        return false;
      }
    }

    const deadline = Date.now() + 120_000;
    while (!signal.aborted && Date.now() < deadline) {
      await delay(500, undefined, { signal }).catch(() => {});
      if (signal.aborted) return false;
      // Another server may have won the port while our child was starting.
      if (await this.checkIsRunning(LOCAL_URL)) return !signal.aborted;
      if (!this.ollamaProcess) return false;
    }
    if (!signal.aborted) console.warn(JSON.stringify({ severity: 'warn', event: 'ollama_start_timeout' }));
    return false;
  }

  /** Called on quit. Never kill a process just because it listens on the port. */
  public stop(): void {
    this.shutdown.abort();
    const child = this.ollamaProcess;
    this.ollamaProcess = null;
    if (!child?.pid || child.exitCode != null || child.signalCode != null) return;
    try {
      treeKill(child.pid, 'SIGTERM', err => {
        if (err) console.warn(JSON.stringify({ severity: 'warn', event: 'ollama_stop_failed' }));
      });
    } catch {
      console.warn(JSON.stringify({ severity: 'warn', event: 'ollama_stop_failed' }));
    }
  }
}
