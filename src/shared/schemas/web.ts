import { z } from 'zod'

/**
 * Web access: Mail City serves itself over HTTPS so a phone can use it like webmail.
 * A device needs a client certificate issued by this app (checked during the TLS handshake)
 * and a passkey registered for that device.
 */
export const WebSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  /** HTTPS port the router forwards to this PC. */
  port: z.number().int().min(1).max(65535).default(4445),
  /** Public host name, e.g. mail.example.com. Passkeys are bound to it. */
  domain: z.string().max(253).default(''),
  /** letsencrypt: a free certificate issued and renewed automatically. files: your own PEM files. */
  certMode: z.enum(['letsencrypt', 'files']).default('letsencrypt'),
  certFile: z.string().default(''),
  keyFile: z.string().default(''),
  /** Local port that answers Let's Encrypt's check (the router forwards public port 80 here). */
  acmePort: z.number().int().min(1).max(65535).default(80),
  /** Use Let's Encrypt's staging service (testing only: browsers do not trust it). */
  acmeStaging: z.boolean().default(false),
  /** Minutes of inactivity before a browser session ends. */
  idleMinutes: z.number().int().min(5).max(24 * 60).default(12 * 60)
})
export type WebSettings = z.output<typeof WebSettingsSchema>
export type WebSettingsPatch = z.input<typeof WebSettingsSchema>

export const WebDeviceSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Client certificate serial (upper-case hex). */
  serial: z.string(),
  createdAt: z.string(),
  certExpiresAt: z.string(),
  lastSeenAt: z.string().nullable(),
  lastIp: z.string().nullable(),
  revokedAt: z.string().nullable(),
  hasPasskey: z.boolean(),
  /** Until when this device may register a passkey (null = not allowed). */
  passkeySetupUntil: z.string().nullable()
})
export type WebDevice = z.output<typeof WebDeviceSchema>

export const WebLogEntrySchema = z.object({
  at: z.string(),
  event: z.enum(['login', 'login_failed', 'passkey_registered', 'locked', 'logout', 'device_added', 'device_revoked', 'cert_issued', 'cert_failed', 'server_error']),
  device: z.string().nullable(),
  ip: z.string().nullable(),
  detail: z.string().optional()
})
export type WebLogEntry = z.output<typeof WebLogEntrySchema>

export const WebStatusSchema = z.object({
  running: z.boolean(),
  url: z.string().nullable(),
  error: z.string().nullable(),
  cert: z
    .object({
      source: z.enum(['letsencrypt', 'files']),
      subject: z.string(),
      issuer: z.string(),
      validTo: z.string()
    })
    .nullable(),
  /** TLS connections refused because they had no valid device certificate (scanners, bots). */
  rejectedHandshakes: z.number(),
  lastRejectedAt: z.string().nullable(),
  sessions: z.number(),
  busy: z.string().nullable()
})
export type WebStatus = z.output<typeof WebStatusSchema>

export const WebNewDeviceSchema = z.object({
  device: WebDeviceSchema,
  /** One-time password protecting the .p12 file. Shown once; never stored. */
  password: z.string(),
  fileName: z.string()
})
export type WebNewDevice = z.output<typeof WebNewDeviceSchema>
