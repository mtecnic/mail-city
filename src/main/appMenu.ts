/**
 * The application menu (File / Edit / View / Message / Help) and title bar colours.
 *
 * The window draws its own title bar in the app's colours; its menu buttons pop up the
 * submenus defined here, so there is one menu definition for the title bar, the keyboard
 * accelerators and (on macOS) the system menu bar. The builders are pure so they can be
 * tested without a window.
 */
import { Menu, type BrowserWindow, type MenuItemConstructorOptions } from 'electron'
import type { AppCommand, TopMenu } from '@shared/ipc'

export const TITLEBAR_HEIGHT = 36

type Theme = 'system' | 'light' | 'dark'
type Density = 'comfortable' | 'compact'

/** Caption-button area colours, matching `--color-panel` / `--color-fg` in globals.css. */
export function titleBarColors(theme: Theme, systemDark: boolean): { color: string; symbolColor: string } {
  const dark = theme === 'dark' || (theme === 'system' && systemDark)
  return dark ? { color: '#12151c', symbolColor: '#e6e8ee' } : { color: '#f6f7f9', symbolColor: '#15171c' }
}

export interface MenuState {
  theme: Theme
  density: Density
  /** Message list shows one line per conversation. */
  conversations: boolean
  /** Development build: adds Reload and Developer Tools. */
  dev: boolean
  platform: NodeJS.Platform
}

export interface MenuHandlers {
  command(c: AppCommand): void
  setTheme(t: Theme): void
  setDensity(d: Density): void
  setConversations(on: boolean): void
  openLogs(): void
  openExternal(url: string): void
  about(): void
  quit(): void
}

export const REPO_URL = 'https://github.com/mtecnic/mail-city'

/**
 * Builds the menu. Shortcuts the renderer already handles itself (single keys such as `e`,
 * plus Ctrl+J and Ctrl+Shift+S) are shown but not registered, so they never fire while typing
 * and never fire twice. Only the new combinations below are real accelerators.
 */
export function buildAppMenuTemplate(s: MenuState, h: MenuHandlers): MenuItemConstructorOptions[] {
  const cmd = (label: string, command: AppCommand, accelerator?: string, register = false): MenuItemConstructorOptions => ({
    label,
    click: () => h.command(command),
    ...(accelerator ? { accelerator, registerAccelerator: register } : {})
  })
  const sep: MenuItemConstructorOptions = { type: 'separator' }
  const mac = s.platform === 'darwin'

  const file: MenuItemConstructorOptions = {
    label: 'File',
    submenu: [
      cmd('New message', 'compose', 'CmdOrCtrl+N', true),
      sep,
      cmd('Print…', 'print', 'CmdOrCtrl+P', true),
      cmd('Save as PDF…', 'printPdf'),
      cmd('Save message as .eml…', 'saveSource'),
      sep,
      cmd('Backup & restore…', 'backup'),
      cmd('Settings', 'settings', 'CmdOrCtrl+,', true),
      ...(mac ? [] : [sep, { label: 'Quit Mail City', accelerator: 'CmdOrCtrl+Q', click: () => h.quit() } as MenuItemConstructorOptions])
    ]
  }
  const edit: MenuItemConstructorOptions = {
    label: 'Edit',
    submenu: [
      { role: 'undo' },
      { role: 'redo' },
      sep,
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      { role: 'pasteAndMatchStyle', label: 'Paste as plain text' },
      { role: 'selectAll' },
      sep,
      cmd('Find in mail', 'find', 'CmdOrCtrl+F', true)
    ]
  }
  const view: MenuItemConstructorOptions = {
    label: 'View',
    submenu: [
      cmd('Toggle sidebar', 'toggleSidebar', 'CmdOrCtrl+Shift+S'),
      cmd('Assistant', 'toggleAssistant', 'CmdOrCtrl+J'),
      sep,
      {
        label: 'Theme',
        submenu: (['system', 'light', 'dark'] as const).map((t) => ({ label: t === 'system' ? 'Follow system' : t === 'light' ? 'Light' : 'Dark', type: 'radio' as const, checked: s.theme === t, click: () => h.setTheme(t) }))
      },
      {
        label: 'Density',
        submenu: (['comfortable', 'compact'] as const).map((d) => ({ label: d === 'comfortable' ? 'Comfortable' : 'Compact', type: 'radio' as const, checked: s.density === d, click: () => h.setDensity(d) }))
      },
      { label: 'Group by conversation', type: 'checkbox', checked: s.conversations, click: () => h.setConversations(!s.conversations) },
      sep,
      { role: 'zoomIn' },
      { role: 'zoomOut' },
      { role: 'resetZoom' },
      { role: 'togglefullscreen' },
      ...(s.dev ? [sep, { role: 'reload' } as MenuItemConstructorOptions, { role: 'toggleDevTools' } as MenuItemConstructorOptions] : [])
    ]
  }
  const message: MenuItemConstructorOptions = {
    label: 'Message',
    submenu: [
      cmd('Reply', 'reply', 'R'),
      cmd('Reply all', 'replyAll', 'A'),
      cmd('Forward', 'forward', 'F'),
      sep,
      cmd('Archive', 'archive', 'E'),
      cmd('Delete', 'delete', 'Delete'),
      cmd('Mark as read', 'markRead', 'Shift+I'),
      cmd('Mark as unread', 'markUnread', 'U'),
      cmd('Star', 'star', 'S'),
      cmd('Move to…', 'move', 'V'),
      cmd('Snooze…', 'snooze', 'Z'),
      cmd('Mark as junk', 'junk', 'Shift+1'),
      sep,
      cmd('Print…', 'print', 'CmdOrCtrl+P'),
      cmd('View source', 'viewSource')
    ]
  }
  const help: MenuItemConstructorOptions = {
    label: 'Help',
    submenu: [
      cmd('Keyboard shortcuts', 'shortcuts', 'Shift+/'),
      sep,
      cmd('Check for updates…', 'checkUpdates'),
      { label: 'Open log folder', click: () => h.openLogs() },
      sep,
      { label: 'Mail City on GitHub', click: () => h.openExternal(REPO_URL) },
      { label: 'Report a problem', click: () => h.openExternal(`${REPO_URL}/issues/new`) },
      sep,
      { label: 'About Mail City', click: () => h.about() }
    ]
  }
  return [...(mac ? [{ role: 'appMenu' } as MenuItemConstructorOptions] : []), file, edit, view, message, help]
}

export function installAppMenu(s: MenuState, h: MenuHandlers): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate(buildAppMenuTemplate(s, h)))
}

/** Pop one submenu up under a title bar button (x, y in window coordinates). */
export function popupTopMenu(win: BrowserWindow, menu: TopMenu, x: number, y: number): void {
  const item = Menu.getApplicationMenu()?.items.find((i) => i.label === menu)
  item?.submenu?.popup({ window: win, x: Math.round(x), y: Math.round(y) })
}
