/**
 * Web access controller: starts and stops the HTTPS server from the settings, obtains and renews
 * the server certificate, issues device certificates, and answers the Settings, Web access page.
 */
import { app, dialog, BrowserWindow } from 'electron'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { readFile, writeFile, mkdir, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createPrivateKey, X509Certificate } from 'node:crypto'
import type { Kernel } from '@kernel/index'
import { createLogger } from '@kernel/utils/logger'
import type { WebSettingsPatch, WebStatus } from '@shared/schemas/web'
import { dispatch, emit, handle, onEmit } from '../ipc/router'
import { WebAccessStore } from './store'
import { WebAccessServer, type TlsMaterial } from './server'
import { issueCertificate, needsRenewal } from './acme'
import { certInfo, hostMatches } from './pki'

const log = createLogger('web')
const FILE_HOLD_MS = 30 * 60_000
const RENEW_CHECK_MS = 12 * 3600_000

function mimeFromName(p: string): string {
  const ext = p.split('.').pop()?.toLowerCase() ?? ''
  const map: Record<string, string> = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', txt: 'text/plain' }
  return map[ext] ?? 'application/octet-stream'
}

async function loadWebauthnBundle(): Promise<string> {
  // The package's exports map hides dist/, so locate the package folder from its main entry.
  const req = createRequire(import.meta.url)
  const entry = req.resolve('@simplewebauthn/browser')
  // Walk up to the package root (script/ and esm/ carry their own small package.json files).
  for (let dir = dirname(entry), i = 0; i < 5; dir = dirname(dir), i++) {
    const bundle = join(dir, 'dist', 'bundle', 'index.umd.min.js')
    if (existsSync(bundle)) return readFile(bundle, 'utf8')
  }
  throw new Error('The passkey script (@simplewebauthn/browser) is missing from this installation')
}

export class WebAccess {
  readonly store: WebAccessStore
  readonly server: WebAccessServer
  private error: string | null = null
  private busy: string | null = null
  private tls: (TlsMaterial & { source: 'letsencrypt' | 'files' }) | null = null
  private renewTimer: ReturnType<typeof setInterval> | null = null
  private applying: Promise<void> = Promise.resolve()
  private readonly heldFiles = new Map<string, { p12: Buffer; fileName: string; deviceName: string; timer: ReturnType<typeof setTimeout> }>()

  constructor(
    private readonly k: Kernel,
    private readonly dataDir: string
  ) {
    this.store = new WebAccessStore(k.settings, k.vault)
    const rendererDir = join(__dirname, '../renderer')
    this.server = new WebAccessServer({
      store: this.store,
      dispatch,
      onEmit,
      dataDir,
      rendererDir: existsSync(join(rendererDir, 'index.html')) ? rendererDir : null,
      webauthnBundle: loadWebauthnBundle,
      attachment: (id) => k.mail.attachmentPath(id),
      importUpload: (tmp, name, size, mime) => k.compose.importAttachment(tmp, name, size, mime === 'application/octet-stream' ? mimeFromName(name) : mime),
      tmpDir: join(dataDir, 'web-uploads'),
      log: (level, msg, meta) => log[level](msg, meta)
    })
  }

  status(): WebStatus {
    let cert: WebStatus['cert'] = null
    if (this.tls) {
      try {
        const i = certInfo(this.tls.certPem)
        cert = { source: this.tls.source, subject: i.subject, issuer: i.issuer, validTo: i.validTo }
      } catch {
        cert = null
      }
    }
    const s = this.store.settings()
    const port = this.server.port || s.port
    return {
      running: this.server.running,
      url: this.server.running && s.domain ? `https://${s.domain}${port === 443 ? '' : `:${port}`}/` : null,
      error: this.error,
      cert,
      rejectedHandshakes: this.server.rejectedHandshakes,
      lastRejectedAt: this.server.lastRejectedAt,
      sessions: this.server.running ? this.server.sessionCount() : 0,
      busy: this.busy
    }
  }

  private emitStatus(): void {
    emit('web.status', this.status())
  }

  /** Start, restart or stop the server to match the settings. Calls run one at a time. */
  apply(opts: { forceNewCert?: boolean } = {}): Promise<void> {
    this.applying = this.applying.then(() => this.applyNow(opts)).catch(() => {})
    return this.applying
  }

  private async applyNow(opts: { forceNewCert?: boolean }): Promise<void> {
    const s = this.store.settings()
    if (!s.enabled) {
      await this.server.stop()
      this.stopRenewal()
      this.tls = null
      this.error = null
      this.emitStatus()
      return
    }
    try {
      if (!s.domain) throw new Error('Enter the domain name your phone will use (for example mail.example.com).')
      this.tls = await this.loadTls(opts.forceNewCert === true)
      if (this.server.running && this.server.port === s.port) this.server.updateTls(this.tls)
      else await this.server.start(this.tls, s.port)
      this.error = null
      this.startRenewal()
      log.info('web access listening', { port: s.port, domain: s.domain })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      const code = (e as NodeJS.ErrnoException).code
      this.error = code === 'EADDRINUSE' ? `Port ${s.port} is already in use by another program. Choose another port.` : code === 'EACCES' ? `Mail City is not allowed to use port ${s.port}. Choose a port above 1024.` : msg
      log.warn('web access failed to start', this.error)
      if (!this.server.running) this.tls = null
    } finally {
      this.busy = null
      this.emitStatus()
    }
  }

  private async loadTls(forceNew: boolean): Promise<TlsMaterial & { source: 'letsencrypt' | 'files' }> {
    const s = this.store.settings()
    if (s.certMode === 'files') {
      if (!s.certFile || !s.keyFile) throw new Error('Choose your certificate and private key files.')
      const [certPem, keyPem] = await Promise.all([readFile(s.certFile, 'utf8'), readFile(s.keyFile, 'utf8')])
      const x = new X509Certificate(certPem)
      if (!x.checkPrivateKey(createPrivateKey(keyPem))) throw new Error('The private key does not belong to the certificate.')
      const info = certInfo(certPem)
      const names = info.hostnames.length ? info.hostnames : [info.subject]
      if (!names.some((n) => hostMatches(n, s.domain))) throw new Error(`The certificate is for ${names.join(', ')}, not ${s.domain}.`)
      if (new Date(info.validTo) < new Date()) throw new Error(`The certificate expired on ${info.validTo.slice(0, 10)}.`)
      return { certPem, keyPem, source: 'files' }
    }
    const saved = this.store.acmeCert()
    if (!forceNew && saved && saved.domain === s.domain && !needsRenewal(saved.certPem)) return { certPem: saved.certPem, keyPem: saved.keyPem, source: 'letsencrypt' }
    this.busy = "Getting a certificate from Let's Encrypt…"
    this.emitStatus()
    try {
      const issued = await issueCertificate(this.store, (m) => log.info(m))
      this.store.log({ event: 'cert_issued', device: null, ip: null, detail: s.domain })
      return { ...issued, source: 'letsencrypt' }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      this.store.log({ event: 'cert_failed', device: null, ip: null, detail: msg.slice(0, 300) })
      // Keep serving with the old certificate while it is still valid.
      if (saved && saved.domain === s.domain && !needsRenewal(saved.certPem, new Date(), 0)) {
        log.warn('certificate renewal failed; keeping the current one', msg)
        return { certPem: saved.certPem, keyPem: saved.keyPem, source: 'letsencrypt' }
      }
      throw new Error(`Let's Encrypt could not issue a certificate: ${msg}. Check that ${s.domain} points to your public IP address and that the router forwards port 80 to this PC (port ${s.acmePort}).`)
    }
  }

  private startRenewal(): void {
    if (this.renewTimer) return
    this.renewTimer = setInterval(() => {
      const s = this.store.settings()
      if (s.enabled && s.certMode === 'letsencrypt' && this.tls && needsRenewal(this.tls.certPem)) void this.apply()
    }, RENEW_CHECK_MS)
    this.renewTimer.unref?.()
  }

  private stopRenewal(): void {
    if (this.renewTimer) clearInterval(this.renewTimer)
    this.renewTimer = null
  }

  async shutdown(): Promise<void> {
    this.stopRenewal()
    for (const f of this.heldFiles.values()) clearTimeout(f.timer)
    this.heldFiles.clear()
    await this.server.stop()
  }

  // ---- devices ---------------------------------------------------------------------
  private holdFile(id: string, p12: Buffer, fileName: string, deviceName: string): void {
    this.forgetFile(id)
    const timer = setTimeout(() => this.forgetFile(id), FILE_HOLD_MS)
    timer.unref?.()
    this.heldFiles.set(id, { p12, fileName, deviceName, timer })
  }

  private forgetFile(id: string): void {
    const f = this.heldFiles.get(id)
    if (!f) return
    clearTimeout(f.timer)
    f.p12.fill(0)
    this.heldFiles.delete(id)
  }

  private held(id: string): { p12: Buffer; fileName: string; deviceName: string } {
    const f = this.heldFiles.get(id)
    if (!f) throw new Error('The certificate file is no longer available. Remove the device and add it again.')
    return f
  }

  registerIpc(): void {
    const k = this.k
    handle('web.settings.get', () => this.store.settings())
    handle('web.settings.set', async (patch) => {
      const before = this.store.settings()
      const next = this.store.setSettings(patch as WebSettingsPatch)
      const changed = (['enabled', 'port', 'domain', 'certMode', 'certFile', 'keyFile', 'acmePort', 'acmeStaging'] as const).some((key) => before[key] !== next[key])
      if (changed) void this.apply()
      return next
    })
    handle('web.status', () => this.status())
    handle('web.cert.request', async () => {
      await this.apply({ forceNewCert: true })
      return this.status()
    })
    handle('web.cert.pickFile', async ({ kind }) => {
      const win = BrowserWindow.getFocusedWindow() ?? undefined
      const r = await dialog.showOpenDialog(win as never, {
        title: kind === 'cert' ? 'Certificate (PEM, full chain)' : 'Private key (PEM)',
        properties: ['openFile'],
        filters: [{ name: kind === 'cert' ? 'Certificate' : 'Private key', extensions: ['pem', 'crt', 'cer', 'key'] }, { name: 'All files', extensions: ['*'] }]
      })
      return r.canceled || !r.filePaths[0] ? null : r.filePaths[0]
    })
    handle('web.devices.list', () => this.store.devices())
    handle('web.devices.add', ({ name }) => {
      const { device, issued } = this.store.addDevice(name)
      const fileName = `Mail City - ${name.replace(/[\\/:*?"<>|]/g, '_')}.p12`
      this.holdFile(device.id, issued.p12, fileName, name)
      return { device: this.store.toPublic(device), password: issued.password, fileName }
    })
    handle('web.devices.saveFile', async ({ id }) => {
      const f = this.held(id)
      const win = BrowserWindow.getFocusedWindow() ?? undefined
      const r = await dialog.showSaveDialog(win as never, { defaultPath: join(app.getPath('downloads'), f.fileName), filters: [{ name: 'Certificate (PKCS#12)', extensions: ['p12'] }] })
      if (r.canceled || !r.filePath) return { ok: false }
      await writeFile(r.filePath, f.p12, { mode: 0o600 })
      return { ok: true, path: r.filePath }
    })
    handle('web.devices.emailFile', async ({ id, accountId }) => {
      const f = this.held(id)
      const account = k.accounts.list().find((a) => a.id === accountId)
      if (!account) return { ok: false, error: 'Unknown account' }
      const identity = k.identities.defaultFor(accountId)
      const to = identity?.email || account.email
      const dir = join(this.dataDir, 'web-uploads')
      await mkdir(dir, { recursive: true })
      const tmp = join(dir, `cert-${Date.now()}.p12`)
      await writeFile(tmp, f.p12, { mode: 0o600 })
      try {
        const att = await k.compose.importAttachment(tmp, f.fileName, f.p12.length, 'application/x-pkcs12')
        const text = [
          `This is the Mail City certificate for "${f.deviceName}".`,
          '',
          'Open the attached file on that phone or computer and install it. When asked, enter the password shown on your PC (it is not in this email).',
          '',
          'iPhone / iPad: tap the attachment, then Settings > Profile Downloaded > Install.',
          'Android: save the file, then Settings > Security > Encryption & credentials > Install a certificate > VPN & app user certificate.',
          'Windows / Mac: double-click the file and follow the import steps.',
          '',
          'Then open your Mail City web address and create a passkey for this device. Delete this email afterwards.'
        ].join('\n')
        const html = text
          .split('\n')
          .map((l) => (l ? `<p>${l.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>` : ''))
          .join('')
        const draft = k.drafts.save({ accountId, identityId: identity?.id ?? null, to: [{ name: '', address: to }], subject: `Mail City certificate for ${f.deviceName}`, html, text, attachments: [att] })
        await k.outbox.send(draft)
        return { ok: true, to }
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) }
      } finally {
        await unlink(tmp).catch(() => {})
      }
    })
    handle('web.devices.forgetFile', ({ id }) => this.forgetFile(id))
    handle('web.devices.revoke', ({ id }) => {
      const d = this.store.device(id)
      if (!d) return
      this.store.revoke(id)
      this.forgetFile(id)
      this.server.dropDevice(d.id, d.serial)
      this.emitStatus()
    })
    handle('web.devices.remove', ({ id }) => {
      const d = this.store.device(id)
      if (!d) return
      if (!d.revokedAt) this.store.revoke(id)
      this.server.dropDevice(d.id, d.serial)
      this.forgetFile(id)
      this.store.remove(id)
      this.emitStatus()
    })
    handle('web.devices.allowPasskey', ({ id }) => {
      const d = this.store.device(id)
      if (!d || d.revokedAt) return
      this.store.allowPasskey(id)
      this.server.dropDevice(d.id, d.serial)
    })
    handle('web.log', () => this.store.logs())
  }
}
