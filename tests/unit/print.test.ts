import { describe, it, expect } from 'vitest'
import { buildPrintHtml, escapeHtml, type PrintMessage } from '@renderer/lib/printDoc'

const msg = (over: Partial<PrintMessage> = {}): PrintMessage => ({
  subject: 'Quarterly <numbers>',
  from: { name: 'Alice "A" Smith', address: 'alice@example.com' },
  to: [{ name: '', address: 'me@example.com' }],
  cc: [],
  date: '2026-12-01T10:00:00Z',
  bodyHtml: '<p>Hello <b>there</b></p>',
  attachments: ['report<1>.pdf'],
  ...over
})

describe('printable page', () => {
  it('escapes header fields but keeps the sanitized body as HTML', () => {
    const html = buildPrintHtml([msg()], { title: 'Quarterly <numbers>', mode: 'conversation' })
    expect(html).toContain('<h1>Quarterly &lt;numbers&gt;</h1>')
    expect(html).toContain('Alice &quot;A&quot; Smith &lt;alice@example.com&gt;')
    expect(html).toContain('report&lt;1&gt;.pdf')
    expect(html).toContain('<p>Hello <b>there</b></p>')
    expect(html).not.toContain('<numbers>')
  })

  it('has no scripts and a strict content policy', () => {
    const html = buildPrintHtml([msg()], { title: 't', mode: 'separate' })
    expect(html).toContain("default-src 'none'")
    expect(html).not.toMatch(/<script/i)
    expect(html).not.toMatch(/script-src/)
  })

  it('separates a conversation with rules and separate messages with page breaks', () => {
    const conv = buildPrintHtml([msg(), msg({ subject: 'Re: Quarterly' })], { title: 'x', mode: 'conversation' })
    expect(conv.match(/<h1>/g)).toHaveLength(1)
    expect(conv).toContain('2 messages')
    expect(conv).toContain('class="msg next"')
    expect(conv).not.toContain('class="msg page"')
    const sep = buildPrintHtml([msg(), msg({ subject: 'Other' })], { title: 'x', mode: 'separate' })
    expect(sep.match(/<h1>/g)).toHaveLength(2)
    expect(sep).toContain('class="msg page"')
  })

  it('leaves out empty Cc and attachment rows', () => {
    const html = buildPrintHtml([msg({ attachments: [] })], { title: 't', mode: 'conversation' })
    expect(html).not.toContain('<th>Cc</th>')
    expect(html).not.toContain('<th>Attachments</th>')
    expect(escapeHtml(`<&>"'`)).toBe('&lt;&amp;&gt;&quot;&#39;')
  })
})
