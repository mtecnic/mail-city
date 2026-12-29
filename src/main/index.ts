import { app, BrowserWindow, Notification, nativeTheme, safeStorage, shell, powerMonitor } from 'electron'
import { electronApp, optimizer } from '@electron-toolkit/utils'
import log from 'electron-log/main'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { Kernel } from '@kernel/index'
import { setLogSink } from '@kernel/utils/logger'
import { errorText, isTransientNetworkError } from '@kernel/utils/errors'
import { createMainWindow } from './windows/main'
import { registerIpc } from './ipc'
import { emit } from './ipc/router'
import { electronCipher } from './cipher'
import { createTray, destroyTray, showMainWindow, updateUnreadBadge } from './tray'
import { installNotifications } from './notifications'
import { registerProtocol, handleArgv, installJumpList, applyLoginItem } from './protocol'
import { installUpdater } from './updater'
import { runMcpStdio } from './mcpStdio'
import { McpHttpServer } from './mcpHttp'
import { getMcpSettings } from '@kernel/ai/mcp/McpBridge'
import { setMcpHttp, getMcpHttp } from './ipc'
import { installAppMenu, titleBarColors, TITLEBAR_HEIGHT, REPO_URL } from './appMenu'
import { WebAccess } from './web'

// ---- logging -------------------------------------------------------------
log.initialize()
log.transports.file.level = 'info'
log.transports.file.maxSize = 5 * 1024 * 1024
setLogSink({
  log(level, scope, message, meta) {
    const scoped = log.scope(scope)
    if (meta === undefined) scoped[level](message)
    else scoped[level](message, meta)
  }
})

// ---- safety net: never show Electron's modal "JavaScript error" box ------------
// A laptop that sleeps kills every socket; the resulting errors are expected and the sync
// loop recovers by itself. Anything else is logged with its stack and, at most once an hour,
// surfaced as a quiet notification. Installed first so it also covers headless MCP mode.
let lastErrorNotice = 0
function handleStray(kind: 'uncaughtException' | 'unhandledRejection', e: unknown): void {
  if (isTransientNetworkError(e)) {
    log.info(`suppressed network error (${kind})`, errorText(e).slice(0, 300))
    return
  }
  log.error(`${kind}:`, e instanceof Error ? (e.stack ?? e.message) : errorText(e))
  if (Date.now() - lastErrorNotice > 3600_000 && app.isReady() && Notification.isSupported()) {
    lastErrorNotice = Date.now()
    new Notification({ title: 'Mail City', body: 'Something unexpected went wrong and Mail City kept running. Details are in the log folder (Settings, General).', silent: true }).show()
  }
}
process.on('uncaughtException', (e) => handleStray('uncaughtException', e))
process.on('unhandledRejection', (e) => handleStray('unhandledRejection', e))
app.on('render-process-gone', (_e, _wc, details) => log.error('renderer process gone', details))
app.on('child-process-gone', (_e, details) => log.error('child process gone', details))

// ---- profile override (tests, portable installs) ---------------------------
const userDataArg = process.argv.find((a) => a.startsWith('--user-data-dir='))
if (userDataArg) app.setPath('userData', userDataArg.slice('--user-data-dir='.length))

// ---- headless MCP mode -----------------------------------------------------
if (process.argv.includes('--mcp')) {
  void runMcpStdio().catch((e) => {
    process.stderr.write(`mcp stdio failed: ${e instanceof Error ? e.message : String(e)}\n`)
    app.exit(1)
  })
}
// ---- single instance -----------------------------------------------------
else if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', (_e, argv) => {
    if (!handleArgv(argv)) showMainWindow()
  })

  app.setAppUserModelId('com.mtecnic.mailcity')
  registerProtocol()

  let kernel: Kernel | null = null
  let webAccess: WebAccess | null = null

  app.whenReady().then(() => {
    electronApp.setAppUserModelId('com.mtecnic.mailcity')
    app.on('browser-window-created', (_, window) => optimizer.watchWindowShortcuts(window))

    const dataDir = join(app.getPath('userData'), 'data')
    mkdirSync(dataDir, { recursive: true })

    kernel = new Kernel({
      dataDir,
      cipher: electronCipher(safeStorage),
      openUrl: (url) => shell.openExternal(url),
      oauthDefaults: {
        googleClientId: import.meta.env.MAIN_VITE_GOOGLE_CLIENT_ID,
        googleClientSecret: import.meta.env.MAIN_VITE_GOOGLE_CLIENT_SECRET,
        microsoftClientId: import.meta.env.MAIN_VITE_MS_CLIENT_ID
      }
    })
    registerIpc(kernel)
    const mcp = new McpHttpServer(kernel)
    setMcpHttp(mcp)
    if (getMcpSettings(kernel).httpEnabled) mcp.start().catch((e) => log.warn('MCP HTTP failed to start', e))
    webAccess = new WebAccess(kernel, dataDir)
    webAccess.registerIpc()
    if (webAccess.store.settings().enabled) void webAccess.apply()
    installNotifications(kernel)
    installJumpList()
    installUpdater()
    applyLoginItem(kernel.settings.get().launchAtLogin)
    kernel.settings.on('changed', (s) => applyLoginItem(s.launchAtLogin))

    const hidden = process.argv.includes('--hidden')
    const mainWindow = createMainWindow(kernel, { hidden })

    // Application menu (shown through the themed title bar) and title bar colours, kept in step
    // with the Theme and Density settings and with the system theme.
    app.setAboutPanelOptions({ applicationName: 'Mail City', applicationVersion: app.getVersion(), copyright: 'MIT License', website: REPO_URL })
    const km = kernel
    const refreshChrome = () => {
      const st = km.settings.get()
      installAppMenu(
        { theme: st.theme, density: st.density, conversations: st.conversations, dev: !app.isPackaged, platform: process.platform },
        {
          command: (command) => {
            showMainWindow()
            emit('app.command', { command })
          },
          setTheme: (theme) => km.settings.set({ theme }),
          setDensity: (density) => km.settings.set({ density }),
          setConversations: (conversations) => km.settings.set({ conversations }),
          openLogs: () => void shell.openPath(app.getPath('logs')),
          openExternal: (url) => void shell.openExternal(url),
          about: () => app.showAboutPanel(),
          quit: () => {
            ;(app as typeof app & { isQuitting?: boolean }).isQuitting = true
            app.quit()
          }
        }
      )
      if (process.platform !== 'darwin' && !mainWindow.isDestroyed()) {
        try {
          mainWindow.setTitleBarOverlay({ ...titleBarColors(st.theme, nativeTheme.shouldUseDarkColors), height: TITLEBAR_HEIGHT })
        } catch {
          /* overlay not supported on this platform */
        }
      }
    }
    refreshChrome()
    kernel.settings.on('changed', refreshChrome)
    nativeTheme.on('updated', refreshChrome)
    createTray(kernel, {
      compose: () => {
        showMainWindow()
        emit('app.compose', undefined)
      },
      openSettings: () => {
        showMainWindow()
        emit('app.openSettings', undefined)
      }
    })

    const k = kernel
    const badge = () => updateUnreadBadge(k)
    k.sync.on('messagesChanged', badge)
    k.sync.on('foldersChanged', badge)
    k.rules.on('applied', badge)
    k.snooze.on('woke', badge)
    setTimeout(badge, 2000)

    // Sleep kills every socket. Drop connections before suspending and reconnect from scratch
    // a few seconds after waking, once the network has had time to come back.
    let resumeTimer: ReturnType<typeof setTimeout> | null = null
    powerMonitor.on('suspend', () => {
      if (resumeTimer) clearTimeout(resumeTimer)
      resumeTimer = null
      log.info('system suspending; pausing sync')
      k.sync.suspendAll()
    })
    powerMonitor.on('resume', () => {
      log.info('system resumed; reconnecting shortly')
      if (resumeTimer) clearTimeout(resumeTimer)
      resumeTimer = setTimeout(() => {
        resumeTimer = null
        k.sync.resumeAll()
        k.sync.syncNow()
      }, 4000)
    })
    powerMonitor.on('unlock-screen', () => k.sync.syncNow())

    // mailto: on cold start (Windows passes it in argv).
    setTimeout(() => handleArgv(process.argv), 1500)

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow(k)
      else showMainWindow()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('before-quit', () => {
    ;(app as typeof app & { isQuitting?: boolean }).isQuitting = true
    destroyTray()
  })

  app.on('will-quit', (e) => {
    if (!kernel) return
    const k = kernel
    kernel = null
    e.preventDefault()
    // Give the outbox/sync a moment to flush, then really quit.
    Promise.race([Promise.all([webAccess?.shutdown(), k.shutdown(), getMcpHttp()?.stop()]), new Promise((r) => setTimeout(r, 3000))]).finally(() => app.quit())
  })
}
