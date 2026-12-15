/**
 * The window's title bar, drawn in the app's own colours. Its File / Edit / View / Message /
 * Help buttons pop up the native application menu (one definition, in src/main/appMenu.ts).
 * Windows and Linux keep the native caption buttons on the right; macOS keeps its traffic
 * lights on the left and shows the menu in the system menu bar instead.
 */
import { useEffect, useRef } from 'react'
import { Mail } from 'lucide-react'
import { invoke } from '@renderer/lib/api'
import type { TopMenu } from '@shared/ipc'

const MENUS: TopMenu[] = ['File', 'Edit', 'View', 'Message', 'Help']

export function TitleBar() {
  const mac = window.mail.platform === 'darwin'
  const refs = useRef(new Map<TopMenu, HTMLButtonElement>())

  const open = (menu: TopMenu) => {
    const el = refs.current.get(menu)
    if (!el) return
    const r = el.getBoundingClientRect()
    void invoke('app.menu.popup', { menu, x: r.left, y: r.bottom })
  }

  // Alt+F / Alt+E / Alt+V / Alt+M / Alt+H open the matching menu, as in other Windows apps.
  useEffect(() => {
    if (mac) return
    const h = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
      const menu = MENUS.find((m) => m[0]!.toLowerCase() === e.key.toLowerCase())
      if (!menu) return
      e.preventDefault()
      open(menu)
    }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [mac])

  return (
    <header
      className="flex h-9 shrink-0 select-none items-center gap-0.5 border-b border-border bg-panel text-[13px] [-webkit-app-region:drag]"
      // Leave room for the traffic lights (macOS) or the caption buttons (Windows / Linux overlay).
      style={mac ? { paddingLeft: 78, paddingRight: 12 } : { paddingLeft: 10, paddingRight: 'calc(100vw - env(titlebar-area-x, 0px) - env(titlebar-area-width, calc(100vw - 140px)))' }}
      onDoubleClick={(e) => e.preventDefault()}
    >
      <Mail className="mr-1.5 size-4 shrink-0 text-accent" aria-hidden />
      <span className="mr-2 font-semibold">Mail City</span>
      {!mac &&
        MENUS.map((m) => (
          <button
            key={m}
            ref={(el) => {
              if (el) refs.current.set(m, el)
            }}
            className="rounded px-2 py-1 text-muted hover:bg-hover hover:text-fg [-webkit-app-region:no-drag]"
            aria-haspopup="menu"
            title={`${m} (Alt+${m[0]})`}
            onClick={() => open(m)}
          >
            {m}
          </button>
        ))}
      <div className="flex-1" />
    </header>
  )
}
