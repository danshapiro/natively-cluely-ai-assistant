// Explicit per-client gateway transports for the OneCLI credential gateway.
//
// HARD RULES (see plan Global Constraints):
// - NEVER env-var-based proxying (NODE_USE_ENV_PROXY / HTTPS_PROXY): it would
//   leak proxying onto unrelated traffic (telemetry, updater) and undici's
//   EnvHttpProxyAgent is experimental.
// - The gateway CA is trusted ONLY on these transports (requestTls.ca / ca),
//   never via NODE_EXTRA_CA_CERTS or a global dispatcher.
import { ProxyAgent, fetch as undiciFetch } from 'undici';
import { HttpsProxyAgent } from 'https-proxy-agent';

/**
 * Non-secret placeholder that satisfies SDK "key required" validation when a
 * request is carried by the gateway (which injects the real key in transit).
 * NEVER persist this into CredentialsManager/SettingsManager/.env.
 */
export const ONECLI_PLACEHOLDER_KEY = 'onecli-managed';

/** Gateway proxy-auth convention: username literal "x", password = agent token. */
export function buildProxyAuthorization(agentToken: string): string {
    return 'Basic ' + Buffer.from(`x:${agentToken}`).toString('base64');
}

/**
 * undici ProxyAgent for the OpenAI/Anthropic/DeepSeek SDK clients
 * (fetchOptions.dispatcher) and for the coverage probe fallback.
 * requestTls.ca trusts the gateway's MITM CA for the tunneled origin TLS on
 * THIS dispatcher only.
 */
export function createGatewayDispatcher(proxyUrl: string, agentToken: string, caPem: string): ProxyAgent {
    return new ProxyAgent({
        uri: proxyUrl,
        token: buildProxyAuthorization(agentToken),
        requestTls: { ca: caPem },
    });
}

/**
 * A fetch bound to the gateway dispatcher. We use undici's OWN fetch (not the
 * global Node/Electron fetch) so the dispatcher and fetch implementation come
 * from the same undici copy — the runtime's built-in fetch is a different
 * undici build and may not accept a foreign Dispatcher instance.
 */
export function createGatewayFetch(dispatcher: ProxyAgent): typeof globalThis.fetch {
    const gatewayFetch = (input: any, init?: any) =>
        undiciFetch(input, { ...(init || {}), dispatcher });
    return gatewayFetch as unknown as typeof globalThis.fetch;
}

/**
 * Node-style Agent for the transports that predate undici dispatchers:
 * groq-sdk (node-fetch@2 httpAgent), axios (httpsAgent + proxy:false), and
 * the ws upgrade request. Credentials ride in the proxy URL userinfo.
 *
 * CA plumbing (live-verified 2026-07-27, node 20/22 AND Electron-as-node):
 * https-proxy-agent@7.0.6's constructor `{ ca }` NEVER reaches the tunneled
 * ORIGIN TLS — dist/index.js:64 overwrites `this.options` right after
 * super(opts), so ctor opts land only in `connectOpts`, which is used solely
 * for the PLAINTEXT proxy socket (net.connect) where `ca` is inert. The origin
 * upgrade (tls.connect over the tunnel) merges from `agent.options`, so we set
 * the CA there post-construction. Without this, every request fails
 * SELF_SIGNED_CERT_IN_CHAIN. (200 through the real gateway with this fix.)
 */
export function createGatewayHttpAgent(proxyUrl: string, agentToken: string, caPem: string): HttpsProxyAgent<string> {
    const url = new URL(proxyUrl);
    url.username = 'x';
    url.password = agentToken;
    const agent = new HttpsProxyAgent(url.toString());
    // Post-construction assignment is the load-bearing step — see comment above.
    (agent as any).options.ca = caPem;
    return agent;
}

/**
 * Per-request transport resolver for the direct-fetch OpenAI call sites
 * (embeddings). Resolved on EVERY request so routing follows gateway
 * activation/death live. Lazy require avoids the transport←service import
 * cycle (OneCLIGatewayService imports the factories above).
 */
export function resolveOpenAIDirectFetch(): { fetchFn: typeof globalThis.fetch; placeholderKey: string | null } {
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { OneCLIGatewayService } = require('./OneCLIGatewayService');
        const service = OneCLIGatewayService.getInstance();
        if (service.isProviderRouted('openai')) {
            const config = service.openAiStyleFetchConfig();
            if (config) return { fetchFn: config.fetch, placeholderKey: ONECLI_PLACEHOLDER_KEY };
        }
    } catch { /* service unavailable (unit tests) — fall through */ }
    return { fetchFn: globalThis.fetch.bind(globalThis) as typeof globalThis.fetch, placeholderKey: null };
}
