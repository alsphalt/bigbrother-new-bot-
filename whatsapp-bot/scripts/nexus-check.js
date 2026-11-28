#!/usr/bin/env node
'use strict'

/*
 * Bridge self-check.
 *
 *   npm run nexus:check
 *
 * Reads .env, authenticates with the panel using NEXUS_TOKEN and prints what the
 * panel sees. Useful on a fresh host before starting the bot, and in CI.
 */

const path = require('path')
const config = require(path.join(__dirname, '..', 'ai', 'config.js'))

config.loadEnvOnce()

const base = String(process.env.NEXUS_URL || '').trim().replace(/\/+$/, '')
const token = String(process.env.NEXUS_TOKEN || '').trim()

async function get(pathname) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 12000)
    try {
        const res = await fetch(base + pathname, {
            headers: { authorization: `Bearer ${token}` },
            signal: controller.signal
        })
        const text = await res.text()
        let data = {}
        try { data = text ? JSON.parse(text) : {} } catch { data = { raw: text.slice(0, 200) } }
        return { status: res.status, data }
    } finally {
        clearTimeout(timer)
    }
}

;(async () => {
    if (!base || !token) {
        console.error('✖ NEXUS_URL and NEXUS_TOKEN must be set in .env')
        process.exitCode = 2
        return
    }

    console.log(`panel   ${base}`)
    console.log(`token   ${token.slice(0, 10)}… (${token.length} chars)`)

    const ping = await get('/api/bot/v1/ping')
    if (ping.status !== 200) {
        console.error(`✖ ping failed (HTTP ${ping.status})`, ping.data?.error?.message || ping.data)
        process.exitCode = 1
        return
    }

    const pairing = await get('/api/bot/v1/pairing')
    const commands = await get('/api/bot/v1/commands')

    console.log(`✔ authenticated as "${ping.data.bot?.name}" (${ping.data.bot?.id})`)
    console.log(`  numbers linked   ${ping.data.sessions}`)
    console.log(`  waiting pairing  ${ping.data.pendingPairing}`)
    console.log(`  waiting commands ${ping.data.pendingCommands}`)
    console.log(`  last report      ${ping.data.lastReport || 'never'}`)
    console.log(`  version          ${ping.data.version || '—'}`)
    if (pairing.status === 200) console.log(`  pairing queue    ${(pairing.data.requests || []).length}`)
    if (commands.status === 200) console.log(`  command queue    ${(commands.data.commands || []).length}`)
    console.log('\nThe bot talks to this panel on start; pairing codes are issued by the bot, not the browser.')
})().catch((error) => {
    console.error('✖ bridge check crashed:', error?.message || error)
    process.exitCode = 1
})
