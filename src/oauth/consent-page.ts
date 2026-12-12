import { randomBytes } from 'node:crypto';
import type { Response } from 'express';
import { config } from '../config.js';
import { USERNAME } from '../web/password-field.js';
import { consentScript } from './consent-script.js';
import { languageOf, texts } from '../web/i18n/language.js';
import type { Texts } from '../web/i18n/en.js';
import { applyPageSecurity } from '../web/security.js';
import { banner, card } from '../web/ui/components.js';
import { escapeHtml } from '../web/ui/escape.js';
import { layout } from '../web/ui/layout.js';
import { trustStatement } from '../web/pages/trust.js';
import { SCOPE_MANAGE, SCOPE_READ } from './scopes.js';

const COOKIE_MAX_AGE_MS = 15 * 60 * 1000;

/**
 * Over https the cookie has the `__Host-` prefix, so no sibling subdomain can plant one (that
 * would let it submit the consent form with its own request token and password: login CSRF).
 */
function consentCookie(secure: boolean): { name: string; path: string } {
  return secure
    ? { name: '__Host-consent_csrf', path: '/' }
    : { name: 'consent_csrf', path: '/authorize/consent' };
}

export function readConsentCookie(
  cookieHeader: string | undefined,
  secure: boolean,
): string | undefined {
  const cookie = consentCookie(secure);
  for (const part of (cookieHeader ?? '').split(';')) {
    const [name, ...value] = part.trim().split('=');
    if (name === cookie.name) {
      return value.join('=');
    }
  }
  return undefined;
}

export function setConsentCookie(res: Response, nonce: string, secure: boolean): void {
  const { name, path } = consentCookie(secure);
  res.cookie(name, nonce, {
    httpOnly: true,
    sameSite: 'strict',
    secure,
    path,
    maxAge: COOKIE_MAX_AGE_MS,
  });
}

export function newCsrfNonce(): string {
  return randomBytes(24).toString('base64url');
}

/** The requested scopes as one sentence in plain words. */
function permissions(scopes: string[], t: Texts['consent']): string {
  const wanted = [
    ...(scopes.includes(SCOPE_READ) ? [t.read] : []),
    ...(scopes.includes(SCOPE_MANAGE) ? [t.manage] : []),
  ];
  return `<strong>${wanted.join(`</strong> ${t.and} <strong>`)}</strong>`;
}

export interface ConsentView {
  clientName: string | undefined;
  requestToken: string;
  newCode: string;
  scopes: string[];
  /** Where the answer is sent: the client's redirect target. */
  redirectHost: string;
  /** Why the last submit was refused. */
  error?: 'codeError' | 'confirmMissing';
}

export function renderConsentPage(
  res: Response,
  view: ConsentView,
  formActionOrigin: string,
): void {
  const nonce = applyPageSecurity(res, { formActionOrigin, script: true });
  const t = texts(res.req);
  const client = escapeHtml(view.clientName ?? t.consent.defaultClient);
  const form = (mode: string, html: string): string =>
    `<form method="post" action="/authorize/consent">` +
    `<input type="hidden" name="request" value="${escapeHtml(view.requestToken)}">` +
    `<input type="hidden" name="mode" value="${mode}">${html}</form>`;
  // For password managers: the account the password belongs to.
  const username =
    `<input type="text" name="username" autocomplete="username" value="${USERNAME}" ` +
    `class="visually-hidden" tabindex="-1" aria-hidden="true" readonly>`;
  const message = view.error === 'codeError' ? t.codeError : t.consent.confirmMissing;
  const error = view.error === undefined ? '' : banner('error', message, 'alert');
  const code = escapeHtml(view.newCode);
  const address = escapeHtml(new URL('/friend', config.publicBaseUrl).href);
  res.send(
    layout(nonce, {
      lang: languageOf(res.req),
      title: t.appTitle,
      body:
        `<p><strong>${client}</strong> ${t.consent.wants} ${permissions(view.scopes, t.consent)}. ` +
        `${t.consent.onlyRead}</p>` +
        trustStatement(t, [t.consent.returnsTo.replace('{host}', escapeHtml(view.redirectHost))]) +
        error +
        `<h3>${t.consent.newTitle}</h3>` +
        card(
          form(
            'create',
            `<span class="label">${t.consent.newLabel}</span>` +
              `<code class="code" id="new-password">${code}</code>` +
              username +
              `<input type="password" name="password" autocomplete="new-password" value="${code}" ` +
              `class="visually-hidden" tabindex="-1" aria-hidden="true" readonly>` +
              `<button id="copy" class="btn" type="button" hidden>${t.consent.copy}</button>` +
              `<p id="copy-status" class="small center" role="status"></p>` +
              `<p class="small muted">${t.consent.keep}</p>` +
              `<button class="btn primary" type="submit" name="confirm" value="yes">${t.consent.create}</button>`,
          ),
        ) +
        `<h3>${t.consent.haveTitle}</h3>` +
        card(
          form(
            'existing',
            username +
              `<div class="field"><label for="code">${t.consent.password}</label>` +
              `<input id="code" type="password" name="code" required maxlength="200" ` +
              `autocomplete="current-password" spellcheck="false"></div>` +
              `<button class="btn" type="submit">${t.consent.connect}</button>`,
          ),
        ) +
        banner(
          'info',
          `<strong>${t.consent.nextTitle}</strong>${t.consent.next.replace('{address}', address)}`,
        ) +
        form(
          'deny',
          `<button class="btn text" type="submit" formnovalidate>${t.consent.cancel}</button>`,
        ),
      script: consentScript(t.consent),
    }),
  );
}
