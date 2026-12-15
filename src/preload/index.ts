import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { ChannelName, ChannelInput, ChannelOutput, EventName, EventPayload } from '@shared/ipc'

/**
 * The bridge is intentionally dependency-free (sandboxed preloads can only
 * `require` Electron built-ins). Channel validation happens in the main
 * process: unknown channels have no handler and reject.
 */
export interface MailApi {
  invoke<C extends ChannelName>(channel: C, ...args: ChannelInput<C> extends void ? [] : [ChannelInput<C>]): Promise<ChannelOutput<C>>
  on<E extends EventName>(event: E, handler: (payload: EventPayload<E>) => void): () => void
  /** 'web' when the app runs in a browser over web access (see src/main/web). */
  platform: NodeJS.Platform | 'web'
  /** Filesystem path of a File from a drag-and-drop (empty string when it has none). */
  pathForFile(file: File): string
  /** Only in a browser over web access. */
  web?: WebBridge
}

export interface WebBridge {
  /** Upload a file as a draft attachment. */
  upload(file: File): Promise<{ path: string; filename: string; size: number; mimeType: string }>
  /** Where the browser can fetch an attachment (inline view, or as a download). */
  attachmentUrl(id: string, download?: boolean): string
  logout(): Promise<void>
}

const api: MailApi = {
  invoke(channel, ...args) {
    if (typeof channel !== 'string' || !/^[a-zA-Z][\w.]{1,80}$/.test(channel)) return Promise.reject(new Error(`Invalid IPC channel: ${String(channel)}`))
    return ipcRenderer.invoke(channel, args[0])
  },
  on(event, handler) {
    if (typeof event !== 'string' || !/^[a-zA-Z][\w.]{1,80}$/.test(event)) throw new Error(`Invalid IPC event: ${String(event)}`)
    const listener = (_: Electron.IpcRendererEvent, payload: unknown) => handler(payload as never)
    ipcRenderer.on(`event:${event}`, listener)
    return () => ipcRenderer.off(`event:${event}`, listener)
  },
  platform: process.platform,
  pathForFile(file) {
    try {
      return webUtils.getPathForFile(file)
    } catch {
      return ''
    }
  }
}

contextBridge.exposeInMainWorld('mail', api)
