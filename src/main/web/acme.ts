/**
 * A free, browser-trusted server certificate from Let's Encrypt (ACME HTTP-01).
 *
 * Let's Encrypt checks that it can fetch a token from http://<domain>/.well-known/acme-challenge/
 * on port 80, so the router must forward public port 80 to this PC (to `acmePort`). The small
 * HTTP listener runs only while a certificate is being issued and answers nothing else.
 * Certificates last 90 days; Mail City renews them when fewer than 30 days remain.
 */
import { createServer, type Server } from 'node:http'
import * as acme from 'acme-client'
import { X509Certificate } from 'node:crypto'
import type { WebAccessStore } from './store'

const PREFIX = '/.well-known/acme-challenge/'

export class ChallengeServer {
  private server: Server | null = null
  private readonly tokens = new Map<string, string>()

  async start(port: number): Promise<void> {
    if (this.server) return
    const server = createServer((req, res) => {
      const path = (req.url ?? '').split('?')[0] ?? ''
      const answer = req.method === 'GET' && path.startsWith(PREFIX) ? this.tokens.get(path.slice(PREFIX.length)) : undefined
      if (answer) {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end(answer)
      } else {
        res.writeHead(404, { Connection: 'close' })
        res.end()
      }
    })
    await new Promise<void>((ok, fail) => {
      server.once('error', (e: NodeJS.ErrnoException) =>
        fail(e.code === 'EADDRINUSE' ? new Error(`Port ${port} is in use by another program, so Let's Encrypt cannot reach Mail City. Free it, or pick another local port and forward public port 80 to it.`) : e.code === 'EACCES' ? new Error(`Mail City is not allowed to listen on port ${port}. Pick a port above 1024 and forward public port 80 to it.`) : e)
      )
      server.listen(port, () => ok())
    })
    this.server = server
  }

  set(token: string, keyAuthorization: string): void {
    this.tokens.set(token, keyAuthorization)
  }

  delete(token: string): void {
    this.tokens.delete(token)
  }

  async stop(): Promise<void> {
    const s = this.server
    this.server = null
    this.tokens.clear()
    if (s) await new Promise<void>((ok) => s.close(() => ok()))
  }
}

/** True when the certificate expires within `days` (or cannot be read). */
export function needsRenewal(certPem: string, now = new Date(), days = 30): boolean {
  try {
    const validTo = new Date(new X509Certificate(certPem).validTo)
    return validTo.getTime() - now.getTime() < days * 24 * 3600_000
  } catch {
    return true
  }
}

/** Ask Let's Encrypt for a certificate for the configured domain and store it. */
export async function issueCertificate(store: WebAccessStore, log?: (msg: string) => void): Promise<{ certPem: string; keyPem: string }> {
  const s = store.settings()
  if (!s.domain || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s.domain)) throw new Error('Enter your domain name first (for example mail.example.com).')
  let accountKey = store.acmeAccountKey()
  if (!accountKey) {
    accountKey = (await acme.crypto.createPrivateKey()).toString()
    store.setAcmeAccountKey(accountKey)
  }
  const client = new acme.Client({ directoryUrl: s.acmeStaging ? acme.directory.letsencrypt.staging : acme.directory.letsencrypt.production, accountKey })
  const [key, csr] = await acme.crypto.createCsr({ commonName: s.domain })
  const challenges = new ChallengeServer()
  await challenges.start(s.acmePort)
  try {
    log?.(`requesting a certificate for ${s.domain}`)
    const cert = await client.auto({
      csr,
      // No email: Let's Encrypt no longer sends expiry mail, and Mail City renews by itself.
      termsOfServiceAgreed: true,
      challengePriority: ['http-01'],
      // The self-check would fetch our own public address from inside the network, which many routers do not loop back.
      skipChallengeVerification: true,
      challengeCreateFn: async (_authz, challenge, keyAuthorization) => {
        if (challenge.type !== 'http-01') throw new Error(`Unsupported challenge ${challenge.type}`)
        challenges.set(challenge.token, keyAuthorization)
      },
      challengeRemoveFn: async (_authz, challenge) => {
        challenges.delete(challenge.token)
      }
    })
    const keyPem = key.toString()
    store.setAcmeCert(s.domain, cert, keyPem)
    return { certPem: cert, keyPem }
  } finally {
    await challenges.stop()
  }
}
