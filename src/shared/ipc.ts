/**
 * Typed IPC contract shared by main, preload and renderer.
 *
 * Every request/response channel is declared once here with zod schemas.
 * - main validates `input` before calling the handler and `output` before replying
 * - preload only forwards channels listed here
 * - renderer gets full type inference via `window.mail.invoke(...)`
 *
 * Events (main -> renderer) are declared in `events` the same way.
 */
import { z } from 'zod'
import { BackupHeaderSchema, ImportResultSchema } from './schemas/backup'
import { AppSettingsSchema } from './schemas/settings'
import { AccountSummarySchema, AccountTypeSchema, ServerConfigSchema } from './schemas/account'
import { OAuthClientConfigSchema, OAuthStartResultSchema } from './schemas/oauth'
import { FolderSchema, ListMessagesQuerySchema, MessageDetailSchema, MessageFlagsSchema, MessageListItemSchema } from './schemas/mail'
import { DraftAttachmentSchema, DraftInputSchema, DraftSchema, IdentitySchema, OutboxItemSchema, ReplyModeSchema, ReplyTemplateSchema, SignatureSchema } from './schemas/compose'
import { RuleInputSchema, RuleSchema } from './schemas/rules'
import { AiFeatureSchema, AiModelInfoSchema, AiProviderConfigSchema, AiRunSchema, AiSettingsSchema, LocalServerProbeSchema, ModelCapabilitiesSchema } from './schemas/ai'
import { McpSettingsSchema, McpStatusSchema } from './schemas/mcp'
import { WebDeviceSchema, WebLogEntrySchema, WebNewDeviceSchema, WebSettingsSchema, WebStatusSchema } from './schemas/web'

export const ContactSchema = z.object({
  id: z.string(),
  name: z.string(),
  emails: z.array(z.string()),
  primaryEmail: z.string(),
  lastSeenAt: z.string().nullable(),
  sendCount: z.number(),
  receiveCount: z.number(),
  source: z.string(),
  notes: z.string().nullable()
})
export const SavedSearchSchema = z.object({ id: z.string(), name: z.string(), query: z.string() })
export const SavedSearchesSchema = z.array(SavedSearchSchema).default([])

/** Actions the application menu (File / Edit / View / Message / Help) asks the renderer to run. */
export const AppCommandSchema = z.enum([
  'compose',
  'print',
  'printPdf',
  'saveSource',
  'find',
  'settings',
  'backup',
  'checkUpdates',
  'toggleSidebar',
  'toggleAssistant',
  'shortcuts',
  'reply',
  'replyAll',
  'forward',
  'archive',
  'delete',
  'markRead',
  'markUnread',
  'star',
  'move',
  'snooze',
  'junk',
  'viewSource'
])
export type AppCommand = z.output<typeof AppCommandSchema>
/** Top-level menus shown in the title bar. */
export const TopMenuSchema = z.enum(['File', 'Edit', 'View', 'Message', 'Help'])
export type TopMenu = z.output<typeof TopMenuSchema>
const PrintRequestSchema = z.object({ html: z.string().max(40_000_000), title: z.string().max(300) })

export function defineChannel<I extends z.ZodTypeAny, O extends z.ZodTypeAny>(input: I, output: O) {
  return { input, output }
}

export const DiscoveryResultSchema = z.object({
  email: z.string(),
  domain: z.string(),
  type: AccountTypeSchema,
  providerLabel: z.string(),
  source: z.enum(['known', 'mx', 'ispdb', 'autoconfig', 'srv', 'guess', 'none']),
  imap: ServerConfigSchema.optional(),
  smtp: ServerConfigSchema.optional(),
  username: z.string(),
  auth: z.enum(['oauth2', 'password']),
  oauthProvider: z.enum(['google', 'microsoft']).optional(),
  passwordHint: z.string().optional(),
  helpUrl: z.string().optional()
})

export const CreateAccountRequestSchema = z.object({
  type: AccountTypeSchema,
  email: z.string().email(),
  displayName: z.string(),
  imap: ServerConfigSchema,
  smtp: ServerConfigSchema,
  auth: z.discriminatedUnion('type', [
    z.object({ type: z.literal('password'), password: z.string().min(1) }),
    z.object({ type: z.literal('oauth2'), ticket: z.string().min(1) })
  ])
})

export const ConnectionTestResultSchema = z.object({
  imap: z.object({ ok: z.boolean(), error: z.string().optional(), capabilities: z.array(z.string()).optional() }),
  smtp: z.object({ ok: z.boolean(), error: z.string().optional() })
})

export const MailtoSchema = z.object({ to: z.array(z.string()), cc: z.array(z.string()), bcc: z.array(z.string()), subject: z.string(), body: z.string() })
export const UpdateStatusSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('idle') }),
  z.object({ state: z.literal('checking') }),
  z.object({ state: z.literal('available'), version: z.string() }),
  z.object({ state: z.literal('downloading'), percent: z.number() }),
  z.object({ state: z.literal('downloaded'), version: z.string() }),
  z.object({ state: z.literal('error'), message: z.string() })
])

export const TranscriptEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('user'), text: z.string(), at: z.string() }),
  z.object({ type: z.literal('assistant'), text: z.string(), at: z.string() }),
  z.object({ type: z.literal('thinking'), text: z.string(), at: z.string() }),
  z.object({ type: z.literal('tool_call'), id: z.string(), name: z.string(), input: z.unknown(), summary: z.string(), at: z.string() }),
  z.object({ type: z.literal('tool_result'), id: z.string(), name: z.string(), ok: z.boolean(), text: z.string(), declined: z.boolean().optional(), at: z.string() }),
  z.object({ type: z.literal('error'), text: z.string(), at: z.string() })
])
export const AgentSessionSchema = z.object({
  id: z.string(),
  title: z.string(),
  transcript: z.array(TranscriptEventSchema),
  context: z.object({ accountId: z.string().optional(), messageId: z.string().optional(), threadId: z.string().optional() }),
  createdAt: z.string(),
  updatedAt: z.string()
})

export const AccountDetailSchema = z.object({
  id: z.string(),
  type: AccountTypeSchema,
  email: z.string(),
  displayName: z.string(),
  color: z.string(),
  enabled: z.boolean(),
  authType: z.enum(['oauth2', 'password']),
  oauthProvider: z.enum(['google', 'microsoft']).nullable(),
  imap: ServerConfigSchema,
  smtp: ServerConfigSchema,
  syncSettings: z.object({ initialWindowDays: z.number().optional() }).passthrough(),
  lastError: z.string().nullable(),
  lastSyncAt: z.string().nullable()
})

export const channels = {
  'app.version': defineChannel(z.void(), z.object({ version: z.string(), electron: z.string(), packaged: z.boolean() })),
  'app.openExternal': defineChannel(z.object({ url: z.string().url() }), z.void()),

  'settings.get': defineChannel(z.void(), AppSettingsSchema),
  'settings.set': defineChannel(z.record(z.string(), z.unknown()), AppSettingsSchema),

  'accounts.list': defineChannel(z.void(), z.array(AccountSummarySchema)),
  'accounts.discover': defineChannel(z.object({ email: z.string().email() }), DiscoveryResultSchema),
  'accounts.test': defineChannel(CreateAccountRequestSchema, ConnectionTestResultSchema),
  'accounts.create': defineChannel(CreateAccountRequestSchema, AccountSummarySchema),
  'accounts.get': defineChannel(z.object({ id: z.string() }), AccountDetailSchema),
  'accounts.update': defineChannel(
    z.object({
      id: z.string(),
      patch: z.object({
        displayName: z.string().optional(),
        color: z.string().optional(),
        enabled: z.boolean().optional(),
        imap: ServerConfigSchema.optional(),
        smtp: ServerConfigSchema.optional(),
        syncSettings: z.object({ initialWindowDays: z.number().int().min(7).max(3650).optional() }).optional()
      })
    }),
    z.void()
  ),
  'accounts.setPassword': defineChannel(z.object({ id: z.string(), password: z.string().min(1) }), z.void()),
  'accounts.reauth': defineChannel(z.object({ id: z.string(), ticket: z.string() }), z.void()),
  'accounts.testExisting': defineChannel(z.object({ id: z.string() }), ConnectionTestResultSchema),
  'accounts.reorder': defineChannel(z.object({ ids: z.array(z.string()) }), z.void()),
  'accounts.remove': defineChannel(z.object({ id: z.string() }), z.void()),

  'oauth.start': defineChannel(z.object({ provider: z.enum(['google', 'microsoft']), loginHint: z.string().optional() }), OAuthStartResultSchema),
  'oauth.config.get': defineChannel(z.void(), z.object({ user: OAuthClientConfigSchema, hasGoogle: z.boolean(), hasMicrosoft: z.boolean() })),
  'oauth.config.set': defineChannel(OAuthClientConfigSchema, z.void()),

  'folders.list': defineChannel(z.object({ accountId: z.string().optional() }), z.array(FolderSchema)),
  'folders.sync': defineChannel(z.object({ accountId: z.string(), folderId: z.string() }), z.void()),
  'folders.create': defineChannel(z.object({ accountId: z.string(), name: z.string().min(1), parentId: z.string().nullable().optional() }), z.void()),
  'folders.rename': defineChannel(z.object({ id: z.string(), name: z.string().min(1) }), z.void()),
  'folders.delete': defineChannel(z.object({ id: z.string() }), z.void()),
  'folders.markAllRead': defineChannel(z.object({ id: z.string() }), z.object({ count: z.number() })),
  'folders.empty': defineChannel(z.object({ id: z.string() }), z.object({ count: z.number() })),
  'messages.source': defineChannel(z.object({ id: z.string() }), z.object({ path: z.string(), text: z.string() }).nullable()),
  'messages.saveSource': defineChannel(z.object({ id: z.string() }), z.object({ ok: z.boolean(), path: z.string().optional() })),

  'messages.list': defineChannel(ListMessagesQuerySchema, z.array(MessageListItemSchema)),
  'messages.thread': defineChannel(z.object({ threadId: z.string(), preferId: z.string().optional() }), z.array(MessageListItemSchema)),
  'messages.get': defineChannel(z.object({ id: z.string(), fetchBody: z.boolean().optional() }), MessageDetailSchema),
  'messages.setFlags': defineChannel(z.object({ ids: z.array(z.string()).min(1), flags: MessageFlagsSchema.partial() }), z.void()),
  'messages.move': defineChannel(z.object({ ids: z.array(z.string()).min(1), toFolderId: z.string() }), z.void()),
  'messages.archive': defineChannel(z.object({ ids: z.array(z.string()).min(1) }), z.void()),
  'messages.delete': defineChannel(z.object({ ids: z.array(z.string()).min(1) }), z.void()),
  'messages.junk': defineChannel(z.object({ ids: z.array(z.string()).min(1), junk: z.boolean() }), z.void()),
  'messages.unreadCount': defineChannel(z.object({ accountId: z.string().optional() }), z.number()),

  'attachments.open': defineChannel(z.object({ id: z.string() }), z.object({ ok: z.boolean(), error: z.string().optional() })),
  'attachments.saveAs': defineChannel(z.object({ id: z.string() }), z.object({ ok: z.boolean(), path: z.string().optional() })),
  'attachments.dataUrl': defineChannel(z.object({ id: z.string() }), z.string().nullable()),

  'sync.now': defineChannel(z.object({ accountId: z.string().optional() }), z.void()),

  // ---- compose ------------------------------------------------------------
  'compose.replyTemplate': defineChannel(z.object({ messageId: z.string(), mode: ReplyModeSchema }), ReplyTemplateSchema),
  'compose.pickAttachments': defineChannel(z.void(), z.array(DraftAttachmentSchema)),
  /** Attach files dropped onto the composer (paths resolved by the preload). */
  'compose.importFiles': defineChannel(z.object({ paths: z.array(z.string()).max(100) }), z.array(DraftAttachmentSchema)),
  'compose.send': defineChannel(z.object({ draft: DraftInputSchema, scheduledAt: z.string().optional() }), OutboxItemSchema),
  'drafts.list': defineChannel(z.object({ accountId: z.string().optional() }), z.array(DraftSchema)),
  'drafts.get': defineChannel(z.object({ id: z.string() }), DraftSchema.nullable()),
  'drafts.save': defineChannel(DraftInputSchema, DraftSchema),
  'drafts.syncToServer': defineChannel(z.object({ id: z.string() }), z.void()),
  'drafts.discard': defineChannel(z.object({ id: z.string() }), z.void()),
  'outbox.list': defineChannel(z.void(), z.array(OutboxItemSchema)),
  'outbox.cancel': defineChannel(z.object({ id: z.string() }), DraftSchema.nullable()),
  'outbox.retry': defineChannel(z.object({ id: z.string() }), z.void()),
  'identities.list': defineChannel(z.object({ accountId: z.string().optional() }), z.array(IdentitySchema)),
  'identities.create': defineChannel(
    z.object({ accountId: z.string(), email: z.string().email(), name: z.string(), signatureId: z.string().nullable().optional(), replyTo: z.string().nullable().optional(), isDefault: z.boolean().optional() }),
    IdentitySchema
  ),
  'identities.update': defineChannel(
    z.object({ id: z.string(), patch: z.object({ email: z.string().email().optional(), name: z.string().optional(), signatureId: z.string().nullable().optional(), replyTo: z.string().nullable().optional(), isDefault: z.boolean().optional() }) }),
    z.void()
  ),
  'identities.remove': defineChannel(z.object({ id: z.string() }), z.void()),
  'signatures.list': defineChannel(z.void(), z.array(SignatureSchema)),
  'signatures.save': defineChannel(z.object({ id: z.string().optional(), name: z.string(), html: z.string(), text: z.string() }), SignatureSchema),
  'signatures.delete': defineChannel(z.object({ id: z.string() }), z.void()),

  // ---- search / contacts / rules / snooze ----------------------------------
  'search.run': defineChannel(z.object({ query: z.string(), accountId: z.string().optional(), folderId: z.string().optional(), limit: z.number().int().optional(), offset: z.number().int().optional() }), z.array(MessageListItemSchema)),
  'search.saved.list': defineChannel(z.void(), SavedSearchesSchema),
  'search.saved.set': defineChannel(SavedSearchesSchema, z.void()),
  'contacts.list': defineChannel(z.void(), z.array(ContactSchema)),
  'contacts.suggest': defineChannel(z.object({ prefix: z.string(), limit: z.number().int().optional() }), z.array(z.object({ id: z.string(), name: z.string(), address: z.string(), score: z.number() }))),
  'contacts.save': defineChannel(z.object({ id: z.string().optional(), name: z.string(), emails: z.array(z.string()), notes: z.string().nullable().optional() }), ContactSchema),
  'contacts.remove': defineChannel(z.object({ id: z.string() }), z.void()),
  'contacts.merge': defineChannel(z.object({ ids: z.array(z.string()).min(2) }), ContactSchema.nullable()),
  'contacts.duplicates': defineChannel(z.void(), z.array(z.array(ContactSchema))),
  'contacts.import': defineChannel(z.void(), z.object({ imported: z.number() })),
  'contacts.export': defineChannel(z.void(), z.object({ ok: z.boolean(), path: z.string().optional() })),
  'rules.list': defineChannel(z.void(), z.array(RuleSchema)),
  'rules.save': defineChannel(RuleInputSchema, RuleSchema),
  'rules.remove': defineChannel(z.object({ id: z.string() }), z.void()),
  'rules.reorder': defineChannel(z.object({ ids: z.array(z.string()) }), z.void()),
  'rules.applyNow': defineChannel(z.object({ folderId: z.string().optional(), ruleId: z.string().optional() }), z.object({ affected: z.number() })),
  'messages.snooze': defineChannel(z.object({ ids: z.array(z.string()).min(1), until: z.string() }), z.void()),
  'messages.unsnooze': defineChannel(z.object({ ids: z.array(z.string()).min(1) }), z.void()),

  // ---- app integration -----------------------------------------------------
  'app.pendingMailto': defineChannel(z.void(), MailtoSchema.nullable()),
  'app.showNotificationTest': defineChannel(z.void(), z.void()),
  'update.status': defineChannel(z.void(), UpdateStatusSchema),
  'update.check': defineChannel(z.void(), z.void()),
  'update.install': defineChannel(z.void(), z.void()),
  'app.openLogs': defineChannel(z.void(), z.void()),
  /** Open one of the application menu's submenus under a title bar button. */
  'app.menu.popup': defineChannel(z.object({ menu: TopMenuSchema, x: z.number(), y: z.number() }), z.void()),
  /** Print a prepared, already-sanitized page through the system print dialog. */
  'print.html': defineChannel(PrintRequestSchema, z.object({ ok: z.boolean(), error: z.string().optional() })),
  /** Save a prepared page as a PDF file (asks where). */
  'print.pdf': defineChannel(PrintRequestSchema, z.object({ ok: z.boolean(), path: z.string().optional(), error: z.string().optional() })),
  /** Passphrase-encrypted backup of accounts, secrets, settings and keys (never the mail cache). */
  'backup.export': defineChannel(z.object({ passphrase: z.string() }), z.object({ ok: z.boolean(), path: z.string().optional(), header: BackupHeaderSchema.optional() })),
  'backup.inspect': defineChannel(z.void(), z.object({ path: z.string(), header: BackupHeaderSchema }).nullable()),
  'backup.import': defineChannel(z.object({ path: z.string(), passphrase: z.string() }), ImportResultSchema),

  // ---- AI ------------------------------------------------------------------
  'ai.settings.get': defineChannel(z.void(), AiSettingsSchema),
  'ai.settings.set': defineChannel(z.record(z.string(), z.unknown()), AiSettingsSchema),
  'ai.provider.upsert': defineChannel(AiProviderConfigSchema.partial().extend({ kind: AiProviderConfigSchema.shape.kind, apiKey: z.string().optional() }), AiProviderConfigSchema),
  'ai.provider.remove': defineChannel(z.object({ id: z.string() }), z.void()),
  'ai.provider.setKey': defineChannel(z.object({ id: z.string(), apiKey: z.string().nullable() }), z.void()),
  'ai.provider.health': defineChannel(z.object({ id: z.string() }), z.object({ ok: z.boolean(), detail: z.string().optional(), version: z.string().optional() })),
  'ai.models.list': defineChannel(z.object({ providerId: z.string() }), z.array(AiModelInfoSchema)),
  'ai.models.probe': defineChannel(z.object({ providerId: z.string(), model: z.string() }), ModelCapabilitiesSchema),
  'ai.models.pull': defineChannel(z.object({ providerId: z.string(), model: z.string() }), z.void()),
  'ai.discoverLocal': defineChannel(z.object({ input: z.string(), apiKey: z.string().optional() }), z.array(LocalServerProbeSchema)),
  'ai.suggestRoutes': defineChannel(z.object({ providerId: z.string() }), z.partialRecord(AiFeatureSchema, z.object({ providerId: z.string(), model: z.string() }))),
  'ai.runs.list': defineChannel(z.object({ limit: z.number().int().optional() }), z.object({ runs: z.array(AiRunSchema), totals: z.object({ runs: z.number(), costUsd: z.number(), inputTokens: z.number(), outputTokens: z.number() }) })),
  'ai.tools.list': defineChannel(z.void(), z.array(z.object({ name: z.string(), description: z.string(), risk: z.enum(['read', 'write', 'destructive']) }))),

  // ---- AI features --------------------------------------------------------------
  'ai.summarize': defineChannel(z.object({ messageId: z.string() }), z.object({ summary: z.string() })),
  'ai.smartReplies': defineChannel(z.object({ messageId: z.string() }), z.array(z.string())),
  'ai.extract': defineChannel(z.object({ messageId: z.string() }), z.unknown()),
  'ai.extract.saveIcs': defineChannel(z.object({ messageId: z.string(), index: z.number().int() }), z.object({ ok: z.boolean(), path: z.string().optional() })),
  'ai.draft': defineChannel(
    z.object({
      accountId: z.string(),
      instruction: z.string().default(''),
      draftText: z.string().optional(),
      inReplyToMessageId: z.string().optional(),
      mode: z.enum(['write', 'reply', 'rewrite', 'shorten', 'expand', 'formal', 'friendly', 'fix', 'translate']),
      language: z.string().optional(),
      streamId: z.string().optional()
    }),
    z.object({ text: z.string() })
  ),
  'ai.ruleFromText': defineChannel(z.object({ text: z.string(), accountId: z.string().optional() }), z.object({ rule: RuleInputSchema, explanation: z.string() })),
  'ai.phishing': defineChannel(z.object({ messageId: z.string() }), z.object({ risk: z.enum(['low', 'medium', 'high']), reasons: z.array(z.string()), advice: z.string(), heuristics: z.array(z.string()) })),
  'ai.unsubscribe.options': defineChannel(z.object({ messageId: z.string() }), z.array(z.object({ kind: z.enum(['one-click', 'mailto', 'link']), url: z.string(), to: z.string().optional(), subject: z.string().optional() }))),
  'ai.unsubscribe.run': defineChannel(z.object({ messageId: z.string(), url: z.string() }), z.object({ ok: z.boolean(), method: z.string() })),
  'ai.askMail': defineChannel(z.object({ question: z.string(), accountId: z.string().optional(), streamId: z.string().optional() }), z.object({ answer: z.string(), sources: z.array(z.object({ n: z.number(), id: z.string(), subject: z.string(), from: z.string(), date: z.string() })) })),
  'ai.triage.backlog': defineChannel(z.void(), z.object({ triaged: z.number() })),
  'ai.index.status': defineChannel(z.void(), z.object({ available: z.boolean(), model: z.string().nullable(), dimension: z.number().nullable(), indexed: z.number(), pending: z.number(), running: z.boolean(), lastError: z.string().nullable(), excludedAccounts: z.number() })),
  'ai.index.run': defineChannel(z.void(), z.object({ indexed: z.number() })),
  'ai.semanticSearch': defineChannel(z.object({ query: z.string(), limit: z.number().int().optional() }), z.array(MessageListItemSchema)),

  // ---- assistant sessions -----------------------------------------------------------
  'agent.sessions.list': defineChannel(z.void(), z.array(z.object({ id: z.string(), title: z.string(), updatedAt: z.string() }))),
  'agent.session.create': defineChannel(z.object({ accountId: z.string().optional(), messageId: z.string().optional(), threadId: z.string().optional() }), AgentSessionSchema),
  'agent.session.get': defineChannel(z.object({ id: z.string() }), AgentSessionSchema.nullable()),
  'agent.session.remove': defineChannel(z.object({ id: z.string() }), z.void()),
  'agent.send': defineChannel(z.object({ sessionId: z.string(), text: z.string().min(1) }), z.void()),
  'agent.cancel': defineChannel(z.object({ sessionId: z.string() }), z.void()),
  'agent.confirm': defineChannel(z.object({ id: z.string(), ok: z.boolean() }), z.void()),

  // ---- MCP ----------------------------------------------------------------------
  'mcp.settings.get': defineChannel(z.void(), McpSettingsSchema),
  'mcp.settings.set': defineChannel(z.record(z.string(), z.unknown()), McpSettingsSchema),
  'mcp.status': defineChannel(z.void(), McpStatusSchema),
  'mcp.token.reveal': defineChannel(z.void(), z.string()),
  'mcp.token.regenerate': defineChannel(z.void(), z.string()),
  'mcp.confirm': defineChannel(z.object({ id: z.string(), answer: z.union([z.boolean(), z.literal('always')]) }), z.void()),
  'mcp.configSnippets': defineChannel(z.void(), z.object({ claudeDesktopStdio: z.string(), claudeCodeStdio: z.string(), claudeCodeHttp: z.string(), genericHttp: z.string(), exePath: z.string() })),

  // ---- Web access (phone / browser) -----------------------------------------------
  'web.settings.get': defineChannel(z.void(), WebSettingsSchema),
  'web.settings.set': defineChannel(z.record(z.string(), z.unknown()), WebSettingsSchema),
  'web.status': defineChannel(z.void(), WebStatusSchema),
  'web.cert.request': defineChannel(z.void(), WebStatusSchema),
  'web.cert.pickFile': defineChannel(z.object({ kind: z.enum(['cert', 'key']) }), z.string().nullable()),
  'web.devices.list': defineChannel(z.void(), z.array(WebDeviceSchema)),
  'web.devices.add': defineChannel(z.object({ name: z.string().trim().min(1).max(60) }), WebNewDeviceSchema),
  /** Save the new device's certificate file (only while it is still held in memory, 30 minutes). */
  'web.devices.saveFile': defineChannel(z.object({ id: z.string() }), z.object({ ok: z.boolean(), path: z.string().optional() })),
  /** Email the new device's certificate file to one of your own accounts. */
  'web.devices.emailFile': defineChannel(z.object({ id: z.string(), accountId: z.string() }), z.object({ ok: z.boolean(), to: z.string().optional(), error: z.string().optional() })),
  'web.devices.forgetFile': defineChannel(z.object({ id: z.string() }), z.void()),
  'web.devices.revoke': defineChannel(z.object({ id: z.string() }), z.void()),
  'web.devices.remove': defineChannel(z.object({ id: z.string() }), z.void()),
  /** Clear the device's passkey and let it register a new one in the next 15 minutes. */
  'web.devices.allowPasskey': defineChannel(z.object({ id: z.string() }), z.void()),
  'web.log': defineChannel(z.void(), z.array(WebLogEntrySchema))
} as const



export type Channels = typeof channels
export type ChannelName = keyof Channels
export type ChannelInput<C extends ChannelName> = z.input<Channels[C]['input']>
/** What a main-process handler receives: the input after zod parsing (defaults applied). */
export type ChannelParsedInput<C extends ChannelName> = z.output<Channels[C]['input']>
export type ChannelOutput<C extends ChannelName> = z.output<Channels[C]['output']>

export const events = {
  'sync.status': z.object({
    accountId: z.string(),
    state: z.enum(['idle', 'syncing', 'error', 'offline']),
    detail: z.string().optional()
  }),
  'settings.changed': AppSettingsSchema,
  'accounts.changed': z.void(),
  'folders.changed': z.object({ accountId: z.string() }),
  'messages.changed': z.object({ accountId: z.string(), folderId: z.string() }),
  'messages.new': z.object({ accountId: z.string(), folderId: z.string(), ids: z.array(z.string()) }),
  'messages.bodyFetched': z.object({ id: z.string() }),
  'outbox.changed': z.void(),
  'outbox.sent': z.object({ id: z.string() }),
  'outbox.failed': z.object({ id: z.string(), error: z.string() }),
  'rules.changed': z.void(),
  'snooze.woke': z.object({ ids: z.array(z.string()) }),
  'unread.changed': z.object({ total: z.number() }),
  'app.mailto': MailtoSchema,
  'app.compose': z.void(),
  /** A menu item asked for an action (see AppCommandSchema). */
  'app.command': z.object({ command: AppCommandSchema }),
  /** Search mail for this text (native "Search mail for…" on a selection). */
  'app.search': z.object({ query: z.string() }),
  'app.openSettings': z.void(),
  'app.openMessage': z.object({ id: z.string(), accountId: z.string(), folderId: z.string() }),
  'app.openOutbox': z.object({ id: z.string() }),
  'update.status': UpdateStatusSchema,
  'ai.settings.changed': AiSettingsSchema,
  'ai.pullProgress': z.object({ providerId: z.string(), model: z.string(), status: z.string(), completed: z.number().optional(), total: z.number().optional(), done: z.boolean().optional(), error: z.string().optional() }),
  'drafts.created': z.object({ id: z.string() }),
  'messages.triaged': z.object({ ids: z.array(z.string()) }),
  'ai.stream': z.object({ streamId: z.string(), delta: z.discriminatedUnion('type', [z.object({ type: z.literal('text'), text: z.string() }), z.object({ type: z.literal('tool_start'), name: z.string() }), z.object({ type: z.literal('thinking'), text: z.string() })]) }),
  'ai.index.progress': z.object({ indexed: z.number(), pending: z.number(), running: z.boolean(), lastError: z.string().nullable() }),
  'agent.event': z.object({ sessionId: z.string(), event: TranscriptEventSchema }),
  'agent.delta': z.object({ sessionId: z.string(), delta: z.discriminatedUnion('type', [z.object({ type: z.literal('text'), text: z.string() }), z.object({ type: z.literal('tool_start'), name: z.string() }), z.object({ type: z.literal('thinking'), text: z.string() })]) }),
  'agent.done': z.object({ sessionId: z.string() }),
  'agent.confirm': z.object({ sessionId: z.string(), id: z.string(), tool: z.string(), risk: z.string(), summary: z.string(), input: z.unknown() }),
  'mcp.confirm': z.object({ id: z.string(), client: z.string(), tool: z.string(), risk: z.string(), summary: z.string(), input: z.unknown() }),
  'mcp.status': McpStatusSchema,
  'web.status': WebStatusSchema
} as const

export type Events = typeof events
export type EventName = keyof Events
export type EventPayload<E extends EventName> = z.output<Events[E]>

export const channelNames = Object.keys(channels) as ChannelName[]
export const eventNames = Object.keys(events) as EventName[]
