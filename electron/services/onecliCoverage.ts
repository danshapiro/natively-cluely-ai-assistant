// Provider coverage for the OneCLI gateway — INTROSPECTION-FIRST.
//
// PRIMARY source (live-verified 2026-07-27): GET <dashboardUrl>/v1/secrets
// enumerates every configured secret with `hostPattern` + `injectionConfig
// {headerName, valueFormat}`. A provider is covered iff a secret's
// hostPattern matches its API host. The endpoint is unauthenticated under
// AUTH_MODE=local today but may gain auth later — a non-200 falls back to the
// empirical probe runner below, which also doubles as an optional
// key-validity confirmation.
//
// NOTE: coverage is per-agent when an agent's secretMode is "selective"; this
// service operates as the DEFAULT agent, so coverage reflects that agent's
// access (a gateway `access_restricted` body means "grant the agent access",
// not "add a key").
//
// Results are cached per session by OneCLIGatewayService and refreshed on
// gateway reconnect.
import { ONECLI_PLACEHOLDER_KEY } from './onecliTransport';

export type CloudProvider = 'openai' | 'claude' | 'groq' | 'deepseek' | 'gemini';

/**
 * Providers whose SDK offers no per-client transport hook, so gateway routing
 * is impossible without a global dispatcher (which we refuse — it would proxy
 * unrelated traffic). @google/genai@1.x httpOptions has only
 * baseUrl/apiVersion/headers/timeout/extraBody/retryOptions.
 *
 * This exclusion is TRANSPORT-side and independent of coverage: the live
 * gateway on this machine even has a gemini secret configured
 * (generativelanguage.googleapis.com via x-goog-api-key) — the SDK just has
 * no place to attach the proxy.
 */
export const GATEWAY_TRANSPORT_UNSUPPORTED: CloudProvider[] = ['gemini'];

export const COVERAGE_PROBE_TIMEOUT_MS = 10_000;

export const PROVIDER_API_HOSTS: Record<Exclude<CloudProvider, 'gemini'>, string> = {
    openai: 'api.openai.com',
    claude: 'api.anthropic.com',
    groq: 'api.groq.com',
    deepseek: 'api.deepseek.com',
};

/** OneCLI host matching (mirrors gateway connect.rs host_matches): exact, or `*.suffix` wildcard. */
export function hostPatternMatches(pattern: string, host: string): boolean {
    const p = (pattern || '').trim().toLowerCase();
    const h = host.toLowerCase();
    if (!p) return false;
    if (p.startsWith('*.')) return h === p.slice(2) || h.endsWith(p.slice(1));
    return p === h;
}

export interface GatewaySecret {
    hostPattern?: string;
    injectionConfig?: { headerName?: string; valueFormat?: string } | null;
}

export function coverageFromSecrets(secrets: GatewaySecret[]): Partial<Record<CloudProvider, boolean>> {
    const results: Partial<Record<CloudProvider, boolean>> = {};
    for (const provider of Object.keys(PROVIDER_API_HOSTS) as Array<Exclude<CloudProvider, 'gemini'>>) {
        results[provider] = secrets.some((s) => hostPatternMatches(s?.hostPattern || '', PROVIDER_API_HOSTS[provider]));
    }
    return results;
}

export interface CoverageOptions {
    dashboardUrl: string;
    /** Plain (non-gateway) fetch for the dashboard API. */
    fetchImpl: typeof globalThis.fetch;
    /** Gateway-bound fetch for the probe fallback. */
    gatewayFetch: typeof globalThis.fetch;
    /** Dashboard auth headers, if any (ONECLI_API_KEY). */
    headers?: Record<string, string>;
}

/** Introspection-first coverage: /v1/secrets, falling back to empirical probes. */
export async function resolveCoverage(options: CoverageOptions): Promise<Partial<Record<CloudProvider, boolean>>> {
    try {
        const res: any = await options.fetchImpl(`${options.dashboardUrl}/v1/secrets`, {
            headers: options.headers,
            signal: AbortSignal.timeout(COVERAGE_PROBE_TIMEOUT_MS),
        });
        if (res.status === 200) {
            const secrets = await res.json();
            if (Array.isArray(secrets)) {
                const coverage = coverageFromSecrets(secrets as GatewaySecret[]);
                console.log(`[OneCLIGateway] coverage via /v1/secrets introspection: ${JSON.stringify(coverage)}`);
                return coverage;
            }
        }
        console.log(`[OneCLIGateway] /v1/secrets returned HTTP ${res.status} — falling back to empirical probes`);
    } catch {
        console.log('[OneCLIGateway] /v1/secrets unreachable — falling back to empirical probes');
    }
    return runCoverageProbes(options.gatewayFetch);
}

export interface CoverageProbeTarget {
    provider: Exclude<CloudProvider, 'gemini'>;
    url: string;
    headers: Record<string, string>;
}

/**
 * Fallback/validity probes: cheap non-metered GETs of each provider's models
 * endpoint (all auth-required, so no auth-optional false positives).
 * The anthropic probe sends BOTH `x-api-key` AND `Authorization` placeholders:
 * API-key-type anthropic secrets inject via x-api-key (SetHeader + remove
 * authorization — hardcoded in gateway connect.rs), while OAuth-type secrets
 * inject via Authorization REPLACEMENT only, so an x-api-key-only probe would
 * false-negative on OAuth secrets.
 */
export function coverageProbeTargets(): CoverageProbeTarget[] {
    return [
        {
            provider: 'openai',
            url: 'https://api.openai.com/v1/models',
            headers: { Authorization: `Bearer ${ONECLI_PLACEHOLDER_KEY}` },
        },
        {
            provider: 'claude',
            url: 'https://api.anthropic.com/v1/models',
            headers: {
                'x-api-key': ONECLI_PLACEHOLDER_KEY,
                Authorization: `Bearer ${ONECLI_PLACEHOLDER_KEY}`,
                'anthropic-version': '2023-06-01',
            },
        },
        {
            provider: 'groq',
            url: 'https://api.groq.com/openai/v1/models',
            headers: { Authorization: `Bearer ${ONECLI_PLACEHOLDER_KEY}` },
        },
        {
            provider: 'deepseek',
            url: 'https://api.deepseek.com/models',
            headers: { Authorization: `Bearer ${ONECLI_PLACEHOLDER_KEY}` },
        },
    ];
}

export type ProbeVerdict = 'covered' | 'not_covered' | 'invalid_key' | 'indeterminate';

/** Gateway JSON bodies that deterministically mean "no key will be injected". */
const GATEWAY_NOT_COVERED_ERRORS = new Set([
    'credential_not_found',
    'app_not_connected',
    'app_not_connected_unknown_provider',
    'access_restricted',
]);

/**
 * Verified gateway taxonomy (2026-07-27): when the gateway had no key to
 * inject (injection_count == 0) and upstream returned 401/403 (or an
 * auth-shaped 400), it PRESERVES the upstream status but REWRITES the body to
 * its own JSON (`error` ∈ credential_not_found / app_not_connected /
 * access_restricted) and sets `x-should-retry: false`. So classify on the
 * body's `error` field, never on status alone. A bare provider 401/403
 * (no gateway JSON marker) means a key IS configured but INVALID.
 */
export function classifyProbeResponse(status: number, bodyText: string): ProbeVerdict {
    if (status === 200 || status === 201) return 'covered';
    if (status === 400 || status === 401 || status === 403) {
        try {
            const body = JSON.parse(bodyText);
            if (body && typeof body.error === 'string' && GATEWAY_NOT_COVERED_ERRORS.has(body.error)) {
                return 'not_covered';
            }
        } catch { /* not JSON => not a gateway-rewritten body */ }
        if (status === 401 || status === 403) return 'invalid_key';
    }
    // 429 / 5xx / network / anything else: transient — never a permanent verdict.
    return 'indeterminate';
}

export async function runCoverageProbes(
    gatewayFetch: typeof globalThis.fetch,
    opts: { attempts?: number; backoffMs?: number } = {},
): Promise<Partial<Record<CloudProvider, boolean>>> {
    const attempts = opts.attempts ?? 3;
    const backoffMs = opts.backoffMs ?? 1_000;
    const results: Partial<Record<CloudProvider, boolean>> = {};
    await Promise.all(coverageProbeTargets().map(async (target) => {
        for (let attempt = 1; attempt <= attempts; attempt++) {
            let verdict: ProbeVerdict = 'indeterminate';
            try {
                const res: any = await gatewayFetch(target.url, {
                    method: 'GET',
                    headers: target.headers,
                    signal: AbortSignal.timeout(COVERAGE_PROBE_TIMEOUT_MS),
                });
                let text = '';
                try { text = await res.text(); } catch { /* drain best-effort */ }
                verdict = classifyProbeResponse(res.status, text);
            } catch { verdict = 'indeterminate'; }
            if (verdict === 'covered') { results[target.provider] = true; return; }
            if (verdict === 'not_covered') {
                results[target.provider] = false;
                console.log(`[OneCLIGateway] coverage probe: ${target.provider} has no gateway secret — stored key stays in use`);
                return;
            }
            if (verdict === 'invalid_key') {
                results[target.provider] = false;
                console.warn(`[OneCLIGateway] coverage probe: ${target.provider} has a gateway secret but the provider REJECTED it — fix the key in OneCLI; stored key stays in use`);
                return;
            }
            // indeterminate (429/5xx/network): bounded retry, then leave
            // unrouted for THIS pass only — the service's backoff re-probe
            // will try again (never a permanent verdict).
            if (attempt < attempts) await new Promise((r) => setTimeout(r, backoffMs * attempt));
        }
        results[target.provider] = false;
        console.log(`[OneCLIGateway] coverage probe: ${target.provider} indeterminate after retries — stored key for now, will re-probe`);
    }));
    return results;
}

/**
 * Realtime-WS coverage probe through the gateway with the placeholder key.
 *
 * VERIFIED (2026-07-27): a successful `open` is a FALSE POSITIVE — OpenAI
 * accepts the WS upgrade even with an invalid key and errors only post-open.
 * The probe therefore gates on the FIRST server event: `session.created`
 * within the timeout = injected & routable; an `error` event (e.g.
 * invalid_api_key) = not. Model is `gpt-realtime` (gpt-4o-realtime-preview no
 * longer exists in /v1/models) and the `OpenAI-Beta: realtime=v1` header must
 * NOT be sent (the beta API shape now hard-errors `beta_api_shape_disabled`).
 * This exact probe received `session.created` through the real gateway with
 * the corrected CA plumbing.
 */
export function probeRealtimeWsThroughGateway(agent: unknown, caPem: string): Promise<boolean> {
    return new Promise((resolve) => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const WebSocket = require('ws');
        let settled = false;
        const done = (ok: boolean, ws?: any) => {
            if (settled) return;
            settled = true;
            try { ws?.terminate?.(); } catch { /* ignore */ }
            resolve(ok);
        };
        let ws: any;
        try {
            ws = new WebSocket('wss://api.openai.com/v1/realtime?model=gpt-realtime', {
                agent,
                ca: caPem,
                headers: { Authorization: `Bearer ${ONECLI_PLACEHOLDER_KEY}` }, // no OpenAI-Beta header — see above
                handshakeTimeout: 8_000,
            });
        } catch {
            done(false);
            return;
        }
        // `open` is transport-only; wait for the first server event.
        ws.on('message', (data: unknown) => {
            let event: any = null;
            try { event = JSON.parse(String(data)); } catch { /* non-JSON frame — keep waiting */ }
            if (event?.type === 'session.created') { done(true, ws); return; }
            if (event?.type === 'error') {
                console.log(`[OneCLIGateway] realtime WS probe: first event was error (${event?.error?.code || 'unknown'}) — streaming STT keeps stored keys`);
                done(false, ws);
            }
        });
        ws.on('unexpected-response', (_req: unknown, res: any) => {
            console.log(`[OneCLIGateway] realtime WS probe: upgrade rejected (HTTP ${res?.statusCode}) — streaming STT keeps stored keys`);
            done(false, ws);
        });
        ws.on('error', () => done(false, ws));
        ws.on('close', () => done(false, ws));
        setTimeout(() => done(false, ws), 12_000).unref();
    });
}
