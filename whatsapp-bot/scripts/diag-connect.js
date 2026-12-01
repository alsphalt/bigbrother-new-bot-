'use strict'
/*
 * Minimal connection diagnostic.
 *
 * Opens one raw Baileys socket with debug logging and prints exactly why the
 * transport closes, instead of the bot's shortened "Connection Failure".
 *
 *   node scripts/diag-connect.js            # connect only
 *   node scripts/diag-connect.js 2547xxxx   # also request a pairing code
 */

const path = require('path')
const fs = require('fs')

const {
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    DisconnectReason,
    Browsers,
} = require('mzazibaileys')

// Use the project's own wrapper, not the library directly, so this diagnostic
// exercises the real socket path (including lib/wa-proxy.js).
const { makeWASocket } = require('../lib/msg')

const phone = String(process.argv[2] || '').replace(/\D/g, '')
const dir = path.join(__dirname, '..', '.diag-auth')

;(async () => {
    fs.mkdirSync(dir, { recursive: true })
    const { state, saveCreds } = await useMultiFileAuthState(dir)

    let version
    try {
        const latest = await fetchLatestBaileysVersion()
        version = latest.version
        console.log('[diag] WA version:', version.join('.'), 'isLatest:', latest.isLatest)
    } catch (error) {
        console.log('[diag] fetchLatestBaileysVersion failed:', error?.message || error)
    }

    const sock = makeWASocket({
        version,
        auth: state,
        browser: Browsers.ubuntu('Chrome'),
        printQRInTerminal: false,
        syncFullHistory: false,
        markOnlineOnConnect: false,
        logger: require('pino')({ level: 'debug' }),
    })

    sock.ev.on('creds.update', saveCreds)

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr, isNewLogin, registration } = update
        if (qr) console.log('[diag] QR received, length', qr.length)
        if (registration) console.log('[diag] registration:', JSON.stringify(registration))
        console.log('[diag] update:', connection || '(no connection field)')

        if (connection === 'close') {
            const error = lastDisconnect?.error
            const statusCode = error?.output?.statusCode
            const payload = error?.output?.payload
            console.log('[diag] CLOSED statusCode =', statusCode, '→', DisconnectReason[statusCode] || 'unknown')
            console.log('[diag] message:', error?.message)
            if (payload) console.log('[diag] payload:', JSON.stringify(payload).slice(0, 800))
            process.exit(0)
        }

        if (connection === 'open') {
            console.log('[diag] OPEN as', sock.user?.id)
            process.exit(0)
        }
    })

    // Give the transport a moment to settle before asking for a code.
    if (phone) {
        setTimeout(async () => {
            try {
                const code = await sock.requestPairingCode(phone)
                console.log('[diag] PAIRING CODE:', code)
            } catch (error) {
                console.log('[diag] requestPairingCode failed:', error?.message || error)
            }
        }, 3000)
    }

    setTimeout(() => { console.log('[diag] timeout'); process.exit(1) }, 45000)
})()
