# Changelog

## 1.1.0

### Web access: your mail from your phone

- Mail City can serve itself over HTTPS (port 4445 by default) so a phone or another computer can use it like webmail, straight from your PC.
- No passwords: a device needs a certificate issued by Mail City (checked during the TLS handshake, so nothing answers without it) and a passkey created on that device. Sessions are bound to the certificate; devices can be revoked at once; repeated failed sign-ins lock the device for 15 minutes; sign-ins are logged.
- Server certificate from Let's Encrypt (issued and renewed automatically) or your own files.
- Settings → Web access: domain and port, certificate, status, devices (add, save or email the certificate file with a one-time password, allow passkey setup, revoke) and sign-in activity.
- In the browser: a phone layout with the list, one message at a time, a folder drawer and a full-screen composer; uploads, attachment downloads, search, the assistant and printing. Account sign-in, backups, AI keys, MCP and web access settings stay on the PC.
- Narrow windows on the PC use the same single-pane layout.

### One line per conversation

- The message list shows each conversation once, as its newest message in that view, instead of a row for every reply (All inboxes, Focused, Starred, Snoozed and every folder). The line is bold while any message in it is unread and starred if any is.
- Archive, delete, move, junk, mark read / unread and snooze on a conversation line, from hover buttons, menus, shortcuts, drag and drop or the reading pane toolbar, apply to every message of that conversation in the view. Undo puts them all back.
- View → *Group by conversation* (also in Settings → General) switches back to one row per message. Search results still list individual messages.

## 1.0.1

- Fix: error dialogs after the computer sleeps. Dead connections raised an unhandled event that Electron showed as a modal box, once per error and account. Connection errors are now handled, and a safety net logs anything unexpected instead of showing a dialog.
- Sleep and resume: connections are dropped when the computer suspends and re-opened from scratch a few seconds after it wakes, instead of reusing dead sockets.
- Network problems no longer mark an account with a red "sign-in failed" banner; only real errors (wrong password, re-authentication needed, server rejections) do.
- Harden fire-and-forget work (rules on new mail, outbox delivery) so a failure is logged, never thrown.
- Fix: conversations showed the same email several times and list thread counts were roughly doubled. Gmail stores one email in several IMAP folders (INBOX, All Mail, labels); conversations, counts, search and Ask-my-mail now show each email once, keeping the copy you opened.
- Fix: archiving a Gmail message when All Mail was already synced hit a database conflict and left a duplicate until the next sync.

### Interface

- Print and Save as PDF from the right-click menu, for one message, a whole conversation or several selected messages; `Ctrl+P` prints the selection.
- A title bar in the app's own colours (following light and dark mode) with File / Edit / View / Message / Help menus and `Alt` access keys, replacing Electron's developer menu. New shortcuts: `Ctrl+N`, `Ctrl+F`, `Ctrl+,`, zoom.
- Native right-click menus: Cut, Copy, Paste and spelling suggestions in text fields; Copy and *Search mail for…* on selected text; open, copy or save links and images inside messages.
- Resizable sidebar, message list and assistant (drag the edge, double-click to reset), a collapsible icon-rail sidebar (`Ctrl+Shift+S`), and drag-to-reorder accounts; all remembered.
- Toasts with Undo for archive, delete, move and junk; undoing before the server sees the change cancels it. Permanent deletes ask first. Sent and failed-send confirmations.
- Hover actions on message rows; more menu items (search from sender, *Filter messages like this…*, copy sender or subject); menus on unified views and recipient chips (move between To, Cc and Bcc).
- Composer: drag files in to attach, `Ctrl+Enter` to send, `Esc` to minimize.
- Polish: dialogs close with Escape and keep focus inside; shortcuts pause while a dialog or menu is open; Density setting now works; "Check for updates" reports what happened; number settings validate instead of snapping back; loading skeletons and friendlier empty states.

## 1.0.0

First release.

- Accounts: Gmail/Workspace and Outlook/M365 via OAuth 2.0 (IMAP/SMTP XOAUTH2), iCloud/Yahoo/Fastmail/Zoho/GMX/Proton Bridge and any IMAP/SMTP server with autodiscovery (provider presets, MX fingerprint, Mozilla ISPDB, autoconfig, DNS SRV, host probing)
- Sync: IMAP IDLE, CONDSTORE/QRESYNC incremental sync, UIDVALIDITY recovery, offline-first write queue, on-demand bodies and attachments
- Mail: unified inbox, threads, sanitized HTML with remote-image blocking, compose/reply/forward with TipTap, undo and scheduled send, drafts synced to the server, signatures and send-as identities
- Organize: FTS5 search with a query language and saved searches, rules engine with a builder, contacts with autocomplete and vCard import/export, snooze
- Windows: notifications, tray badge, mailto:, jump list, launch at login, auto-update
- AI: Claude and OpenAI-compatible local providers with automatic server discovery and capability probing; privacy policy; summaries, quick replies, triage/Focused, extraction, phishing checks, unsubscribe, drafting, NL rules, semantic search and ask-my-mail; assistant panel with tool confirmations
- MCP server over stdio and localhost HTTP with per-client permissions
