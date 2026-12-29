import { describe, it, expect, vi } from 'vitest'
import type { MenuItemConstructorOptions } from 'electron'
import { buildAppMenuTemplate, titleBarColors, type MenuHandlers, type MenuState } from '../../src/main/appMenu'

const state: MenuState = { theme: 'dark', density: 'compact', conversations: true, dev: false, platform: 'win32' }
function handlers(): MenuHandlers & Record<string, ReturnType<typeof vi.fn>> {
  return { command: vi.fn(), setTheme: vi.fn(), setDensity: vi.fn(), setConversations: vi.fn(), openLogs: vi.fn(), openExternal: vi.fn(), about: vi.fn(), quit: vi.fn() } as never
}
const sub = (t: MenuItemConstructorOptions[], label: string) => (t.find((i) => i.label === label)!.submenu as MenuItemConstructorOptions[])
const item = (items: MenuItemConstructorOptions[], label: string) => items.find((i) => i.label === label)!
const click = (i: MenuItemConstructorOptions) => i.click!(undefined as never, undefined, undefined as never)

describe('application menu', () => {
  it('has File, Edit, View, Message and Help on Windows (plus the app menu on macOS)', () => {
    expect(buildAppMenuTemplate(state, handlers()).map((i) => i.label)).toEqual(['File', 'Edit', 'View', 'Message', 'Help'])
    const mac = buildAppMenuTemplate({ ...state, platform: 'darwin' }, handlers())
    expect(mac[0]!.role).toBe('appMenu')
    expect(mac.slice(1).map((i) => i.label)).toEqual(['File', 'Edit', 'View', 'Message', 'Help'])
  })

  it('keeps developer items out of installed builds', () => {
    const roles = (t: MenuItemConstructorOptions[]) => sub(t, 'View').map((i) => i.role)
    expect(roles(buildAppMenuTemplate(state, handlers()))).not.toContain('toggleDevTools')
    expect(roles(buildAppMenuTemplate({ ...state, dev: true }, handlers()))).toEqual(expect.arrayContaining(['reload', 'toggleDevTools']))
  })

  it('registers only new shortcuts; single keys and existing combos are hints that never fire', () => {
    const t = buildAppMenuTemplate(state, handlers())
    const file = sub(t, 'File')
    expect(item(file, 'New message')).toMatchObject({ accelerator: 'CmdOrCtrl+N', registerAccelerator: true })
    expect(item(file, 'Print…')).toMatchObject({ accelerator: 'CmdOrCtrl+P', registerAccelerator: true })
    const message = sub(t, 'Message')
    for (const label of ['Reply', 'Archive', 'Delete', 'Star', 'Print…']) expect(item(message, label).registerAccelerator).toBe(false)
    const view = sub(t, 'View')
    expect(item(view, 'Assistant')).toMatchObject({ accelerator: 'CmdOrCtrl+J', registerAccelerator: false })
    expect(item(view, 'Toggle sidebar').registerAccelerator).toBe(false)
  })

  it('sends mail commands to the renderer and applies theme and density directly', () => {
    const h = handlers()
    const t = buildAppMenuTemplate(state, h)
    click(item(sub(t, 'Message'), 'Archive'))
    click(item(sub(t, 'File'), 'Save as PDF…'))
    expect(vi.mocked(h.command).mock.calls.map((c) => c[0])).toEqual(['archive', 'printPdf'])
    const theme = item(sub(t, 'View'), 'Theme').submenu as MenuItemConstructorOptions[]
    expect(theme.find((i) => i.checked)!.label).toBe('Dark')
    click(item(theme, 'Light'))
    expect(h.setTheme).toHaveBeenCalledWith('light')
    const density = item(sub(t, 'View'), 'Density').submenu as MenuItemConstructorOptions[]
    expect(density.find((i) => i.checked)!.label).toBe('Compact')
    const group = item(sub(t, 'View'), 'Group by conversation')
    expect(group).toMatchObject({ type: 'checkbox', checked: true })
    click(group)
    expect(h.setConversations).toHaveBeenCalledWith(false)
    click(item(sub(t, 'File'), 'Quit Mail City'))
    expect(h.quit).toHaveBeenCalled()
  })

  it('colours the title bar like the app panels', () => {
    expect(titleBarColors('dark', false)).toEqual({ color: '#12151c', symbolColor: '#e6e8ee' })
    expect(titleBarColors('light', true)).toEqual({ color: '#f6f7f9', symbolColor: '#15171c' })
    expect(titleBarColors('system', true).color).toBe('#12151c')
    expect(titleBarColors('system', false).color).toBe('#f6f7f9')
  })
})
