/**
 * Local message persistence shared by the sync engine (writes) and the
 * MessageService (reads + optimistic updates).
 */
import { and, desc, eq, gt, inArray, isNull, like, lt, or, sql } from 'drizzle-orm'
import type { DB } from '../db'
import { attachments, folders, messageBodies, messages, type Address, type FolderRow, type MessageFlags, type MessageRow } from '../db/schema'
import type { HeaderRecord } from '../providers/ImapProvider'
import { toAddresses } from './addresses'
import { flagsFromSet } from './flags'
import { listAttachments, hasRealAttachments } from './bodystructure'
import { assignThread, normalizeSubject } from './threading'
import { newId } from '../utils/ids'

/**
 * Which copy of an email to show when the same message is stored in several folders
 * (Gmail keeps one message in INBOX, All Mail, Important and every label). Lower wins.
 */
const FOLDER_RANK: Record<string, number> = { inbox: 0, sent: 1, drafts: 2, archive: 4, flagged: 5, important: 6, all: 7, junk: 8, trash: 9 }
const USER_FOLDER_RANK = 3
export function folderRank(specialUse: string | null | undefined): number {
  return specialUse ? (FOLDER_RANK[specialUse] ?? USER_FOLDER_RANK) : USER_FOLDER_RANK
}
/** The same ranking as SQL, for a folders table aliased as `alias`. */
export function folderRankSql(alias: string): string {
  return `CASE ${alias}.special_use ${Object.entries(FOLDER_RANK)
    .map(([k, v]) => `WHEN '${k}' THEN ${v}`)
    .join(' ')} ELSE ${USER_FOLDER_RANK} END`
}

export interface MessageListItem {
  id: string
  accountId: string
  folderId: string
  uid: number
  threadId: string | null
  subject: string
  from: Address
  to: Address[]
  date: string
  snippet: string
  flags: MessageFlags
  hasAttachments: boolean
  labels: string[]
  aiCategory: string | null
  aiPriority: number | null
  threadCount: number
  threadUnread: number
  snoozedUntil: string | null
  /** Grouped lists only: every matching message of the thread (newest first, each email once). */
  conversation?: { members: { id: string; folderId: string }[]; unread: number; flagged: boolean }
}

export interface ListMessagesQuery {
  accountId?: string
  folderId?: string
  specialUse?: string
  unreadOnly?: boolean
  flaggedOnly?: boolean
  /** ISO date cursor: return messages older than this. */
  before?: string
  limit?: number
  threadId?: string
  /** Only snoozed messages (the Snoozed view). */
  snoozedOnly?: boolean
  /** AI Focused view. */
  focusedOnly?: boolean
  /** One row per conversation: its newest matching message. */
  threads?: boolean
}

export class MessageStore {
  constructor(private readonly db: DB) {}

  // ---- folders ----------------------------------------------------------

  listFolders(accountId?: string): FolderRow[] {
    const q = this.db.select().from(folders)
    return (accountId ? q.where(eq(folders.accountId, accountId)) : q).all().sort((a, b) => a.sortOrder - b.sortOrder || a.path.localeCompare(b.path))
  }

  getFolder(id: string): FolderRow | undefined {
    return this.db.select().from(folders).where(eq(folders.id, id)).get()
  }

  folderByPath(accountId: string, path: string): FolderRow | undefined {
    return this.db
      .select()
      .from(folders)
      .where(and(eq(folders.accountId, accountId), eq(folders.path, path)))
      .get()
  }

  folderBySpecialUse(accountId: string, specialUse: string): FolderRow | undefined {
    return this.db
      .select()
      .from(folders)
      .where(and(eq(folders.accountId, accountId), eq(folders.specialUse, specialUse)))
      .get()
  }

  upsertFolder(row: typeof folders.$inferInsert): FolderRow {
    const existing = this.folderByPath(row.accountId, row.path)
    if (existing) {
      this.db
        .update(folders)
        .set({ name: row.name, delimiter: row.delimiter, specialUse: row.specialUse, subscribed: row.subscribed, sortOrder: row.sortOrder })
        .where(eq(folders.id, existing.id))
        .run()
      return this.getFolder(existing.id)!
    }
    this.db.insert(folders).values(row).run()
    return this.getFolder(row.id)!
  }

  updateFolder(id: string, patch: Partial<typeof folders.$inferInsert>): void {
    this.db.update(folders).set(patch).where(eq(folders.id, id)).run()
  }

  deleteFolder(id: string): void {
    this.db.delete(folders).where(eq(folders.id, id)).run()
  }

  /** Wipe cached messages for a folder (UIDVALIDITY change). */
  clearFolderMessages(folderId: string): void {
    this.dropFts(this.db.select({ id: messages.id }).from(messages).where(eq(messages.folderId, folderId)).all().map((r) => r.id))
    this.db.delete(messages).where(eq(messages.folderId, folderId)).run()
  }

  refreshFolderCounts(folderId: string): void {
    const r = this.db
      .select({
        total: sql<number>`count(*)`,
        unread: sql<number>`sum(case when json_extract(${messages.flags}, '$.seen') = 0 then 1 else 0 end)`
      })
      .from(messages)
      .where(eq(messages.folderId, folderId))
      .get()
    this.db
      .update(folders)
      .set({ totalCount: r?.total ?? 0, unreadCount: r?.unread ?? 0 })
      .where(eq(folders.id, folderId))
      .run()
  }

  // ---- messages ---------------------------------------------------------

  uidsInFolder(folderId: string): Map<number, string> {
    const rows = this.db.select({ uid: messages.uid, id: messages.id }).from(messages).where(eq(messages.folderId, folderId)).all()
    return new Map(rows.map((r) => [r.uid, r.id]))
  }

  maxUid(folderId: string): number {
    const r = this.db.select({ m: sql<number>`coalesce(max(${messages.uid}), 0)` }).from(messages).where(eq(messages.folderId, folderId)).get()
    return r?.m ?? 0
  }

  getMessage(id: string): MessageRow | undefined {
    return this.db.select().from(messages).where(eq(messages.id, id)).get()
  }

  getByUid(folderId: string, uid: number): MessageRow | undefined {
    return this.db
      .select()
      .from(messages)
      .where(and(eq(messages.folderId, folderId), eq(messages.uid, uid)))
      .get()
  }

  getBody(messageId: string) {
    return this.db.select().from(messageBodies).where(eq(messageBodies.messageId, messageId)).get()
  }

  getAttachments(messageId: string) {
    return this.db.select().from(attachments).where(eq(attachments.messageId, messageId)).all()
  }

  getAttachment(id: string) {
    return this.db.select().from(attachments).where(eq(attachments.id, id)).get()
  }

  /** Insert or update a header record from IMAP. Returns the message id and whether it was new. */
  upsertHeader(accountId: string, folderId: string, h: HeaderRecord): { id: string; isNew: boolean } {
    const existing = this.getByUid(folderId, h.uid)
    const flags = flagsFromSet(h.flags)
    const labels = h.labels ? [...h.labels] : []
    if (existing) {
      this.db.update(messages).set({ flags, labels }).where(eq(messages.id, existing.id)).run()
      return { id: existing.id, isNew: false }
    }
    const env = h.envelope
    const id = newId('msg')
    const from = toAddresses(env.from)[0] ?? { name: '', address: '' }
    const date = env.date ? new Date(env.date) : h.internalDate
    const validDate = Number.isNaN(date.getTime()) ? h.internalDate : date
    const attList = listAttachments(h.bodyStructure)
    const references = (h.headers['references'] ?? '')
      .split(/\s+/)
      .map((r) => r.trim())
      .filter(Boolean)
    const messageId = env.messageId?.trim() || null
    const inReplyTo = env.inReplyTo?.trim() || null
    const subject = env.subject ?? ''
    const threadId = assignThread(
      { id, messageId, inReplyTo, references, subject, gmThreadId: h.threadId ?? null, date: validDate },
      {
        byMessageId: (mid) => this.db.select({ t: messages.threadId }).from(messages).where(and(eq(messages.accountId, accountId), eq(messages.messageId, mid))).get()?.t ?? undefined,
        bySubject: (norm, newerThan) =>
          this.db
            .select({ t: messages.threadId, s: messages.subject })
            .from(messages)
            .where(and(eq(messages.accountId, accountId), gt(messages.date, newerThan.toISOString())))
            .orderBy(desc(messages.date))
            .limit(200)
            .all()
            .find((r) => normalizeSubject(r.s) === norm)?.t ?? undefined
      }
    )
    this.db
      .insert(messages)
      .values({
        id,
        accountId,
        folderId,
        uid: h.uid,
        messageId,
        threadId,
        gmThreadId: h.threadId ?? null,
        inReplyTo,
        references,
        subject,
        fromName: from.name,
        fromAddr: from.address,
        toList: toAddresses(env.to),
        ccList: toAddresses(env.cc),
        bccList: toAddresses(env.bcc),
        replyTo: toAddresses(env.replyTo),
        date: validDate.toISOString(),
        internalDate: h.internalDate.toISOString(),
        sizeBytes: h.size,
        flags,
        labels,
        snippet: '',
        hasAttachments: hasRealAttachments(attList),
        bodyState: 'headers',
        listUnsubscribe: h.headers['list-unsubscribe'] ?? null,
        listId: h.headers['list-id'] ?? null,
        createdAt: new Date().toISOString()
      })
      .run()
    if (attList.length) {
      this.db
        .insert(attachments)
        .values(attList.map((a) => ({ id: newId('att'), messageId: id, part: a.part, filename: a.filename, mimeType: a.mimeType, size: a.size, contentId: a.contentId, isInline: a.isInline })))
        .run()
    }
    this.indexFts(id, subject, from, [...toAddresses(env.to), ...toAddresses(env.cc)], null)
    return { id, isNew: true }
  }

  // ---- full-text index ------------------------------------------------------

  private indexFts(id: string, subject: string, from: Address, recipients: Address[], body: string | null): void {
    const fmt = (a: Address) => `${a.name} ${a.address}`.trim()
    this.db.run(sql`DELETE FROM messages_fts WHERE message_id = ${id}`)
    this.db.run(sql`INSERT INTO messages_fts (message_id, subject, from_text, to_text, body) VALUES (${id}, ${subject}, ${fmt(from)}, ${recipients.map(fmt).join(' ')}, ${body ?? ''})`)
  }

  private dropFts(ids: string[]): void {
    for (const id of ids) this.db.run(sql`DELETE FROM messages_fts WHERE message_id = ${id}`)
  }

  /** Which of `addresses` appear as sender or recipient in mail of these accounts (lower-cased). */
  addressesSeenIn(accountIds: string[], addresses: string[]): Set<string> {
    const want = [...new Set(addresses.map((a) => a.toLowerCase()))]
    const out = new Set<string>()
    if (!accountIds.length || !want.length) return out
    const rows = this.db
      .select({ from: messages.fromAddr, to: messages.toList, cc: messages.ccList })
      .from(messages)
      .where(and(inArray(messages.accountId, accountIds), or(inArray(messages.fromAddr, want), ...want.map((w) => like(messages.toList, `%${w.replace(/[%_]/g, '')}%`)), ...want.map((w) => like(messages.ccList, `%${w.replace(/[%_]/g, '')}%`)))))
      .limit(5000)
      .all()
    for (const r of rows) {
      const f = r.from.toLowerCase()
      if (want.includes(f)) out.add(f)
      for (const a of [...r.to, ...r.cc]) {
        const x = a.address.toLowerCase()
        if (want.includes(x)) out.add(x)
      }
    }
    return out
  }

  listByIds(ids: string[]): MessageListItem[] {
    if (!ids.length) return []
    const rows = this.db.select().from(messages).where(inArray(messages.id, ids)).all()
    const byId = new Map(rows.map((r) => [r.id, r]))
    const ordered = ids.map((i) => byId.get(i)).filter((r): r is MessageRow => !!r)
    return this.decorate(ordered)
  }

  setSnoozed(ids: string[], until: string | null): void {
    if (ids.length) this.db.update(messages).set({ snoozedUntil: until }).where(inArray(messages.id, ids)).run()
  }

  setAiCategory(id: string, category: string | null, priority?: number | null): void {
    this.db
      .update(messages)
      .set({ aiCategory: category, ...(priority !== undefined ? { aiPriority: priority } : {}) })
      .where(eq(messages.id, id))
      .run()
  }

  setAiSummary(id: string, summary: string | null): void {
    this.db.update(messages).set({ aiSummary: summary }).where(eq(messages.id, id)).run()
  }

  setAiExtract(id: string, extract: unknown): void {
    this.db.update(messages).set({ aiExtract: extract }).where(eq(messages.id, id)).run()
  }

  updateFlags(folderId: string, uid: number, flags: Set<string>, labels?: Set<string>): string | undefined {
    const row = this.getByUid(folderId, uid)
    if (!row) return undefined
    const patch: Partial<typeof messages.$inferInsert> = { flags: flagsFromSet(flags) }
    if (labels) patch.labels = [...labels]
    this.db.update(messages).set(patch).where(eq(messages.id, row.id)).run()
    return row.id
  }

  setLocalFlags(ids: string[], patch: Partial<MessageFlags>): void {
    for (const id of ids) {
      const row = this.getMessage(id)
      if (!row) continue
      this.db
        .update(messages)
        .set({ flags: { ...row.flags, ...patch } })
        .where(eq(messages.id, id))
        .run()
    }
  }

  deleteByUids(folderId: string, uids: number[]): string[] {
    if (!uids.length) return []
    const rows = this.db
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.folderId, folderId), inArray(messages.uid, uids)))
      .all()
    const ids = rows.map((r) => r.id)
    this.deleteByIds(ids)
    return ids
  }

  deleteByIds(ids: string[]): void {
    if (!ids.length) return
    this.dropFts(ids)
    this.db.delete(messages).where(inArray(messages.id, ids)).run()
  }

  /** Move a cached message to another folder locally (uid may be unknown until the server tells us). */
  moveLocal(id: string, toFolderId: string, newUid: number | null): void {
    // Gmail: archiving moves a message into All Mail, where the server may report the UID of a copy
    // we already cached. Drop that twin so the moved row (with its body and AI data) takes its place
    // instead of tripping the unique index and leaving a duplicate behind.
    if (newUid !== null) {
      const clash = this.db.select({ id: messages.id }).from(messages).where(and(eq(messages.folderId, toFolderId), eq(messages.uid, newUid))).get()
      if (clash && clash.id !== id) this.deleteByIds([clash.id])
    }
    // Negative placeholder UIDs keep the unique index happy until the next sync assigns the real one.
    const uid = newUid ?? -Math.floor(Math.random() * 1e9) - 1
    this.db.update(messages).set({ folderId: toFolderId, uid }).where(eq(messages.id, id)).run()
  }

  saveBody(messageId: string, body: { textPlain: string | null; textHtml: string | null; headers: Record<string, string>; snippet: string; rawPath?: string | null }): void {
    const now = new Date().toISOString()
    this.db
      .insert(messageBodies)
      .values({ messageId, textPlain: body.textPlain, textHtml: body.textHtml, headers: body.headers, rawPath: body.rawPath ?? null, fetchedAt: now })
      .onConflictDoUpdate({ target: messageBodies.messageId, set: { textPlain: body.textPlain, textHtml: body.textHtml, headers: body.headers, rawPath: body.rawPath ?? null, fetchedAt: now } })
      .run()
    this.db.update(messages).set({ bodyState: 'full', snippet: body.snippet }).where(eq(messages.id, messageId)).run()
    const m = this.getMessage(messageId)
    if (m) this.indexFts(messageId, m.subject, { name: m.fromName, address: m.fromAddr }, [...m.toList, ...m.ccList], (body.textPlain ?? '').slice(0, 200_000))
  }

  setAttachmentPath(attachmentId: string, localPath: string, size?: number): void {
    this.db
      .update(attachments)
      .set({ localPath, ...(size !== undefined ? { size } : {}) })
      .where(eq(attachments.id, attachmentId))
      .run()
  }

  replaceAttachments(messageId: string, list: { part: string | null; filename: string; mimeType: string; size: number; contentId: string | null; isInline: boolean; localPath: string | null }[]): void {
    this.db.delete(attachments).where(eq(attachments.messageId, messageId)).run()
    if (list.length) this.db.insert(attachments).values(list.map((a) => ({ id: newId('att'), messageId, ...a }))).run()
    this.db.update(messages).set({ hasAttachments: list.some((a) => !a.isInline) }).where(eq(messages.id, messageId)).run()
  }

  // ---- list queries -------------------------------------------------------

  /**
   * One row per email: copies of the same RFC Message-ID within an account collapse to the
   * folder-preferred one, or to `preferId` when it is among them. Input order is kept.
   */
  collapseCopies(rows: MessageRow[], preferId?: string): MessageRow[] {
    const ranks = new Map<string, number>()
    const rankOf = (r: MessageRow) => {
      if (r.id === preferId) return -1
      let v = ranks.get(r.folderId)
      if (v === undefined) {
        v = folderRank(this.getFolder(r.folderId)?.specialUse)
        ranks.set(r.folderId, v)
      }
      return v
    }
    const best = new Map<string, MessageRow>()
    for (const r of rows) {
      const key = r.messageId ? `${r.accountId}\u0000${r.messageId}` : `id\u0000${r.id}`
      const cur = best.get(key)
      if (!cur || rankOf(r) < rankOf(cur)) best.set(key, r)
    }
    const keep = new Set([...best.values()].map((r) => r.id))
    return rows.filter((r) => keep.has(r.id))
  }

  /** Drop later copies of an email from a ranked id list (first occurrence wins). */
  collapseDuplicateIds(ids: string[]): string[] {
    if (!ids.length) return []
    const rows = this.db.select({ id: messages.id, accountId: messages.accountId, messageId: messages.messageId }).from(messages).where(inArray(messages.id, ids)).all()
    const byId = new Map(rows.map((r) => [r.id, r]))
    const seen = new Set<string>()
    const out: string[] = []
    for (const id of ids) {
      const r = byId.get(id)
      if (!r) continue
      const key = r.messageId ? `${r.accountId}\u0000${r.messageId}` : `id\u0000${r.id}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push(id)
    }
    return out
  }

  /** Every email of a conversation, oldest first, each shown once (see `collapseCopies`). */
  threadMessages(threadId: string, preferId?: string): MessageListItem[] {
    const rows = this.db.select().from(messages).where(eq(messages.threadId, threadId)).orderBy(messages.date).limit(500).all()
    return this.decorate(this.collapseCopies(rows, preferId))
  }

  list(q: ListMessagesQuery): MessageListItem[] {
    const limit = Math.min(q.limit ?? 50, 500)
    const where = [] as ReturnType<typeof eq>[]
    if (q.accountId) where.push(eq(messages.accountId, q.accountId))
    if (q.folderId) where.push(eq(messages.folderId, q.folderId))
    if (q.threadId) where.push(eq(messages.threadId, q.threadId))
    if (q.unreadOnly) where.push(sql`json_extract(${messages.flags}, '$.seen') = 0` as never)
    if (q.flaggedOnly) where.push(sql`json_extract(${messages.flags}, '$.flagged') = 1` as never)
    if (q.focusedOnly) where.push(sql`(${messages.aiCategory} IS NULL OR ${messages.aiCategory} IN ('primary', 'needs_reply') OR ${messages.aiPriority} >= 2)` as never)
    if (q.snoozedOnly) where.push(gt(messages.snoozedUntil, new Date().toISOString()))
    else if (!q.threadId) where.push(or(isNull(messages.snoozedUntil), lt(messages.snoozedUntil, new Date().toISOString())) as never)

    if (q.specialUse && !q.folderId) {
      const folderIds = this.db
        .select({ id: folders.id })
        .from(folders)
        .where(q.accountId ? and(eq(folders.specialUse, q.specialUse), eq(folders.accountId, q.accountId)) : eq(folders.specialUse, q.specialUse))
        .all()
        .map((r) => r.id)
      if (!folderIds.length) return []
      where.push(inArray(messages.folderId, folderIds))
    }
    if (q.threads && !q.threadId) return this.listThreads(and(...where), q.before, limit)
    if (q.before) where.push(lt(messages.date, q.before))
    const rows: MessageRow[] = this.db
      .select()
      .from(messages)
      .where(and(...where))
      .orderBy(q.threadId ? messages.date : desc(messages.date))
      .limit(limit)
      .all()
    return this.decorate(rows)
  }

  /**
   * One row per conversation: the newest message of each thread that matches `scope`, newest
   * first. The ranking runs over the whole scope before `before` cuts the page, so a thread
   * never shows up again on a later page with an older message. Each row carries the ids of
   * every matching message of its thread (each email once) so actions apply to all of them.
   */
  private listThreads(scope: ReturnType<typeof and>, before: string | undefined, limit: number): MessageListItem[] {
    // Messages without a thread stand alone; copies of one email still group by Message-ID.
    const key = sql`coalesce(${messages.threadId}, ${messages.accountId} || char(0) || ${messages.messageId}, ${messages.id})`
    const ranked = this.db
      .select({
        id: messages.id,
        date: messages.date,
        rn: sql<number>`row_number() over (partition by ${key} order by ${messages.date} desc, ${messages.id} desc)`.as('rn')
      })
      .from(messages)
      .where(scope)
      .as('ranked')
    const ids = this.db
      .select({ id: ranked.id })
      .from(ranked)
      .where(and(eq(ranked.rn, 1), before ? lt(ranked.date, before) : undefined))
      .orderBy(desc(ranked.date), desc(ranked.id))
      .limit(limit)
      .all()
      .map((r) => r.id)
    if (!ids.length) return []
    const byId = new Map(this.db.select().from(messages).where(inArray(messages.id, ids)).all().map((r) => [r.id, r]))
    const rows = ids.map((id) => byId.get(id)).filter((r): r is MessageRow => !!r)

    const threadIds = [...new Set(rows.map((r) => r.threadId).filter((t): t is string => !!t))]
    const members = new Map<string, MessageRow[]>()
    if (threadIds.length) {
      const all = this.db.select().from(messages).where(and(scope, inArray(messages.threadId, threadIds))).orderBy(desc(messages.date)).all()
      for (const r of this.collapseCopies(all)) members.set(r.threadId!, [...(members.get(r.threadId!) ?? []), r])
    }
    return this.decorate(rows).map((item, i) => {
      const row = rows[i]!
      const list = (row.threadId && members.get(row.threadId)) || [row]
      // The row itself always leads, even when a folder-preferred copy of it was kept instead.
      const others = list.filter((r) => r.id !== row.id && !(r.messageId && r.messageId === row.messageId && r.accountId === row.accountId))
      const group = [row, ...others]
      return {
        ...item,
        conversation: {
          members: group.map((r) => ({ id: r.id, folderId: r.folderId })),
          unread: group.filter((r) => !r.flags.seen).length,
          flagged: group.some((r) => r.flags.flagged)
        }
      }
    })
  }

  private decorate(rows: MessageRow[]): MessageListItem[] {
    const threadIds = [...new Set(rows.map((r) => r.threadId).filter((t): t is string => !!t))]
    const counts = new Map<string, { n: number; unread: number }>()
    if (threadIds.length) {
      for (const r of this.db
        // Count emails, not stored copies: Gmail keeps one message in several folders.
        .select({
          t: messages.threadId,
          n: sql<number>`count(distinct coalesce(${messages.messageId}, ${messages.id}))`,
          unread: sql<number>`count(distinct case when json_extract(${messages.flags}, '$.seen') = 0 then coalesce(${messages.messageId}, ${messages.id}) end)`
        })
        .from(messages)
        .where(inArray(messages.threadId, threadIds))
        .groupBy(messages.threadId)
        .all()) {
        if (r.t) counts.set(r.t, { n: r.n, unread: r.unread })
      }
    }
    return rows.map((r) => ({
      id: r.id,
      accountId: r.accountId,
      folderId: r.folderId,
      uid: r.uid,
      threadId: r.threadId,
      subject: r.subject,
      from: { name: r.fromName, address: r.fromAddr },
      to: r.toList,
      date: r.date,
      snippet: r.snippet,
      flags: r.flags,
      hasAttachments: r.hasAttachments,
      labels: r.labels,
      aiCategory: r.aiCategory,
      aiPriority: r.aiPriority,
      threadCount: r.threadId ? (counts.get(r.threadId)?.n ?? 1) : 1,
      threadUnread: r.threadId ? (counts.get(r.threadId)?.unread ?? 0) : r.flags.seen ? 0 : 1,
      snoozedUntil: r.snoozedUntil
    }))
  }

  unreadTotal(accountId?: string): number {
    const q = this.db
      .select({ n: sql<number>`count(*)` })
      .from(messages)
      .innerJoin(folders, eq(folders.id, messages.folderId))
    const base = and(eq(folders.specialUse, 'inbox'), sql`json_extract(${messages.flags}, '$.seen') = 0`)
    return (accountId ? q.where(and(base, eq(messages.accountId, accountId))) : q.where(base)).get()?.n ?? 0
  }
}
