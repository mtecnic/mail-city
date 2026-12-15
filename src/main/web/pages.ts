/**
 * Static text served by web access: the passkey sign-in page, its script, the bridge that gives
 * the normal renderer a `window.mail` over HTTPS, and the index.html rewrite that loads it.
 * No inline scripts anywhere, so the pages run under `script-src 'self'`.
 */

export const PAGE_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"

/** The app itself: remote images in mail and blob/data frames for message bodies are allowed. */
export const APP_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; media-src 'self' blob:; frame-src 'self' blob: data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"

export const LOGIN_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<title>Mail City</title>
<style>
  :root { --bg: #f6f7f9; --panel: #ffffff; --fg: #15171c; --muted: #5d6472; --accent: #3b6cf6; --border: #e2e5eb; --danger: #c43d3d; }
  @media (prefers-color-scheme: dark) { :root { --bg: #12151c; --panel: #1a1e27; --fg: #e6e8ee; --muted: #9aa1ae; --accent: #6b8cff; --border: #2a303c; --danger: #ff7a7a; } }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; padding: 16px; }
  main { width: 100%; max-width: 380px; background: var(--panel); border: 1px solid var(--border); border-radius: 16px; padding: 28px 24px; text-align: center; }
  h1 { font-size: 22px; margin: 8px 0 4px; }
  p { color: var(--muted); margin: 8px 0; font-size: 15px; }
  .logo { width: 48px; height: 48px; border-radius: 12px; background: var(--accent); display: inline-grid; place-items: center; color: #fff; font-weight: 700; font-size: 22px; }
  button { width: 100%; margin-top: 20px; min-height: 48px; border: 0; border-radius: 12px; background: var(--accent); color: #fff; font: inherit; font-weight: 600; cursor: pointer; }
  button[disabled] { opacity: .5; cursor: default; }
  #error { color: var(--danger); min-height: 1.5em; }
  .device { display: inline-block; margin-top: 4px; padding: 2px 10px; border-radius: 999px; border: 1px solid var(--border); font-size: 13px; color: var(--muted); }
</style>
</head>
<body>
<main>
  <div class="logo" aria-hidden="true">M</div>
  <h1>Mail City</h1>
  <div class="device" id="device">Checking this device…</div>
  <p id="message">&nbsp;</p>
  <button id="go" type="button" disabled>Continue</button>
  <p id="error" role="alert"></p>
</main>
<script src="/vendor/webauthn.js"></script>
<script src="/login.js"></script>
</body>
</html>`

export const LOGIN_JS = `(function () {
  'use strict';
  var H = { 'Content-Type': 'application/json', 'X-Mail-City': '1' };
  var go = document.getElementById('go');
  var msg = document.getElementById('message');
  var err = document.getElementById('error');
  var dev = document.getElementById('device');
  var state = null;

  function post(url, body) {
    return fetch(url, { method: 'POST', headers: H, credentials: 'same-origin', body: JSON.stringify(body || {}) }).then(function (r) {
      return r.json().catch(function () { return { error: 'Unexpected reply (' + r.status + ')' }; });
    });
  }

  function begin() {
    err.textContent = '';
    go.disabled = true;
    return post('/auth/begin').then(function (s) {
      state = s;
      if (s.device) dev.textContent = 'Device: ' + s.device;
      if (s.mode === 'register') {
        msg.textContent = 'First visit from this device. Create a passkey (Face ID, fingerprint or screen lock) to finish setting it up.';
        go.textContent = 'Create passkey';
        go.disabled = false;
      } else if (s.mode === 'authenticate') {
        msg.textContent = 'Confirm it is you with this device\\'s passkey.';
        go.textContent = 'Sign in with passkey';
        go.disabled = false;
      } else {
        msg.textContent = s.error || 'Sign-in is not available.';
        go.textContent = 'Try again';
        go.disabled = false;
        state = null;
      }
    }, function () {
      msg.textContent = 'Mail City is not reachable.';
      go.textContent = 'Try again';
      go.disabled = false;
    });
  }

  go.addEventListener('click', function () {
    if (!state) { begin(); return; }
    if (!window.SimpleWebAuthnBrowser) { err.textContent = 'Passkeys are not supported by this browser.'; return; }
    var s = state;
    state = null;
    go.disabled = true;
    var run = s.mode === 'register'
      ? window.SimpleWebAuthnBrowser.startRegistration({ optionsJSON: s.options })
      : window.SimpleWebAuthnBrowser.startAuthentication({ optionsJSON: s.options });
    run.then(function (response) {
      return post('/auth/finish', { mode: s.mode, response: response });
    }).then(function (r) {
      if (r && r.ok) { location.replace('/'); return; }
      err.textContent = (r && r.error) || 'Sign-in failed.';
      return begin();
    }, function (e) {
      err.textContent = (e && e.name === 'NotAllowedError') ? 'Cancelled or timed out.' : ((e && e.message) || 'Sign-in failed.');
      return begin();
    });
  });

  begin();
})();
`

export const BRIDGE_JS = `(function () {
  'use strict';
  var H = { 'Content-Type': 'application/json', 'X-Mail-City': '1' };
  var listeners = Object.create(null);
  var source = null;
  var leaving = false;

  function toLogin() {
    if (leaving) return;
    leaving = true;
    location.replace('/login');
  }

  function connect() {
    source = new EventSource('/api/events');
    source.onmessage = function (m) {
      var d;
      try { d = JSON.parse(m.data); } catch (e) { return; }
      var set = listeners[d.event];
      if (!set) return;
      set.forEach(function (h) { try { h(d.payload); } catch (e) { console.error(e); } });
    };
    source.onerror = function () {
      fetch('/auth/session', { headers: H, credentials: 'same-origin' }).then(function (r) { if (r.status === 401) toLogin(); }, function () {});
    };
  }

  function check(r) {
    if (r.status === 401) { toLogin(); return new Promise(function () {}); }
    return r.json().then(function (j) {
      if (!j || !j.ok) throw new Error((j && j.error) || ('Request failed (' + r.status + ')'));
      return j.result;
    });
  }

  window.mail = {
    invoke: function (channel, input) {
      return fetch('/api/invoke', { method: 'POST', headers: H, credentials: 'same-origin', body: JSON.stringify({ channel: channel, input: input }) }).then(check);
    },
    on: function (event, handler) {
      (listeners[event] || (listeners[event] = new Set())).add(handler);
      if (!source) connect();
      return function () { if (listeners[event]) listeners[event].delete(handler); };
    },
    platform: 'web',
    pathForFile: function () { return ''; },
    web: {
      upload: function (file) {
        return fetch('/api/upload?name=' + encodeURIComponent(file.name) + '&type=' + encodeURIComponent(file.type || ''), {
          method: 'POST', headers: { 'X-Mail-City': '1', 'Content-Type': 'application/octet-stream' }, credentials: 'same-origin', body: file
        }).then(check);
      },
      attachmentUrl: function (id, download) {
        return '/api/attachment/' + encodeURIComponent(id) + (download ? '?download=1' : '');
      },
      logout: function () {
        return fetch('/auth/logout', { method: 'POST', headers: H, credentials: 'same-origin' }).then(toLogin, toLogin);
      }
    }
  };
})();
`

/** Serve the desktop renderer's index.html with the web bridge loaded before the app bundle. */
export function webIndexHtml(html: string): string {
  let out = html.replace(/<meta\s+http-equiv="Content-Security-Policy"[\s\S]*?>/i, '')
  out = out.replace(/<meta name="viewport"[^>]*>/i, '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />')
  const i = out.search(/<script\b/i)
  const tag = '<script src="/web-bridge.js"></script>\n    '
  out = i >= 0 ? out.slice(0, i) + tag + out.slice(i) : out.replace(/<\/head>/i, `${tag}</head>`)
  return out
}
