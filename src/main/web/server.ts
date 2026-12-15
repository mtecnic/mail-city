/**
 * The web access HTTPS server.
 *
 * Layers, outermost first:
 * 1. TLS with `requestCert` + `rejectUnauthorized` against the app's own device CA: a client
 *    without a device certificate never completes the handshake, so it cannot even see a page.
 * 2. The certificate's serial must belong to a device that has not been revoked.
 * 3. A passkey registered for that device signs the browser in; the session cookie is bound to
 *    the certificate, so a stolen cookie is useless on another device.
 * 4. Calls go through the same zod-validated handlers as the desktop window, restricted to an
 *    allowlist (see policy.ts).
 */
import { createServer, type Server } from 'node:https'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { TLSSocket } from 'node:tls'
import { EventEmitter } from 'node:events'
import { createReadStream, createWriteStream } from 'node:fs'
import { readFile, stat, unlink, mkdir } from 'node:fs/promises'
import { join, resolve, sep, extname } from 'node:path'
import { randomBytes } from 'node:crypto'
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server'
import type { EventName } from '@shared/ipc'
import type { WebAccessStore, StoredDevice } from './store'
import { SessionStore, parseCookies, sessionCookie, clearedCookie, SESSION_COOKIE, SESSION_MAX_MS, type WebSession } from './sessions'
import { WEB_EVENTS, checkWebCall } from './policy'
import { APP_CSP, BRIDGE_JS, LOGIN_HTML, LOGIN_JS, PAGE_CSP, webIndexHtml } from './pages'

export interface WebServerDeps {
  store: WebAccessStore
  dispatch(channel: string, input: unknown, ctx: { senderId: number; web: { device: string } }): Promise<unknown>
  onEmit(listener: (event: EventName, data: unknown) => void): () => void
  /** Mail City's data folder: draft attachments must live inside it. */
  dataDir: string
  /** Built renderer (out/renderer), or null when it is not available. */
  rendererDir: string | null
  /** The SimpleWebAuthn browser bundle (UMD) served to the sign-in page. */
  webauthnBundle(): Promise<string>
  attachment(id: string): Promise<{ path: string; filename: string; mimeType: string } | null>
  importUpload(tmpPath: string, filename: string, size: number, mimeType: string): Promise<unknown>
  tmpDir: string
  log?: (level: 'info' | 'warn', msg: string, meta?: unknown) => void
}

export interface TlsMaterial {
  certPem: string
  keyPem: string
}

const MAX_JSON = 30 * 1024 * 1024
const MAX_UPLOAD = 35 * 1024 * 1024
const CHALLENGE_MS = 5 * 60_000

const STATIC_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.json': 'application/json',
  '.wasm': 'application/wasm'
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

function clientSerial(req: IncomingMessage): string {
  const sock = req.socket as TLSSocket
  const c = typeof sock.getPeerCertificate === 'function' ? sock.getPeerCertificate() : null
  return (c?.serialNumber ?? '').toUpperCase()
}

function ipOf(req: IncomingMessage): string | null {
  const a = req.socket.remoteAddress ?? null
  return a?.startsWith('::ffff:') ? a.slice(7) : a
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > limit) {
        reject(new HttpError(413, 'Request too large'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolveBody(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

async function readJson(req: IncomingMessage, limit = MAX_JSON): Promise<Record<string, unknown>> {
  const buf = await readBody(req, limit)
  if (!buf.length) return {}
  try {
    const v = JSON.parse(buf.toString('utf8')) as unknown
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
  } catch {
    throw new HttpError(400, 'Invalid JSON')
  }
}

function safeJoin(root: string, urlPath: string): string | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(urlPath)
  } catch {
    return null
  }
  if (decoded.includes('\0')) return null
  const base = resolve(root)
  const full = resolve(base, '.' + (decoded.startsWith('/') ? decoded : `/${decoded}`))
  return full.startsWith(base + sep) ? full : null
}

function contentDisposition(kind: 'inline' | 'attachment', filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`
}

export class WebAccessServer extends EventEmitter {
  private server: Server | null = null
  private readonly sessions: SessionStore
  private readonly challenges = new Map<string, { challenge: string; mode: 'register' | 'authenticate'; expires: number }>()
  private readonly sockets = new Map<TLSSocket, string>()
  private readonly sse = new Set<{ res: ServerResponse; token: string; serial: string; timer: ReturnType<typeof setInterval> }>()
  private unsubscribeEmit: (() => void) | null = null
  private indexCache: string | null = null
  private bundleCache: string | null = null
  rejectedHandshakes = 0
  lastRejectedAt: string | null = null
  private boundPort = 0

  constructor(private readonly deps: WebServerDeps) {
    super()
    this.sessions = new SessionStore(deps.store.settings().idleMinutes * 60_000)
  }

  get running(): boolean {
    return !!this.server
  }

  get port(): number {
    return this.boundPort
  }

  sessionCount(): number {
    return this.sessions.count()
  }

  private origins(): string[] {
    const s = this.deps.store.settings()
    const host = s.domain || 'localhost'
    const list = [`https://${host}`, `https://${host}:${s.port}`]
    if (this.boundPort && this.boundPort !== s.port) list.push(`https://${host}:${this.boundPort}`)
    return list
  }

  private tlsOptions(tls: TlsMaterial) {
    return { cert: tls.certPem, key: tls.keyPem, ca: [this.deps.store.caCertPem()], requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.2' as const }
  }

  async start(tls: TlsMaterial, port = this.deps.store.settings().port, host?: string): Promise<void> {
    if (this.server) await this.stop()
    const server = createServer(this.tlsOptions(tls), (req, res) => void this.route(req, res))
    server.on('secureConnection', (sock: TLSSocket) => {
      const serial = (sock.getPeerCertificate()?.serialNumber ?? '').toUpperCase()
      if (!sock.authorized || !this.deps.store.activeBySerial(serial)) {
        sock.destroy()
        return
      }
      this.sockets.set(sock, serial)
      sock.once('close', () => this.sockets.delete(sock))
    })
    server.on('tlsClientError', () => {
      this.rejectedHandshakes += 1
      this.lastRejectedAt = new Date().toISOString()
    })
    server.headersTimeout = 20_000
    server.requestTimeout = 120_000
    server.keepAliveTimeout = 30_000
    await new Promise<void>((ok, fail) => {
      server.once('error', fail)
      server.listen(port, host, () => {
        server.off('error', fail)
        ok()
      })
    })
    server.on('error', (e) => this.deps.log?.('warn', 'web access server error', e instanceof Error ? e.message : e))
    const addr = server.address()
    this.boundPort = typeof addr === 'object' && addr ? addr.port : port
    this.server = server
    this.sessions.setIdleMinutes(this.deps.store.settings().idleMinutes)
    this.unsubscribeEmit = this.deps.onEmit((event, data) => this.broadcast(event, data))
  }

  /** Swap the server certificate (renewal) or reload the device CA without dropping the listener. */
  updateTls(tls: TlsMaterial): void {
    this.server?.setSecureContext(this.tlsOptions(tls))
  }

  async stop(): Promise<void> {
    this.unsubscribeEmit?.()
    this.unsubscribeEmit = null
    for (const c of this.sse) {
      clearInterval(c.timer)
      c.res.end()
    }
    this.sse.clear()
    for (const s of this.sockets.keys()) s.destroy()
    this.sockets.clear()
    this.sessions.clear()
    const server = this.server
    this.server = null
    this.boundPort = 0
    if (server) await new Promise<void>((ok) => server.close(() => ok()))
  }

  /** Sign a device out everywhere and cut its open connections (revoked or passkey reset). */
  dropDevice(deviceId: string, serial: string): void {
    this.sessions.deleteDevice(deviceId)
    for (const c of [...this.sse]) {
      if (c.serial === serial) {
        clearInterval(c.timer)
        c.res.end()
        this.sse.delete(c)
      }
    }
    for (const [sock, s] of this.sockets) if (s === serial) sock.destroy()
  }

  private broadcast(event: EventName, data: unknown): void {
    if (!WEB_EVENTS.has(event) || !this.sse.size) return
    const line = `data: ${JSON.stringify({ event, payload: data ?? null })}\n\n`
    for (const c of this.sse) c.res.write(line)
  }

  // ---- routing ---------------------------------------------------------------
  private headers(res: ServerResponse, csp = PAGE_CSP): void {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()')
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    res.setHeader('Content-Security-Policy', csp)
  }

  private send(res: ServerResponse, status: number, body: string | Buffer, type: string, extra: Record<string, string> = {}): void {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...extra })
    res.end(body)
  }

  private json(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
    this.send(res, status, JSON.stringify(body), 'application/json; charset=utf-8', extra)
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.headers(res)
    const serial = clientSerial(req)
    const device = this.deps.store.activeBySerial(serial)
    if (!device) {
      // Revoked while the connection was open.
      res.writeHead(403, { Connection: 'close' })
      res.end()
      req.socket.destroy()
      return
    }
    const ip = ipOf(req)
    this.deps.store.touch(device.id, ip)
    const url = new URL(req.url ?? '/', 'https://local')
    const path = url.pathname
    const method = req.method ?? 'GET'

    try {
      if (method === 'POST' && req.headers['x-mail-city'] !== '1') throw new HttpError(403, 'Missing request header')

      // ---- sign-in (certificate only) ----
      if (method === 'GET' && path === '/login') return this.send(res, 200, LOGIN_HTML, 'text/html; charset=utf-8')
      if (method === 'GET' && path === '/login.js') return this.send(res, 200, LOGIN_JS, 'text/javascript; charset=utf-8')
      if (method === 'GET' && path === '/vendor/webauthn.js') {
        this.bundleCache ??= await this.deps.webauthnBundle()
        return this.send(res, 200, this.bundleCache, 'text/javascript; charset=utf-8')
      }
      if (method === 'POST' && path === '/auth/begin') return this.json(res, 200, await this.authBegin(device))
      if (method === 'POST' && path === '/auth/finish') return await this.authFinish(req, res, device, serial, ip)
      if (method === 'POST' && path === '/auth/logout') {
        const token = parseCookies(req.headers.cookie)[SESSION_COOKIE]
        if (this.sessions.get(token, serial)) this.deps.store.log({ event: 'logout', device: device.name, ip })
        this.sessions.delete(token)
        return this.json(res, 200, { ok: true }, { 'Set-Cookie': clearedCookie() })
      }

      // ---- everything else needs a session ----
      const session = this.sessions.get(parseCookies(req.headers.cookie)[SESSION_COOKIE], serial)
      if (method === 'GET' && path === '/auth/session') return session ? this.json(res, 200, { ok: true, device: device.name }) : this.json(res, 401, { ok: false })
      if (!session) {
        if (method === 'GET' && (path === '/' || path === '/index.html')) {
          res.writeHead(302, { Location: '/login', 'Cache-Control': 'no-store' })
          res.end()
          return
        }
        return this.json(res, 401, { ok: false, error: 'Signed out' })
      }

      if (method === 'GET' && (path === '/' || path === '/index.html')) return await this.serveIndex(res)
      if (method === 'GET' && path === '/web-bridge.js') return this.send(res, 200, BRIDGE_JS, 'text/javascript; charset=utf-8')
      if (method === 'POST' && path === '/api/invoke') return await this.invoke(req, res, device)
      if (method === 'GET' && path === '/api/events') return this.events(req, res, session, serial)
      if (method === 'GET' && path.startsWith('/api/attachment/')) return await this.attachment(res, decodeURIComponent(path.slice('/api/attachment/'.length)), url.searchParams.has('download'))
      if (method === 'POST' && path === '/api/upload') return await this.upload(req, res, url)
      if (method === 'GET') return await this.serveStatic(res, path)
      throw new HttpError(404, 'Not found')
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500
      if (status === 500) this.deps.log?.('warn', 'web request failed', e instanceof Error ? e.message : e)
      if (!res.headersSent) this.json(res, status, { ok: false, error: e instanceof Error ? e.message : 'Request failed' })
      else res.end()
    }
  }

  // ---- passkeys ----------------------------------------------------------------
  private async authBegin(device: StoredDevice): Promise<Record<string, unknown>> {
    const store = this.deps.store
    const rpID = store.settings().domain || 'localhost'
    if (store.isLocked(device)) return { mode: 'locked', device: device.name, error: 'Too many failed attempts. Try again in 15 minutes.' }
    if (device.passkeys.length) {
      const options = await generateAuthenticationOptions({ rpID, userVerification: 'required', allowCredentials: device.passkeys.map((p) => ({ id: p.id, transports: p.transports })) })
      this.challenges.set(device.id, { challenge: options.challenge, mode: 'authenticate', expires: Date.now() + CHALLENGE_MS })
      return { mode: 'authenticate', device: device.name, options }
    }
    if (store.canRegisterPasskey(device)) {
      const options = await generateRegistrationOptions({
        rpName: 'Mail City',
        rpID,
        userName: device.name,
        userDisplayName: `Mail City (${device.name})`,
        userID: new TextEncoder().encode(device.id),
        attestationType: 'none',
        authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' }
      })
      this.challenges.set(device.id, { challenge: options.challenge, mode: 'register', expires: Date.now() + CHALLENGE_MS })
      return { mode: 'register', device: device.name, options }
    }
    return { mode: 'closed', device: device.name, error: 'This device has no passkey yet and its setup time has run out. On the PC, open Settings, Web access and choose "Allow passkey setup" for this device.' }
  }

  private async authFinish(req: IncomingMessage, res: ServerResponse, device: StoredDevice, serial: string, ip: string | null): Promise<void> {
    const store = this.deps.store
    const body = await readJson(req, 256 * 1024)
    const pending = this.challenges.get(device.id)
    this.challenges.delete(device.id)
    const fail = (why: string) => {
      const locked = store.recordFailure(device.id)
      store.log({ event: locked ? 'locked' : 'login_failed', device: device.name, ip, detail: why })
      this.json(res, 401, { ok: false, error: locked ? 'Too many failed attempts. Try again in 15 minutes.' : 'Sign-in failed. Try again.' })
    }
    if (store.isLocked(device)) return this.json(res, 429, { ok: false, error: 'Too many failed attempts. Try again in 15 minutes.' })
    if (!pending || pending.expires < Date.now() || pending.mode !== body['mode']) return fail('expired or unknown challenge')
    const expectedOrigin = this.origins()
    const expectedRPID = store.settings().domain || 'localhost'
    try {
      if (pending.mode === 'register') {
        if (!store.canRegisterPasskey(device)) return fail('passkey setup not allowed')
        const v = await verifyRegistrationResponse({ response: body['response'] as never, expectedChallenge: pending.challenge, expectedOrigin, expectedRPID, requireUserVerification: true })
        if (!v.verified) return fail('registration not verified')
        const c = v.registrationInfo.credential
        store.addPasskey(device.id, { id: c.id, publicKey: Buffer.from(c.publicKey).toString('base64url'), counter: c.counter, transports: c.transports ?? [] })
        store.log({ event: 'passkey_registered', device: device.name, ip })
      } else {
        const response = body['response'] as { id?: string } | undefined
        const pk = device.passkeys.find((p) => p.id === response?.id)
        if (!pk) return fail('unknown passkey')
        const v = await verifyAuthenticationResponse({
          response: response as never,
          expectedChallenge: pending.challenge,
          expectedOrigin,
          expectedRPID,
          requireUserVerification: true,
          credential: { id: pk.id, publicKey: new Uint8Array(Buffer.from(pk.publicKey, 'base64url')), counter: pk.counter, transports: pk.transports }
        })
        if (!v.verified) return fail('assertion not verified')
        store.setCounter(device.id, pk.id, v.authenticationInfo.newCounter)
      }
    } catch (e) {
      return fail(e instanceof Error ? e.message.slice(0, 200) : 'verification error')
    }
    store.recordSuccess(device.id, ip)
    store.log({ event: 'login', device: device.name, ip })
    const session = this.sessions.create(device.id, serial)
    this.json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(session.token, Math.floor(SESSION_MAX_MS / 1000)) })
  }

  // ---- app -------------------------------------------------------------------------
  private async serveIndex(res: ServerResponse): Promise<void> {
    const dir = this.deps.rendererDir
    if (!dir) throw new HttpError(503, 'The app files are not available')
    this.indexCache ??= webIndexHtml(await readFile(join(dir, 'index.html'), 'utf8'))
    this.headers(res, APP_CSP)
    this.send(res, 200, this.indexCache, 'text/html; charset=utf-8')
  }

  private async serveStatic(res: ServerResponse, path: string): Promise<void> {
    const dir = this.deps.rendererDir
    const full = dir ? safeJoin(dir, path) : null
    if (!full || full === resolve(dir!, 'index.html')) throw new HttpError(404, 'Not found')
    const st = await stat(full).catch(() => null)
    if (!st?.isFile()) throw new HttpError(404, 'Not found')
    const type = STATIC_TYPES[extname(full).toLowerCase()]
    if (!type) throw new HttpError(404, 'Not found')
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Cache-Control': path.startsWith('/assets/') ? 'private, max-age=31536000, immutable' : 'no-cache' })
    createReadStream(full).pipe(res)
  }

  private async invoke(req: IncomingMessage, res: ServerResponse, device: StoredDevice): Promise<void> {
    const body = await readJson(req)
    const channel = body['channel']
    if (typeof channel !== 'string' || !/^[a-zA-Z][\w.]{1,80}$/.test(channel)) throw new HttpError(400, 'Invalid channel')
    const denied = checkWebCall(channel, body['input'], this.deps.dataDir)
    if (denied) return this.json(res, 403, { ok: false, error: denied })
    try {
      const result = await this.deps.dispatch(channel, body['input'], { senderId: -1, web: { device: device.name } })
      this.json(res, 200, { ok: true, result: result ?? null })
    } catch (e) {
      this.json(res, 200, { ok: false, error: e instanceof Error ? e.message : 'Request failed' })
    }
  }

  private events(req: IncomingMessage, res: ServerResponse, session: WebSession, serial: string): void {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
    res.write(': connected\n\n')
    const client = {
      res,
      token: session.token,
      serial,
      timer: setInterval(() => {
        // Ends the stream once the session has expired; the bridge then sends the browser to sign in.
        if (!this.sessions.get(client.token, client.serial)) {
          clearInterval(client.timer)
          this.sse.delete(client)
          res.end()
          return
        }
        res.write(': keepalive\n\n')
      }, 25_000)
    }
    this.sse.add(client)
    req.on('close', () => {
      clearInterval(client.timer)
      this.sse.delete(client)
    })
  }

  private async attachment(res: ServerResponse, id: string, download: boolean): Promise<void> {
    const a = await this.deps.attachment(id)
    if (!a) throw new HttpError(404, 'Attachment is not available')
    const st = await stat(a.path).catch(() => null)
    if (!st?.isFile()) throw new HttpError(404, 'Attachment is not available')
    // Only raster images and PDFs open in the browser; everything else downloads. A sandbox CSP
    // keeps any active content (HTML, SVG) from running on this origin either way.
    const viewable = /^image\/(png|jpe?g|gif|webp|bmp)$/i.test(a.mimeType) || a.mimeType === 'application/pdf'
    const inline = viewable && !download
    // The browser's PDF viewer does not run in a sandboxed document, and a PDF cannot script this origin.
    if (inline && a.mimeType === 'application/pdf') res.removeHeader('Content-Security-Policy')
    else res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'")
    res.writeHead(200, {
      'Content-Type': inline ? a.mimeType : 'application/octet-stream',
      'Content-Length': st.size,
      'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', a.filename),
      'Cache-Control': 'private, no-store'
    })
    createReadStream(a.path).pipe(res)
  }

  private async upload(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const name = (url.searchParams.get('name') ?? 'file').replace(/[\\/:*?"<>|\0]/g, '_').slice(0, 180) || 'file'
    const type = /^[\w.+-]+\/[\w.+-]+$/.test(url.searchParams.get('type') ?? '') ? url.searchParams.get('type')! : 'application/octet-stream'
    const len = Number(req.headers['content-length'] ?? 0)
    if (len > MAX_UPLOAD) throw new HttpError(413, 'Attachments over 35 MB cannot be uploaded')
    await mkdir(this.deps.tmpDir, { recursive: true })
    const tmp = join(this.deps.tmpDir, `up-${randomBytes(8).toString('hex')}`)
    let size = 0
    try {
      await new Promise<void>((ok, fail) => {
        const out = createWriteStream(tmp, { mode: 0o600 })
        req.on('data', (c: Buffer) => {
          size += c.length
          if (size > MAX_UPLOAD) {
            req.destroy()
            out.destroy()
            fail(new HttpError(413, 'Attachments over 35 MB cannot be uploaded'))
          }
        })
        req.pipe(out)
        out.on('finish', () => ok())
        out.on('error', fail)
        req.on('error', fail)
      })
      const result = await this.deps.importUpload(tmp, name, size, type)
      this.json(res, 200, { ok: true, result })
    } finally {
      await unlink(tmp).catch(() => {})
    }
  }
}
