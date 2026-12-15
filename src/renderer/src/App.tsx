import { useEffect } from 'react'
import { useTheme } from './lib/theme'
import { invoke, onEvent, useInvalidateOn } from './lib/api'
import { useUi } from './store/ui'
import { SettingsPage } from './features/settings/SettingsPage'
import { MailView } from './features/mail/MailView'
import { McpConfirmToasts } from './features/settings/McpSettings'
import { ContextMenuHost } from './components/ContextMenu'
import { DialogHost } from './components/dialogs'
import { ToastHost } from './components/toast'
import { TitleBar } from './components/TitleBar'
import { useComposeActions } from './features/compose/useComposeActions'
import { isWeb, webBridge } from './lib/platform'

const ACCOUNT_KEYS = [['accounts.list']]

export function App() {
  useTheme()
  const { settingsOpen, setSettingsOpen, settingsSection, openSettings } = useUi()
  const { newMessage } = useComposeActions()
  useInvalidateOn('accounts.changed', ACCOUNT_KEYS)

  // Application-menu commands that are not about the selected mail (those run in MailView).
  useEffect(
    () =>
      onEvent('app.command', ({ command }) => {
        if (command === 'settings') openSettings()
        else if (command === 'backup') openSettings('general')
        else if (command === 'checkUpdates') {
          openSettings('general')
          void invoke('update.check').catch(() => {})
        } else if (useUi.getState().settingsOpen) {
          // Mail commands need the mail view; compose works from anywhere.
          setSettingsOpen(false)
          if (command === 'compose') void newMessage()
        }
      }),
    [openSettings, setSettingsOpen, newMessage]
  )

  return (
    <div className="flex h-dvh w-screen flex-col overflow-hidden">
      {!isWeb && <TitleBar />}
      <div className="min-h-0 flex-1">
        {isWeb ? (
          // Over web access, Settings stay on the PC; the gear becomes Sign out.
          <MailView onSettings={() => void webBridge()?.logout()} />
        ) : settingsOpen ? (
          <SettingsPage key={settingsSection ?? 'default'} initial={settingsSection ?? undefined} onBack={() => setSettingsOpen(false)} />
        ) : (
          <MailView onSettings={() => setSettingsOpen(true)} />
        )}
      </div>
      <McpConfirmToasts />
      <ContextMenuHost />
      <DialogHost />
      <ToastHost />
    </div>
  )
}
