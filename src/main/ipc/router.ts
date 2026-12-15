import { ipcMain, BrowserWindow } from 'electron'
import { channels, events, type ChannelName, type ChannelParsedInput, type ChannelOutput, type EventName, type EventPayload } from '@shared/ipc'
import { createLogger } from '@kernel/utils/logger'

const log = createLogger('ipc')

export interface CallContext {
  /** webContents id of the calling window, or -1 for a web access (browser) client. */
  senderId: number
  /** Set for calls that arrive over web access. */
  web?: { device: string }
}

type Handler<C extends ChannelName> = (input: ChannelParsedInput<C>, ctx: CallContext) => Promise<ChannelOutput<C>> | ChannelOutput<C>
type Runner = (payload: unknown, ctx: CallContext) => Promise<unknown>

const runners = new Map<string, Runner>()

/**
 * Register a zod-validated request/response handler. It answers the app's own windows over
 * IPC, and the same validated runner is what web access dispatches to (see `dispatch`).
 */
export function handle<C extends ChannelName>(channel: C, handler: Handler<C>): void {
  const def = channels[channel]
  const run: Runner = async (payload, ctx) => {
    const parsed = def.input.safeParse(payload)
    if (!parsed.success) {
      log.warn(`bad input on ${channel}`, parsed.error.issues)
      throw new Error(`Invalid input for ${channel}: ${parsed.error.issues.map((i) => i.message).join('; ')}`)
    }
    try {
      const result = await handler(parsed.data as ChannelParsedInput<C>, ctx)
      return def.output.parse(result)
    } catch (e) {
      log.error(`handler failed on ${channel}`, e instanceof Error ? e.message : e)
      throw e
    }
  }
  if (runners.has(channel)) ipcMain.removeHandler(channel)
  runners.set(channel, run)
  ipcMain.handle(channel, (event, payload: unknown) => run(payload, { senderId: event.sender.id }))
}

/** Run a registered handler outside IPC (web access). Unknown channels reject. */
export function dispatch(channel: string, payload: unknown, ctx: CallContext): Promise<unknown> {
  const run = runners.get(channel)
  if (!run) return Promise.reject(new Error(`Unknown channel: ${channel}`))
  return run(payload, ctx)
}

type EmitListener = (event: EventName, data: unknown) => void
const emitListeners = new Set<EmitListener>()

/** Also receive every broadcast event (web access forwards them to browsers). */
export function onEmit(listener: EmitListener): () => void {
  emitListeners.add(listener)
  return () => emitListeners.delete(listener)
}

/** Broadcast a typed event to every renderer window (and to web access subscribers). */
export function emit<E extends EventName>(event: E, payload: EventPayload<E>): void {
  const data = events[event].parse(payload)
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(`event:${event}`, data)
  }
  for (const l of emitListeners) {
    try {
      l(event, data)
    } catch (e) {
      log.warn(`emit listener failed on ${event}`, e instanceof Error ? e.message : e)
    }
  }
}
