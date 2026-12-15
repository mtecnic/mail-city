# Web access

Mail City can serve itself over HTTPS so you can use your mail from a phone or another computer's browser, like webmail. The server runs inside the desktop app on your PC; nothing goes through a third party except, optionally, Let's Encrypt for the server certificate.

## How a device gets in

| Layer | What it checks | What an outsider sees |
|---|---|---|
| TLS handshake | The browser presents a client certificate signed by Mail City's own device CA (`requestCert`, `rejectUnauthorized`) | The connection is closed during the handshake. No page, no login form, no version banner. |
| Device list | The certificate's serial belongs to a device that has not been revoked | Revoking a device closes its open connections at once. |
| Passkey | WebAuthn with user verification, bound to your domain, registered for that device only | Without the passkey the certificate alone only shows the sign-in page. |
| Session | An `HttpOnly; Secure; SameSite=Strict` cookie, tied to the device certificate, idle timeout (12 h by default) and 7-day limit, kept in memory | A copied cookie does not work with any other certificate. Restarting Mail City signs every browser out. |
| API allowlist | Every call goes through the same zod-validated handlers as the desktop window, but only channels on the web allowlist run | Account passwords and sign-in, backups, AI provider keys, MCP, web access settings, file paths on the PC and native dialogs are refused. |

Other details:

- The device CA's private key is created on first use and kept in the encrypted vault (Windows DPAPI). Device private keys are never stored: each one goes into the `.p12` file once, encrypted with a 16-character one-time password (3DES, the variant iOS and Android import), and the file is kept in memory for at most 30 minutes.
- A new device may register its passkey within 24 hours. Afterwards, or to replace a lost passkey, choose *Allow passkey setup* on the PC (15 minutes).
- Five failed passkey attempts lock the device for 15 minutes. Sign-ins, failures, lockouts, new devices, revocations and certificate renewals are listed under *Sign-in activity*.
- Requests that change anything need a custom header the browser will not send cross-site; pages carry a strict Content-Security-Policy with no inline script; attachments are served with `Content-Disposition` and a sandbox CSP so an HTML or SVG attachment cannot run on this origin.
- Draft attachments sent from the browser must be files Mail City itself holds (uploads or forwarded attachments), never an arbitrary path on the PC.

## Setup

1. **Domain.** Point a domain or subdomain you own at your home's public IP address: an A record at your DNS provider, or a dynamic DNS name if your IP changes. Passkeys are bound to this name, so always use the same address.
2. **Settings → Web access.** Enter the domain, keep port 4445 or choose another, and turn web access on.
3. **Router.** Forward TCP 4445 (your port) to the PC.
4. **Server certificate.**
   - *Let's Encrypt* (default): also forward TCP 80 to the PC (the *Check port*, 80 by default). Mail City listens there only while a certificate is being issued, answers nothing but Let's Encrypt's token, and renews the certificate when fewer than 30 days remain (checked twice a day while the app runs).
   - *My own certificate files*: choose a PEM certificate (full chain) and its private key. Mail City checks that they match and that the certificate covers the domain.
5. **Firewall.** Allow Mail City when Windows asks whether it may accept connections.
6. **Add a device.** Name it, then *Save* the `.p12` file or *Email it to me*. Note the one-time password.
   - iPhone / iPad: open the file, then Settings › Profile Downloaded › Install, and enter the password.
   - Android: Settings › Security › Encryption & credentials › Install a certificate › VPN & app user certificate.
   - Windows / Mac: double-click the file and import it into your personal certificates.
7. Open `https://your-domain:4445/` on the device, pick the certificate when the browser asks, and create the passkey.

## What works in the browser

Reading (one message at a time on a phone, with a folder drawer), conversations, search and Ask-my-mail, the assistant, compose / reply / forward with uploads, drafts and the outbox, archive, delete, move, snooze, junk, flags, folder actions, attachment viewing and download, and printing (the browser's print dialog also saves PDFs). Theme and density follow the PC.

Kept on the PC: adding and editing accounts, passwords and OAuth sign-in, Settings, rules editing, backups, AI provider setup, MCP, updates and web access itself.

## Troubleshooting

- **"Let's Encrypt could not issue a certificate"**: check that the domain resolves to your public IP, that the router forwards port 80 to the *Check port*, and that nothing else on the PC uses that port. Your ISP may block port 80; use your own certificate files then.
- **The browser never asks for a certificate / the connection is reset**: the certificate is not installed for the browser, or the device was revoked. Re-add the device.
- **"Passkey setup time has run out"**: on the PC, choose *Allow passkey setup* for the device, then reload the page within 15 minutes.
- **Port in use**: pick another port in Settings and forward that one instead.
- *Turned away N connections* in the status is normal: internet scanners probe open ports all the time, and none of them get past the handshake.
