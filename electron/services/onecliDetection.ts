// Pure detection logic for the OneCLI credential gateway.
// Deliberately free of Electron imports so it can be unit-tested from
// dist-electron with plain `node --test`.
//
// Signal semantics follow /home/dan/code/this-machine-projects/docs/onecli.md:
// ONECLI_GATEWAY_URL / CREDENTIAL_GATEWAY_PROXY are explicit gateway proxy URLs;
// HTTPS_PROXY / HTTP_PROXY / ALL_PROXY count ONLY when their embedded proxy
// password is an agent token (aoc_ prefix) — a plain corporate proxy is NOT a
// credential gateway.

export type OneCLIMode = 'auto' | 'on' | 'off';

export function normalizeOneCLIMode(value: unknown): OneCLIMode {
    return value === 'on' || value === 'off' ? value : 'auto';
}

export interface ParsedGatewayProxy {
    /** Credential-free proxy origin, e.g. http://127.0.0.1:10255 */
    proxyUrl: string;
    /** aoc_-prefixed agent token from the URL's password position. */
    agentToken: string;
}

export function parseGatewayProxyUrl(value: string | null | undefined): ParsedGatewayProxy | null {
    const raw = (value || '').trim();
    if (!raw) return null;
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        return null;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    let token = '';
    try {
        token = decodeURIComponent(url.password || '');
    } catch {
        token = url.password || '';
    }
    // The aoc_ prefix is the load-bearing discriminator between a credential
    // gateway and an ordinary proxy. No token => not a gateway.
    if (!token.startsWith('aoc_')) return null;
    return { proxyUrl: `${url.protocol}//${url.host}`, agentToken: token };
}

export interface GatewayEnvSignals {
    proxyUrl: string | null;
    agentToken: string | null;
    dashboardUrl: string | null;
    dashboardApiKey: string | null;
    /** Name of the env var the proxy signal came from (diagnostics only). */
    source: string | null;
}

const PROXY_SIGNAL_VARS = [
    'ONECLI_GATEWAY_URL',
    'CREDENTIAL_GATEWAY_PROXY',
    'HTTPS_PROXY',
    'https_proxy',
    'HTTP_PROXY',
    'http_proxy',
    'ALL_PROXY',
    'all_proxy',
] as const;

export function detectGatewayEnvSignals(env: Record<string, string | undefined>): GatewayEnvSignals {
    const signals: GatewayEnvSignals = {
        proxyUrl: null,
        agentToken: null,
        dashboardUrl: null,
        dashboardApiKey: null,
        source: null,
    };
    for (const name of PROXY_SIGNAL_VARS) {
        const parsed = parseGatewayProxyUrl(env[name]);
        if (parsed) {
            signals.proxyUrl = parsed.proxyUrl;
            signals.agentToken = parsed.agentToken;
            signals.source = name;
            break;
        }
    }
    const dashboard = (env.ONECLI_URL || '').trim().replace(/\/+$/, '');
    if (dashboard) signals.dashboardUrl = dashboard;
    const apiKey = (env.ONECLI_API_KEY || env.CREDENTIAL_GATEWAY_API_KEY || '').trim();
    if (apiKey) signals.dashboardApiKey = apiKey;
    return signals;
}
