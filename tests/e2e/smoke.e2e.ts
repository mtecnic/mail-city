/**
 * Playwright-Electron smoke test: boots the built app against a temp profile,
 * checks the welcome screen, settings navigation and the add-account wizard.
 * Run with `pnpm test:e2e` (needs `pnpm build` first; uses xvfb on Linux CI).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { _electron as electron, type ElectronApplication, type Page } from 'playwright'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let app: ElectronApplication
let page: Page
let userData: string

beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), 'mail-city-e2e-'))
  app = await electron.launch({
    args: [join(process.cwd(), 'out/main/index.js'), '--no-sandbox', `--user-data-dir=${userData}`],
    env: { ...process.env, NODE_ENV: 'production', MAIL_CITY_E2E: '1' },
    timeout: 60_000
  })
  page = await app.firstWindow({ timeout: 60_000 })
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') console.error(`[renderer ${m.type()}] ${m.text()}`)
  })
  page.on('pageerror', (e) => console.error(`[renderer pageerror] ${e.message}`))
  await page.waitForLoadState('domcontentloaded')
}, 90_000)

afterAll(async () => {
  await Promise.race([app?.close(), new Promise((r) => setTimeout(r, 10_000))])
  try {
    app?.process().kill()
  } catch {
    /* already gone */
  }
  try {
    rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  } catch {
    /* Electron may still be flushing its profile; a leftover temp dir is harmless */
  }
}, 30_000)

describe('Mail City smoke', () => {
  it('shows the welcome screen on first run', async () => {
    await expect.poll(() => page.locator('text=Welcome to Mail City').count(), { timeout: 20_000 }).toBeGreaterThan(0)
    expect(await page.title()).toBe('Mail City')
  })

  it('opens the add-account wizard and discovers Gmail settings offline', async () => {
    await page.getByRole('button', { name: 'Add your first account' }).click()
    await page.getByPlaceholder('you@example.com').fill('someone@gmail.com')
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect.poll(() => page.locator('text=Google (Gmail / Workspace)').count(), { timeout: 20_000 }).toBeGreaterThan(0)
    await page.getByRole('button', { name: 'Close' }).click()
    await expect.poll(() => page.locator('text=Google (Gmail / Workspace)').count()).toBe(0)
  })

  it('navigates settings sections', async () => {
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    for (const section of ['AI', 'MCP / agents', 'Rules', 'Contacts', 'General']) {
      await page.getByRole('button', { name: section, exact: true }).click()
    }
    await expect.poll(() => page.locator('text=Check for updates').count()).toBeGreaterThan(0)
    await page.getByText('Back to mail').click()
  })

  it('exposes the typed IPC bridge but not Node', async () => {
    const result = await page.evaluate(() => ({ hasMail: typeof (window as unknown as { mail?: unknown }).mail === 'object', hasRequire: typeof (window as unknown as { require?: unknown }).require, hasProcess: typeof (window as unknown as { process?: unknown }).process }))
    expect(result).toEqual({ hasMail: true, hasRequire: 'undefined', hasProcess: 'undefined' })
    const version = await page.evaluate(() => (window as unknown as { mail: { invoke: (c: string) => Promise<{ version: string }> } }).mail.invoke('app.version'))
    expect(version.version).toMatch(/^\d+\.\d+\.\d+/)
  })

  it('resizes the sidebar by dragging its edge and remembers the width after a reload', async () => {
    const aside = page.locator('aside').first()
    const before = await aside.evaluate((el) => (el as HTMLElement).offsetWidth)
    const handle = page.getByRole('separator', { name: 'Sidebar width' })
    const box = (await handle.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + 80)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 + 100, box.y + 80, { steps: 5 })
    await page.mouse.up()
    const after = await aside.evaluate((el) => (el as HTMLElement).offsetWidth)
    expect(after).toBeGreaterThan(before + 60)
    await page.reload()
    await expect.poll(() => page.locator('text=Welcome to Mail City').count(), { timeout: 20_000 }).toBeGreaterThan(0)
    expect(await page.locator('aside').first().evaluate((el) => (el as HTMLElement).offsetWidth)).toBe(after)
  })

  it('opens the shortcut sheet with ? and closes dialogs with Escape', async () => {
    await page.locator('body').click({ position: { x: 600, y: 10 } })
    await page.keyboard.press('?')
    await expect.poll(() => page.getByRole('dialog', { name: 'Keyboard shortcuts' }).count()).toBe(1)
    await page.keyboard.press('Escape')
    await expect.poll(() => page.getByRole('dialog').count()).toBe(0)
    await page.getByRole('button', { name: 'Add your first account' }).click()
    await expect.poll(() => page.getByRole('dialog', { name: 'Add account' }).count()).toBe(1)
    await page.keyboard.press('Escape')
    await expect.poll(() => page.getByRole('dialog').count()).toBe(0)
  })

  it('draws its own title bar with the five menus and hides the native menu bar', async () => {
    const bar = page.locator('header').first()
    for (const m of ['File', 'Edit', 'View', 'Message', 'Help']) {
      await expect.poll(() => bar.getByRole('button', { name: m, exact: true }).count()).toBe(1)
    }
    const native = await app.evaluate(({ BrowserWindow, Menu }) => ({
      menuBarVisible: BrowserWindow.getAllWindows()[0]!.isMenuBarVisible(),
      topLevel: Menu.getApplicationMenu()?.items.map((i) => i.label) ?? []
    }))
    expect(native.menuBarVisible).toBe(false)
    expect(native.topLevel).toEqual(['File', 'Edit', 'View', 'Message', 'Help'])
  })
})
