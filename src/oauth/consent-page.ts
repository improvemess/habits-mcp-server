import { randomBytes } from 'node:crypto';
import type { Response } from 'express';
import helmet from 'helmet';

const CONSENT_COOKIE = 'consent_csrf';
const CONSENT_COOKIE_PATH = '/authorize/consent';
const COOKIE_MAX_AGE_MS = 15 * 60 * 1000;

export const GENERIC_CODE_ERROR = 'That did not work. Check the connect code and try again.';

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Strict per-response CSP (no scripts at all; styles only with this response's nonce). The form
 * action may also target the client's redirect origin, because browsers apply `form-action` to the
 * redirect that follows the consent POST.
 */
export function applyPageSecurity(
  res: Response,
  formActionOrigin?: string,
  options: { scripts?: boolean } = {},
): string {
  const nonce = randomBytes(16).toString('base64');
  const scripts = options.scripts === true;
  helmet.contentSecurityPolicy({
    useDefaults: false,
    directives: {
      defaultSrc: ["'none'"],
      styleSrc: [`'nonce-${nonce}'`],
      ...(scripts ? { scriptSrc: [`'nonce-${nonce}'`], connectSrc: ["'self'"] } : {}),
      formAction:
        formActionOrigin === undefined
          ? scripts
            ? ["'none'"]
            : ["'self'"]
          : ["'self'", formActionOrigin],
      baseUri: ["'none'"],
      frameAncestors: ["'none'"],
    },
  })(res.req, res, () => undefined);
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return nonce;
}

export function readConsentCookie(cookieHeader: string | undefined): string | undefined {
  for (const part of (cookieHeader ?? '').split(';')) {
    const [name, ...value] = part.trim().split('=');
    if (name === CONSENT_COOKIE) {
      return value.join('=');
    }
  }
  return undefined;
}

export function setConsentCookie(res: Response, nonce: string, secure: boolean): void {
  res.cookie(CONSENT_COOKIE, nonce, {
    httpOnly: true,
    sameSite: 'strict',
    secure,
    path: CONSENT_COOKIE_PATH,
    maxAge: COOKIE_MAX_AGE_MS,
  });
}

export function newCsrfNonce(): string {
  return randomBytes(24).toString('base64url');
}

export function layout(nonce: string, title: string, body: string, script?: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<style nonce="${nonce}">
body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem;color:#1b1b1b}
section{border:1px solid #bbb;border-radius:8px;padding:1rem;margin:1rem 0}
code.code{display:block;font-size:1.3rem;padding:.6rem;background:#f1f1f1;border-radius:4px;word-break:break-all;user-select:all}
.error{border:1px solid #b00020;color:#b00020;padding:.6rem;border-radius:4px}
.warn{background:#fff4d6;padding:.6rem;border-radius:4px}
input[type=text]{width:100%;box-sizing:border-box;padding:.5rem;font:inherit}
button{padding:.5rem 1rem;font:inherit;margin-top:.5rem}
input[type=password]{width:100%;box-sizing:border-box;padding:.5rem;font:inherit}
ul.shares{padding:0;list-style:none}
ul.shares li{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:.5rem 1rem;border-bottom:1px solid #ddd;padding:.4rem 0}
ul.shares .info{flex:1 1 18rem;min-width:0;overflow-wrap:anywhere}
ul.shares .actions{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem}
ul.shares .actions button{margin-top:0}
ul.shares .ack{flex-basis:100%}
code.fingerprint{display:block;overflow-wrap:normal}
#identities{overflow-wrap:anywhere}
[hidden]{display:none!important}
.status{min-height:1.5rem}
:focus-visible{outline:3px solid #1a5fb4;outline-offset:2px}
</style>
</head>
<body>
${body}
${script === undefined ? '' : `<script nonce="${nonce}">\n${script}\n</script>`}
</body>
</html>`;
}

const TRUST_STATEMENT = `<p><strong>How this works.</strong> This server acts like a <em>friend</em> of the people who
shared habits with you. While one of your requests is being processed it holds the share keys and
can read your shared habits in plain text &ndash; and so can the operator of this server. The
Improvemess Habits sync server cannot: it only ever sees ciphertext.</p>
<p><strong>What is stored.</strong> Only an encrypted list of your shares, under an id derived from
your connect code. The connect code itself, the key and your habits are not stored; the key lives
only inside your access tokens. <a href="/docs/privacy">More details</a>.</p>
<p>Friends share habits with this server after you added it as a friend in the Habits app with a
friends link from the <a href="/friend">friends page</a>. No share key passes through a
conversation.</p>`;

export interface ConsentView {
  clientName: string | undefined;
  requestToken: string;
  newCode: string;
  scopes: string[];
  error?: string;
}

export function renderConsentPage(
  res: Response,
  view: ConsentView,
  formActionOrigin: string,
): void {
  const nonce = applyPageSecurity(res, formActionOrigin);
  const client = escapeHtml(view.clientName ?? 'An application');
  const hidden = (mode: string): string =>
    `<input type="hidden" name="request" value="${escapeHtml(view.requestToken)}">` +
    `<input type="hidden" name="mode" value="${mode}">`;
  const error =
    view.error === undefined ? '' : `<p class="error" role="alert">${escapeHtml(view.error)}</p>`;
  res.send(
    layout(
      nonce,
      'Connect Improvemess Habits',
      `<h1>Connect Improvemess Habits</h1>
<p><strong>${client}</strong> wants to read your Improvemess Habits shares
(permissions: ${escapeHtml(view.scopes.join(', '))}).</p>
${TRUST_STATEMENT}
${error}
<section>
<h2>Create a new connect code</h2>
<p>Your connect code is the only key to your list of shares. It is shown <strong>only now</strong>
and cannot be recovered.</p>
<code class="code">${escapeHtml(view.newCode)}</code>
<p class="warn">Store this now (for example in your password manager). Without it you cannot
connect another app or restore access.</p>
<form method="post" action="/authorize/consent" autocomplete="off">
${hidden('create')}
<label><input type="checkbox" name="confirm" value="yes" required> I have stored this code.</label><br>
<button type="submit">Create and connect</button>
</form>
</section>
<section>
<h2>I already have a connect code</h2>
<form method="post" action="/authorize/consent" autocomplete="off">
${hidden('existing')}
<label for="code">Connect code</label>
<input id="code" type="text" name="code" required maxlength="200" autocomplete="off" spellcheck="false">
<button type="submit">Connect</button>
</form>
</section>
<form method="post" action="/authorize/consent">
${hidden('deny')}
<button type="submit" formnovalidate>Cancel</button>
</form>`,
    ),
  );
}

export function renderMessagePage(
  res: Response,
  status: number,
  title: string,
  text: string,
): void {
  const nonce = applyPageSecurity(res);
  res
    .status(status)
    .send(layout(nonce, title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p>`));
}

export function renderPrivacyPage(res: Response): void {
  const nonce = applyPageSecurity(res);
  res.send(
    layout(
      nonce,
      'Privacy and trust model',
      `<h1>Privacy and trust model</h1>
${TRUST_STATEMENT}
<ul>
<li>Your connect code is generated in the browser request and shown once; it is never logged or
stored.</li>
<li>Stored on the server: a random-looking id derived from the code, and the encrypted list of
your shares (share keys and reader tokens). Nothing else.</li>
<li>Not stored: the connect code, the decryption key, your habits, your tokens.</li>
<li>While you use a connected app, the key travels inside your access token; the server decrypts
shares only to answer a request.</li>
<li>If you connect this server as a friend in the Habits app, the encrypted list also holds an
identity key for you, and the sync server learns who is friends with whom. It still cannot read
habits, and the operator still can while a request is processed.</li>
</ul>
<p>The full <a href="https://github.com/improvemess/habits-mcp-server/blob/main/docs/privacy.md"
rel="noopener noreferrer">privacy statement</a> and the
<a href="https://github.com/improvemess/habits-mcp-server/blob/main/docs/user-guide.md"
rel="noopener noreferrer">user guide</a> describe what is stored, retention and deletion.</p>`,
    ),
  );
}
