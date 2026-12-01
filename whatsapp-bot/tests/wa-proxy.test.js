'use strict'

/*
 * Outbound proxy resolution (lib/wa-proxy.js).
 *
 * WhatsApp answers new-device logins from flagged datacenter ranges with
 * `<failure reason="405">` right after a successful upgrade, so the socket has
 * to be able to leave through a proxy. These tests are offline: they assert how
 * the agent is chosen and merged, never that a proxy is reachable.
 */

const waProxy = require('../lib/wa-proxy')

const KEYS = ['WA_PROXY', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'SOCKS_PROXY', 'WA_PROXY_STRICT']

function withEnv(values, fn) {
    const saved = {}
    for (const key of KEYS) {
        saved[key] = process.env[key]
        delete process.env[key]
    }
    Object.assign(process.env, values)
    try {
        return fn()
    } finally {
        for (const key of KEYS) {
            if (saved[key] === undefined) delete process.env[key]
            else process.env[key] = saved[key]
        }
    }
}

module.exports = function (harness) {
    const { section, ok, eq } = harness

    section('wa-proxy -- configuration is opt-in')

    withEnv({}, () => {
        eq('no proxy configured reports nothing', waProxy.describe(), {
            configured: false, url: '', source: '', kind: '',
        })
        eq('and the socket options are left untouched', waProxy.applyTo({ browser: 'x' }), { browser: 'x' })
    })

    withEnv({ WA_PROXY: 'http://127.0.0.1:8899' }, () => {
        ok('WA_PROXY is picked up', waProxy.resolve().agent !== null)
        ok('and classified as http', waProxy.describe().kind === 'http')
    })

    withEnv({ HTTPS_PROXY: 'http://127.0.0.1:8899' }, () => {
        ok('HTTPS_PROXY works as a fallback', waProxy.resolve().agent !== null)
        ok('and is reported as the source', waProxy.describe().source === 'HTTPS_PROXY')
    })

    withEnv({ WA_PROXY: 'http://a:1', HTTPS_PROXY: 'http://b:2' }, () => {
        ok('WA_PROXY wins over HTTPS_PROXY', waProxy.describe().url.includes('a:1'))
    })

    section('wa-proxy -- credentials never reach the logs')

    withEnv({ WA_PROXY: 'http://user:s3cret@proxy.example:8080' }, () => {
        const described = waProxy.describe()
        ok('the password is redacted', !described.url.includes('s3cret'), described.url)
        ok('the username is redacted', !described.url.includes('user'), described.url)
        ok('the host is preserved for identification', described.url.includes('proxy.example:8080'))
    })

    section('wa-proxy -- protocol selection')

    withEnv({ WA_PROXY: 'socks5://127.0.0.1:1080' }, () => {
        const resolved = waProxy.resolve()
        ok('socks5 builds a socks agent', resolved.agent?.constructor?.name === 'SocksProxyAgent')
        ok('and is labelled socks', waProxy.describe().kind === 'socks')
    })

    withEnv({ WA_PROXY: 'http://127.0.0.1:8899' }, () => {
        const resolved = waProxy.resolve()
        ok('http builds an https-proxy agent', resolved.agent?.constructor?.name === 'HttpsProxyAgent')
    })

    section('wa-proxy -- merging into socket options')

    withEnv({ WA_PROXY: 'http://127.0.0.1:8899' }, () => {
        const merged = waProxy.applyTo({ browser: 'B' })
        ok('agent is filled in', Boolean(merged.agent))
        ok('fetchAgent is filled in', Boolean(merged.fetchAgent))
        ok('unrelated options survive', merged.browser === 'B')

        const own = { agent: 'caller-agent', fetchAgent: 'caller-fetch' }
        const kept = waProxy.applyTo(own)
        ok('a caller-provided agent is never overwritten', kept.agent === 'caller-agent')
        ok('nor is a caller-provided fetchAgent', kept.fetchAgent === 'caller-fetch')

        const first = waProxy.resolve()
        const second = waProxy.resolve()
        ok('the agent is cached across calls', first.agent === second.agent)
    })

    withEnv({ WA_PROXY: 'not a proxy url' }, () => {
        const resolved = waProxy.resolve()
        ok('an unusable URL does not throw', typeof resolved === 'object')
        ok('and reports why', Boolean(resolved.error), resolved.error)
        ok('and applyTo keeps the socket direct', waProxy.applyTo({ browser: 'B' }).agent === undefined)
    })
}
