/**
 * Certificates for web access, built with node-forge (keys come from Node's fast native RSA).
 *
 * - A private "device CA" made on first use. Its key never leaves this PC (kept in the vault).
 * - One client certificate per phone or browser, signed by that CA and handed over once as a
 *   password-protected .p12 file. The HTTPS server only completes a TLS handshake with clients
 *   that present one of these, so without the file there is nothing to see, not even a login page.
 */
import forge from 'node-forge'
import { generateKeyPairSync, randomBytes, randomInt, X509Certificate } from 'node:crypto'

export interface CaMaterial {
  certPem: string
  keyPem: string
}

export interface IssuedClient {
  serial: string
  certPem: string
  /** DER bytes of the PKCS#12 file (key + certificate + CA), encrypted with `password`. */
  p12: Buffer
  password: string
  expiresAt: string
}

const PASSWORD_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789' // no 0/o, 1/l/i: easy to type on a phone

/** 16 random characters in groups of four, about 79 bits. */
export function oneTimePassword(): string {
  let s = ''
  for (let i = 0; i < 16; i++) {
    if (i && i % 4 === 0) s += '-'
    s += PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)]
  }
  return s
}

/** Positive 128-bit serial without a leading zero byte, as upper-case hex (how Node reports it). */
export function newSerial(): string {
  const b = randomBytes(16)
  b[0] = (b[0]! & 0x6f) | 0x10
  return b.toString('hex').toUpperCase()
}

function rsaKeys(): { privateKey: forge.pki.rsa.PrivateKey; publicKey: forge.pki.rsa.PublicKey; privatePem: string } {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const privatePem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()
  const key = forge.pki.privateKeyFromPem(privatePem) as forge.pki.rsa.PrivateKey
  return { privateKey: key, publicKey: forge.pki.setRsaPublicKey(key.n, key.e), privatePem }
}

function addYears(d: Date, years: number): Date {
  const x = new Date(d)
  x.setFullYear(x.getFullYear() + years)
  return x
}

export function createDeviceCa(name = 'Mail City device CA'): CaMaterial {
  const keys = rsaKeys()
  const cert = forge.pki.createCertificate()
  cert.publicKey = keys.publicKey
  cert.serialNumber = newSerial()
  const now = new Date()
  cert.validity.notBefore = new Date(now.getTime() - 60_000)
  cert.validity.notAfter = addYears(now, 20)
  const attrs = [
    { name: 'commonName', value: name },
    { name: 'organizationName', value: 'Mail City' }
  ]
  cert.setSubject(attrs)
  cert.setIssuer(attrs)
  cert.setExtensions([
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
    { name: 'subjectKeyIdentifier' }
  ])
  cert.sign(keys.privateKey, forge.md.sha256.create())
  return { certPem: forge.pki.certificateToPem(cert), keyPem: keys.privatePem }
}

function signLeaf(
  ca: CaMaterial,
  subjectCn: string,
  years: number,
  extensions: object[]
): { cert: forge.pki.Certificate; key: forge.pki.rsa.PrivateKey; keyPem: string; serial: string } {
  const caCert = forge.pki.certificateFromPem(ca.certPem)
  const caKey = forge.pki.privateKeyFromPem(ca.keyPem)
  const keys = rsaKeys()
  const cert = forge.pki.createCertificate()
  cert.publicKey = keys.publicKey
  const serial = newSerial()
  cert.serialNumber = serial
  const now = new Date()
  cert.validity.notBefore = new Date(now.getTime() - 60_000)
  cert.validity.notAfter = addYears(now, years)
  cert.setSubject([
    { name: 'commonName', value: subjectCn },
    { name: 'organizationName', value: 'Mail City' }
  ])
  cert.setIssuer(caCert.subject.attributes)
  cert.setExtensions([{ name: 'basicConstraints', cA: false }, ...extensions, { name: 'authorityKeyIdentifier', keyIdentifier: caCert.generateSubjectKeyIdentifier().getBytes() }])
  cert.sign(caKey, forge.md.sha256.create())
  return { cert, key: keys.privateKey, keyPem: keys.privatePem, serial }
}

/** A client certificate for one device, packed with its key into a .p12 the phone can install. */
export function issueClientCert(ca: CaMaterial, deviceName: string, password = oneTimePassword()): IssuedClient {
  const { cert, key, serial } = signLeaf(ca, deviceName.slice(0, 60) || 'Device', 5, [
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
    { name: 'extKeyUsage', clientAuth: true }
  ])
  const caCert = forge.pki.certificateFromPem(ca.certPem)
  // 3DES + SHA-1 MAC: the combination iOS and older Android key stores still import.
  const asn1 = forge.pkcs12.toPkcs12Asn1(key, [cert, caCert], password, { algorithm: '3des', friendlyName: `Mail City (${deviceName})`, generateLocalKeyId: true })
  const der = forge.asn1.toDer(asn1).getBytes()
  return { serial, certPem: forge.pki.certificateToPem(cert), p12: Buffer.from(der, 'binary'), password, expiresAt: cert.validity.notAfter.toISOString() }
}

/** A server certificate signed by `ca` (tests and local trials; real use takes Let's Encrypt or your own files). */
export function issueServerCert(ca: CaMaterial, hostnames: string[]): { certPem: string; keyPem: string } {
  const { cert, keyPem } = signLeaf(ca, hostnames[0] ?? 'localhost', 1, [
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames: hostnames.map((h) => (/^[\d.]+$/.test(h) ? { type: 7, ip: h } : { type: 2, value: h })) }
  ])
  return { certPem: forge.pki.certificateToPem(cert), keyPem }
}

/** Read a .p12 back (tests): the certificate serial and whether the password opens it. */
export function readP12(p12: Buffer, password: string): { serial: string; certPem: string; keyPem: string } {
  const asn1 = forge.asn1.fromDer(p12.toString('binary'))
  const pfx = forge.pkcs12.pkcs12FromAsn1(asn1, password)
  const certBag = pfx.getBags({ bagType: forge.pki.oids.certBag! })[forge.pki.oids.certBag!]!.find((b) => b.cert && b.cert.extensions.some((e: { name: string; clientAuth?: boolean }) => e.name === 'extKeyUsage' && e.clientAuth))
  const keyBag = pfx.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag! })[forge.pki.oids.pkcs8ShroudedKeyBag!]![0]!
  return { serial: certBag!.cert!.serialNumber.toUpperCase(), certPem: forge.pki.certificateToPem(certBag!.cert!), keyPem: forge.pki.privateKeyToPem(keyBag.key!) }
}

export interface CertInfo {
  subject: string
  issuer: string
  validTo: string
  hostnames: string[]
}

/** Facts about a PEM certificate (the first one in a chain). */
export function certInfo(pem: string): CertInfo {
  const x = new X509Certificate(pem)
  const hostnames = (x.subjectAltName ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.startsWith('DNS:'))
    .map((s) => s.slice(4))
  const cn = /CN=([^\n,]+)/.exec(x.subject)?.[1]
  return { subject: cn ?? x.subject, issuer: /CN=([^\n,]+)/.exec(x.issuer)?.[1] ?? /O=([^\n,]+)/.exec(x.issuer)?.[1] ?? x.issuer, validTo: new Date(x.validTo).toISOString(), hostnames }
}

/** Does `hostname` match a certificate host name (wildcards cover one label)? */
export function hostMatches(pattern: string, hostname: string): boolean {
  const p = pattern.toLowerCase()
  const h = hostname.toLowerCase()
  if (p === h) return true
  if (p.startsWith('*.')) {
    const rest = p.slice(2)
    const dot = h.indexOf('.')
    return dot > 0 && h.slice(dot + 1) === rest
  }
  return false
}
