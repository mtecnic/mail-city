import { describe, it, expect } from 'vitest'
import { WebAccessStore } from '../../src/main/web/store'
import { checkWebCall, WEB_CHANNELS, WEB_EVENTS } from '../../src/main/web/policy'
import { SessionStore, parseCookies, sessionCookie } from '../../src/main/web/sessions'
import { webIndexHtml } from '../../src/main/web/pages'
import { createDeviceCa, issueClientCert, readP12, certInfo, hostMatches, oneTimePassword, issueServerCert, newSerial } from '../../src/main/web/pki'
import { needsRenewal } from '../../src/main/web/acme'
import { MemoryKv, MemoryVault } from './helpers/memoryKv'

describe('web access certificates', () => {
  const ca = createDeviceCa()

  it('issues a client certificate in a .p12 that opens only with its one-time password', () => {
    const issued = issueClientCert(ca, 'Pixel 9')
    expect(issued.password).toMatch(/^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/)
    const back = readP12(issued.p12, issued.password)
    expect(back.serial).toBe(issued.serial)
    expect(certInfo(back.certPem).subject).toBe('Pixel 9')
    expect(certInfo(back.certPem).issuer).toBe('Mail City device CA')
    expect(() => readP12(issued.p12, 'wrong-password')).toThrow()
  })

  it('makes distinct positive serials and passwords', () => {
    const serials = new Set(Array.from({ length: 50 }, () => newSerial()))
    expect(serials.size).toBe(50)
    for (const s of serials) expect(s).toMatch(/^[1-7][0-9A-F]{31}$/)
    expect(oneTimePassword()).not.toBe(oneTimePassword())
  })

  it('reads host names and matches wildcards for one label only', () => {
    const { certPem } = issueServerCert(ca, ['mail.example.com', '*.example.org'])
    expect(certInfo(certPem).hostnames).toEqual(['mail.example.com', '*.example.org'])
    expect(hostMatches('*.example.org', 'mail.example.org')).toBe(true)
    expect(hostMatches('*.example.org', 'a.b.example.org')).toBe(false)
    expect(hostMatches('MAIL.example.com', 'mail.EXAMPLE.com')).toBe(true)
    expect(needsRenewal(certPem, new Date())).toBe(false)
    expect(needsRenewal(certPem, new Date(Date.now() + 340 * 24 * 3600_000))).toBe(true)
  })
})

describe('web access store', () => {
  it('keeps the CA key in the vault and normalizes the domain', () => {
    const kv = new MemoryKv()
    const vault = new MemoryVault()
    const store = new WebAccessStore(kv, vault)
    const ca = store.ca()
    expect(vault.get('webAccess.caKey')).toBe(ca.keyPem)
    expect(JSON.stringify([...kv.data.values()])).not.toContain('PRIVATE KEY')
    expect(store.ca().certPem).toBe(ca.certPem)
    expect(store.setSettings({ domain: ' HTTPS://Mail.Example.com:4445/x ', port: 4445 }).domain).toBe('mail.example.com')
  })

  it('lets a new device register one passkey within its window, and locks after repeated failures', () => {
    let now = new Date('2026-12-01T10:00:00Z')
    const store = new WebAccessStore(new MemoryKv(), new MemoryVault(), () => now)
    const { device, issued } = store.addDevice('Phone')
    expect(store.activeBySerial(issued.serial)?.id).toBe(device.id)
    expect(store.activeBySerial(issued.serial.toLowerCase())?.id).toBe(device.id)
    expect(store.canRegisterPasskey(store.device(device.id)!)).toBe(true)

    store.addPasskey(device.id, { id: 'cred1', publicKey: 'AA', counter: 0, transports: [] })
    expect(store.canRegisterPasskey(store.device(device.id)!)).toBe(false)

    const other = store.addDevice('Tablet').device
    now = new Date(now.getTime() + 25 * 3600_000)
    expect(store.canRegisterPasskey(store.device(other.id)!)).toBe(false)
    store.allowPasskey(other.id)
    expect(store.canRegisterPasskey(store.device(other.id)!)).toBe(true)
    now = new Date(now.getTime() + 16 * 60_000)
    expect(store.canRegisterPasskey(store.device(other.id)!)).toBe(false)

    for (let i = 0; i < 4; i++) expect(store.recordFailure(device.id)).toBe(false)
    expect(store.recordFailure(device.id)).toBe(true)
    expect(store.isLocked(store.device(device.id)!)).toBe(true)
    now = new Date(now.getTime() + 16 * 60_000)
    expect(store.isLocked(store.device(device.id)!)).toBe(false)

    store.revoke(device.id)
    expect(store.activeBySerial(issued.serial)).toBeUndefined()
    expect(store.logs().map((l) => l.event)).toEqual(['device_revoked', 'device_added', 'device_added'])
  })
})

describe('web access policy', () => {
  it('blocks backups, secrets, dialogs and anything that reads paths on the PC', () => {
    for (const c of ['backup.export', 'backup.import', 'accounts.setPassword', 'oauth.start', 'ai.provider.setKey', 'mcp.token.reveal', 'web.devices.add', 'compose.importFiles', 'attachments.open', 'app.openExternal', 'print.html']) {
      expect(WEB_CHANNELS.has(c as never)).toBe(false)
      expect(checkWebCall(c, {}, '/data')).toMatch(/not available/)
    }
    expect(checkWebCall('messages.list', {}, '/data')).toBeNull()
    expect(checkWebCall('settings.set', { theme: 'dark' }, '/data')).toBeNull()
    expect(checkWebCall('settings.set', { theme: 'dark', launchAtLogin: true }, '/data')).toMatch(/launchAtLogin/)
    expect(checkWebCall('drafts.save', { accountId: 'a', attachments: [{ path: '/data/drafts/x/f.pdf' }] }, '/data')).toBeNull()
    expect(checkWebCall('drafts.save', { accountId: 'a', attachments: [{ path: '/etc/passwd' }] }, '/data')).toMatch(/uploaded/)
    expect(checkWebCall('compose.send', { draft: { attachments: [{ path: '/data/../etc/passwd' }] } }, '/data')).toMatch(/uploaded/)
    expect(WEB_EVENTS.has('app.command')).toBe(false)
    expect(WEB_EVENTS.has('mcp.confirm')).toBe(false)
    expect(WEB_EVENTS.has('messages.changed')).toBe(true)
  })
})

describe('web sessions and pages', () => {
  it('binds sessions to the certificate and expires them when idle', () => {
    let t = 0
    const s = new SessionStore(60_000, () => t)
    const a = s.create('dev1', 'ABC')
    expect(s.get(a.token, 'ABC')).not.toBeNull()
    expect(s.get(a.token, 'DEF')).toBeNull()
    t = 59_000
    expect(s.get(a.token, 'ABC')).not.toBeNull()
    t = 59_000 + 61_000
    expect(s.get(a.token, 'ABC')).toBeNull()
    const b = s.create('dev1', 'ABC')
    s.deleteDevice('dev1')
    expect(s.get(b.token, 'ABC')).toBeNull()
    expect(parseCookies(sessionCookie('tok', 10).split(';')[0])).toEqual({ mc_session: 'tok' })
    expect(sessionCookie('tok', 10)).toMatch(/HttpOnly; Secure; SameSite=Strict/)
  })

  it('loads the bridge before the app bundle and drops the desktop CSP', () => {
    const html = '<html><head><meta http-equiv="Content-Security-Policy"\n content="default-src \'self\'" /><script type="module" crossorigin src="./assets/index.js"></script></head></html>'
    const out = webIndexHtml(html)
    expect(out).not.toContain('Content-Security-Policy')
    expect(out.indexOf('/web-bridge.js')).toBeLessThan(out.indexOf('./assets/index.js'))
  })
})
