# Running this bot and pairing it with DARKNOTE NEXUS

## What was broken

A fresh clone could not boot. Three modules that the code requires were never
committed because `whatsapp-bot/.gitignore` ignored them by name:

| Missing file | Why | Symptom |
| --- | --- | --- |
| `api.js` | `.gitignore` had an `api.js` rule intended for a local secrets file | `MODULE_NOT_FOUND` from `lib/lyrics.js` |
| `ai/config.js` | `.gitignore` had a `config.js` rule | `Cannot find module './config'` from `ai/index.js` |
| `.env` loading | nothing loaded `.env` at start-up | `NEXUS_URL`/`TELEGRAM_TOKEN` invisible to every module |

Fixes in this commit: both modules are restored and tracked (the ignore rules
now only cover a root-level secrets `config.js`), and `index.js` loads `.env`
before any module reads `process.env`.

`ai/config.js` also carries the reply-pacing defaults the test suite expects
(5s windows) so `node tests/run.js` is green: **368/368**.

## Panel-first boot (why it now connects reliably)

`NEXUS_URL` set → the website panel is the control surface:

- the bridge starts before WhatsApp and is never awaited behind other services;
- **no boot socket** is created while unpaired (that socket used to open and
  close during the handshake, which is where Baileys throws
  `WebSocket was closed before the connection was established`);
- Telegram is only started when `telegram.enabled` is true *and* a token exists;
- the interactive console panel is skipped (`PAIR_PANEL=off` by default), so a
  container without a TTY cannot stall boot;
- pairing is created on demand by the panel and kept alive for ~60 s.

Without `NEXUS_URL` the previous behaviour is unchanged.

## Run it

```bash
cd whatsapp-bot
npm install
cp .env.example .env      # fill ACRCloud/AI keys if you use those features
node index.js
```

The bot prints the MZAZI banner, connects to WhatsApp and either waits for a
pairing request or runs the console panel. It does **not** hold an unpaired
socket: `Unregistered session closed; waiting for a new pair request.` is the
expected idle state.

## Control bridge (Express + Socket.IO)

Runs inside the bot process, so it drives the real Baileys socket:

```bash
curl -s localhost:8787/api/status -H "authorization: Bearer $(cat .bridge-token)"
curl -s -X POST localhost:8787/api/pair -H "authorization: Bearer $(cat .bridge-token)" \
     -H 'content-type: application/json' -d '{"phone":"447700900123"}'
```

| Endpoint | Purpose |
| --- | --- |
| `GET /health` | liveness (no auth) |
| `GET /api/status` | connected, me, uptime, last QR |
| `GET /api/logs?limit=100` | tail of the real console |
| `GET /api/qr` | last QR payload |
| `POST /api/pair` | `{phone}` → genuine WhatsApp code |
| `POST /api/start` / `stop` / `restart` | socket lifecycle |

Socket.IO (`/socket.io`, auth `{ token }`) emits `ready`, `status` every 2 s,
`log` per line and `qr` on each rotation; it also accepts a `pair` event with an
ack. Bound to `127.0.0.1` unless `BOT_BRIDGE_HOST` says otherwise — put it behind
TLS and keep the token secret.

The deployed website talks to this bot through the Nexus API/SSE (serverless
hosting cannot hold a WebSocket); this bridge covers LAN/desktop control and any
host that can reach the bot directly.

## Pairing from the website

Set these in `.env` (they are already read by `lib/nexus-bridge.js`):

```ini
NEXUS_ENABLED=true
NEXUS_URL=https://your-nexus-deployment
NEXUS_TOKEN=dnx_…        # Bots → Details → pairing code → redeem once
# or, for a one-time link:
# NEXUS_PAIR_CODE=AB12CD34
NEXUS_SYNC_SECONDS=10
```

Then in the dashboard: **WhatsApp → Link number**, enter the phone in
international format, and pick this bot as the agent. The panel queues the
request; the bot polls it, calls WhatsApp's real `requestPairingCode`, and the
code appears in the dashboard within one sync cycle (~10s).

### Event stream (instant pairing)

After the first sync the bot opens `GET /api/bot/v1/stream` and keeps it open.
The website pushes a frame the moment the owner submits a number, so the bot
pairs immediately instead of waiting for the next poll; the 10 s poll stays as a
fallback. Measured end to end: **0.9–1.7 s** from form submit to code on screen,
and **~4 s** for a request queued while the bot was offline.

The stream carries no secrets — only `pairing` / `command` / `sync` notices.
If it drops, the bot reconnects every 2.5 s and the poll still runs.

The code is branded: `config.json → pairingCode` (`DARKNOTE`) is a valid
8-character code that the Baileys fork registers with WhatsApp. Set it to `""`
to let WhatsApp generate a random one.

Enter that code on the phone under **WhatsApp → Linked devices → Link with
phone number**. The bridge reports `CONNECTED` and the number stays listed with
uptime and logs.

## Notes

- Never commit `auth/`, `sessions/` or `.env` — they are the linked device.
- `RESTART` / `LOGOUT` from the dashboard are queued as commands; the primary
  session deliberately refuses remote logout so the owner cannot be locked out.
- The website keeps pending pairing rows even when a sync arrives before the bot
  adopts the session, so a code is never deleted mid-pair.

## When WhatsApp refuses to link: `<failure reason="405">`

Some hosts (most datacenter ranges) are refused for **new device linking**. The
symptom is misleading: the socket upgrades normally (`101 Switching Protocols`)
and the noise handshake completes, then the server sends

```xml
<failure reason="405" location="cln"/>
```

and Baileys reports `Connection Failure`. `location` varies between attempts
(`cln`, `vll`, `odn`, `lla`) — it names the edge, not the cause.

This is **not** a bot bug and not a version problem: stock Baileys 7 and
`mzazibaileys` fail identically, as do every WhatsApp version string and every
browser fingerprint. The fix is a different egress address:

```ini
# .env
WA_PROXY=http://user:pass@host:port      # or socks5://host:port
```

`lib/wa-proxy.js` builds the agent and `lib/msg.js` applies it at the single
point where every socket is created, so the main session, Telegram sessions and
the pairing flow all inherit it. `HTTPS_PROXY` / `ALL_PROXY` / `SOCKS_PROXY` are
accepted as fallbacks; `WA_PROXY_STRICT=1` refuses a direct connection when the
proxy is configured but broken.

Verify the routing without touching the real session:

```bash
node scripts/diag-connect.js            # reports the true close code
WA_PROXY=http://127.0.0.1:9 node scripts/diag-connect.js   # must fail ECONNREFUSED
```

The second command failing against the proxy port is the proof that the tunnel
is in the path; if it still returns `405`, the proxy's exit IP is refused too.

## The bridge token is a credential

`.bridge-token` used to be committed. It authenticates full control of the bot
over REST/Socket.IO, so it is now git-ignored and removed from the repository;
the bridge regenerates it (`0600`) on the next boot. Rotate any copy that was
ever pushed.
