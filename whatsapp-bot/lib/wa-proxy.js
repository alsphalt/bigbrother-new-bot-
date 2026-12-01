'use strict'

/*
 * Outbound proxy for the WhatsApp socket.
 *
 * Why this exists: WhatsApp refuses new device linking from many datacenter IP
 * ranges. The WebSocket upgrade still succeeds (101), then the server answers
 *
 *     <failure reason="405" location="cln"/>
 *
 * and Baileys reports "Connection Failure". It is not a protocol or version
 * problem — every library version and client fingerprint fails the same way
 * from such an address — so the only fix is a different egress address.
 *
 * Configuration (first match wins):
 *
 *   WA_PROXY       proxy used for the WhatsApp socket only  (preferred)
 *   HTTPS_PROXY    conventional fallback
 *   ALL_PROXY
 *   SOCKS_PROXY
 *
 *   WA_PROXY_STRICT=1   do not fall back to a direct connection when the proxy
 *                       is configured but unusable (default: fall back, logged)
 *
 * Supported forms:
 *
 *   http://user:pass@host:port
 *   https://user:pass@host:port
 *   socks://host:port            (socks4 / socks5 / socks5h also accepted)
 *
 * Baileys uses two separate options, and both must be proxied or media uploads
 * and downloads leak around the tunnel:
 *
 *   agent       → the WebSocket (`ws` uses it for the HTTP upgrade)
 *   fetchAgent  → media / pre-key HTTP requests
 */

const PROXY_ENV_KEYS = ['WA_PROXY', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'SOCKS_PROXY']

/** Cached so one process creates at most one agent per URL. */
let cached = { url: '', agent: null, fetchAgent: null, error: '' }

function proxyUrl() {
    for (const key of PROXY_ENV_KEYS) {
        const value = String(process.env[key] || '').trim()
        if (value) return { url: value, source: key }
    }
    return { url: '', source: '' }
}

/** Redacts credentials so a proxy URL can be logged safely. */
function redact(url) {
    try {
        const parsed = new URL(url)
        if (parsed.username || parsed.password) {
            parsed.username = '***'
            parsed.password = '***'
        }
        return parsed.toString()
    } catch {
        return '(unparsable proxy url)'
    }
}

function isSocks(url) {
    return /^socks/i.test(String(url).trim())
}

function buildAgent(url) {
    if (isSocks(url)) {
        // socks-proxy-agent accepts socks4://, socks5:// and socks5h://
        const { SocksProxyAgent } = require('socks-proxy-agent')
        const agent = new SocksProxyAgent(url)
        return { agent, fetchAgent: agent }
    }
    const { HttpsProxyAgent } = require('https-proxy-agent')
    const agent = new HttpsProxyAgent(url)
    /*
     * `fetchAgent` is handed to Baileys' media fetcher, which passes it through
     * as a fetch option. Node's fetch only honours `dispatcher`, so this is a
     * best-effort second hop: the login socket (the part WhatsApp actually
     * blocks) is always tunnelled, while media may still go direct.
     */
    return { agent, fetchAgent: agent }
}

/**
 * Resolves the proxy once. Returns `{ url, agent, fetchAgent, error }` where
 * `url` is '' when no proxy is configured at all.
 */
function resolve(options = {}) {
    const { url, source } = proxyUrl()
    if (!url) {
        cached = { url: '', agent: null, fetchAgent: null, error: '' }
        return { ...cached, source: '' }
    }
    if (cached.url === url && (cached.agent || cached.error)) return { ...cached, source }

    try {
        const built = buildAgent(url)
        cached = { url, agent: built.agent, fetchAgent: built.fetchAgent, error: '' }
        console.log(`[PROXY] WhatsApp socket will use ${redact(url)} (from ${source})`)
    } catch (error) {
        cached = { url, agent: null, fetchAgent: null, error: error?.message || String(error) }
        const strict = String(process.env.WA_PROXY_STRICT || '') === '1'
        console.error(`[PROXY] could not build an agent for ${redact(url)}: ${cached.error}`)
        if (strict && options.throwOnError) throw error
    }
    return { ...cached, source }
}

/**
 * Merges proxy agents into a Baileys socket config without overwriting an
 * explicit `agent` the caller already provided.
 */
function applyTo(socketOptions = {}) {
    const resolved = resolve()
    if (!resolved.agent) return socketOptions
    const out = { ...socketOptions }
    if (!out.agent) out.agent = resolved.agent
    if (!out.fetchAgent) out.fetchAgent = resolved.fetchAgent || resolved.agent
    return out
}

function describe() {
    const { url, source } = proxyUrl()
    if (!url) return { configured: false, url: '', source: '', kind: '' }
    return {
        configured: true,
        url: redact(url),
        source,
        kind: isSocks(url) ? 'socks' : 'http',
    }
}

module.exports = { resolve, applyTo, describe, redact, isSocks, proxyUrl }
