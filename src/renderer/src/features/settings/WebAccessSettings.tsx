import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Copy, Download, Globe, KeyRound, Mail, Plus, ShieldCheck, Smartphone } from 'lucide-react'
import { invoke, onEvent } from '@renderer/lib/api'
import { Alert, Button, Dialog, Field, Input, Select, cn } from '@renderer/components/ui'
import { confirmDialog, promptDialog } from '@renderer/components/dialogs'
import { toast } from '@renderer/components/toast'
import type { WebNewDevice, WebSettings } from '@shared/schemas/web'

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—')

const LOG_LABELS: Record<string, string> = {
  login: 'Signed in',
  login_failed: 'Failed sign-in',
  passkey_registered: 'Passkey created',
  locked: 'Locked for 15 minutes',
  logout: 'Signed out',
  device_added: 'Device added',
  device_revoked: 'Device revoked',
  cert_issued: 'Certificate issued',
  cert_failed: 'Certificate request failed',
  server_error: 'Server error'
}

export function WebAccessSettings() {
  const qc = useQueryClient()
  const settings = useQuery({ queryKey: ['web.settings'], queryFn: () => invoke('web.settings.get') })
  const status = useQuery({ queryKey: ['web.status'], queryFn: () => invoke('web.status'), refetchInterval: 15_000 })
  const devices = useQuery({ queryKey: ['web.devices'], queryFn: () => invoke('web.devices.list') })
  const log = useQuery({ queryKey: ['web.log'], queryFn: () => invoke('web.log') })
  const [draft, setDraft] = useState<Partial<WebSettings>>({})
  const [added, setAdded] = useState<WebNewDevice | null>(null)

  useEffect(
    () =>
      onEvent('web.status', (s) => {
        qc.setQueryData(['web.status'], s)
        void qc.invalidateQueries({ queryKey: ['web.devices'] })
        void qc.invalidateQueries({ queryKey: ['web.log'] })
      }),
    [qc]
  )

  const save = useMutation({
    mutationFn: (patch: Partial<WebSettings>) => invoke('web.settings.set', patch),
    onSuccess: (s) => {
      qc.setQueryData(['web.settings'], s)
      setDraft({})
      void qc.invalidateQueries({ queryKey: ['web.status'] })
    },
    onError: (e) => toast({ kind: 'error', text: e.message })
  })
  const refreshDevices = () => {
    void qc.invalidateQueries({ queryKey: ['web.devices'] })
    void qc.invalidateQueries({ queryKey: ['web.log'] })
  }
  const certNow = useMutation({ mutationFn: () => invoke('web.cert.request'), onSuccess: (s) => qc.setQueryData(['web.status'], s) })
  const addDevice = useMutation({
    mutationFn: (name: string) => invoke('web.devices.add', { name }),
    onSuccess: (r) => {
      setAdded(r)
      refreshDevices()
    },
    onError: (e) => toast({ kind: 'error', text: e.message })
  })

  if (!settings.data) return null
  const s = { ...settings.data, ...draft }
  const st = status.data
  const dirty = Object.keys(draft).length > 0
  const set = (patch: Partial<WebSettings>) => setDraft((d) => ({ ...d, ...patch }))

  const pickFile = async (kind: 'cert' | 'key') => {
    const p = await invoke('web.cert.pickFile', { kind })
    if (p) save.mutate(kind === 'cert' ? { certFile: p } : { keyFile: p })
  }

  return (
    <div className="space-y-6">
      <section className="space-y-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          <Globe className="size-4 text-accent" /> Web access
        </h3>
        <p className="text-xs text-muted">
          Use your mail from your phone's browser, like webmail, served straight from this PC. A device needs two things you control: a certificate file that only Mail City can issue (without it the
          server does not even answer), and a passkey (Face ID, fingerprint or screen lock) created on that device. There are no passwords to guess.
        </p>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={settings.data.enabled} onChange={(e) => save.mutate({ enabled: e.target.checked })} /> Turn on web access while Mail City is running
        </label>
      </section>

      <section className="space-y-3">
        <h4 className="text-xs font-semibold uppercase text-muted">Address</h4>
        <div className="grid grid-cols-[1fr_8rem] gap-3">
          <Field label="Domain name" hint="A name you own that points to your home's public IP address (an A record, or dynamic DNS).">
            <Input value={s.domain} placeholder="mail.example.com" onChange={(e) => set({ domain: e.target.value })} />
          </Field>
          <Field label="Port" hint="Forward this port on your router to this PC.">
            <Input type="number" min={1} max={65535} value={s.port} onChange={(e) => set({ port: Number(e.target.value) || 4445 })} />
          </Field>
        </div>
      </section>

      <section className="space-y-3">
        <h4 className="text-xs font-semibold uppercase text-muted">Server certificate</h4>
        <div className="flex gap-4 text-sm">
          <label className="flex items-center gap-2">
            <input type="radio" checked={s.certMode === 'letsencrypt'} onChange={() => set({ certMode: 'letsencrypt' })} /> Free certificate from Let's Encrypt (automatic)
          </label>
          <label className="flex items-center gap-2">
            <input type="radio" checked={s.certMode === 'files'} onChange={() => set({ certMode: 'files' })} /> My own certificate files
          </label>
        </div>
        {s.certMode === 'letsencrypt' ? (
          <div className="space-y-2">
            <div className="grid grid-cols-[8rem_1fr] items-end gap-3">
              <Field label="Check port" hint="">
                <Input type="number" min={1} max={65535} value={s.acmePort} onChange={(e) => set({ acmePort: Number(e.target.value) || 80 })} />
              </Field>
              <p className="pb-2 text-xs text-muted">Let's Encrypt confirms you own the domain by visiting it on port 80. Forward public port 80 to this PC on this port. It is only open for a minute while a certificate is issued (about every two months).</p>
            </div>
            <label className="flex items-center gap-2 text-xs text-muted">
              <input type="checkbox" checked={s.acmeStaging} onChange={(e) => set({ acmeStaging: e.target.checked })} /> Use Let's Encrypt's test service (certificates are not trusted by browsers)
            </label>
          </div>
        ) : (
          <div className="space-y-2 text-xs">
            <div className="flex items-center gap-2">
              <Button size="sm" onClick={() => void pickFile('cert')}>
                Certificate…
              </Button>
              <code className="truncate rounded bg-hover px-1">{s.certFile || 'not chosen'}</code>
            </div>
            <div className="flex items-center gap-2">
              <Button size="sm" onClick={() => void pickFile('key')}>
                Private key…
              </Button>
              <code className="truncate rounded bg-hover px-1">{s.keyFile || 'not chosen'}</code>
            </div>
            <p className="text-muted">PEM files, with the full chain in the certificate file. Mail City reads them each time web access starts.</p>
          </div>
        )}
        <div className="flex gap-2">
          <Button size="sm" variant="primary" disabled={!dirty} loading={save.isPending} onClick={() => save.mutate(draft)}>
            Save
          </Button>
          {dirty && (
            <Button size="sm" variant="ghost" onClick={() => setDraft({})}>
              Cancel
            </Button>
          )}
          {settings.data.enabled && settings.data.certMode === 'letsencrypt' && !dirty && (
            <Button size="sm" variant="ghost" loading={certNow.isPending} onClick={() => certNow.mutate()}>
              Renew certificate now
            </Button>
          )}
        </div>
      </section>

      {settings.data.enabled && st && (
        <section className="space-y-2 text-xs">
          <h4 className="font-semibold uppercase text-muted">Status</h4>
          {st.busy && <Alert>{st.busy}</Alert>}
          {st.error && <Alert kind="error">{st.error}</Alert>}
          {st.running && (
            <Alert kind="success">
              Running at{' '}
              <code className="select-all rounded bg-hover px-1">{st.url}</code> · {st.sessions} signed-in browser{st.sessions === 1 ? '' : 's'}
            </Alert>
          )}
          {st.cert && (
            <div className="text-muted">
              Certificate for {st.cert.subject}, issued by {st.cert.issuer}, valid until {when(st.cert.validTo)}.
            </div>
          )}
          {st.rejectedHandshakes > 0 && (
            <div className="text-muted">
              Turned away {st.rejectedHandshakes} connection{st.rejectedHandshakes === 1 ? '' : 's'} without a device certificate (last {when(st.lastRejectedAt)}). Internet scanners do this; they never reach Mail City.
            </div>
          )}
        </section>
      )}

      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h4 className="flex items-center gap-2 text-xs font-semibold uppercase text-muted">
            <Smartphone className="size-3.5" /> Devices
          </h4>
          <Button
            size="sm"
            loading={addDevice.isPending}
            onClick={async () => {
              const name = await promptDialog({ title: 'Add a device', label: 'A name you will recognise, like "My iPhone"', placeholder: 'My phone', okLabel: 'Create certificate', validate: (v) => (v.trim().length > 60 ? 'Use 60 characters or fewer' : null) })
              if (name?.trim()) addDevice.mutate(name.trim())
            }}
          >
            <Plus className="size-3.5" /> Add device
          </Button>
        </div>
        {!devices.data?.length && <p className="text-xs text-muted">No devices yet. Add one to create its certificate file.</p>}
        <div className="divide-y divide-border rounded-md border border-border">
          {devices.data?.map((d) => (
            <div key={d.id} className={cn('flex items-center gap-3 px-3 py-2 text-xs', d.revokedAt && 'opacity-60')}>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-sm font-medium">
                  {d.name}
                  {d.revokedAt ? (
                    <span className="rounded bg-danger/10 px-1.5 text-[10px] text-danger">revoked</span>
                  ) : d.hasPasskey ? (
                    <span className="flex items-center gap-1 rounded bg-hover px-1.5 text-[10px] text-muted">
                      <KeyRound className="size-3" /> passkey
                    </span>
                  ) : d.passkeySetupUntil ? (
                    <span className="rounded bg-accent/10 px-1.5 text-[10px] text-accent">waiting for passkey until {when(d.passkeySetupUntil)}</span>
                  ) : (
                    <span className="rounded bg-hover px-1.5 text-[10px] text-muted">no passkey</span>
                  )}
                </div>
                <div className="text-muted">
                  Added {when(d.createdAt)} · last seen {when(d.lastSeenAt)}
                  {d.lastIp ? ` from ${d.lastIp}` : ''}
                </div>
              </div>
              {!d.revokedAt && (
                <>
                  <Button
                    size="sm"
                    variant="ghost"
                    title="Remove this device's passkey and let it create a new one in the next 15 minutes"
                    onClick={async () => {
                      if (d.hasPasskey && !(await confirmDialog({ title: `Reset the passkey of ${d.name}?`, message: 'The device is signed out and can create a new passkey in the next 15 minutes.', okLabel: 'Reset passkey' }))) return
                      await invoke('web.devices.allowPasskey', { id: d.id })
                      refreshDevices()
                    }}
                  >
                    Allow passkey setup
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={async () => {
                      if (!(await confirmDialog({ title: `Revoke ${d.name}?`, message: 'Its certificate stops working at once and any open session ends.', okLabel: 'Revoke', danger: true }))) return
                      await invoke('web.devices.revoke', { id: d.id })
                      refreshDevices()
                    }}
                  >
                    Revoke
                  </Button>
                </>
              )}
              {d.revokedAt && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={async () => {
                    await invoke('web.devices.remove', { id: d.id })
                    refreshDevices()
                  }}
                >
                  Remove
                </Button>
              )}
            </div>
          ))}
        </div>
      </section>

      <RouterHelp settings={settings.data} />

      <section className="space-y-2">
        <h4 className="text-xs font-semibold uppercase text-muted">Sign-in activity</h4>
        {!log.data?.length && <p className="text-xs text-muted">Nothing yet.</p>}
        <div className="max-h-56 overflow-y-auto rounded-md border border-border text-xs">
          {log.data?.slice(0, 50).map((l, i) => (
            <div key={i} className={cn('flex gap-3 border-b border-border px-3 py-1 last:border-0', (l.event === 'login_failed' || l.event === 'locked' || l.event === 'cert_failed') && 'text-danger')}>
              <span className="w-36 shrink-0 text-muted">{when(l.at)}</span>
              <span className="w-40 shrink-0">{LOG_LABELS[l.event] ?? l.event}</span>
              <span className="min-w-0 flex-1 truncate text-muted" title={l.detail}>
                {[l.device, l.ip, l.detail].filter(Boolean).join(' · ')}
              </span>
            </div>
          ))}
        </div>
      </section>

      <NewDeviceDialog added={added} onClose={() => setAdded(null)} />
    </div>
  )
}

function RouterHelp({ settings: s }: { settings: WebSettings }) {
  return (
    <section className="space-y-2 text-xs">
      <h4 className="flex items-center gap-2 font-semibold uppercase text-muted">
        <ShieldCheck className="size-3.5" /> Setting up your router and domain
      </h4>
      <ol className="list-decimal space-y-1 pl-5 text-muted">
        <li>Point {s.domain || 'your domain'} to your home's public IP address (an A record at your DNS provider, or a dynamic DNS name).</li>
        <li>
          On your router, forward TCP port {s.port} to this PC, port {s.port}.
          {s.certMode === 'letsencrypt' && ` Also forward TCP port 80 to this PC, port ${s.acmePort}, so Let's Encrypt can confirm the domain.`}
        </li>
        <li>When Windows asks whether Mail City may accept connections, allow it on private and public networks as needed.</li>
        <li>Add a device here, install its certificate file on the phone, then open https://{s.domain || 'your-domain'}{s.port === 443 ? '' : `:${s.port}`}/ and create the passkey.</li>
      </ol>
      <p className="text-muted">Over the web you can read, search, reply, write, organise and print mail. Account passwords, backups, AI provider keys and these settings can only be changed here on the PC.</p>
    </section>
  )
}

function NewDeviceDialog({ added, onClose }: { added: WebNewDevice | null; onClose: () => void }) {
  const accounts = useQuery({ queryKey: ['accounts.list'], queryFn: () => invoke('accounts.list') })
  const [accountId, setAccountId] = useState('')
  const [copied, setCopied] = useState(false)
  const saveFile = useMutation({
    mutationFn: () => invoke('web.devices.saveFile', { id: added!.device.id }),
    onSuccess: (r) => r.ok && toast({ kind: 'success', text: `Saved ${r.path}` }),
    onError: (e) => toast({ kind: 'error', text: e.message })
  })
  const email = useMutation({
    mutationFn: () => invoke('web.devices.emailFile', { id: added!.device.id, accountId: accountId || accounts.data![0]!.id }),
    onSuccess: (r) => (r.ok ? toast({ kind: 'success', text: `Sent to ${r.to}` }) : toast({ kind: 'error', text: r.error ?? 'Could not send' })),
    onError: (e) => toast({ kind: 'error', text: e.message })
  })
  if (!added) return null
  const close = () => {
    void invoke('web.devices.forgetFile', { id: added.device.id })
    setCopied(false)
    onClose()
  }
  return (
    <Dialog open onClose={close} title={`Certificate for ${added.device.name}`} width="max-w-xl" dismissable={false}>
      <div className="space-y-4 text-sm">
        <p className="text-xs text-muted">Get this file onto the device and install it. It is protected by the password below, which is shown only now and is never stored or emailed.</p>
        <div className="flex items-center gap-2">
          <code className="flex-1 select-all rounded-md bg-hover px-3 py-2 text-center font-mono text-lg tracking-wider">{added.password}</code>
          <Button
            size="sm"
            variant="ghost"
            onClick={async () => {
              await navigator.clipboard.writeText(added.password)
              setCopied(true)
            }}
          >
            <Copy className="size-3.5" /> {copied ? 'Copied' : 'Copy'}
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" onClick={() => saveFile.mutate()} loading={saveFile.isPending}>
            <Download className="size-3.5" /> Save {added.fileName}…
          </Button>
          {!!accounts.data?.length && (
            <>
              <span className="text-xs text-muted">or</span>
              <Select className="h-7 w-auto text-xs" value={accountId || accounts.data[0]!.id} onChange={(e) => setAccountId(e.target.value)}>
                {accounts.data.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.email}
                  </option>
                ))}
              </Select>
              <Button size="sm" onClick={() => email.mutate()} loading={email.isPending}>
                <Mail className="size-3.5" /> Email it to me
              </Button>
            </>
          )}
        </div>
        <div className="space-y-1 rounded-md border border-border p-3 text-xs text-muted">
          <div>
            <b className="text-fg">iPhone / iPad:</b> open the file (from the email or Files), then Settings › Profile Downloaded › Install, and enter the password.
          </div>
          <div>
            <b className="text-fg">Android:</b> Settings › Security › Encryption & credentials › Install a certificate › VPN & app user certificate, pick the file, enter the password.
          </div>
          <div>
            <b className="text-fg">Windows / Mac:</b> double-click the file and import it into your personal certificates.
          </div>
          <div>Then open your web address. The browser offers this certificate; choose it, then create the passkey. A new device can create its passkey within 24 hours.</div>
        </div>
        <Alert kind="warn">The file stays available here for 30 minutes. If you lose it, revoke this device and add it again.</Alert>
        <div className="flex justify-end">
          <Button variant="primary" onClick={close}>
            Done
          </Button>
        </div>
      </div>
    </Dialog>
  )
}
