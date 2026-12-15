/**
 * Browser sessions for web access. In memory only: restarting Mail City signs every browser out.
 * A session belongs to one device certificate and is refused on a connection that presents any other.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'

export interface WebSession {
  token: string
  deviceId: string
  serial: string
  createdAt: number
  lastSeen: number
}

/** A session ends after this long even while in use. */
export const SESSION_MAX_MS = 7 * 24 * 3600_000
export const SESSION_COOKIE = 'mc_session'

export class SessionStore {
  private sessions = new Map<string, WebSession>()

  constructor(
    private idleMs: number,
    private readonly now: () => number = () => Date.now()
  ) {}

  setIdleMinutes(min: number): void {
    this.idleMs = min * 60_000
  }

  create(deviceId: string, serial: string): WebSession {
    const token = randomBytes(32).toString('base64url')
    const t = this.now()
    const s = { token, deviceId, serial, createdAt: t, lastSeen: t }
    this.sessions.set(token, s)
    return s
  }

  /** The live session for this cookie on a connection with this certificate serial, refreshed. */
  get(token: string | undefined, serial: string): WebSession | null {
    if (!token) return null
    const s = this.sessions.get(token)
    if (!s) return null
    const t = this.now()
    if (t - s.lastSeen > this.idleMs || t - s.createdAt > SESSION_MAX_MS) {
      this.sessions.delete(token)
      return null
    }
    const a = Buffer.from(s.serial)
    const b = Buffer.from(serial)
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null
    s.lastSeen = t
    return s
  }

  delete(token: string | undefined): void {
    if (token) this.sessions.delete(token)
  }

  deleteDevice(deviceId: string): void {
    for (const [k, s] of this.sessions) if (s.deviceId === deviceId) this.sessions.delete(k)
  }

  clear(): void {
    this.sessions.clear()
  }

  count(): number {
    const t = this.now()
    for (const [k, s] of this.sessions) if (t - s.lastSeen > this.idleMs || t - s.createdAt > SESSION_MAX_MS) this.sessions.delete(k)
    return this.sessions.size
  }
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=')
    if (i < 0) continue
    const k = part.slice(0, i).trim()
    if (k) out[k] = decodeURIComponent(part.slice(i + 1).trim())
  }
  return out
}

export function sessionCookie(token: string, maxAgeSec: number): string {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSec}`
}

export function clearedCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`
}
