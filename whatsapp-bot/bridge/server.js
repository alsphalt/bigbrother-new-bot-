'use strict'

/*
 * Embedded control bridge for the WhatsApp bot.
 *
 *   Express  → REST control surface  (status, qr, logs, pair, start/stop/restart)
 *   Socket.IO→ live events           (status every 2s, logs, qr)
 *
 * It runs inside the bot process, so it has the real Baileys socket; nothing is
 * duplicated. Bound to 127.0.0.1 by default: expose it only behind a tunnel or
 * a reverse proxy with TLS, and always with a token.
 *
 * Config (env):
 *   BOT_BRIDGE_ENABLED=1          default: enabled when a token can be resolved
 *   BOT_BRIDGE_HOST=127.0.0.1
 *   BOT_BRIDGE_PORT=8787
 *   BOT_BRIDGE_TOKEN=…            if absent, one is generated into .bridge-token
 *   BOT_BRIDGE_ORIGINS=…          comma separated origins allowed for Socket.IO
 */

const express = require('express')
const http = require('http')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { Server } = require('socket.io')

const ROOT = path.resolve(__dirname, '..')
const TOKEN_FILE = path.join(ROOT, '.bridge-token')
const MAX_LOGS = 300

const state = {
    server: null,
    io: null,
    token: '',
    startedAt: Date.now(),
    logs: [],
    qr: { value: '', at: 0 },
    hooks: null,
    timer: null,
    capturing: false,
}

function clean(text) {
    return String(text).replace(/\u001b\[[0-9;]*m/g, '')
}

function resolveToken() {
    const fromEnv = String(process.env.BOT_BRIDGE_TOKEN || '').trim()
    if (fromEnv) return fromEnv
    try {
        const saved = fs.readFileSync(TOKEN_FILE, 'utf8').trim()
        if (saved) return saved
    } catch { /* not created yet */ }
    const generated = crypto.randomBytes(24).toString('base64url')
    try {
        fs.writeFileSync(TOKEN_FILE, generated, { mode: 0o600 })
    } catch (error) {
        console.error('[BRIDGE] could not persist the token:', error?.message || error)
    }
    return generated
}

/** Keeps the recent output available to REST and Socket.IO clients. */
function captureConsole() {
    if (state.capturing) return
    state.capturing = true
    for (const level of ['log', 'warn', 'error']) {
        const original = console[level].bind(console)
        console[level] = (...args) => {
            original(...args)
            const line = {
                at: new Date().toISOString(),
                level: level === 'log' ? 'INFO' : level.toUpperCase(),
                message: clean(args.map((a) => (typeof a === 'string' ? a : safeJson(a))).join(' ')).slice(0, 900),
            }
            state.logs.push(line)
            if (state.logs.length > MAX_LOGS) state.logs.splice(0, state.logs.length - MAX_LOGS)
            state.io?.emit('log', line)
        }
    }
}

function safeJson(value) {
    try { return JSON.stringify(value) } catch { return String(value) }
}

function snapshot() {
    const base = { uptimeMs: Date.now() - state.startedAt, qr: state.qr, at: Date.now() }
    try {
        return { ...base, ...(state.hooks?.getState?.() || {}) }
    } catch (error) {
        return { ...base, error: error?.message || String(error) }
    }
}

function requireToken(req, res, next) {
    const header = req.headers.authorization || ''
    const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    const provided = bearer || String(req.query.token || '').trim()
    const expected = state.token
    const a = Buffer.from(provided)
    const b = Buffer.from(expected)
    if (!provided || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Bridge token required.' } })
    }
    return next()
}

function start(hooks) {
    if (String(process.env.BOT_BRIDGE_ENABLED || '1') === '0') return null
    if (state.server) return state.server

    state.hooks = hooks || {}
    state.token = resolveToken()
    captureConsole()

    const app = express()
    app.disable('x-powered-by')
    app.use(express.json({ limit: '32kb' }))

    app.get('/health', (_req, res) => res.json({ ok: true, at: Date.now() }))

    app.use('/api', requireToken)

    app.get('/api/status', (_req, res) => res.json({ ok: true, ...snapshot() }))
    app.get('/api/logs', (req, res) => {
        const limit = Math.min(MAX_LOGS, Math.max(1, Number(req.query.limit) || 100))
        res.json({ logs: state.logs.slice(-limit) })
    })
    app.get('/api/qr', (_req, res) => res.json({ qr: state.qr.value, at: state.qr.at }))

    app.post('/api/pair', async (req, res) => {
        const phone = String(req.body?.phone || '').replace(/\D/g, '')
        if (!/^\d{8,15}$/.test(phone)) {
            return res.status(422).json({ error: { code: 'BAD_PHONE', message: 'Use the full international number.' } })
        }
        try {
            const result = await state.hooks.pair(phone)
            const code = result?.code || result?.pairingCode || ''
            if (!result?.ok || !code) {
                return res.status(502).json({
                    error: { code: 'PAIR_FAILED', message: result?.detail || result?.reason || 'No code returned.' },
                })
            }
            return res.json({ ok: true, code, sessionId: result.sessionId || 'main' })
        } catch (error) {
            return res.status(500).json({ error: { code: 'PAIR_ERROR', message: error?.message || String(error) } })
        }
    })

    const control = (name, fn) => {
        app.post(`/api/${name}`, async (_req, res) => {
            try {
                const out = await fn()
                res.json({ ok: true, ...(out || {}) })
            } catch (error) {
                res.status(500).json({ error: { code: `${name.toUpperCase()}_FAILED`, message: error?.message || String(error) } })
            }
        })
    }

    control('restart', () => state.hooks.restart?.())
    control('stop', () => state.hooks.stop?.())
    control('start', () => state.hooks.start?.())

    const server = http.createServer(app)

    const origins = String(process.env.BOT_BRIDGE_ORIGINS || '')
        .split(/[,\s]+/)
        .map((value) => value.trim())
        .filter(Boolean)

    const io = new Server(server, {
        path: '/socket.io',
        serveClient: false,
        cors: origins.length ? { origin: origins, credentials: false } : undefined,
    })

    io.use((socket, next) => {
        const supplied = String(socket.handshake.auth?.token || socket.handshake.query?.token || '').trim()
        const a = Buffer.from(supplied)
        const b = Buffer.from(state.token)
        if (!supplied || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
            return next(new Error('unauthorized'))
        }
        return next()
    })

    io.on('connection', (socket) => {
        socket.emit('status', snapshot())
        socket.emit('ready', { at: Date.now() })
        socket.on('pair', async (payload, ack) => {
            try {
                const phone = String(payload?.phone || '').replace(/\D/g, '')
                const result = await state.hooks.pair(phone)
                const code = result?.code || result?.pairingCode || ''
                ack?.({ ok: Boolean(result?.ok && code), code, detail: result?.detail || '' })
            } catch (error) {
                ack?.({ ok: false, detail: error?.message || String(error) })
            }
        })
    })

    state.timer = setInterval(() => {
        if (!state.io?.engine?.clientsCount) return
        state.io.emit('status', snapshot())
    }, 2000)

    server.listen(Number(process.env.BOT_BRIDGE_PORT || 8787), String(process.env.BOT_BRIDGE_HOST || '127.0.0.1'), () => {
        const address = server.address()
        console.log(`[BRIDGE] REST + Socket.IO on http://${address.address}:${address.port}`)
        console.log(`[BRIDGE] token ${state.token.slice(0, 6)}… stored in ${path.relative(ROOT, TOKEN_FILE)}`)
        console.log('[BRIDGE] endpoints: /api/status /api/logs /api/qr /api/pair /api/start /api/stop /api/restart')
    })

    state.server = server
    state.io = io
    return server
}

function stop() {
    if (state.timer) clearInterval(state.timer)
    state.timer = null
    try { state.io?.close() } catch { /* already closed */ }
    try { state.server?.close() } catch { /* already closed */ }
    state.io = null
    state.server = null
}

function setQr(value) {
    if (!value) return
    state.qr = { value: String(value), at: Date.now() }
    state.io?.emit('qr', state.qr)
}

module.exports = { start, stop, setQr, snapshot, state }
