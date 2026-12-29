import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { Kernel } from '@kernel/index'
import { plainCipher } from '@kernel/accounts/SecretStore'
import type { HeaderRecord } from '@kernel/providers/ImapProvider'
import { normalizeSubject } from '@kernel/mail/threading'

function header(uid: number, over: Partial<HeaderRecord> & { envelope?: Partial<HeaderRecord['envelope']> } = {}): HeaderRecord {
  return {
    uid,
    modseq: undefined,
    flags: new Set(),
    labels: undefined,
    threadId: undefined,
    size: 1000,
    internalDate: new Date('2026-01-01T00:00:00Z'),
    bodyStructure: undefined,
    headers: {},
    ...over,
    envelope: {
      date: new Date('2026-01-01T00:00:00Z'),
      subject: 'Hello',
      messageId: `<m${uid}@test>`,
      from: [{ name: 'Alice', address: 'alice@test' }],
      to: [{ name: '', address: 'me@test' }],
      ...over.envelope
    }
  }
}

describe('MessageStore', () => {
  let k: Kernel
  let accountId: string
  let inboxId: string
  beforeEach(() => {
    k = new Kernel({ dataDir: '/tmp', dbPath: ':memory:', cipher: plainCipher, autoSync: false })
    accountId = k.accounts.create({
      type: 'imap',
      email: 'me@test',
      displayName: 'Me',
      imap: { host: 'x', port: 993, tls: 'tls' },
      smtp: { host: 'x', port: 587, tls: 'starttls' },
      auth: { type: 'password', password: 'p' }
    }).id
    inboxId = k.store.upsertFolder({ id: 'fld_inbox', accountId, path: 'INBOX', name: 'Inbox', delimiter: '/', specialUse: 'inbox', subscribed: true, sortOrder: 0 }).id
  })
  afterEach(async () => k.shutdown())

  it('normalizes subjects', () => {
    expect(normalizeSubject('Re: RE: Fwd: [list] Hello  world')).toBe('hello world')
    expect(normalizeSubject('AW: Re[2]: Test')).toBe('test')
  })

  it('upserts headers, threads replies and lists newest first', () => {
    const a = k.store.upsertHeader(accountId, inboxId, header(1))
    const b = k.store.upsertHeader(accountId, inboxId, header(2, { envelope: { subject: 'Re: Hello', inReplyTo: '<m1@test>', date: new Date('2026-01-02T00:00:00Z') } }))
    const c = k.store.upsertHeader(accountId, inboxId, header(3, { envelope: { subject: 'Other', date: new Date('2026-01-03T00:00:00Z') } }))
    expect(a.isNew && b.isNew && c.isNew).toBe(true)
    const ma = k.store.getMessage(a.id)!
    const mb = k.store.getMessage(b.id)!
    expect(mb.threadId).toBe(ma.threadId)
    expect(k.store.getMessage(c.id)!.threadId).not.toBe(ma.threadId)

    const list = k.store.list({ folderId: inboxId })
    expect(list.map((m) => m.uid)).toEqual([3, 2, 1])
    expect(list[1]!.threadCount).toBe(2)
    expect(list[1]!.threadUnread).toBe(2)

    // Re-upserting the same UID only updates flags.
    const again = k.store.upsertHeader(accountId, inboxId, header(1, { flags: new Set(['\\Seen']) }))
    expect(again.isNew).toBe(false)
    expect(k.store.getMessage(a.id)!.flags.seen).toBe(true)
  })

  it('unified inbox query spans accounts and respects unread filter', () => {
    k.store.upsertHeader(accountId, inboxId, header(1))
    k.store.upsertHeader(accountId, inboxId, header(2, { flags: new Set(['\\Seen']) }))
    expect(k.store.list({ specialUse: 'inbox' })).toHaveLength(2)
    expect(k.store.list({ specialUse: 'inbox', unreadOnly: true })).toHaveLength(1)
    k.store.refreshFolderCounts(inboxId)
    expect(k.store.getFolder(inboxId)!.unreadCount).toBe(1)
    expect(k.store.unreadTotal()).toBe(1)
  })

  it('local flag/move/delete go through MessageService and queue ops', () => {
    const trash = k.store.upsertFolder({ id: 'fld_trash', accountId, path: 'Trash', name: 'Trash', delimiter: '/', specialUse: 'trash', subscribed: true, sortOrder: 1 })
    const { id } = k.store.upsertHeader(accountId, inboxId, header(5))
    k.mail.markRead([id])
    expect(k.store.getMessage(id)!.flags.seen).toBe(true)
    k.mail.delete([id])
    expect(k.store.getMessage(id)!.folderId).toBe(trash.id)
    expect(k.store.getMessage(id)!.uid).toBeLessThan(0)
    expect(k.sync.ops.pendingCount(accountId)).toBe(2)
    expect(k.sync.ops.next(accountId)!.kind).toBe('setFlags')
  })

  it('shows each email once in a conversation when Gmail stores it in several folders', () => {
    const allMail = k.store.upsertFolder({ id: 'fld_all', accountId, path: '[Gmail]/All Mail', name: 'All Mail', delimiter: '/', specialUse: 'all', subscribed: true, sortOrder: 5 }).id
    const sent = k.store.upsertFolder({ id: 'fld_sent', accountId, path: '[Gmail]/Sent Mail', name: 'Sent Mail', delimiter: '/', specialUse: 'sent', subscribed: true, sortOrder: 2 }).id
    const gm = { threadId: '777' }
    // The original: in INBOX and All Mail. The reply: in Sent and All Mail.
    const aInbox = k.store.upsertHeader(accountId, inboxId, header(1, { ...gm, envelope: { messageId: '<a@x>' } }))
    const aAll = k.store.upsertHeader(accountId, allMail, header(50, { ...gm, envelope: { messageId: '<a@x>' } }))
    const bSent = k.store.upsertHeader(accountId, sent, header(3, { ...gm, flags: new Set(['\\Seen']), envelope: { messageId: '<b@x>', subject: 'Re: Hello', date: new Date('2026-01-02T00:00:00Z') } }))
    k.store.upsertHeader(accountId, allMail, header(51, { ...gm, flags: new Set(['\\Seen']), envelope: { messageId: '<b@x>', subject: 'Re: Hello', date: new Date('2026-01-02T00:00:00Z') } }))

    expect(k.mail.thread('gm:777').map((m) => m.id)).toEqual([aInbox.id, bSent.id])
    // The copy the user opened always wins its group.
    expect(k.mail.thread('gm:777', aAll.id).map((m) => m.id)).toEqual([aAll.id, bSent.id])
    // Counts are emails, not stored copies.
    const row = k.store.list({ folderId: inboxId })[0]!
    expect(row.threadCount).toBe(2)
    expect(row.threadUnread).toBe(1)
  })

  it('archiving into a folder that already holds the copy replaces it instead of colliding', () => {
    const allMail = k.store.upsertFolder({ id: 'fld_all', accountId, path: '[Gmail]/All Mail', name: 'All Mail', delimiter: '/', specialUse: 'all', subscribed: true, sortOrder: 5 }).id
    const moved = k.store.upsertHeader(accountId, inboxId, header(9, { envelope: { messageId: '<c@x>' } }))
    k.store.upsertHeader(accountId, allMail, header(60, { envelope: { messageId: '<c@x>' } }))
    expect(() => k.store.moveLocal(moved.id, allMail, 60)).not.toThrow()
    const copies = k.store.list({ folderId: allMail })
    expect(copies.map((m) => m.id)).toEqual([moved.id])
    expect(k.store.getMessage(moved.id)!.uid).toBe(60)
  })

  it('groups the list into one row per conversation, newest message first, across pages', () => {
    const d = (n: number) => new Date(Date.UTC(2026, 0, n))
    // Thread A: three inbox messages (two unread). Thread B: one. A Sent reply to A is outside the inbox.
    const sent = k.store.upsertFolder({ id: 'fld_sent', accountId, path: 'Sent', name: 'Sent', delimiter: '/', specialUse: 'sent', subscribed: true, sortOrder: 2 }).id
    const a1 = k.store.upsertHeader(accountId, inboxId, header(1, { flags: new Set(['\\Seen']), envelope: { messageId: '<a1@x>', date: d(1) } }))
    const a2 = k.store.upsertHeader(accountId, inboxId, header(2, { envelope: { messageId: '<a2@x>', subject: 'Re: Hello', inReplyTo: '<a1@x>', date: d(3) } }))
    const b1 = k.store.upsertHeader(accountId, inboxId, header(3, { flags: new Set(['\\Flagged']), envelope: { messageId: '<b1@x>', subject: 'Other', date: d(4) } }))
    const a3 = k.store.upsertHeader(accountId, inboxId, header(4, { envelope: { messageId: '<a3@x>', subject: 'Re: Hello', inReplyTo: '<a2@x>', date: d(5) } }))
    k.store.upsertHeader(accountId, sent, header(5, { flags: new Set(['\\Seen']), envelope: { messageId: '<a4@x>', subject: 'Re: Hello', inReplyTo: '<a3@x>', date: d(6) } }))

    // Ungrouped: one row per message, as before.
    expect(k.store.list({ specialUse: 'inbox' })).toHaveLength(4)

    const rows = k.store.list({ specialUse: 'inbox', threads: true })
    expect(rows.map((m) => m.id)).toEqual([a3.id, b1.id])
    const ids = (m: (typeof rows)[number]) => m.conversation!.members.map((x) => x.id)
    expect(ids(rows[0]!)).toEqual([a3.id, a2.id, a1.id])
    expect(rows[0]!.conversation).toMatchObject({ unread: 2, flagged: false })
    expect(rows[0]!.conversation!.members.every((x) => x.folderId === inboxId)).toBe(true)
    expect(rows[0]!.threadCount).toBe(4)
    expect(ids(rows[1]!)).toEqual([b1.id])
    expect(rows[1]!.conversation).toMatchObject({ unread: 1, flagged: true })

    // Paging by date never brings a conversation back with an older message.
    const page1 = k.store.list({ specialUse: 'inbox', threads: true, limit: 1 })
    expect(page1.map((m) => m.id)).toEqual([a3.id])
    const page2 = k.store.list({ specialUse: 'inbox', threads: true, limit: 1, before: page1[0]!.date })
    expect(page2.map((m) => m.id)).toEqual([b1.id])
    expect(k.store.list({ specialUse: 'inbox', threads: true, limit: 1, before: page2[0]!.date })).toEqual([])

    // Filters apply before grouping: unread-only shows the newest unread message of each thread.
    const unread = k.store.list({ specialUse: 'inbox', threads: true, unreadOnly: true })
    expect(unread.map((m) => m.id)).toEqual([a3.id, b1.id])
    expect(ids(unread[0]!)).toEqual([a3.id, a2.id])
  })

  it('groups Gmail copies of one email into a single conversation row', () => {
    const work = k.store.upsertFolder({ id: 'fld_work', accountId, path: 'Work', name: 'Work', delimiter: '/', subscribed: true, sortOrder: 3 }).id
    const gm = { threadId: '888' }
    const inbox = k.store.upsertHeader(accountId, inboxId, header(1, { ...gm, envelope: { messageId: '<g@x>' } }))
    k.store.upsertHeader(accountId, work, header(2, { ...gm, envelope: { messageId: '<g@x>' } }))
    // Across folders (no folder filter) the two stored copies are one email in one row.
    const rows = k.store.list({ threads: true })
    expect(rows).toHaveLength(1)
    expect(rows[0]!.conversation!.members.map((x) => x.id)).toEqual([rows[0]!.id])
    expect(k.store.list({ folderId: inboxId, threads: true }).map((m) => m.id)).toEqual([inbox.id])
  })
})
