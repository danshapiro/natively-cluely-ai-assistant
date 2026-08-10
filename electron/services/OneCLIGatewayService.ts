// OneCLI credential gateway service: detection, activation, per-provider
// coverage, health loop. Singleton (HindsightManager-style), started
// fire-and-forget from the AppState constructor — NEVER blocks startup and
// NEVER starts the gateway itself.
//
// PRECEDENCE (user decision, deliberately inverting onecli.md): when the
// gateway is active and a provider is covered (per /v1/secrets introspection,
// or the probe fallback), that provider is gateway-routed even if a local key
// is stored. Stored keys remain the
// fallback and are never overwritten.
//
// SECURITY: the agent token lives in memory only. It is never persisted (this
// file must not import the credentials or settings managers — a guard test
// enforces that by grepping this source) and never logged (aoc_ scrubbing below).
import {
    OneCLIMode,
    detectGatewayEnvSignals,
    normalizeOneCLIMode,
    parseGatewayProxyUrl,
} from './onecliDetection';
import {
    createGatewayDispatcher,
    createGatewayFetch,
    createGatewayHttpAgent,
} from './onecliTransport';
import {
    CloudProvider,
    GATEWAY_TRANSPORT_UNSUPPORTED,
    probeRealtimeWsThroughGateway,
    resolveCoverage,
} from './onecliCoverage';

export const DEFAULT_ONECLI_DASHBOARD_URL = 'http://127.0.0.1:10254';
const HEALTH_TIMEOUT_MS = 1_500;
const CONFIG_TIMEOUT_MS = 3_000;
// NOTE: the gateway caches its CONNECT policy for ~60s, so secret changes in
// OneCLI can take up to a minute to affect routing. Nothing to do in code —
// just don't chase "stale injection" ghosts within that window.
const HEALTH_LOOP_MS = 60_000;
const REPROBE_BASE_MS = 30_000;
const REPROBE_MAX_MS = 300_000;

/** BOOT DETECTION WINDOW: how long after service construction an early "not detected"
 *  pass is still treated as provisional — the daemon may simply be starting. Inside the
 *  window, "not detected" does NOT settle coverage; after it, absence is the answer. */
export const BOOT_COVERAGE_WINDOW_MS = 15_000;

/** Reprobe cadence while the boot detection window is open and the coverage answer is
 *  still unknown — a daemon that is starting at login must be caught within the window,
 *  not 30s later. The exponential ladder owns every post-window reprobe. */
export const BOOT_REPROBE_MS = 2_000;

export interface OneCLIGatewayStatus {
    mode: OneCLIMode;
    detected: boolean;
    active: boolean;
    dashboardUrl: string;
    proxyUrl: string | null;
    routedProviders: CloudProvider[];
    realtimeWsRoutable: boolean | null;
    warning: string | null;
    lastError: string | null;
}

interface CoverageResolverOptions {
    dashboardUrl: string;
    fetchImpl: typeof globalThis.fetch;
    gatewayFetch: typeof globalThis.fetch;
    headers?: Record<string, string>;
}

interface OneCLIGatewayServiceDeps {
    fetchImpl?: typeof globalThis.fetch;
    env?: Record<string, string | undefined>;
    coverageResolver?: (options: CoverageResolverOptions) => Promise<Partial<Record<CloudProvider, boolean>>>;
    wsProbe?: (agent: unknown, caPem: string) => Promise<boolean>;
    scheduleTimers?: boolean;
    /** Test hook: boot detection window length (default BOOT_COVERAGE_WINDOW_MS). */
    bootCoverageWindowMs?: number;
    /** Test hook: boot-window reprobe cadence (default BOOT_REPROBE_MS). */
    bootReprobeMs?: number;
}

export class OneCLIGatewayService {
    private static instance: OneCLIGatewayService | null = null;

    public static getInstance(): OneCLIGatewayService {
        if (!OneCLIGatewayService.instance) {
            OneCLIGatewayService.instance = new OneCLIGatewayService();
        }
        return OneCLIGatewayService.instance;
    }

    private readonly fetchImpl: typeof globalThis.fetch;
    private readonly env: Record<string, string | undefined>;
    private readonly coverageResolver: (options: CoverageResolverOptions) => Promise<Partial<Record<CloudProvider, boolean>>>;
    private readonly wsProbe: (agent: unknown, caPem: string) => Promise<boolean>;
    private readonly scheduleTimers: boolean;

    private mode: OneCLIMode = 'auto';
    private configuredDashboardUrl: string | null = null;
    private detected = false;
    private active = false;
    private agentToken: string | null = null; // memory only — NEVER persisted or logged
    private caCertificate: string | null = null;
    private proxyUrl: string | null = null;   // credential-free
    private dispatcher: any = null;            // undici ProxyAgent
    private httpsAgent: any = null;            // HttpsProxyAgent
    private routed: Partial<Record<CloudProvider, boolean>> = {};
    private realtimeWsRoutable: boolean | null = null;
    private warning: string | null = null;
    private lastError: string | null = null;
    private listeners: Array<() => void> = [];
    private healthTimer: ReturnType<typeof setInterval> | null = null;
    private reprobeTimer: ReturnType<typeof setTimeout> | null = null;
    private reprobeDelayMs = REPROBE_BASE_MS;
    private detectInFlight: Promise<void> | null = null;
    private redetectQueued = false;
    private loggedAuthFailure = false;
    private loggedUnavailable = false;
    /** A completed detection pass FOUND the gateway (detected — active, auth-required and
     *  activation-incomplete all count: the daemon exists and the onStatusChange push will
     *  finish the job). Sticky true. A pass that found NOTHING while the boot window is
     *  still open is provisional and does not set this — the daemon may be starting. */
    private coverageAnswerKnown = false;
    /** Epoch ms after which the boot detection window is over (anchored at construction). */
    private readonly bootCoverageDeadline: number;
    private readonly bootReprobeMs: number;

    constructor(deps: OneCLIGatewayServiceDeps = {}) {
        this.fetchImpl = deps.fetchImpl || globalThis.fetch.bind(globalThis);
        this.env = deps.env || process.env;
        this.coverageResolver = deps.coverageResolver || resolveCoverage;
        this.wsProbe = deps.wsProbe || probeRealtimeWsThroughGateway;
        this.scheduleTimers = deps.scheduleTimers !== false;
        this.bootCoverageDeadline = Date.now() + (deps?.bootCoverageWindowMs ?? BOOT_COVERAGE_WINDOW_MS);
        this.bootReprobeMs = deps?.bootReprobeMs ?? BOOT_REPROBE_MS;
    }

    /**
     * Token scrubbing, belt-and-braces: the regex covers every token OneCLI's
     * generator can produce (hardcoded `aoc_` + 64 hex), but the proxy does
     * NOT enforce the prefix — a manually-inserted DB token could evade the
     * regex, so the live in-memory token is also exact-match redacted.
     */
    private scrub(text: string): string {
        let out = String(text).replace(/aoc_[A-Za-z0-9_\-]+/g, 'aoc_[REDACTED]');
        if (this.agentToken) out = out.split(this.agentToken).join('aoc_[REDACTED]');
        return out;
    }

    public configure(config: { mode: OneCLIMode; dashboardUrl?: string | null }): void {
        const mode = normalizeOneCLIMode(config.mode);
        const dashboardUrl = (config.dashboardUrl || '').trim().replace(/\/+$/, '') || null;
        const changed = mode !== this.mode || dashboardUrl !== this.configuredDashboardUrl;
        this.mode = mode;
        this.configuredDashboardUrl = dashboardUrl;
        // The settings UI re-saves on every input blur even when nothing
        // changed, and boot calls configure() then start() — an unchanged
        // configure() must NOT fire a redundant full detection pass (each
        // pass includes a live realtime-WS probe against OpenAI).
        if (!changed) return;
        if (this.detectInFlight) {
            // A config change landed while a detection is in flight. The
            // in-flight pass read mode/dashboardUrl at ITS start, so it may
            // be stale — queue exactly ONE corrective pass that re-reads
            // current state after it settles. Without this, flipping mode to
            // 'off' during a multi-second detection window is silently
            // swallowed and the stale pass can leave the gateway actively
            // routing — violating the "`off` disables entirely" contract.
            this.redetectQueued = true;
            return;
        }
        void this.redetect();
    }

    public start(): void {
        // Fire-and-forget: detection runs async; routing is applied via the
        // status callback when (if) the gateway activates. If configure()
        // already fired a pass (boot calls configure() then start()), this
        // simply joins it — redetect() never queues a duplicate on plain
        // joins, so exactly ONE detection pass runs at boot.
        void this.redetect();
    }

    public stop(): void {
        this.clearTimers();
    }

    public redetect(): Promise<void> {
        if (this.detectInFlight) {
            // Plain re-detection requests (boot start(), reprobe timer,
            // reconnect) landing mid-flight simply JOIN the in-flight pass —
            // it is already doing identical work against identical config,
            // and every full pass includes a live realtime-WS probe, so
            // queuing a duplicate here would double that cost on every boot.
            // Corrective follow-up passes are queued ONLY by configure()
            // (via redetectQueued) when the config actually changed
            // mid-flight. NOTE: the returned promise is the IN-FLIGHT pass,
            // not any queued corrective one — callers that just changed
            // config must await redetect() again to observe the corrected
            // state (the unit tests deliberately double-await).
            return this.detectInFlight;
        }
        this.detectInFlight = this.detect().finally(() => {
            // Coverage is only ANSWERED by a pass that found the gateway. A pass that
            // found nothing while the boot window is open stays provisional (the daemon
            // may be starting); after the window, bootWindowElapsed() supplies "absent".
            if (this.detected) this.coverageAnswerKnown = true;
            this.detectInFlight = null;
            if (this.redetectQueued) {
                this.redetectQueued = false;
                void this.redetect();
            }
        });
        return this.detectInFlight;
    }

    /**
     * BOOT-RACE BRIDGE (suspenders to applySttGatewayRouting's belt): resolve once the
     * boot coverage answer is KNOWN — a completed pass that found the gateway, mode
     * 'off' (no gateway by policy), or the boot detection window elapsed — or after
     * timeoutMs, whichever comes first. Returns true when the answer is settled/known,
     * false while it is still provisional (the caller proceeds with whatever is known).
     * NEVER starts a pass (a machine without a gateway must not pay a live probe on the
     * meeting-start path) — within the boot window the service itself reprobes on the
     * fast cadence, so waiters piggyback on the in-flight pass when one exists. Sticky
     * once known: after a detected pass or window expiry this resolves true immediately
     * forever; reprobes/redetections are corrected by the onStatusChange push.
     */
    public awaitCoverage(timeoutMs: number): Promise<boolean> {
        if (this.mode === 'off') return Promise.resolve(true);
        if (this.coverageAnswerKnown || this.bootWindowElapsed()) return Promise.resolve(true);
        const inFlight = this.detectInFlight;
        if (!inFlight) return Promise.resolve(false);
        return new Promise<boolean>((resolve) => {
            let done = false;
            const timer = setTimeout(() => {
                if (!done) { done = true; resolve(false); }
            }, timeoutMs);
            timer.unref();
            const settle = () => {
                if (!done) {
                    done = true;
                    clearTimeout(timer);
                    resolve(this.coverageAnswerKnown || this.bootWindowElapsed());
                }
            };
            inFlight.then(settle, settle);
        });
    }

    private bootWindowElapsed(): boolean {
        return Date.now() >= this.bootCoverageDeadline;
    }

    /**
     * SYNCHRONOUS companion to awaitCoverage(): true once the boot coverage answer is
     * KNOWN without waiting — mode 'off' (no gateway by policy), a completed detection
     * pass that FOUND the gateway (sticky; however routing turned out, the answer is
     * real), or the boot detection window elapsed (a daemon that never showed up within
     * the window is treated as absent; later arrivals are corrected by the onStatusChange
     * push). An early "not detected" pass while the window is open is NOT settled — the
     * daemon may simply be starting (2026-08-10: the previous any-pass-completes
     * semantics made this sticky-true and disarmed the STT first-connect deferral for
     * every later construction in the boot window it exists for).
     */
    public isCoverageSettled(): boolean {
        return this.mode === 'off' || this.coverageAnswerKnown || this.bootWindowElapsed();
    }

    public getStatus(): OneCLIGatewayStatus {
        return {
            mode: this.mode,
            detected: this.detected,
            active: this.active,
            dashboardUrl: this.getDashboardUrl(),
            proxyUrl: this.proxyUrl,
            routedProviders: (Object.keys(this.routed) as CloudProvider[]).filter((p) => this.routed[p] === true),
            realtimeWsRoutable: this.realtimeWsRoutable,
            warning: this.warning,
            lastError: this.lastError,
        };
    }

    public isActive(): boolean { return this.active; }

    public isProviderRouted(provider: CloudProvider): boolean {
        return this.active && this.routed[provider] === true;
    }

    public isRealtimeWsRoutable(): boolean {
        return this.active && this.realtimeWsRoutable === true;
    }

    public getCaCertificate(): string | null { return this.caCertificate; }

    public openAiStyleFetchConfig(): { fetch: typeof globalThis.fetch; fetchOptions: { dispatcher: any } } | null {
        if (!this.active || !this.dispatcher) return null;
        return { fetch: createGatewayFetch(this.dispatcher), fetchOptions: { dispatcher: this.dispatcher } };
    }

    public nodeHttpsAgent(): any | null {
        return this.active ? this.httpsAgent : null;
    }

    public onStatusChange(callback: () => void): () => void {
        this.listeners.push(callback);
        return () => {
            this.listeners = this.listeners.filter((cb) => cb !== callback);
        };
    }

    // ------------------------------------------------------------------

    private getDashboardUrl(): string {
        const fromEnv = (this.env.ONECLI_URL || '').trim().replace(/\/+$/, '');
        return fromEnv || this.configuredDashboardUrl || DEFAULT_ONECLI_DASHBOARD_URL;
    }

    /**
     * container-config proxy URLs use the CONTAINER-perspective host
     * `host.docker.internal` (verified live) — substitute the dashboard's
     * hostname, i.e. the host we actually reach OneCLI on. Other hosts pass
     * through untouched (GATEWAY_BASE_URL is env-overridable).
     */
    private rewriteContainerProxyHost(proxyUrl: string, dashboardUrl: string): string {
        try {
            const url = new URL(proxyUrl);
            if (url.hostname === 'host.docker.internal') {
                url.hostname = new URL(dashboardUrl).hostname;
                return `${url.protocol}//${url.host}`;
            }
        } catch { /* keep as-is */ }
        return proxyUrl;
    }

    private emit(): void {
        for (const callback of this.listeners) {
            try { callback(); } catch (e: any) {
                console.error('[OneCLIGateway] status listener failed:', this.scrub(e?.message || String(e)));
            }
        }
    }

    private clearTimers(): void {
        if (this.healthTimer) { clearInterval(this.healthTimer); this.healthTimer = null; }
        if (this.reprobeTimer) { clearTimeout(this.reprobeTimer); this.reprobeTimer = null; }
    }

    private deactivate(warning: string | null, lastError: string | null): void {
        const wasActive = this.active;
        const scrubbedError = lastError ? this.scrub(lastError) : null; // scrub BEFORE nulling the token
        this.active = false;
        this.agentToken = null;
        this.caCertificate = null;
        this.proxyUrl = null;
        this.routed = {};
        this.realtimeWsRoutable = null;
        this.warning = warning;
        this.lastError = scrubbedError;
        // TEARDOWN RULE (verified against undici 6.25.0, 2026-07-27): use
        // destroy() ONLY. Never `await dispatcher.close()` — it never resolves
        // while a stream is in flight. Never close-then-destroy — Agent[kClose]
        // clears kClients BEFORE awaiting (undici agent.js:109-117), orphaning
        // in-flight streams as zombies that keep flowing. destroy() is clean:
        // ~8ms, consumers' for-await rejects catchably (TypeError: terminated),
        // zero unhandled rejections.
        if (this.dispatcher) { try { void this.dispatcher.destroy(); } catch { /* ignore */ } this.dispatcher = null; }
        if (this.httpsAgent) { try { this.httpsAgent.destroy(); } catch { /* ignore */ } this.httpsAgent = null; }
        if (wasActive) this.emit();
    }

    private scheduleReprobe(): void {
        if (!this.scheduleTimers || this.mode === 'off') return;
        if (this.reprobeTimer) clearTimeout(this.reprobeTimer);
        // BOOT DETECTION WINDOW: while the boot coverage answer is unknown and the
        // window is open, retry on the fast cadence; the exponential ladder (30s -> 300s
        // cap) owns every post-window reprobe and only advances when it is in charge.
        const inBootWindow = !this.coverageAnswerKnown && !this.bootWindowElapsed();
        const delayMs = inBootWindow ? this.bootReprobeMs : this.reprobeDelayMs;
        this.reprobeTimer = setTimeout(() => { void this.redetect(); }, delayMs);
        if (typeof this.reprobeTimer.unref === 'function') this.reprobeTimer.unref();
        if (!inBootWindow) this.reprobeDelayMs = Math.min(this.reprobeDelayMs * 2, REPROBE_MAX_MS);
    }

    /**
     * Proxy liveness (verified 2026-07-27): the PROXY's own `GET /healthz`
     * returns 200 with an EMPTY body — status-code check only, never parse.
     * The dashboard's /v1/health is STATIC-OK (returns ok unconditionally and
     * never reflects proxy death; the gateway process is backgrounded
     * unsupervised in the same container, so "dashboard up, proxy down" is a
     * reachable, self-sustaining state). Dashboard endpoints are used only for
     * token/CA/secrets acquisition.
     */
    private async probeProxyHealthz(): Promise<boolean> {
        if (!this.proxyUrl) return false;
        try {
            const res = await this.fetchImpl(`${this.proxyUrl}/healthz`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
            return res.status === 200;
        } catch {
            return false;
        }
    }

    private startHealthLoop(): void {
        if (!this.scheduleTimers) return;
        if (this.healthTimer) clearInterval(this.healthTimer);
        this.healthTimer = setInterval(async () => {
            const alive = await this.probeProxyHealthz();
            if (!alive) {
                if (!this.loggedUnavailable) {
                    console.warn('[OneCLIGateway] gateway proxy became unavailable — reverting to stored keys');
                    this.loggedUnavailable = true;
                }
                this.clearTimers();
                this.detected = false;
                this.deactivate(
                    this.mode === 'on' ? 'OneCLI mode is ON but the gateway became unreachable — using stored keys.' : null,
                    'gateway proxy /healthz check failed',
                );
                this.emit();
                this.scheduleReprobe();
            }
        }, HEALTH_LOOP_MS);
        if (typeof this.healthTimer.unref === 'function') this.healthTimer.unref();
    }

    private async fetchJson(
        url: string,
        timeoutMs: number,
        headers?: Record<string, string>,
    ): Promise<{ ok: boolean; status: number; json: any } | null> {
        try {
            const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers });
            let json: any = null;
            try { json = await res.json(); } catch { json = null; }
            return { ok: res.ok, status: res.status, json };
        } catch {
            return null;
        }
    }

    private async detect(): Promise<void> {
        this.clearTimers();
        if (this.mode === 'off') {
            this.detected = false;
            this.deactivate(null, null);
            this.emit();
            return;
        }

        const signals = detectGatewayEnvSignals(this.env);
        const dashboardUrl = this.getDashboardUrl();
        // AUTH_MODE=local (this machine: NEXTAUTH_SECRET unset) serves the
        // dashboard API header-less; if the user ever sets NEXTAUTH_SECRET,
        // ALL dashboard routes (including /v1/health) flip to 401 — the
        // explicit 401 handling below turns that into a distinct,
        // user-explainable state instead of a silent "not detected".
        const authHeaders = signals.dashboardApiKey
            ? { Authorization: `Bearer ${signals.dashboardApiKey}` }
            : undefined;
        // NOTE: dashboard /v1/health is a STATIC ok (it never reflects proxy
        // liveness) — here it only answers "is the dashboard API reachable for
        // token/CA/secrets acquisition". Ongoing traffic-liveness is the
        // proxy's own /healthz, probed by the health loop after activation.
        const health = await this.fetchJson(`${dashboardUrl}/v1/health`, HEALTH_TIMEOUT_MS, authHeaders);
        const healthOk = !!health && health.ok;
        // A 401 means the dashboard EXISTS but requires auth — that is a
        // detection (a closed/absent dashboard yields health === null), so it
        // must NOT fall into the silent not-detected path below.
        const healthAuthRequired = !!health && health.status === 401;
        this.detected = healthOk || healthAuthRequired || signals.proxyUrl !== null;

        if (!this.detected) {
            this.deactivate(
                this.mode === 'on'
                    ? 'OneCLI mode is ON but no gateway was detected — provider traffic is using stored keys.'
                    : null,
                null,
            );
            this.emit();
            this.scheduleReprobe();
            return;
        }

        if (healthAuthRequired) {
            // The dashboard 401'd /v1/health itself: every dashboard route is
            // behind auth and our key (if any) was not accepted — token/CA
            // acquisition below cannot succeed, so degrade gracefully now.
            if (!this.loggedAuthFailure) {
                console.warn('[OneCLIGateway] dashboard requires auth and no accepted ONECLI_API_KEY is set — treating gateway as not available');
                this.loggedAuthFailure = true;
            }
            this.deactivate(
                this.mode === 'on' ? 'OneCLI mode is ON but the dashboard requires auth (set ONECLI_API_KEY).' : null,
                'dashboard auth required (401) and no accepted ONECLI_API_KEY',
            );
            this.emit();
            this.scheduleReprobe();
            return;
        }

        let agentToken = signals.agentToken;
        let proxyUrl = signals.proxyUrl;
        let caCertificate: string | null = null;

        if (healthOk) {
            // authHeaders was computed above (before the health probe). The
            // per-route 401 handling below stays as defense in depth in case
            // a future OneCLI protects data routes while /v1/health stays open.
            if (!agentToken) {
                const agents = await this.fetchJson(`${dashboardUrl}/v1/agents`, CONFIG_TIMEOUT_MS, authHeaders);
                if (agents && agents.status === 401) {
                    if (!this.loggedAuthFailure) {
                        console.warn('[OneCLIGateway] dashboard requires auth and no ONECLI_API_KEY is set — treating gateway as not available');
                        this.loggedAuthFailure = true;
                    }
                    this.deactivate(
                        this.mode === 'on' ? 'OneCLI mode is ON but the dashboard requires auth (set ONECLI_API_KEY).' : null,
                        'dashboard auth required (401) and no ONECLI_API_KEY set',
                    );
                    this.emit();
                    this.scheduleReprobe();
                    return;
                }
                const list = agents && Array.isArray(agents.json) ? agents.json : [];
                const chosen = list.find((a: any) => a && a.isDefault) || list[0];
                agentToken = (chosen && chosen.accessToken) || null;
            }

            // NOTE: GET /v1/container-config has benign write side effects in
            // OneCLI (auto-creates a default agent if none exists, marks
            // onboarding connected) — harmless for us, but not a pure read.
            const config = await this.fetchJson(`${dashboardUrl}/v1/container-config`, CONFIG_TIMEOUT_MS, authHeaders);
            if (config && config.status === 401) {
                if (!this.loggedAuthFailure) {
                    console.warn('[OneCLIGateway] dashboard requires auth and no ONECLI_API_KEY is set — treating gateway as not available');
                    this.loggedAuthFailure = true;
                }
                this.deactivate(
                    this.mode === 'on' ? 'OneCLI mode is ON but the dashboard requires auth (set ONECLI_API_KEY).' : null,
                    'dashboard auth required (401) and no ONECLI_API_KEY set',
                );
                this.emit();
                this.scheduleReprobe();
                return;
            }
            // caCertificate is a single directly-usable PEM string (verified).
            caCertificate = (config && config.json && config.json.caCertificate) || null;
            if (!proxyUrl && config && config.json && config.json.env) {
                // Container-config env carries ONLY HTTPS_PROXY/HTTP_PROXY
                // (+ lowercase twins) — there is NO ALL_PROXY key (verified;
                // the ALL_PROXY entries in Task 1's PROXY_SIGNAL_VARS serve
                // user-set process env, not this path). The URLs are written
                // from a CONTAINER's perspective: host `host.docker.internal`
                // (GATEWAY_BASE_URL default, env-overridable), which does not
                // generally resolve from a host process — rewrite it to the
                // dashboard's hostname before use.
                const cfgEnv = config.json.env as Record<string, string | undefined>;
                const parsed = parseGatewayProxyUrl(cfgEnv.HTTPS_PROXY || cfgEnv.https_proxy || cfgEnv.HTTP_PROXY || cfgEnv.http_proxy);
                if (parsed) {
                    proxyUrl = this.rewriteContainerProxyHost(parsed.proxyUrl, dashboardUrl);
                    if (!agentToken) agentToken = parsed.agentToken;
                }
            }
        }

        if (!agentToken || !caCertificate || !proxyUrl) {
            const missing = [
                !agentToken ? 'agent token' : null,
                !caCertificate ? 'CA certificate' : null,
                !proxyUrl ? 'proxy URL' : null,
            ].filter(Boolean).join(', ');
            this.deactivate(
                this.mode === 'on'
                    ? `OneCLI mode is ON but activation is incomplete (missing: ${missing}) — using stored keys.`
                    : null,
                `gateway detected but activation incomplete (missing: ${missing})`,
            );
            this.emit();
            this.scheduleReprobe();
            return;
        }

        // Activate. RE-activation over an already-active service (settings
        // save, reprobe) needs two guards: (1) destroy the OLD transports
        // before replacing them — same teardown rule as deactivate();
        // silently overwriting orphans the previous ProxyAgent/agent pair and
        // leaks sockets; (2) KEEP the previous coverage map until the new one
        // resolves below — resetting it to {} here would make the emit()
        // rebuild every client WITHOUT the gateway during the coverage
        // window, leaving a routed-but-keyless provider with a null client.
        // (On first activation this.routed is already {} — no behavior change.)
        if (this.dispatcher) { try { void this.dispatcher.destroy(); } catch { /* ignore */ } }
        if (this.httpsAgent) { try { this.httpsAgent.destroy(); } catch { /* ignore */ } }
        this.agentToken = agentToken;
        this.caCertificate = caCertificate;
        this.proxyUrl = proxyUrl;
        this.dispatcher = createGatewayDispatcher(proxyUrl, agentToken, caCertificate);
        this.httpsAgent = createGatewayHttpAgent(proxyUrl, agentToken, caCertificate);
        for (const provider of GATEWAY_TRANSPORT_UNSUPPORTED) this.routed[provider] = false;
        this.active = true;
        this.warning = null;
        this.lastError = null;
        this.reprobeDelayMs = REPROBE_BASE_MS;
        this.loggedUnavailable = false;
        console.log(`[OneCLIGateway] active — proxy ${proxyUrl}, dashboard ${dashboardUrl}; resolving coverage`);
        this.emit();

        // Coverage (cached until the next reconnect/redetect): /v1/secrets
        // introspection first, empirical probes as fallback (Task 3).
        const gatewayFetch = createGatewayFetch(this.dispatcher);
        const coverage = await this.coverageResolver({
            dashboardUrl,
            fetchImpl: this.fetchImpl,
            gatewayFetch,
            headers: signals.dashboardApiKey ? { Authorization: `Bearer ${signals.dashboardApiKey}` } : undefined,
        });
        this.routed = { ...coverage };
        for (const provider of GATEWAY_TRANSPORT_UNSUPPORTED) this.routed[provider] = false;
        this.realtimeWsRoutable = coverage.openai === true
            ? await this.wsProbe(this.httpsAgent, caCertificate)
            : false;
        const routedList = this.getStatus().routedProviders.join(', ') || 'none';
        console.log(`[OneCLIGateway] coverage complete — gateway-routed providers: ${routedList}; realtime WS: ${this.realtimeWsRoutable}`);
        this.emit();
        this.startHealthLoop();
    }
}
