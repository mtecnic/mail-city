/**
 * Persistent state for web access, kept in the settings table. Private keys (device CA,
 * Let's Encrypt account and certificate keys) go to the encrypted vault only.
 * Electron-free so it can be unit-tested with in-memory fakes.
 */
import { z } from 'zod'
import { randomBytes } from 'node:crypto'
import { WebSettingsSchema, type WebDevice, type WebLogEntry, WebLogEntrySchema, type WebSettings, type WebSettingsPatch } from '@shared/schemas/web'
import { createDeviceCa, issueClientCert, type CaMaterial, type IssuedClient } from './pki'

export interface KeyValue {
  getValue<T extends z.ZodTypeAny>(key: string, schema: T): z.output<T>
  setValue(key: string, value: unknown): void
}
export interface Vault {
  get(name: string): string | null
  set(name: string, value: string): void
  delete(name: string): void
}

const PasskeySchema = z.object({
  id: z.string(),
  /** COSE public key, base64url. */
  publicKey: z.string(),
  counter: z.number(),
  transports: z.array(z.string()).default([]),
  createdAt: z.string()
})
export type StoredPasskey = z.output<typeof PasskeySchema>

const StoredDeviceSchema = z.object({
  id: z.string(),
  name: z.string(),
  serial: z.string(),
  createdAt: z.string(),
  certExpiresAt: z.string(),
  lastSeenAt: z.string().nullable().default(null),
  lastIp: z.string().nullable().default(null),
  revokedAt: z.string().nullable().default(null),
  passkeySetupUntil: z.string().nullable().default(null),
  passkeys: z.array(PasskeySchema).default([]),
  failures: z.number().default(0),
  lockedUntil: z.string().nullable().default(null)
})
export type StoredDevice = z.output<typeof StoredDeviceSchema>

const DevicesSchema = z.array(StoredDeviceSchema).default([])
const LogSchema = z.array(WebLogEntrySchema).default([])
const AcmeCertSchema = z.object({ certPem: z.string(), domain: z.string(), issuedAt: z.string() }).nullable().default(null)

const K = {
  settings: 'webAccess',
  devices: 'webAccess.devices',
  log: 'webAccess.log',
  caCert: 'webAccess.caCert',
  acmeCert: 'webAccess.acmeCert'
}
const V = { caKey: 'webAccess.caKey', acmeAccount: 'webAccess.acmeAccountKey', acmeKey: 'webAccess.acmeCertKey' }

/** A new device may register its passkey this long after it was added. */
export const NEW_DEVICE_PASSKEY_WINDOW_MS = 24 * 3600_000
export const RESET_PASSKEY_WINDOW_MS = 15 * 60_000
const LOG_LIMIT = 200
const LOCK_AFTER_FAILURES = 5
const LOCK_MS = 15 * 60_000

export class WebAccessStore {
  constructor(
    private readonly kv: KeyValue,
    private readonly vault: Vault,
    private readonly now: () => Date = () => new Date()
  ) {}

  // ---- settings ------------------------------------------------------------
  settings(): WebSettings {
    return this.kv.getValue(K.settings, WebSettingsSchema)
  }

  setSettings(patch: WebSettingsPatch): WebSettings {
    const clean = Object.fromEntries(Object.entries(patch).filter(([k]) => k in WebSettingsSchema.shape))
    const next = WebSettingsSchema.parse({ ...this.settings(), ...clean })
    next.domain = next.domain.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[:/].*$/, '')
    this.kv.setValue(K.settings, next)
    return next
  }

  // ---- device CA -----------------------------------------------------------
  /** The device CA, created on first use. */
  ca(): CaMaterial {
    const certPem = this.kv.getValue(K.caCert, z.string().nullable().default(null))
    const keyPem = this.vault.get(V.caKey)
    if (certPem && keyPem) return { certPem, keyPem }
    const ca = createDeviceCa()
    this.vault.set(V.caKey, ca.keyPem)
    this.kv.setValue(K.caCert, ca.certPem)
    // A new CA invalidates every certificate the old one signed.
    if (this.storedDevices().length) this.saveDevices([])
    return ca
  }

  /** CA certificate only (what the TLS server trusts). */
  caCertPem(): string {
    return this.ca().certPem
  }

  // ---- devices -------------------------------------------------------------
  storedDevices(): StoredDevice[] {
    return this.kv.getValue(K.devices, DevicesSchema)
  }

  private saveDevices(list: StoredDevice[]): void {
    this.kv.setValue(K.devices, list)
  }

  devices(): WebDevice[] {
    return this.storedDevices().map((d) => this.toPublic(d))
  }

  toPublic(d: StoredDevice): WebDevice {
    const until = d.passkeySetupUntil && new Date(d.passkeySetupUntil) > this.now() ? d.passkeySetupUntil : null
    return { id: d.id, name: d.name, serial: d.serial, createdAt: d.createdAt, certExpiresAt: d.certExpiresAt, lastSeenAt: d.lastSeenAt, lastIp: d.lastIp, revokedAt: d.revokedAt, hasPasskey: d.passkeys.length > 0, passkeySetupUntil: until }
  }

  addDevice(name: string): { device: StoredDevice; issued: IssuedClient } {
    const issued = issueClientCert(this.ca(), name)
    const now = this.now()
    const device: StoredDevice = StoredDeviceSchema.parse({
      id: `dev_${randomBytes(9).toString('base64url')}`,
      name,
      serial: issued.serial,
      createdAt: now.toISOString(),
      certExpiresAt: issued.expiresAt,
      passkeySetupUntil: new Date(now.getTime() + NEW_DEVICE_PASSKEY_WINDOW_MS).toISOString()
    })
    this.saveDevices([...this.storedDevices(), device])
    this.log({ event: 'device_added', device: name, ip: null })
    return { device, issued }
  }

  device(id: string): StoredDevice | undefined {
    return this.storedDevices().find((d) => d.id === id)
  }

  /** The active (not revoked) device holding the certificate with this serial. */
  activeBySerial(serial: string): StoredDevice | undefined {
    const s = serial.toUpperCase().replace(/^0+/, '')
    return this.storedDevices().find((d) => !d.revokedAt && d.serial.replace(/^0+/, '') === s)
  }

  update(id: string, fn: (d: StoredDevice) => void): StoredDevice | undefined {
    const list = this.storedDevices()
    const d = list.find((x) => x.id === id)
    if (!d) return undefined
    fn(d)
    this.saveDevices(list)
    return d
  }

  revoke(id: string): void {
    const d = this.update(id, (x) => {
      x.revokedAt ??= this.now().toISOString()
      x.passkeySetupUntil = null
    })
    if (d) this.log({ event: 'device_revoked', device: d.name, ip: null })
  }

  remove(id: string): void {
    this.saveDevices(this.storedDevices().filter((d) => d.id !== id))
  }

  allowPasskey(id: string): void {
    this.update(id, (d) => {
      d.passkeys = []
      d.failures = 0
      d.lockedUntil = null
      d.passkeySetupUntil = new Date(this.now().getTime() + RESET_PASSKEY_WINDOW_MS).toISOString()
    })
  }

  canRegisterPasskey(d: StoredDevice): boolean {
    return !d.revokedAt && d.passkeys.length === 0 && !!d.passkeySetupUntil && new Date(d.passkeySetupUntil) > this.now()
  }

  addPasskey(id: string, pk: Omit<StoredPasskey, 'createdAt'>): void {
    this.update(id, (d) => {
      d.passkeys = [...d.passkeys, { ...pk, createdAt: this.now().toISOString() }]
      d.passkeySetupUntil = null
    })
  }

  setCounter(id: string, credentialId: string, counter: number): void {
    this.update(id, (d) => {
      const pk = d.passkeys.find((p) => p.id === credentialId)
      if (pk) pk.counter = counter
    })
  }

  isLocked(d: StoredDevice): boolean {
    return !!d.lockedUntil && new Date(d.lockedUntil) > this.now()
  }

  /** Count a failed sign-in; returns true when the device is now locked. */
  recordFailure(id: string): boolean {
    let locked = false
    this.update(id, (d) => {
      d.failures += 1
      if (d.failures >= LOCK_AFTER_FAILURES) {
        d.failures = 0
        d.lockedUntil = new Date(this.now().getTime() + LOCK_MS).toISOString()
        locked = true
      }
    })
    return locked
  }

  recordSuccess(id: string, ip: string | null): void {
    this.update(id, (d) => {
      d.failures = 0
      d.lockedUntil = null
      d.lastSeenAt = this.now().toISOString()
      d.lastIp = ip
    })
  }

  touch(id: string, ip: string | null): void {
    const d = this.device(id)
    // Write at most once a minute: every request carries a device.
    if (d && (!d.lastSeenAt || this.now().getTime() - new Date(d.lastSeenAt).getTime() > 60_000 || d.lastIp !== ip)) {
      this.update(id, (x) => {
        x.lastSeenAt = this.now().toISOString()
        x.lastIp = ip
      })
    }
  }

  // ---- sign-in log ---------------------------------------------------------
  log(entry: Omit<WebLogEntry, 'at'>): void {
    const list = this.kv.getValue(K.log, LogSchema)
    list.push({ at: this.now().toISOString(), ...entry })
    this.kv.setValue(K.log, list.slice(-LOG_LIMIT))
  }

  logs(): WebLogEntry[] {
    return this.kv.getValue(K.log, LogSchema).slice().reverse()
  }

  // ---- Let's Encrypt -------------------------------------------------------
  acmeAccountKey(): string | null {
    return this.vault.get(V.acmeAccount)
  }

  setAcmeAccountKey(pem: string): void {
    this.vault.set(V.acmeAccount, pem)
  }

  acmeCert(): { certPem: string; keyPem: string; domain: string; issuedAt: string } | null {
    const c = this.kv.getValue(K.acmeCert, AcmeCertSchema)
    const keyPem = this.vault.get(V.acmeKey)
    return c && keyPem ? { ...c, keyPem } : null
  }

  setAcmeCert(domain: string, certPem: string, keyPem: string): void {
    this.vault.set(V.acmeKey, keyPem)
    this.kv.setValue(K.acmeCert, { certPem, domain, issuedAt: this.now().toISOString() })
  }
}
