/**
 * Where the renderer is running: the desktop app (Electron preload bridge) or a browser signed in
 * over web access, where `window.mail` comes from /web-bridge.js and talks HTTPS to the PC.
 */
import { useEffect, useState } from 'react'

type WebBridge = NonNullable<Window['mail']['web']>

export const isWeb: boolean = typeof window !== 'undefined' && window.mail?.platform === 'web'

export function webBridge(): WebBridge | null {
  return isWeb ? (window.mail.web ?? null) : null
}

const NARROW = '(max-width: 767px)'

/** Phone-sized window: one pane at a time, sidebar as a drawer, full-screen composer. */
export function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && !!window.matchMedia?.(NARROW).matches)
  useEffect(() => {
    const mq = window.matchMedia?.(NARROW)
    if (!mq) return
    const h = () => setNarrow(mq.matches)
    h()
    mq.addEventListener('change', h)
    return () => mq.removeEventListener('change', h)
  }, [])
  return narrow
}

/** Open an attachment: in the browser it opens in a new tab (images, PDFs) or downloads. */
export function openAttachmentInBrowser(id: string, download = false): void {
  const web = webBridge()
  if (!web) return
  const url = web.attachmentUrl(id, download)
  if (download) {
    const a = document.createElement('a')
    a.href = url
    a.download = ''
    a.rel = 'noopener'
    document.body.appendChild(a)
    a.click()
    a.remove()
  } else {
    window.open(url, '_blank', 'noopener')
  }
}

/** Pick files with the browser's file chooser. */
export function pickFiles(): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = true
    input.style.display = 'none'
    input.addEventListener('change', () => {
      resolve([...(input.files ?? [])])
      input.remove()
    })
    input.addEventListener('cancel', () => {
      resolve([])
      input.remove()
    })
    document.body.appendChild(input)
    input.click()
  })
}

/** Print HTML in the browser through a hidden frame (the print dialog also offers Save as PDF). */
export function printInBrowser(html: string): void {
  const frame = document.createElement('iframe')
  frame.setAttribute('aria-hidden', 'true')
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden'
  frame.srcdoc = html
  frame.onload = () => {
    try {
      frame.contentWindow?.focus()
      frame.contentWindow?.print()
    } finally {
      setTimeout(() => frame.remove(), 60_000)
    }
  }
  document.body.appendChild(frame)
}

/** Open a web link: a new browser tab over web access, the default browser on the PC otherwise. */
export function openExternal(url: string, invokeDesktop: (url: string) => Promise<unknown>): void {
  if (!/^https?:/i.test(url)) return
  if (isWeb) window.open(url, '_blank', 'noopener,noreferrer')
  else void invokeDesktop(url).catch(() => {})
}
