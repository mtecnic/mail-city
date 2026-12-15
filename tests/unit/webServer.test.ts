import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { request } from 'node:https'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EventName } from '@shared/ipc'
import { WebAccessStore } from '../../src/main/web/store'
import { WebAccessServer } from '../../src/main/web/server'
import { createDeviceCa, issueServerCert, issueClientCert, readP12 } from '../../src/main/web/pki'
import { MemoryKv, MemoryVault } from './helpers/memoryKv'
import { SoftAuthenticator } from './helpers/softAuthenticator'

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: string
}
interface ClientCert {
  certPem: string
  keyPem: string
}

describe('web access server', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mc-web-'))
  const renderer = join(dir, 'renderer')
  const dataDir = join(dir, 'data')
  const serverCa = createDeviceCa('Test server CA')
  const tls = issueServerCert(serverCa, ['localhost'])
  const store = new WebAccessStore(new MemoryKv(), new MemoryVault())
  const listeners = new Set<(e: EventName, d: unknown) => void>()
  const calls: { channel: string; input: unknown; device: string }[] = []
  const uploads: { name: string; size: number; type: string }[] = []
  let server: WebAccessServer
  let port = 0
  let phone: ClientCert
  let tablet: ClientCert
  let phoneId = ''

  const call = (cert: ClientCert | null, method: string, path: string, opts: { body?: string | Buffer; cookie?: string; headers?: Record<string, string> } = {}) =>
    new Promise<Reply>((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port,
          servername: 'localhost',
          method,
          path,
          ca: serverCa.certPem,
          ...(cert ? { cert: cert.certPem, key: cert.keyPem } : {}),
          agent: false,
          headers: { ...(method === 'POST' ? { 'X-Mail-City': '1', 'Content-Type': 'application/json' } : {}), ...(opts.cookie ? { Cookie: opts.cookie } : {}), ...opts.headers }
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
          res.on('error', reject)
        }
      )
      req.on('error', reject)
      req.end(opts.body)
    })
  const post = (cert: ClientCert, path: string, body: unknown, cookie?: string) => call(cert, 'POST', path, { body: JSON.stringify(body), cookie })
  const cookieOf = (r: Reply) => String((r.headers['set-cookie'] as string[] | undefined)?.[0] ?? '').split(';')[0]!
  const origin = () => `https://localhost:${port}`

  async function signIn(cert: ClientCert, auth: SoftAuthenticator): Promise<string> {
    const begin = JSON.parse((await post(cert, '/auth/begin', {})).body) as { mode: string; options: { challenge: string; rp: { id: string }; rpId?: string } }
    const response = begin.mode === 'register' ? auth.create(begin.options, origin()) : auth.get(begin.options, origin())
    const fin = await post(cert, '/auth/finish', { mode: begin.mode, response })
    expect(fin.status).toBe(200)
    return cookieOf(fin)
  }

  beforeAll(async () => {
    mkdirSync(join(renderer, 'assets'), { recursive: true })
    writeFileSync(join(renderer, 'index.html'), '<html><head><meta http-equiv="Content-Security-Policy" content="x"><script type="module" src="./assets/app.js"></script></head><body></body></html>')
    writeFileSync(join(renderer, 'assets', 'app.js'), 'console.log(1)')
    mkdirSync(join(dataDir, 'att'), { recursive: true })
    writeFileSync(join(dataDir, 'att', 'page.html'), '<script>alert(1)</script>')
    writeFileSync(join(dataDir, 'att', 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    store.setSettings({ enabled: true, domain: 'localhost', port: 4445 })
    const a = store.addDevice('Phone')
    phoneId = a.device.id
    phone = readP12(a.issued.p12, a.issued.password)
    const b = store.addDevice('Tablet')
    tablet = readP12(b.issued.p12, b.issued.password)
    server = new WebAccessServer({
      store,
      dispatch: async (channel, input, ctx) => {
        calls.push({ channel, input, device: ctx.web.device })
        if (channel === 'messages.unreadCount') return 7
        throw new Error('boom')
      },
      onEmit: (l) => {
        listeners.add(l)
        return () => listeners.delete(l)
      },
      dataDir,
      rendererDir: renderer,
      webauthnBundle: async () => 'window.SimpleWebAuthnBrowser = {}',
      attachment: async (id) => (id === 'html' ? { path: join(dataDir, 'att', 'page.html'), filename: 'page.html', mimeType: 'text/html' } : id === 'png' ? { path: join(dataDir, 'att', 'photo.png'), filename: 'photo é.png', mimeType: 'image/png' } : null),
      importUpload: async (_tmp, name, size, type) => {
        uploads.push({ name, size, type })
        return { path: join(dataDir, 'drafts', name), filename: name, size, mimeType: type }
      },
      tmpDir: join(dataDir, 'up')
    })
    await server.start(tls, 0, '127.0.0.1')
    port = server.port
  })

  afterAll(async () => {
    await server.stop()
  })

  it('refuses the TLS handshake without a device certificate, or with one from another CA', async () => {
    await expect(call(null, 'GET', '/login')).rejects.toThrow()
    const other = issueClientCert(createDeviceCa('Other CA'), 'Stranger')
    const stranger = readP12(other.p12, other.password)
    await expect(call(stranger, 'GET', '/login')).rejects.toThrow()
    expect(server.rejectedHandshakes).toBeGreaterThanOrEqual(1)
  }, 20_000)

  it('shows only the sign-in page until a passkey is used, then serves the app', async () => {
    const root = await call(phone, 'GET', '/')
    expect(root.status).toBe(302)
    expect(root.headers['location']).toBe('/login')
    expect((await call(phone, 'GET', '/login')).body).toContain('Mail City')
    expect((await post(phone, '/api/invoke', { channel: 'messages.unreadCount' })).status).toBe(401)
    expect((await call(phone, 'POST', '/auth/begin', { headers: { 'X-Mail-City': '' } })).status).toBe(403)

    const auth = new SoftAuthenticator()
    const first = JSON.parse((await post(phone, '/auth/begin', {})).body) as { mode: string }
    expect(first.mode).toBe('register')
    const cookie = await signIn(phone, auth)
    expect(cookie).toMatch(/^mc_session=/)
    expect(store.device(phoneId)?.passkeys).toHaveLength(1)

    // The next visit authenticates with the same passkey instead of registering another.
    const again = await signIn(phone, auth)
    expect(again).not.toBe(cookie)

    const page = await call(phone, 'GET', '/', { cookie: again })
    expect(page.status).toBe(200)
    expect(page.body.indexOf('/web-bridge.js')).toBeLessThan(page.body.indexOf('./assets/app.js'))
    expect(page.headers['content-security-policy']).toContain("script-src 'self'")
    expect((await call(phone, 'GET', '/assets/app.js', { cookie: again })).body).toBe('console.log(1)')
    expect((await call(phone, 'GET', '/assets/..%2f..%2fdata%2fatt%2fpage.html', { cookie: again })).status).toBe(404)
    expect((await call(phone, 'GET', '/web-bridge.js', { cookie: again })).body).toContain('window.mail')

    // Allowed channels run through the dispatcher; everything else is refused before it.
    const ok = await post(phone, '/api/invoke', { channel: 'messages.unreadCount', input: {} }, again)
    expect(JSON.parse(ok.body)).toEqual({ ok: true, result: 7 })
    expect(calls.at(-1)).toEqual({ channel: 'messages.unreadCount', input: {}, device: 'Phone' })
    const failing = await post(phone, '/api/invoke', { channel: 'messages.list', input: {} }, again)
    expect(JSON.parse(failing.body)).toEqual({ ok: false, error: 'boom' })
    const n = calls.length
    expect((await post(phone, '/api/invoke', { channel: 'backup.export', input: { passphrase: 'x' } }, again)).status).toBe(403)
    expect((await post(phone, '/api/invoke', { channel: 'drafts.save', input: { accountId: 'a', attachments: [{ path: '/etc/passwd' }] } }, again)).status).toBe(403)
    expect(calls.length).toBe(n)

    // A session cookie is useless on another device's certificate.
    expect((await post(tablet, '/api/invoke', { channel: 'messages.unreadCount', input: {} }, again)).status).toBe(401)

    // Attachments: active content downloads in a sandbox; images may open inline.
    const html = await call(phone, 'GET', '/api/attachment/html', { cookie: again })
    expect(html.headers['content-type']).toBe('application/octet-stream')
    expect(html.headers['content-disposition']).toMatch(/^attachment;/)
    expect(html.headers['content-security-policy']).toMatch(/^sandbox/)
    const png = await call(phone, 'GET', '/api/attachment/png', { cookie: again })
    expect(png.headers['content-type']).toBe('image/png')
    expect(png.headers['content-disposition']).toContain("filename*=UTF-8''photo%20%C3%A9.png")
    expect((await call(phone, 'GET', '/api/attachment/png?download=1', { cookie: again })).headers['content-disposition']).toMatch(/^attachment;/)

    // Uploads become draft attachments.
    const up = await call(phone, 'POST', '/api/upload?name=report%2F1.pdf&type=application%2Fpdf', { cookie: again, body: Buffer.alloc(1000, 1), headers: { 'Content-Type': 'application/octet-stream' } })
    expect(JSON.parse(up.body).ok).toBe(true)
    expect(uploads.at(-1)).toEqual({ name: 'report_1.pdf', size: 1000, type: 'application/pdf' })

    // Sign out ends the session.
    await post(phone, '/auth/logout', {}, again)
    expect((await call(phone, 'GET', '/auth/session', { cookie: again })).status).toBe(401)
  }, 30_000)

  it('streams allowed events and never desktop-only ones', async () => {
    const cookie = await signIn(phone, await registerFresh())
    const got = await new Promise<string>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, servername: 'localhost', path: '/api/events', ca: serverCa.certPem, cert: phone.certPem, key: phone.keyPem, agent: false, headers: { Cookie: cookie } }, (res) => {
        let text = ''
        res.on('data', (c: Buffer) => {
          text += c.toString('utf8')
          if (text.includes('connected') && !text.includes('data:')) {
            for (const l of listeners) {
              l('app.command', { command: 'compose' })
              l('messages.changed', { accountId: 'a', folderId: 'f' })
            }
          }
          if (text.includes('messages.changed')) {
            req.destroy()
            resolve(text)
          }
        })
      })
      req.on('error', reject)
      req.end()
    })
    expect(got).toContain('"event":"messages.changed"')
    expect(got).not.toContain('app.command')
  }, 20_000)

  async function registerFresh(): Promise<SoftAuthenticator> {
    // Give the phone a new passkey (as "Allow passkey setup" on the PC does) and return it.
    store.allowPasskey(phoneId)
    server.dropDevice(phoneId, store.device(phoneId)!.serial)
    return new SoftAuthenticator()
  }

  it('locks a device after repeated failed sign-ins and cuts a revoked device off', async () => {
    const t = store.addDevice('Laptop')
    const laptop = readP12(t.issued.p12, t.issued.password)
    const auth = new SoftAuthenticator()
    await signIn(laptop, auth)
    const stranger = new SoftAuthenticator()
    for (let i = 0; i < 5; i++) {
      const begin = JSON.parse((await post(laptop, '/auth/begin', {})).body) as { mode: string; options: { challenge: string } }
      const r = await post(laptop, '/auth/finish', { mode: begin.mode, response: stranger.get(begin.options, origin()) })
      expect(r.status).toBe(401)
    }
    expect(JSON.parse((await post(laptop, '/auth/begin', {})).body).mode).toBe('locked')
    expect(store.logs().some((l) => l.event === 'locked' && l.device === 'Laptop')).toBe(true)

    // Registration closes after the setup window.
    store.update(t.device.id, (d) => {
      d.lockedUntil = null
      d.passkeys = []
      d.passkeySetupUntil = new Date(Date.now() - 1000).toISOString()
    })
    expect(JSON.parse((await post(laptop, '/auth/begin', {})).body).mode).toBe('closed')

    store.revoke(t.device.id)
    server.dropDevice(t.device.id, t.device.serial)
    await expect(call(laptop, 'GET', '/login')).rejects.toThrow()
  }, 30_000)
})
