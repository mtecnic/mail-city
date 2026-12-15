/**
 * The printable page for one or more emails. Bodies arrive already sanitized (DOMPurify in
 * the renderer); everything else here is escaped. The page is static: a strict CSP and no
 * scripts, since it is loaded into a hidden window only to be printed or saved as PDF.
 */
export interface PrintAddress {
  name: string
  address: string
}

export interface PrintMessage {
  subject: string
  from: PrintAddress
  to: PrintAddress[]
  cc: PrintAddress[]
  date: string
  /** Sanitized HTML body. */
  bodyHtml: string
  attachments: string[]
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}

const person = (a: PrintAddress) => (a.name ? `${escapeHtml(a.name)} &lt;${escapeHtml(a.address)}&gt;` : escapeHtml(a.address))
const list = (l: PrintAddress[]) => l.map(person).join(', ')

function formatDate(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

/**
 * `mode: 'conversation'` keeps one subject on top and separates messages with a rule;
 * `'separate'` starts every message on a new page with its own subject.
 */
export function buildPrintHtml(messages: PrintMessage[], opts: { title: string; mode: 'conversation' | 'separate' }): string {
  const conversation = opts.mode === 'conversation'
  const blocks = messages.map((m, i) => {
    const rows = [
      `<tr><th>From</th><td>${person(m.from)}</td></tr>`,
      m.to.length ? `<tr><th>To</th><td>${list(m.to)}</td></tr>` : '',
      m.cc.length ? `<tr><th>Cc</th><td>${list(m.cc)}</td></tr>` : '',
      `<tr><th>Date</th><td>${escapeHtml(formatDate(m.date))}</td></tr>`,
      m.attachments.length ? `<tr><th>Attachments</th><td>${m.attachments.map(escapeHtml).join(', ')}</td></tr>` : ''
    ].join('')
    const cls = i === 0 ? 'msg' : conversation ? 'msg next' : 'msg page'
    return `<section class="${cls}">${conversation ? '' : `<h1>${escapeHtml(m.subject || '(no subject)')}</h1>`}<table class="hdr">${rows}</table><div class="body">${m.bodyHtml}</div></section>`
  })
  const top = conversation ? `<h1>${escapeHtml(messages[0]?.subject || opts.title || '(no subject)')}</h1>${messages.length > 1 ? `<p class="count">${messages.length} messages</p>` : ''}` : ''
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob: https: http:; style-src 'unsafe-inline'; font-src data:;">
<title>${escapeHtml(opts.title)}</title>
<style>
  @page { margin: 16mm 14mm; }
  html, body { margin: 0; background: #fff; color: #111; font: 11pt/1.45 'Segoe UI', system-ui, sans-serif; }
  h1 { font-size: 15pt; margin: 0 0 4px; }
  .count { color: #555; margin: 0 0 10px; font-size: 9.5pt; }
  .hdr { border-collapse: collapse; margin: 6px 0 10px; font-size: 9.5pt; }
  .hdr th { text-align: left; color: #555; font-weight: 600; padding: 1px 12px 1px 0; vertical-align: top; white-space: nowrap; }
  .hdr td { padding: 1px 0; word-break: break-word; }
  .msg.next { border-top: 1px solid #bbb; margin-top: 14px; padding-top: 10px; }
  .msg.page { break-before: page; }
  .body { word-break: break-word; }
  .body img { max-width: 100%; height: auto; }
  .body table { max-width: 100%; }
  .body pre { white-space: pre-wrap; }
  .body blockquote { border-left: 2px solid #bbb; margin: 6px 0; padding-left: 10px; color: #444; }
  a { color: #1a4fd6; }
</style></head><body>${top}${blocks.join('')}</body></html>`
}
