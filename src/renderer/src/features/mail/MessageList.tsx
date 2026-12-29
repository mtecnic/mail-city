import { isWeb } from '@renderer/lib/platform'
import { useEffect, useMemo, useRef } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useVirtualizer } from '@tanstack/react-virtual'
import { Archive, AlertOctagon, AlarmClock, CheckCircle2, FolderInput, Inbox, Mail, MailOpen, Paperclip, SearchX, Star, Trash2, X } from 'lucide-react'
import { invoke } from '@renderer/lib/api'
import { Button, cn, Spinner } from '@renderer/components/ui'
import { useContextMenu } from '@renderer/components/ContextMenu'
import { useUi } from '@renderer/store/ui'
import { formatListDate, initials, avatarColor } from '@renderer/lib/format'
import { useComposeActions } from '@renderer/features/compose/useComposeActions'
import { useMessageList, useMailActions, useFolders } from './hooks'
import { expandRowIds, messageMenu, rowFlagged, rowIds, rowUnread, type MessageMenuDeps } from './menus'
import { DND_TYPE } from './Sidebar'
import { usePrint } from './usePrint'
import type { MessageListItem } from '@shared/schemas/mail'

/** Everything the message menu / shortcuts need, shared by list, reading pane and MailView. */
export function useMessageMenuDeps(): MessageMenuDeps {
  const qc = useQueryClient()
  const folders = useFolders()
  const actions = useMailActions()
  const compose = useComposeActions()
  const { selectMessage, setSourceMessageId, setMailbox, setRuleDraft, openSettings } = useUi()
  const printer = usePrint()
  const snooze = useMutation({
    mutationFn: (v: { ids: string[]; until: Date }) => invoke('messages.snooze', { ids: v.ids, until: v.until.toISOString() }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['messages'] })
      selectMessage(null)
    }
  })
  const clear = (fn: (ids: string[]) => void) => (ids: string[]) => {
    fn(ids)
    selectMessage(null)
  }
  return useMemo(
    () => ({
      folders: folders.data ?? [],
      actions: {
        setFlags: (v) => actions.setFlags.mutate(v as never),
        archive: clear((ids) => actions.archive.mutate(ids)),
        del: clear((ids) => actions.del.mutate(ids)),
        move: (v) => {
          actions.move.mutate(v)
          selectMessage(null)
        },
        junk: (v) => {
          actions.junk.mutate(v)
          selectMessage(null)
        }
      },
      reply: (id, mode) => void compose.reply(id, mode),
      snooze: (ids, until) => snooze.mutate({ ids, until }),
      viewSource: (id) => setSourceMessageId(id),
      open: (id) => selectMessage(id),
      search: (query) => setMailbox({ kind: 'search', query, within: null }),
      filterLike: isWeb
        ? undefined
        : (m) => {
            setRuleDraft({ name: `From ${m.from.name || m.from.address}`, conditions: { match: 'all', items: [{ field: 'from', op: 'contains', value: m.from.address }] }, actions: [{ type: 'markRead' }], accountIds: [m.accountId] })
            openSettings('rules')
          },
      print: (ids, pdf) => void printer.print(ids, { mode: ids.length > 1 ? 'separate' : 'conversation', pdf }),
      printConversation: (m, pdf) => (m.threadId ? void printer.printConversation(m.threadId, m.id, { pdf }) : void printer.print([m.id], { mode: 'conversation', pdf }))
    }),
    [folders.data, actions.setFlags, actions.archive, actions.del, actions.move, actions.junk, compose, snooze, selectMessage, setSourceMessageId, setMailbox, setRuleDraft, openSettings, printer]
  )
}

export function MessageList() {
  const { mailbox, selectedMessageId, selectedIds, selectMessage, toggleSelected, clearSelection } = useUi()
  const q = useMessageList(mailbox)
  const actions = useMailActions()
  const deps = useMessageMenuDeps()
  const menu = useContextMenu()
  const items = useMemo(() => q.data?.pages.flat() ?? [], [q.data])
  const parentRef = useRef<HTMLDivElement>(null)

  const rowVirtualizer = useVirtualizer({
    count: items.length + (q.hasNextPage ? 1 : 0),
    getScrollElement: () => parentRef.current,
    estimateSize: () => 64,
    overscan: 12
  })

  const vItems = rowVirtualizer.getVirtualItems()
  useEffect(() => {
    const last = vItems[vItems.length - 1]
    if (last && last.index >= items.length - 1 && q.hasNextPage && !q.isFetchingNextPage) void q.fetchNextPage()
  }, [vItems, items.length, q])

  const selected = items.filter((m) => selectedIds.includes(m.id))
  const openMenuFor = (e: React.MouseEvent, m: MessageListItem) => {
    const target = selectedIds.includes(m.id) && selectedIds.length > 1 ? selected : [m]
    if (!selectedIds.includes(m.id)) selectMessage(m.id)
    menu.open(e, messageMenu(target, deps))
  }

  const onKey = (e: React.KeyboardEvent) => {
    // Keys typed into a checkbox or other control must not move the selection.
    if ((e.target as HTMLElement).closest('input, button, [contenteditable="true"]')) return
    const idx = items.findIndex((m) => m.id === selectedMessageId)
    const dir = e.key === 'j' || e.key === 'ArrowDown' ? 1 : e.key === 'k' || e.key === 'ArrowUp' ? -1 : 0
    if (!dir) return
    e.preventDefault()
    const to = Math.max(0, Math.min(items.length - 1, idx + dir))
    const target = items[to]
    if (!target) return
    if (e.shiftKey) selectMessage(target.id, { range: [...new Set([...selectedIds, selectedMessageId ?? target.id, target.id])] })
    else selectMessage(target.id)
    rowVirtualizer.scrollToIndex(to)
  }

  if (q.isLoading) return <ListSkeleton />
  if (!items.length) return <EmptyList error={q.isError ? q.error.message : null} mailbox={mailbox} />

  const allSelected = items.length > 0 && selected.length >= items.length
  // A conversation row stands for all of its messages in this mailbox.
  const ids = expandRowIds(items, selectedIds)
  const multi = selectedIds.length > 1
  const grouped = items.some((m) => m.conversation)

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-8 items-center gap-2 border-b border-border px-3 text-xs">
        <input type="checkbox" checked={allSelected} onChange={(e) => (e.target.checked ? selectMessage(items[0]!.id, { range: items.map((m) => m.id) }) : clearSelection())} title="Select all loaded" />
        {multi ? (
          <>
            <span className="text-muted">{selectedIds.length} selected</span>
            <span className="ml-auto flex items-center gap-0.5">
              <Button size="sm" variant="ghost" title="Mark read" onClick={() => actions.setFlags.mutate({ ids, flags: { seen: true } })}>
                <MailOpen className="size-3.5" />
              </Button>
              <Button size="sm" variant="ghost" title="Archive" onClick={() => deps.actions.archive(ids)}>
                <Archive className="size-3.5" />
              </Button>
              <Button size="sm" variant="ghost" title="Move to…" onClick={(e) => menu.openAt(e.currentTarget, messageMenu(selected, deps).filter((i) => 'label' in i && i.label === 'Move to…'))}>
                <FolderInput className="size-3.5" />
              </Button>
              <Button size="sm" variant="ghost" title="Junk" onClick={() => deps.actions.junk({ ids, junk: true })}>
                <AlertOctagon className="size-3.5" />
              </Button>
              <Button size="sm" variant="ghost" title="Delete" onClick={() => deps.actions.del(ids)}>
                <Trash2 className="size-3.5" />
              </Button>
              <Button size="sm" variant="ghost" title="Clear selection" onClick={clearSelection}>
                <X className="size-3.5" />
              </Button>
            </span>
          </>
        ) : (
          <span className="text-muted">
            {items.length}
            {q.hasNextPage ? '+' : ''} {grouped ? 'conversations' : 'messages'}
          </span>
        )}
      </div>
      <div ref={parentRef} className="min-h-0 flex-1 overflow-y-auto outline-none" tabIndex={0} onKeyDown={onKey}>
        <div style={{ height: rowVirtualizer.getTotalSize(), position: 'relative' }}>
          {vItems.map((v) => {
            const m = items[v.index]
            return (
              <div key={v.key} data-index={v.index} ref={rowVirtualizer.measureElement} className="absolute left-0 top-0 w-full" style={{ transform: `translateY(${v.start}px)` }}>
                {m ? (
                  <Row
                    m={m}
                    active={m.id === selectedMessageId}
                    checked={selectedIds.includes(m.id)}
                    showCheckbox={multi || selectedIds.length > 0}
                    onClick={(e) => {
                      // With several messages ticked, a plain click adds or removes a row instead of replacing the selection.
                      if (e.ctrlKey || e.metaKey || multi) toggleSelected(m.id)
                      else if (e.shiftKey && selectedMessageId) {
                        const a = items.findIndex((x) => x.id === selectedMessageId)
                        const b = v.index
                        selectMessage(m.id, { range: items.slice(Math.min(a, b), Math.max(a, b) + 1).map((x) => x.id) })
                      } else selectMessage(m.id)
                    }}
                    onContextMenu={(e) => openMenuFor(e, m)}
                    onToggle={() => toggleSelected(m.id)}
                    // Starring marks the newest message; unstarring clears every star in the conversation.
                    onStar={() => actions.setFlags.mutate(rowFlagged(m) ? { ids: rowIds(m), flags: { flagged: false } } : { ids: [m.id], flags: { flagged: true } })}
                    onQuick={(kind, e) => {
                      if (kind === 'archive') deps.actions.archive(rowIds(m))
                      else if (kind === 'delete') deps.actions.del(rowIds(m))
                      else if (kind === 'read') actions.setFlags.mutate({ ids: rowIds(m), flags: { seen: rowUnread(m) } })
                      else if (kind === 'snooze') {
                        const snoozeItem = messageMenu([m], deps).find((i) => 'label' in i && i.label === 'Snooze…') as { submenu?: unknown } | undefined
                        menu.openAt(e.currentTarget as HTMLElement, (snoozeItem?.submenu as never[]) ?? [])
                      }
                    }}
                    dragIds={expandRowIds(items, selectedIds.includes(m.id) ? selectedIds : [m.id])}
                  />
                ) : (
                  <div className="flex h-12 items-center justify-center">
                    <Spinner />
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

type QuickAction = 'archive' | 'delete' | 'read' | 'snooze'

function Row({ m, active, checked, showCheckbox, onClick, onContextMenu, onToggle, onStar, onQuick, dragIds }: { m: MessageListItem; active: boolean; checked: boolean; showCheckbox: boolean; onClick: (e: React.MouseEvent) => void; onContextMenu: (e: React.MouseEvent) => void; onToggle: () => void; onStar: () => void; onQuick: (kind: QuickAction, e: React.MouseEvent) => void; dragIds: string[] }) {
  const unread = rowUnread(m)
  const flagged = rowFlagged(m)
  const who = m.from.name || m.from.address
  const onCheckbox = useRef(false)
  return (
    <div
      className={cn('group flex cursor-default gap-1 border-b border-border py-2 pr-2 pl-1 select-none compact:py-1', active ? 'bg-accent/15' : checked ? 'bg-accent/10' : 'hover:bg-hover')}
      onClick={onClick}
      onContextMenu={onContextMenu}
      onMouseDown={(e) => (onCheckbox.current = !!(e.target as HTMLElement).closest('[data-select]'))}
      draggable
      onDragStart={(e) => {
        if (onCheckbox.current) return e.preventDefault()
        e.dataTransfer.setData(DND_TYPE, JSON.stringify({ ids: dragIds, accountId: m.accountId }))
        e.dataTransfer.effectAllowed = 'move'
      }}
    >
      {/* A generous hit area around the checkbox: a near miss must tick, not open, the row. */}
      <label
        data-select
        className="flex shrink-0 cursor-pointer items-start px-1.5 pt-2.5"
        onClick={(e) => e.stopPropagation()}
        title="Select"
      >
        <input type="checkbox" className={cn('size-3.5', !checked && !showCheckbox && 'opacity-0 group-hover:opacity-100')} checked={checked} onChange={onToggle} aria-label="Select" />
      </label>
      <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold text-white compact:size-6 compact:text-[9px]" style={{ background: avatarColor(m.from.address) }}>
        {initials(m.from.name, m.from.address)}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className={cn('truncate text-sm', unread ? 'font-semibold' : 'text-fg')}>{who}</span>
          {m.threadCount > 1 && <span className="text-xs text-muted">{m.threadCount}</span>}
          <span className="ml-auto shrink-0 text-xs text-muted group-hover:hidden">{formatListDate(m.date)}</span>
          {/* Hover actions take the date's place. */}
          <span className="-my-1 ml-auto hidden shrink-0 items-center gap-0.5 group-hover:flex">
            <QuickButton label="Archive (e)" onClick={(e) => onQuick('archive', e)}>
              <Archive className="size-3.5" />
            </QuickButton>
            <QuickButton label="Delete (#)" onClick={(e) => onQuick('delete', e)}>
              <Trash2 className="size-3.5" />
            </QuickButton>
            <QuickButton label={unread ? 'Mark read' : 'Mark unread (u)'} onClick={(e) => onQuick('read', e)}>
              {unread ? <MailOpen className="size-3.5" /> : <Mail className="size-3.5" />}
            </QuickButton>
            <QuickButton label="Snooze (z)" onClick={(e) => onQuick('snooze', e)}>
              <AlarmClock className="size-3.5" />
            </QuickButton>
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className={cn('truncate text-sm', unread && 'font-medium')}>{m.subject || '(no subject)'}</span>
          {m.hasAttachments && <Paperclip className="size-3 shrink-0 text-muted" />}
          {m.aiPriority !== null && m.aiPriority >= 3 && <span className="shrink-0 rounded bg-danger/15 px-1 text-[10px] font-medium text-danger">urgent</span>}
          {m.aiCategory && !['primary', 'needs_reply'].includes(m.aiCategory) && <span className="shrink-0 rounded bg-hover px-1 text-[10px] text-muted">{m.aiCategory.replace('_', ' ')}</span>}
          {m.aiCategory === 'needs_reply' && <span className="shrink-0 rounded bg-accent/15 px-1 text-[10px] text-accent">reply</span>}
        </div>
        <div className="truncate text-xs text-muted compact:hidden">{m.snippet}</div>
      </div>
      <button
        className={cn('self-start rounded p-0.5', flagged ? 'text-yellow-500' : 'text-muted opacity-0 group-hover:opacity-100')}
        onClick={(e) => {
          e.stopPropagation()
          onStar()
        }}
        aria-label="Star"
      >
        <Star className="size-3.5" fill={flagged ? 'currentColor' : 'none'} />
      </button>
    </div>
  )
}

function QuickButton({ label, onClick, children }: { label: string; onClick: (e: React.MouseEvent) => void; children: React.ReactNode }) {
  return (
    <button
      className="rounded p-1 text-muted hover:bg-bg hover:text-fg"
      title={label}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation()
        onClick(e)
      }}
    >
      {children}
    </button>
  )
}

function ListSkeleton() {
  return (
    <div className="flex-1 overflow-hidden" aria-busy="true" aria-label="Loading messages">
      {Array.from({ length: 9 }, (_, i) => (
        <div key={i} className="flex gap-2 border-b border-border px-3 py-2.5">
          <div className="size-8 shrink-0 animate-pulse rounded-full bg-hover" />
          <div className="flex-1 space-y-1.5">
            <div className="h-3 w-2/5 animate-pulse rounded bg-hover" />
            <div className="h-3 w-4/5 animate-pulse rounded bg-hover" />
            <div className="h-2.5 w-3/5 animate-pulse rounded bg-hover" />
          </div>
        </div>
      ))}
    </div>
  )
}

function EmptyList({ error, mailbox }: { error: string | null; mailbox: ReturnType<typeof useUi.getState>['mailbox'] }) {
  const inboxLike = (mailbox.kind === 'unified' && (mailbox.specialUse === 'inbox' || mailbox.specialUse === 'focused')) || mailbox.kind === 'folder'
  const [Icon, title, hint] = error
    ? [AlertOctagon, 'Could not load messages', error]
    : mailbox.kind === 'search'
      ? [SearchX, `No results for “${mailbox.query}”`, 'Try fewer words, or operators like from: subject: has:attachment']
      : mailbox.kind === 'snoozed'
        ? [AlarmClock, 'Nothing snoozed', 'Snooze a message to bring it back later.']
        : inboxLike
          ? [CheckCircle2, 'You’re all caught up', 'New mail will appear here.']
          : [Inbox, 'Nothing here', '']
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
      <Icon className={cn('size-8', error ? 'text-danger' : 'text-muted/60')} />
      <div className="text-sm font-medium">{title}</div>
      {hint && <div className="max-w-64 text-xs text-muted">{hint}</div>}
    </div>
  )
}
