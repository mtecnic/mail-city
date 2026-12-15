/**
 * Web access end to end: the built app serves itself over HTTPS; a browser with the device
 * certificate and a (virtual) passkey signs in and gets the phone layout. A browser without the
 * certificate gets nothing at all.
 * Run with `pnpm test:e2e` after `pnpm build`.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { _electron as electron, chromium, type Browser, type ElectronApplication, type Page } from 'playwright'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDeviceCa, issueServerCert } from '../../src/main/web/pki'
import type {} from '../../src/preload/index.d' // window.mail typings

let app: ElectronApplication
let page: Page
let browser: Browser
let userData: string
let port = 0

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port
      s.close(() => resolve(p))
    })
    s.on('error', reject)
  })
}

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'mail-city-web-e2e-'))
  app = await electron.launch({
    args: [join(process.cwd(), 'out/main/index.js'), '--no-sandbox', '--password-store=basic', `--user-data-dir=${userData}`],
    env: { ...process.env, NODE_ENV: 'production', MAIL_CITY_E2E: '1' },
    timeout: 60_000
  })
  page = await app.firstWindow({ timeout: 60_000 })
  await page.waitForLoadState('domcontentloaded')
  // CI installs Playwright's Chromium; elsewhere point PW_CHROMIUM at an existing Chromium binary.
  browser = await chromium.launch(process.env['PW_CHROMIUM'] ? { executablePath: process.env['PW_CHROMIUM'] } : {})
}, 90_000)

afterAll(async () => {
  await browser?.close().catch(() => {})
  await Promise.race([app?.close(), new Promise((r) => setTimeout(r, 10_000))])
  try {
    app?.process().kill()
  } catch {
    /* already gone */
  }
  try {
    rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  } catch {
    /* harmless */
  }
}, 30_000)

describe('Web access', () => {
  it('serves the app only to a device with its certificate and passkey', async () => {
    // A certificate for "localhost" stands in for Let's Encrypt.
    const testCa = createDeviceCa('E2E server CA')
    const tls = issueServerCert(testCa, ['localhost'])
    const certFile = join(userData, 'server.crt')
    const keyFile = join(userData, 'server.key')
    writeFileSync(certFile, tls.certPem)
    writeFileSync(keyFile, tls.keyPem)
    port = await freePort()
    // CI has no OS keyring; let the vault use Electron's test-only plain-text store.
    await app.evaluate(({ safeStorage }) => {
      if (process.platform === 'linux' && !safeStorage.isEncryptionAvailable()) safeStorage.setUsePlainTextEncryption(true)
    })

    await page.evaluate((s) => window.mail.invoke('web.settings.set', s), { enabled: true, domain: 'localhost', port, certMode: 'files', certFile, keyFile })
    await expect
      .poll(
        async () => {
          const st = await page.evaluate(() => window.mail.invoke('web.status'))
          return st.running ? 'running' : (st.error ?? st.busy ?? 'stopped')
        },
        { timeout: 20_000 }
      )
      .toBe('running')

    const added = await page.evaluate(() => window.mail.invoke('web.devices.add', { name: 'Test phone' }))
    const p12Path = join(userData, 'phone.p12')
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as typeof dialog.showSaveDialog
    }, p12Path)
    const saved = await page.evaluate((id) => window.mail.invoke('web.devices.saveFile', { id }), added.device.id)
    expect(saved.ok).toBe(true)

    // Without the certificate the handshake fails: no page, not even a login form.
    const stranger = await browser.newContext({ ignoreHTTPSErrors: true })
    const strangerPage = await stranger.newPage()
    await expect(strangerPage.goto(`https://localhost:${port}/`)).rejects.toThrow()
    await stranger.close()

    const ctx = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width: 390, height: 844 },
      clientCertificates: [{ origin: `https://localhost:${port}`, pfx: readFileSync(p12Path), passphrase: added.password }]
    })
    const phone = await ctx.newPage()
    const cdp = await ctx.newCDPSession(phone)
    await cdp.send('WebAuthn.enable')
    await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } })

    await phone.goto(`https://localhost:${port}/`)
    await expect.poll(() => phone.url()).toContain('/login')
    await expect.poll(() => phone.getByText('Device: Test phone').count(), { timeout: 10_000 }).toBe(1)
    await phone.getByRole('button', { name: 'Create passkey' }).click()
    await phone.waitForURL(`https://localhost:${port}/`, { timeout: 15_000 }).catch(async (e) => {
      throw new Error(`${e.message}\nPage says: ${await phone.locator('#error').textContent()} | ${await phone.locator('#message').textContent()}`)
    })

    // The real app, in its phone layout, talking to the PC over HTTPS.
    await expect.poll(() => phone.getByText('No accounts yet').count(), { timeout: 20_000 }).toBe(1)
    expect(await phone.evaluate(() => window.mail.platform)).toBe('web')
    const blocked = await phone.evaluate(() => (window.mail.invoke as (c: string, i: unknown) => Promise<unknown>)('backup.export', { passphrase: 'x' }).then(() => 'ran', (e: Error) => e.message))
    expect(blocked).toMatch(/not available/)

    const devices = await page.evaluate(() => window.mail.invoke('web.devices.list'))
    expect(devices[0]?.hasPasskey).toBe(true)
    await ctx.close()
  }, 120_000)
})
