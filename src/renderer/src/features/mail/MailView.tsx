import { useCallback, useEffect, useState } from 'react'
import { Sidebar } from './Sidebar'
import { MessageList } from './MessageList'
import { ReadingPane } from './ReadingPane'
import { useUi } from '@renderer/store/ui'
import { useMailActions, useFolders, useMessageList } from './hooks'
import { AddAccountDialog } from '@renderer/features/accounts/AddAccountDialog'
import { ComposeDock } from '@renderer/features/compose/ComposeWindow'
import { OutboxView, UndoSendToast } from '@renderer/features/compose/OutboxView'
import { useComposeActions } from '@renderer/features/compose/useComposeActions'
import { SearchBar } from './SearchBar'
import { AppEvents, UpdateBanner } from '@renderer/features/app/AppEvents'
import { Welcome, ShortcutHelp } from '@renderer/features/app/Welcome'
import { AssistantPanel } from '@renderer/features/ai/AssistantPanel'
import { AskMailCard } from '@renderer/features/ai/AskMail'
import { EditAccountDialog } from '@renderer/features/accounts/EditAccountDialog'
import { RestoreBackupDialog } from '@renderer/features/settings/BackupDialogs'
import { SourceDialog } from './SourceDialog'
import { useMessageMenuDeps } from './MessageList'
import { expandRowIds, messageMenu } from './menus'
import { useContextMenu } from '@renderer/components/ContextMenu'
import { useQuery } from '@tanstack/react-query'
import { invoke, onEvent } from '@renderer/lib/api'
import type { AppCommand } from '@shared/ipc'
import { usePrint } from './usePrint'
import { isWeb, useNarrow } from '@renderer/lib/platform'
import { ArrowLeft, Bot, Menu, PenSquare } from 'lucide-react'
import { ResizeHandle } from '@renderer/components/ResizeHandle'
import { useLayout, PANE_LIMITS } from '@renderer/store/layout'

export function MailView({ onSettings }: { onSettings: () => void }) {
  const [adding, setAdding] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const [help, setHelp] = useState(false)
  const [assistant, setAssistant] = useState(false)
  const accounts = useQuery({ queryKey: ['accounts.list'], queryFn: () => invoke('accounts.list') })
  const { mailbox, selectedMessageId, selectedIds, selectMessage, toggleSelected, editAccount, closeEditAccount, sourceMessageId, setSourceMessageId, toggleCard } = useUi()
  const actions = useMailActions()
  const deps = useMessageMenuDeps()
  const menu = useContextMenu()
  const list = useMessageList(mailbox)
  const compose = useComposeActions()
  const folders = useFolders()
  const layout = useLayout()
  const narrow = useNarrow()
  const [drawer, setDrawer] = useState(false)
  // The folder drawer closes once a mailbox is chosen.
  useEffect(() => setDrawer(false), [mailbox])

  const title = (() => {
    if (mailbox.kind === 'unified') return { inbox: 'All inboxes', focused: 'Focused', flagged: 'Starred', sent: 'All sent', drafts: 'All drafts' }[mailbox.specialUse]
    if (mailbox.kind === 'outbox') return 'Outbox'
    if (mailbox.kind === 'snoozed') return 'Snoozed'
    if (mailbox.kind === 'search') {
      const w = mailbox.within
      const where = w?.kind === 'folder' ? folders.data?.find((f) => f.id === w.folderId)?.name : null
      return where ? `Search in ${where}: ${mailbox.query}` : `Search: ${mailbox.query}`
    }
    return folders.data?.find((f) => f.id === mailbox.folderId)?.name ?? ''
  })()

  const printer = usePrint()

  /**
   * One place for every mail action, shared by the keyboard shortcuts and the application
   * menu (File / Message / View / Help), so both always behave the same.
   */
  const runCommand = useCallback(
    (cmd: AppCommand) => {
      const rows = list.data?.pages.flat() ?? []
      const picked = selectedIds.length ? selectedIds : selectedMessageId ? [selectedMessageId] : []
      // A conversation row stands for all of its messages in this mailbox.
      const ids = expandRowIds(rows, picked)
      const one = selectedMessageId
      switch (cmd) {
        case 'compose':
          return void compose.newMessage()
        case 'shortcuts':
          return setHelp((h) => !h)
        case 'toggleSidebar':
          return useLayout.getState().toggleSidebar()
        case 'toggleAssistant':
          return setAssistant((a) => !a)
        case 'find':
          return document.getElementById('mail-search')?.focus()
      }
      if (!ids.length) return
      switch (cmd) {
        case 'archive':
          return actions.archive.mutate(ids, { onSuccess: () => selectMessage(null) })
        case 'delete':
          return actions.del.mutate(ids, { onSuccess: () => selectMessage(null) })
        case 'star':
          return actions.setFlags.mutate({ ids: picked, flags: { flagged: true } })
        case 'markUnread':
          return actions.setFlags.mutate({ ids, flags: { seen: false } })
        case 'markRead':
          return actions.setFlags.mutate({ ids, flags: { seen: true } })
        case 'junk':
          return deps.actions.junk({ ids, junk: true })
        case 'print':
        case 'printPdf':
          return void printer.print(picked, { mode: picked.length > 1 ? 'separate' : 'conversation', pdf: cmd === 'printPdf' })
        case 'move':
        case 'snooze': {
          const items = rows.filter((m) => picked.includes(m.id))
          const sub = messageMenu(items, deps).find((i) => 'label' in i && i.label === (cmd === 'move' ? 'Move to…' : 'Snooze…')) as { submenu?: unknown } | undefined
          const entries = sub && typeof sub.submenu === 'function' ? (sub.submenu as () => never[])() : ((sub?.submenu as never[]) ?? [])
          const anchor = document.querySelector('[data-index]') as HTMLElement | null
          if (entries.length) menu.open({ clientX: anchor ? anchor.getBoundingClientRect().right : 400, clientY: anchor ? anchor.getBoundingClientRect().top : 120 }, entries)
          return
        }
      }
      if (!one) return
      switch (cmd) {
        case 'reply':
          return void compose.reply(one, 'reply')
        case 'replyAll':
          return void compose.reply(one, 'replyAll')
        case 'forward':
          return void compose.reply(one, 'forward')
        case 'viewSource':
          return setSourceMessageId(one)
        case 'saveSource':
          return isWeb ? setSourceMessageId(one) : void invoke('messages.saveSource', { id: one })
      }
    },
    [selectedIds, selectedMessageId, actions, selectMessage, compose, deps, list.data, menu, printer, setSourceMessageId]
  )

  // Menu items arrive from the main process.
  useEffect(() => onEvent('app.command', ({ command }) => runCommand(command)), [runCommand])

  // Global keyboard shortcuts (Gmail-style).
  useEffect(() => {
    const KEYS: Record<string, AppCommand> = { e: 'archive', '#': 'delete', Delete: 'delete', s: 'star', u: 'markUnread', I: 'markRead', '!': 'junk', v: 'move', z: 'snooze', r: 'reply', a: 'replyAll', f: 'forward' }
    const h = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 's') {
        e.preventDefault()
        runCommand('toggleSidebar')
        return
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'j') {
        e.preventDefault()
        runCommand('toggleAssistant')
        return
      }
      if (target.closest('input, textarea, select, [contenteditable="true"], .ProseMirror, [data-ctx-menu]') || e.ctrlKey || e.metaKey || e.altKey) return
      // Never act on the selected messages while a dialog or menu is on screen.
      if (document.querySelector('[role="dialog"], [data-ctx-menu]')) return
      if (e.key === 'c') {
        e.preventDefault()
        runCommand('compose')
        return
      }
      if (e.key === '?') {
        e.preventDefault()
        runCommand('shortcuts')
        return
      }
      const cmd = KEYS[e.key]
      if (cmd) {
        runCommand(cmd)
      } else if (e.key === 'x') {
        if (selectedMessageId) toggleSelected(selectedMessageId)
      } else if (e.key === 'Enter') {
        if (!selectedMessageId) return
        toggleCard()
      } else if (e.key === 'Escape') {
        if (!selectedMessageId && !selectedIds.length) return
        selectMessage(null)
      } else {
        return
      }
      e.preventDefault()
    }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [runCommand, selectedIds, selectedMessageId, selectMessage, toggleSelected, toggleCard])

  const dialogs = (
    <>
      {!isWeb && <AddAccountDialog open={adding} onClose={() => setAdding(false)} />}
      {!isWeb && <RestoreBackupDialog open={restoring} onClose={() => setRestoring(false)} />}
      <ShortcutHelp open={help} onClose={() => setHelp(false)} />
      {!isWeb && <EditAccountDialog accountId={editAccount?.id ?? null} initialTab={editAccount?.tab} onClose={closeEditAccount} />}
      <SourceDialog messageId={sourceMessageId} onClose={() => setSourceMessageId(null)} />
      <ComposeDock />
      <UndoSendToast />
    </>
  )

  if (narrow) {
    // Phone layout: the list or one message at a time, folders in a drawer, assistant full screen.
    const reading = !!selectedMessageId || selectedIds.length > 1
    const iconBtn = 'flex size-10 shrink-0 items-center justify-center rounded-md text-muted hover:bg-hover hover:text-fg'
    return (
      <div className="flex h-full w-full flex-col pt-[env(safe-area-inset-top)]">
        <AppEvents />
        <UpdateBanner />
        {accounts.data?.length === 0 ? (
          isWeb ? <div className="flex flex-1 items-center justify-center p-8 text-center text-sm text-muted">No accounts yet. Add your mail accounts in Mail City on your PC.</div> : <Welcome onAddAccount={() => setAdding(true)} onRestore={() => setRestoring(true)} />
        ) : reading ? (
          <section className="flex min-h-0 flex-1 flex-col">
            <header className="flex h-11 shrink-0 items-center gap-1 border-b border-border px-1">
              <button className={iconBtn} aria-label="Back to the list" onClick={() => selectMessage(null)}>
                <ArrowLeft className="size-5" />
              </button>
              <span className="min-w-0 flex-1 truncate text-sm font-semibold">{title}</span>
            </header>
            <ReadingPane onCompose={(mode, m) => void compose.reply(m.id, mode)} />
          </section>
        ) : (
          <section className="flex min-h-0 flex-1 flex-col">
            <header className="flex h-11 shrink-0 items-center gap-1 border-b border-border px-1">
              <button className={iconBtn} aria-label="Folders" onClick={() => setDrawer(true)}>
                <Menu className="size-5" />
              </button>
              <span className="min-w-0 flex-1 truncate text-sm font-semibold">{title}</span>
              <button className={iconBtn} aria-label="Assistant" onClick={() => setAssistant(true)}>
                <Bot className="size-5" />
              </button>
              <button className={iconBtn} aria-label="New message" onClick={() => void compose.newMessage()}>
                <PenSquare className="size-5" />
              </button>
            </header>
            {mailbox.kind === 'outbox' ? (
              <OutboxView />
            ) : (
              <>
                <SearchBar />
                {mailbox.kind === 'search' && <AskMailCard key={mailbox.query} question={mailbox.query} />}
                <MessageList />
              </>
            )}
          </section>
        )}
        {drawer && (
          <div className="fixed inset-0 z-30 flex" role="dialog" aria-label="Folders">
            <div className="h-full w-[85vw] max-w-80 shadow-2xl">
              <Sidebar drawer onAddAccount={() => setAdding(true)} onSettings={onSettings} onAssistant={() => setAssistant(true)} />
            </div>
            <button className="flex-1 bg-black/40" aria-label="Close folders" onClick={() => setDrawer(false)} />
          </div>
        )}
        {assistant && (
          <div className="fixed inset-0 z-30 flex bg-bg">
            <AssistantPanel width={window.innerWidth} onClose={() => setAssistant(false)} />
          </div>
        )}
        {dialogs}
      </div>
    )
  }

  return (
    <div className="flex h-full w-full flex-col">
      <AppEvents />
      <UpdateBanner />
      <div className="flex min-h-0 flex-1">
      <Sidebar onAddAccount={() => setAdding(true)} onSettings={onSettings} onAssistant={() => setAssistant((a) => !a)} />
      {!layout.sidebarCollapsed && <ResizeHandle label="Sidebar width" value={layout.sidebar} min={PANE_LIMITS.sidebar[0]} max={PANE_LIMITS.sidebar[1]} onChange={(w) => layout.setWidth('sidebar', w)} onReset={() => layout.reset('sidebar')} />}
      {accounts.data?.length === 0 ? (
        isWeb ? <div className="flex flex-1 items-center justify-center p-8 text-center text-sm text-muted">No accounts yet. Add your mail accounts in Mail City on your PC.</div> : <Welcome onAddAccount={() => setAdding(true)} onRestore={() => setRestoring(true)} />
      ) : mailbox.kind === 'outbox' ? (
        <section className="flex min-w-0 flex-1 flex-col">
          <header className="flex h-10 items-center border-b border-border px-3 text-sm font-semibold">{title}</header>
          <OutboxView />
        </section>
      ) : (
        <>
          <section className="flex shrink-0 flex-col border-r border-border" style={{ width: layout.list }}>
            <SearchBar />
            <header className="flex h-8 items-center border-b border-border px-3 text-xs font-semibold text-muted">{title}</header>
            {mailbox.kind === 'search' && <AskMailCard key={mailbox.query} question={mailbox.query} />}
            <MessageList />
          </section>
          <ResizeHandle label="Message list width" value={layout.list} min={PANE_LIMITS.list[0]} max={PANE_LIMITS.list[1]} onChange={(w) => layout.setWidth('list', w)} onReset={() => layout.reset('list')} />
          <section className="flex min-w-0 flex-1 flex-col">
            <ReadingPane onCompose={(mode, m) => void compose.reply(m.id, mode)} />
          </section>
        </>
      )}
      {assistant && (
        <>
          <ResizeHandle label="Assistant width" grow="left" value={layout.assistant} min={PANE_LIMITS.assistant[0]} max={PANE_LIMITS.assistant[1]} onChange={(w) => layout.setWidth('assistant', w)} onReset={() => layout.reset('assistant')} />
          <AssistantPanel width={layout.assistant} onClose={() => setAssistant(false)} />
        </>
      )}
      </div>
      {dialogs}
    </div>
  )
}
