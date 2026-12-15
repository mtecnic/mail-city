/**
 * Print or save as PDF: fetch each message (downloading bodies if needed), sanitize it the
 * same way the reading pane does, build one static page and hand it to the main process.
 */
import { isWeb, printInBrowser } from '@renderer/lib/platform'
import { useCallback, useMemo } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { invoke } from '@renderer/lib/api'
import { sanitizeEmailHtml, textToHtml } from '@renderer/lib/sanitize'
import { buildPrintHtml, type PrintMessage } from '@renderer/lib/printDoc'
import { toast, dismissToast } from '@renderer/components/toast'

export interface PrintOptions {
  pdf?: boolean
  /** One conversation (single heading, rules between) or separate messages (page breaks). */
  mode: 'conversation' | 'separate'
}

export function usePrint() {
  const qc = useQueryClient()

  const print = useCallback(
    async (ids: string[], opts: PrintOptions) => {
      if (!ids.length) return
      const progress = toast({ text: ids.length > 1 ? `Preparing ${ids.length} messages…` : 'Preparing…', duration: 0 })
      try {
        const settings = await qc.fetchQuery({ queryKey: ['settings'], queryFn: () => invoke('settings.get') })
        const allowRemoteImages = settings.privacy.loadRemoteImages === 'always'
        const details = await Promise.all(ids.map((id) => invoke('messages.get', { id, fetchBody: true })))
        if (opts.mode === 'conversation') details.sort((a, b) => a.date.localeCompare(b.date))
        const pages: PrintMessage[] = []
        for (const d of details) {
          const cid: Record<string, string> = {}
          for (const a of d.attachments.filter((x) => x.isInline && x.contentId)) {
            const url = await invoke('attachments.dataUrl', { id: a.id }).catch(() => null)
            if (url) cid[a.contentId!] = url
          }
          const bodyHtml = d.textHtml ? sanitizeEmailHtml(d.textHtml, { cid, allowRemoteImages }).html : textToHtml(d.textPlain ?? '')
          pages.push({ subject: d.subject, from: d.from, to: d.to, cc: d.cc, date: d.date, bodyHtml, attachments: d.attachments.filter((a) => !a.isInline).map((a) => a.filename) })
        }
        const title = details[0]?.subject || 'Message'
        const html = buildPrintHtml(pages, { title, mode: opts.mode })
        dismissToast(progress)
        if (isWeb) {
          // The browser's print dialog also offers "Save as PDF".
          printInBrowser(html)
        } else if (opts.pdf) {
          const r = await invoke('print.pdf', { html, title })
          if (r.ok) toast({ kind: 'success', text: `Saved ${r.path}` })
          else if (r.error && r.error !== 'cancelled') toast({ kind: 'error', text: `Couldn’t save the PDF: ${r.error}` })
        } else {
          const r = await invoke('print.html', { html, title })
          if (!r.ok && r.error && r.error !== 'cancelled') toast({ kind: 'error', text: `Couldn’t print: ${r.error}` })
        }
      } catch (e) {
        dismissToast(progress)
        toast({ kind: 'error', text: `Couldn’t print: ${e instanceof Error ? e.message : String(e)}` })
      }
    },
    [qc]
  )

  /** Every message of a conversation, each once, oldest first. */
  const printConversation = useCallback(
    async (threadId: string, preferId: string, opts: { pdf?: boolean } = {}) => {
      const items = await invoke('messages.thread', { threadId, preferId })
      await print(
        items.map((m) => m.id),
        { mode: 'conversation', pdf: opts.pdf }
      )
    },
    [print]
  )

  return useMemo(() => ({ print, printConversation }), [print, printConversation])
}
