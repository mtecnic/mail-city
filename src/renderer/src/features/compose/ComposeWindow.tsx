import { isWeb, pickFiles, useNarrow, webBridge } from '@renderer/lib/platform'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Minus, Paperclip, Send, Trash2, X, Clock } from 'lucide-react'
import { invoke } from '@renderer/lib/api'
import { Button, Select, cn } from '@renderer/components/ui'
import { promptDialog } from '@renderer/components/dialogs'
import { formatBytes } from '@renderer/lib/format'
import { useCompose, type ComposerState } from '@renderer/store/compose'
import { RecipientInput, type RecipientField } from './RecipientInput'
import type { Address } from '@shared/schemas/mail'
import { useComposeEditor, EditorToolbar, EditorContent } from './Editor'
import type { DraftAttachment, DraftInput } from '@shared/schemas/compose'
import { ComposeAiBar } from '@renderer/features/ai/ComposeAiBar'

export function ComposeDock() {
  const composers = useCompose((s) => s.composers)
  const narrow = useNarrow()
  if (!composers.length) return null
  if (narrow) {
    // Phone: the newest open composer fills the screen; minimized ones wait as bars at the bottom.
    const top = composers.filter((c) => !c.minimized).at(-1)
    if (top) {
      return (
        <div className="fixed inset-0 z-40 flex bg-bg">
          <ComposeWindow key={top.key} c={top} full />
        </div>
      )
    }
    return (
      <div className="pointer-events-none fixed inset-x-0 bottom-0 z-40 flex flex-col items-stretch gap-1 px-2">
        {composers.map((c) => (
          <ComposeWindow key={c.key} c={c} full />
        ))}
      </div>
    )
  }
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-0 z-40 flex items-end justify-end gap-3 px-4">
      {composers.map((c) => (
        <ComposeWindow key={c.key} c={c} />
      ))}
    </div>
  )
}

function ComposeWindow({ c, full = false }: { c: ComposerState; full?: boolean }) {
  const qc = useQueryClient()
  const { update, close } = useCompose()
  const [draftId, setDraftId] = useState<string | null>(c.draftId)
  const [status, setStatus] = useState<string>('')
  const [error, setError] = useState<string | null>(null)
  const dirty = useRef(false)
  const editor = useComposeEditor(c.initialHtml)
  // Every identity of every account: the From line can switch the sending account.
  const identities = useQuery({ queryKey: ['identities'], queryFn: () => invoke('identities.list', {}) })
  const accounts = useQuery({ queryKey: ['accounts.list'], queryFn: () => invoke('accounts.list') })

  const buildDraft = useCallback(
    (): DraftInput => ({
      id: draftId ?? undefined,
      accountId: c.accountId,
      identityId: c.identityId,
      to: c.to,
      cc: c.cc,
      bcc: c.bcc,
      subject: c.subject,
      html: editor?.getHTML() ?? '',
      text: editor?.getText() ?? '',
      attachments: c.attachments,
      inReplyToMessageId: c.inReplyToMessageId,
      replyMode: c.replyMode
    }),
    [c, draftId, editor]
  )

  // Autosave locally (debounced) whenever something changes.
  const save = useMutation({
    mutationFn: () => invoke('drafts.save', buildDraft()),
    onSuccess: (d) => {
      setDraftId(d.id)
      dirty.current = false
      setStatus('Draft saved')
      void qc.invalidateQueries({ queryKey: ['drafts'] })
    }
  })
  useEffect(() => {
    dirty.current = true
    const t = setTimeout(() => dirty.current && !save.isPending && save.mutate(), 2500)
    return () => clearTimeout(t)
  }, [c.to, c.cc, c.bcc, c.subject, c.attachments, c.identityId])
  useEffect(() => {
    if (!editor) return
    const h = () => {
      dirty.current = true
      setStatus('')
    }
    editor.on('update', h)
    return () => {
      editor.off('update', h)
    }
  }, [editor])
  useEffect(() => {
    const t = setInterval(() => dirty.current && !save.isPending && save.mutate(), 5000)
    return () => clearInterval(t)
  }, [])

  const send = useMutation({
    mutationFn: (scheduledAt?: string) => invoke('compose.send', { draft: buildDraft(), scheduledAt }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['outbox'] })
      void qc.invalidateQueries({ queryKey: ['drafts'] })
      close(c.key)
    },
    onError: (e) => setError(e.message)
  })

  const pick = useMutation({
    mutationFn: async () => (isWeb ? uploadFiles(await pickFiles()) : invoke('compose.pickAttachments')),
    onSuccess: (files) => update(c.key, { attachments: [...c.attachments, ...files] }),
    onError: (e) => setError(e.message)
  })
  const [dropping, setDropping] = useState(false)
  const dropFiles = useMutation({
    mutationFn: (files: File[]) => {
      if (isWeb) return uploadFiles(files)
      const paths = files.map((f) => window.mail.pathForFile(f)).filter(Boolean)
      return paths.length ? invoke('compose.importFiles', { paths }) : Promise.resolve([])
    },
    onSuccess: (files) => files.length && update(c.key, { attachments: [...c.attachments, ...files] }),
    onError: (e) => setError(e.message)
  })

  const closeAndKeep = async () => {
    if (editor && (c.to.length || c.subject || editor.getText().trim() || c.attachments.length)) {
      const d = await invoke('drafts.save', buildDraft())
      void invoke('drafts.syncToServer', { id: d.id })
    } else if (draftId) {
      await invoke('drafts.discard', { id: draftId })
    }
    close(c.key)
  }
  const discard = async () => {
    if (draftId) await invoke('drafts.discard', { id: draftId })
    void qc.invalidateQueries({ queryKey: ['drafts'] })
    close(c.key)
  }

  // Right-click a recipient chip → Move to To / Cc / Bcc.
  const moveRecipient = (a: Address, to: RecipientField) => {
    const strip = (l: Address[]) => l.filter((x) => x.address !== a.address)
    const next = { to: strip(c.to), cc: strip(c.cc), bcc: strip(c.bcc) }
    next[to] = [...next[to], a]
    update(c.key, { ...next, showCc: c.showCc || to === 'cc', showBcc: c.showBcc || to === 'bcc' })
  }

  const account = accounts.data?.find((a) => a.id === c.accountId)
  const canSend = (c.to.length || c.cc.length || c.bcc.length) > 0 && !send.isPending

  if (c.minimized) {
    return (
      <div className={cn('pointer-events-auto flex cursor-pointer items-center justify-between rounded-t-lg border border-border bg-panel px-3 py-2 text-sm shadow-lg', full ? 'w-full' : 'w-64')} onClick={() => update(c.key, { minimized: false })}>
        <span className="truncate font-medium">{c.subject || 'New message'}</span>
        <button className="rounded p-0.5 hover:bg-hover" onClick={(e) => { e.stopPropagation(); void closeAndKeep() }} aria-label="Close">
          <X className="size-3.5" />
        </button>
      </div>
    )
  }

  return (
    <div
      className={cn('pointer-events-auto relative flex flex-col bg-bg', full ? 'h-full w-full pb-[env(safe-area-inset-bottom)]' : 'h-[560px] w-[640px] max-w-[calc(100vw-2rem)] rounded-t-lg border border-border shadow-2xl')}
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault()
          if (canSend) send.mutate(undefined)
        } else if (e.key === 'Escape' && !e.defaultPrevented) {
          update(c.key, { minimized: true })
        }
      }}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        if (!dropping) setDropping(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropping(false)
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return
        e.preventDefault()
        setDropping(false)
        dropFiles.mutate([...e.dataTransfer.files])
      }}
    >
      {dropping && (
        <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-t-lg border-2 border-dashed border-accent bg-accent/10 text-sm font-medium text-accent">
          <Paperclip className="mr-2 size-4" /> Drop files to attach
        </div>
      )}
      <div className="flex items-center justify-between rounded-t-lg bg-panel px-3 py-1.5 text-sm">
        <span className="truncate font-medium">{c.subject || 'New message'}</span>
        <div className="flex items-center gap-1">
          <button className="rounded p-1 hover:bg-hover" onClick={() => update(c.key, { minimized: true })} aria-label="Minimize">
            <Minus className="size-3.5" />
          </button>
          <button className="rounded p-1 hover:bg-hover" onClick={() => void closeAndKeep()} aria-label="Close">
            <X className="size-3.5" />
          </button>
        </div>
      </div>

      <div className="px-3">
        <div className="flex items-center gap-2 border-b border-border py-1 text-sm">
          <span className="w-10 text-xs text-muted">From</span>
          <span className="size-2 shrink-0 rounded-full" style={{ background: account?.color ?? 'transparent' }} title={account?.displayName} />
          <Select
            className="h-7 flex-1 border-0 bg-transparent px-0"
            value={c.identityId ?? ''}
            onChange={(e) => {
              const id = e.target.value
              const identity = identities.data?.find((i) => i.id === id)
              if (identity) update(c.key, { accountId: identity.accountId, identityId: identity.id })
            }}
          >
            {(accounts.data ?? []).map((a) => {
              const own = (identities.data ?? []).filter((i) => i.accountId === a.id)
              if (!own.length) return null
              return (
                <optgroup key={a.id} label={`${a.displayName} · ${a.email}`}>
                  {own.map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.name ? `${i.name} <${i.email}>` : i.email}
                    </option>
                  ))}
                </optgroup>
              )
            })}
          </Select>
          {!c.showCc && (
            <button className="text-xs text-muted hover:text-fg" onClick={() => update(c.key, { showCc: true })}>
              Cc
            </button>
          )}
          {!c.showBcc && (
            <button className="text-xs text-muted hover:text-fg" onClick={() => update(c.key, { showBcc: true })}>
              Bcc
            </button>
          )}
        </div>
        <RecipientInput label="To" field="to" value={c.to} onChange={(to) => update(c.key, { to })} onMoveTo={moveRecipient} autoFocus={!c.to.length} />
        {c.showCc && <RecipientInput label="Cc" field="cc" value={c.cc} onChange={(cc) => update(c.key, { cc })} onMoveTo={moveRecipient} />}
        {c.showBcc && <RecipientInput label="Bcc" field="bcc" value={c.bcc} onChange={(bcc) => update(c.key, { bcc })} onMoveTo={moveRecipient} />}
        <input className="h-8 w-full border-b border-border bg-transparent text-sm outline-none placeholder:text-muted" placeholder="Subject" value={c.subject} onChange={(e) => update(c.key, { subject: e.target.value })} />
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" onClick={() => editor?.commands.focus()}>
        <EditorContent editor={editor} className="flex flex-1 flex-col" />
      </div>

      {c.attachments.length > 0 && (
        <div className="flex flex-wrap gap-2 border-t border-border px-3 py-2">
          {c.attachments.map((a) => (
            <span key={a.path} className="flex items-center gap-1.5 rounded-md border border-border bg-panel px-2 py-0.5 text-xs">
              <Paperclip className="size-3 text-muted" />
              <span className="max-w-48 truncate" title={a.filename}>
                {a.filename}
              </span>
              <span className="text-muted">{formatBytes(a.size)}</span>
              <button className="text-muted hover:text-fg" onClick={() => update(c.key, { attachments: c.attachments.filter((x) => x.path !== a.path) })} aria-label="Remove">
                <X className="size-3" />
              </button>
            </span>
          ))}
        </div>
      )}

      <ComposeAiBar editor={editor} accountId={c.accountId} inReplyToMessageId={c.inReplyToMessageId} />
      <EditorToolbar editor={editor} />
      {error && <div className="px-3 py-1 text-xs text-danger">{error}</div>}
      <div className="flex items-center gap-2 border-t border-border px-3 py-2">
        <Button variant="primary" onClick={() => send.mutate(undefined)} disabled={!canSend} loading={send.isPending} title="Send (Ctrl+Enter)">
          <Send className="size-4" /> Send
        </Button>
        <Button
          variant="ghost"
          size="sm"
          title="Schedule send"
          disabled={!canSend}
          onClick={async () => {
            const inAnHour = new Date(Date.now() + 3600_000)
            const pad = (n: number) => String(n).padStart(2, '0')
            const when = await promptDialog({
              title: 'Schedule send',
              label: 'Send at',
              defaultValue: `${inAnHour.getFullYear()}-${pad(inAnHour.getMonth() + 1)}-${pad(inAnHour.getDate())} ${pad(inAnHour.getHours())}:${pad(inAnHour.getMinutes())}`,
              placeholder: 'YYYY-MM-DD HH:MM',
              okLabel: 'Schedule',
              validate: (s) => {
                const d = new Date(s)
                return Number.isNaN(d.getTime()) ? 'Enter a date like 2026-11-03 09:00' : d.getTime() < Date.now() ? 'Pick a time in the future' : null
              }
            })
            if (!when) return
            send.mutate(new Date(when).toISOString())
          }}
        >
          <Clock className="size-4" />
        </Button>
        <Button variant="ghost" size="sm" onClick={() => pick.mutate()} title="Attach files">
          <Paperclip className="size-4" />
        </Button>
        <span className={cn('ml-auto text-xs text-muted', save.isPending && 'opacity-60')}>{save.isPending ? 'Saving…' : status}</span>
        <Button variant="ghost" size="sm" onClick={() => void discard()} title="Discard draft">
          <Trash2 className="size-4" />
        </Button>
      </div>
    </div>
  )
}

/** Upload files picked or dropped in a browser (web access) as draft attachments. */
async function uploadFiles(files: File[]): Promise<DraftAttachment[]> {
  const web = webBridge()
  if (!web) return []
  const out: DraftAttachment[] = []
  for (const f of files) out.push(await web.upload(f))
  return out
}
