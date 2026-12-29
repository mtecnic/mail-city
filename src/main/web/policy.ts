/**
 * What a browser signed in over web access may do. Everything that is not listed is refused:
 * backups, account passwords and sign-in, AI provider keys, MCP, web access settings themselves,
 * native dialogs, opening files or links on the PC, and anything that takes a path on the PC.
 */
import { resolve, sep } from 'node:path'
import type { ChannelName, EventName } from '@shared/ipc'

export const WEB_CHANNELS: ReadonlySet<ChannelName> = new Set<ChannelName>([
  'app.version',
  'settings.get',
  'settings.set',
  'accounts.list',
  'accounts.reorder',
  'folders.list',
  'folders.sync',
  'folders.create',
  'folders.rename',
  'folders.markAllRead',
  'folders.delete',
  'folders.empty',
  'messages.list',
  'messages.thread',
  'messages.get',
  'messages.source',
  'messages.setFlags',
  'messages.move',
  'messages.archive',
  'messages.delete',
  'messages.junk',
  'messages.unreadCount',
  'messages.snooze',
  'messages.unsnooze',
  'attachments.dataUrl',
  'sync.now',
  'compose.replyTemplate',
  'compose.send',
  'drafts.list',
  'drafts.get',
  'drafts.save',
  'drafts.syncToServer',
  'drafts.discard',
  'outbox.list',
  'outbox.cancel',
  'outbox.retry',
  'identities.list',
  'signatures.list',
  'search.run',
  'search.saved.list',
  'search.saved.set',
  'contacts.list',
  'contacts.suggest',
  'contacts.save',
  'rules.list',
  'update.status',
  'ai.settings.get',
  'ai.summarize',
  'ai.smartReplies',
  'ai.extract',
  'ai.draft',
  'ai.phishing',
  'ai.askMail',
  'ai.index.status',
  'ai.semanticSearch',
  'ai.tools.list',
  'ai.unsubscribe.options',
  'agent.sessions.list',
  'agent.session.create',
  'agent.session.get',
  'agent.session.remove',
  'agent.send',
  'agent.cancel',
  'agent.confirm'
])

/** Events forwarded to signed-in browsers. Window and menu events of the desktop app stay on the PC. */
export const WEB_EVENTS: ReadonlySet<EventName> = new Set<EventName>([
  'sync.status',
  'settings.changed',
  'accounts.changed',
  'folders.changed',
  'messages.changed',
  'messages.new',
  'messages.bodyFetched',
  'outbox.changed',
  'outbox.sent',
  'outbox.failed',
  'rules.changed',
  'snooze.woke',
  'unread.changed',
  'update.status',
  'ai.settings.changed',
  'drafts.created',
  'messages.triaged',
  'ai.stream',
  'ai.index.progress',
  'agent.event',
  'agent.delta',
  'agent.done',
  'agent.confirm'
])

/** Settings a browser may change (display preferences only). */
export const WEB_SETTINGS_KEYS: ReadonlySet<string> = new Set(['theme', 'density', 'conversations'])

function inside(dir: string, p: string): boolean {
  const root = resolve(dir) + sep
  const full = resolve(p)
  return full.startsWith(root)
}

/**
 * Check a web call before it runs. Returns an error message, or null when allowed.
 * Attachments on drafts must be files Mail City itself holds (uploads, forwarded attachments),
 * never an arbitrary path on the PC.
 */
export function checkWebCall(channel: string, input: unknown, dataDir: string): string | null {
  if (!WEB_CHANNELS.has(channel as ChannelName)) return 'This action is not available over web access.'
  const obj = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  if (channel === 'settings.set') {
    const bad = Object.keys(obj).filter((k) => !WEB_SETTINGS_KEYS.has(k))
    if (bad.length) return `These settings can only be changed on the PC: ${bad.join(', ')}`
  }
  if (channel === 'drafts.save' || channel === 'compose.send') {
    const draft = (channel === 'compose.send' ? obj['draft'] : obj) as Record<string, unknown> | undefined
    const atts = Array.isArray(draft?.['attachments']) ? (draft['attachments'] as { path?: unknown }[]) : []
    for (const a of atts) {
      if (typeof a?.path !== 'string' || !inside(dataDir, a.path)) return 'Attachments must be uploaded from this browser.'
    }
  }
  return null
}
