#!/usr/bin/env node
// Starts the project's dev server, proxies it, and serves the font picker shell
// on top of it. The app runs in an iframe on the same origin, so the shell can
// reach into it directly to apply fonts — nothing is injected into the response.
//
// Apply writes nothing itself: the selection rides the `apply` event to whoever
// is long-polling /wait, and that agent writes the code. Exits on /done or when
// the tab has been gone a while.

import { createServer, request as httpRequest } from 'node:http'
import { connect, createConnection } from 'node:net'
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { join, dirname, extname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SHELL_DIR = join(HERE, 'shell')
const ROOT = join(HERE, '..')
const PREFIX = '/__fonts'

const cwd = process.argv[2] ? resolve(process.argv[2]) : process.cwd()

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
}

// --- dev server -------------------------------------------------------------

function findDevCommand(dir) {
  const pkgPath = join(dir, 'package.json')
  if (!existsSync(pkgPath)) return null
  let pkg
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  } catch {
    return null
  }
  const script = ['dev', 'start', 'serve'].find((s) => pkg.scripts?.[s])
  if (!script) return null
  const agent = existsSync(join(dir, 'pnpm-lock.yaml'))
    ? 'pnpm'
    : existsSync(join(dir, 'yarn.lock'))
      ? 'yarn'
      : existsSync(join(dir, 'bun.lockb'))
        ? 'bun'
        : 'npm'
  return { agent, script, args: agent === 'npm' ? ['run', script] : [script] }
}

function killTree(child) {
  if (!child || child.exitCode !== null) return
  try {
    process.kill(-child.pid, 'SIGTERM')
  } catch {
    try {
      child.kill('SIGTERM')
    } catch {}
  }
}

function waitForPort(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  return new Promise((res, rej) => {
    const attempt = () => {
      const sock = createConnection({ port, host: '127.0.0.1' })
      sock.once('connect', () => {
        sock.destroy()
        res()
      })
      sock.once('error', () => {
        sock.destroy()
        if (Date.now() > deadline) rej(new Error(`port ${port} never opened`))
        else setTimeout(attempt, 250)
      })
    }
    attempt()
  })
}

// Dev servers announce themselves on stdout; that line is the only reliable
// way to learn the port, since most of them fall back when the default is taken.
function startDev(dir) {
  const found = findDevCommand(dir)
  if (!found) return Promise.resolve(null)

  // detached puts the package manager in its own process group, so killTree can
  // take the dev server down with it. Signalling the manager alone can leave the
  // real server orphaned and holding the port.
  const child = spawn(found.agent, found.args, {
    cwd: dir,
    env: { ...process.env, FORCE_COLOR: '0', BROWSER: 'none' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  })

  return new Promise((res) => {
    let settled = false
    const done = (port) => {
      if (settled) return
      settled = true
      res(port ? { child, port } : null)
    }

    const scan = (buf) => {
      const text = buf.toString()
      process.stderr.write(text)
      const m = text.match(/(?:localhost|127\.0\.0\.1|\[::1\]):(\d{2,5})/)
      if (m) done(Number(m[1]))
    }

    child.stdout.on('data', scan)
    child.stderr.on('data', scan)
    child.on('error', () => done(null))
    child.on('exit', () => done(null))
    setTimeout(() => done(null), 30000)
  })
}

// --- shell + proxy ----------------------------------------------------------

async function serveShell(req, res, url) {
  const rel = url.pathname.slice(PREFIX.length) || '/'

  if (rel === '/fonts.json') {
    const body = await readFile(join(ROOT, 'fonts.json'))
    res.writeHead(200, { 'content-type': MIME['.json'] })
    return res.end(body)
  }

  const name = rel === '/' ? 'index.html' : rel.replace(/^\/+/, '')
  const file = join(SHELL_DIR, name)
  if (!file.startsWith(SHELL_DIR) || !existsSync(file)) {
    res.writeHead(404)
    return res.end('not found')
  }
  res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' })
  res.end(await readFile(file))
}

// X-Frame-Options and frame-ancestors would stop the app being framed at all.
// The rest of CSP goes too: a style-src or font-src policy blocks the Google
// Fonts request the preview depends on. This is a dev-only proxy, so nothing
// downstream relies on the policy holding.
function stripFraming(headers) {
  const out = { ...headers }
  delete out['x-frame-options']
  delete out['content-security-policy']
  delete out['content-security-policy-report-only']
  return out
}

// How long an apply waits for an agent's next /wait before the picker is told
// nobody is there. Covers the gap between one poll ending and the next.
const GRACE_MS = 5_000
// An agent heard from this recently is between polls, not gone — an idle
// heartbeat or a status post costs it a model turn before it waits again.
const RECENT_MS = 30_000

function start({ devPort, onDone }) {
  // Long-poll: a caller hangs here until the next apply. That's how the skill
  // learns about each selection without polling — its request simply completes.
  let waiters = []
  // When a waiter was last open, released or reporting status: the agent's pulse.
  let lastSeen = 0
  // An apply that found no waiter, kept for the next /wait. Latest wins, so a
  // retry replaces it rather than queueing a second round.
  let pending = null
  // Resolves a held /apply response once its apply has gone out.
  let onDelivered = null
  // Delivered and not yet reported on: the agent is busy writing, not gone.
  let outstanding = false

  const flush = (body) => {
    const released = waiters
    waiters = []
    if (released.length) lastSeen = Date.now()
    for (const res of released) {
      res.writeHead(200, { 'content-type': MIME['.json'] })
      res.end(JSON.stringify(body))
    }
    return released.length
  }

  const deliver = (selection) => {
    if (!flush({ event: 'apply', selection })) return false
    pending = null
    outstanding = true
    onDelivered?.()
    onDelivered = null
    return true
  }

  // Someone choosing fonts can idle far longer than a caller can hold a request
  // open, so release the poll periodically with a no-op rather than letting it
  // time out as an error. The caller re-issues it.
  setInterval(() => flush({ event: 'idle' }), 90_000).unref()

  // The other direction: whoever acts on an apply reports back here, and the
  // shell learns of it over SSE. Without it the button can only claim the work
  // was requested, not that it happened.
  let clients = []
  const broadcast = (body) => {
    const frame = `event: status\ndata: ${JSON.stringify(body)}\n\n`
    for (const res of clients) res.write(frame)
  }
  setInterval(() => {
    for (const res of clients) res.write(': ping\n\n')
  }, 30_000).unref()

  // The tab is the session, and this stream is how we know it's still there.
  // The delay is for reloads and navigations, which drop the stream for a
  // moment; nothing is armed until a tab has connected once, since the user may
  // take a while to open the URL.
  const IDLE_MS = 15_000
  let seenClient = false
  let idleTimer = null
  const armIdle = () => {
    if (!seenClient || clients.length || idleTimer) return
    idleTimer = setTimeout(() => {
      flush({ event: 'done' })
      onDone()
    }, IDLE_MS)
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')

    if (url.pathname === `${PREFIX}/apply` && req.method === 'POST') {
      const chunks = []
      for await (const c of req) chunks.push(c)
      let payload
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString() || '{}')
      } catch {
        res.writeHead(400, { 'content-type': MIME['.json'] })
        return res.end('{"error":"bad json"}')
      }
      const reply = (body) => {
        res.writeHead(200, { 'content-type': MIME['.json'] })
        res.end(JSON.stringify(body))
      }
      if (deliver(payload)) return reply({ delivered: true })
      // No waiter right now. Hold the apply for the next /wait, and the answer
      // until one comes or the grace runs out. A newer apply takes over both.
      pending = payload
      onDelivered?.(false)
      const delivered = await new Promise((done) => {
        const timer = setTimeout(() => done(false), GRACE_MS)
        onDelivered = (ok = true) => {
          clearTimeout(timer)
          done(ok)
        }
      })
      if (delivered) return reply({ delivered: true })
      if (pending !== payload) return reply({ delivered: false, superseded: true })
      onDelivered = null
      // Between polls or busy on the last round: it'll pick this up when it
      // waits again. Otherwise nobody is coming, and a stale apply must not
      // surprise a session that starts later.
      const alive = outstanding || Date.now() - lastSeen < RECENT_MS
      if (alive) return reply({ delivered: false, queued: true })
      pending = null
      return reply({ delivered: false, connected: false })
    }

    if (url.pathname === `${PREFIX}/status` && req.method === 'POST') {
      const chunks = []
      for await (const c of req) chunks.push(c)
      let payload
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString() || '{}')
      } catch {
        res.writeHead(400, { 'content-type': MIME['.json'] })
        return res.end('{"error":"bad json"}')
      }
      if (payload?.state !== 'done' && payload?.state !== 'failed') {
        res.writeHead(400, { 'content-type': MIME['.json'] })
        return res.end('{"error":"state must be done or failed"}')
      }
      const message = typeof payload.message === 'string' ? payload.message : undefined
      lastSeen = Date.now()
      outstanding = false
      broadcast({ state: payload.state, message })
      res.writeHead(200, { 'content-type': MIME['.json'] })
      return res.end('{"ok":true}')
    }

    if (url.pathname === `${PREFIX}/events`) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-no-compression': '1',
      })
      res.write(': open\n\n')
      seenClient = true
      clearTimeout(idleTimer)
      idleTimer = null
      clients.push(res)
      return req.on('close', () => {
        clients = clients.filter((c) => c !== res)
        armIdle()
      })
    }

    if (url.pathname === `${PREFIX}/wait`) {
      lastSeen = Date.now()
      req.on('close', () => {
        if (waiters.includes(res)) lastSeen = Date.now()
        waiters = waiters.filter((w) => w !== res)
      })
      waiters.push(res)
      if (pending) deliver(pending)
      return
    }

    if (url.pathname === `${PREFIX}/done` && req.method === 'POST') {
      res.writeHead(200, { 'content-type': MIME['.json'] })
      res.end('{"ok":true}')
      flush({ event: 'done' })
      return onDone()
    }

    // Whether the frame is holding the specimen rather than an app, which the
    // shell styles for.
    if (url.pathname === `${PREFIX}/session`) {
      res.writeHead(200, { 'content-type': MIME['.json'] })
      return res.end(JSON.stringify({ empty: !devPort }))
    }

    if (url.pathname === PREFIX || url.pathname.startsWith(`${PREFIX}/`)) {
      return serveShell(req, res, url)
    }

    // No dev server: the shell's own specimen page stands in for the app.
    if (!devPort) {
      return serveShell(req, res, new URL(`${PREFIX}/specimen.html`, 'http://localhost'))
    }

    const proxyReq = httpRequest(
      {
        host: '127.0.0.1',
        port: devPort,
        path: req.url,
        method: req.method,
        headers: { ...req.headers, host: `127.0.0.1:${devPort}` },
      },
      (upstream) => {
        res.writeHead(upstream.statusCode ?? 502, stripFraming(upstream.headers))
        upstream.pipe(res)
      },
    )
    proxyReq.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' })
      res.end('dev server unreachable')
    })
    req.pipe(proxyReq)
  })

  // HMR rides on websockets; without this the framed app stops live-reloading.
  server.on('upgrade', (req, socket, head) => {
    if (!devPort) return socket.destroy()
    const upstream = connect(devPort, '127.0.0.1', () => {
      upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n`)
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        upstream.write(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`)
      }
      upstream.write('\r\n')
      if (head?.length) upstream.write(head)
      upstream.pipe(socket)
      socket.pipe(upstream)
    })
    upstream.on('error', () => socket.destroy())
    socket.on('error', () => upstream.destroy())
  })

  return server
}

function listen(server, port) {
  return new Promise((res, rej) => {
    server.once('error', (err) => (err.code === 'EADDRINUSE' ? res(null) : rej(err)))
    server.listen(port, '127.0.0.1', () => res(port))
  })
}

// --- main -------------------------------------------------------------------

const dev = await startDev(cwd)
if (!dev) {
  console.error('No dev server found or it failed to start — using the specimen page.')
} else {
  // Proceeding past a port that never opened means every request 502s with no
  // explanation, which is a worse failure than stopping here.
  try {
    await waitForPort(dev.port)
  } catch {
    console.error(
      `\nThe dev server announced port ${dev.port} but never accepted a connection.\n` +
        `Check that it starts cleanly on its own, then run this again.\n`,
    )
    killTree(dev.child)
    process.exit(1)
  }
}

let server
let port = null
for (let candidate = 7373; candidate < 7383 && port === null; candidate++) {
  server = start({
    devPort: dev?.port ?? null,
    onDone: () => setTimeout(shutdown, 150),
  })
  port = await listen(server, candidate)
}

if (port === null) {
  console.error('Could not bind a port in 7373-7382.')
  process.exit(1)
}

console.error(`\n  Font picker  →  http://localhost:${port}${PREFIX}/\n`)

const shutdown = () => {
  killTree(dev?.child)
  server.close()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
