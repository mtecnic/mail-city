/**
 * Printing and PDF export for emails. The renderer prepares a static, sanitized page; here it
 * is loaded into a hidden window with JavaScript disabled and no preload, then printed or
 * saved. The window and its temporary file are always cleaned up.
 */
import { BrowserWindow, dialog, type WebContents } from 'electron'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

async function withPrintWindow<T>(html: string, fn: (wc: WebContents) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'mail-city-print-'))
  const file = join(dir, 'message.html')
  await writeFile(file, html, 'utf8')
  const win = new BrowserWindow({
    show: false,
    webPreferences: { javascript: false, sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false }
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (e) => e.preventDefault())
  try {
    // Resolves after the load event, i.e. once images have loaded or failed.
    await win.loadFile(file)
    return await fn(win.webContents)
  } finally {
    win.destroy()
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/** A file name from a subject: no path characters, not too long. */
export function pdfFileName(title: string): string {
  const base = title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)
  return `${base || 'message'}.pdf`
}

export function printHtml(html: string): Promise<{ ok: boolean; error?: string }> {
  return withPrintWindow(
    html,
    (wc) =>
      new Promise((resolve) =>
        wc.print({ silent: false, printBackground: false }, (ok, reason) => resolve(ok ? { ok: true } : { ok: false, error: reason || 'cancelled' }))
      )
  )
}

export async function savePdf(html: string, title: string, parent: BrowserWindow | null): Promise<{ ok: boolean; path?: string; error?: string }> {
  const opts = { defaultPath: pdfFileName(title), filters: [{ name: 'PDF', extensions: ['pdf'] }] }
  const r = parent ? await dialog.showSaveDialog(parent, opts) : await dialog.showSaveDialog(opts)
  if (r.canceled || !r.filePath) return { ok: false, error: 'cancelled' }
  const target = r.filePath
  const pdf = await withPrintWindow(html, (wc) => wc.printToPDF({ printBackground: false }))
  await writeFile(target, pdf)
  return { ok: true, path: target }
}
