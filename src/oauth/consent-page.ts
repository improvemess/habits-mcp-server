import { randomBytes } from 'node:crypto';
import type { Response } from 'express';
import { languageOf, texts } from '../web/i18n/language.js';
import type { Texts } from '../web/i18n/en.js';
import { applyPageSecurity } from '../web/security.js';
import { banner, card } from '../web/ui/components.js';
import { escapeHtml } from '../web/ui/escape.js';
import { layout } from '../web/ui/layout.js';
import { trustStatement } from '../web/pages/trust.js';
import { SCOPE_MANAGE, SCOPE_READ } from './scopes.js';

const CONSENT_COOKIE = 'consent_csrf';
const CONSENT_COOKIE_PATH = '/authorize/consent';
const COOKIE_MAX_AGE_MS = 15 * 60 * 1000;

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
  /** Why the last submit was refused. */
  error?: 'codeError' | 'confirmMissing';
}

export function renderConsentPage(
  res: Response,
  view: ConsentView,
  formActionOrigin: string,
): void {
  const nonce = applyPageSecurity(res, { formActionOrigin });
  const t = texts(res.req);
  const client = escapeHtml(view.clientName ?? t.consent.defaultClient);
  const form = (mode: string, html: string): string =>
    `<form method="post" action="/authorize/consent" autocomplete="off">` +
    `<input type="hidden" name="request" value="${escapeHtml(view.requestToken)}">` +
    `<input type="hidden" name="mode" value="${mode}">${html}</form>`;
  const message = view.error === 'codeError' ? t.codeError : t.consent.confirmMissing;
  const error = view.error === undefined ? '' : banner('error', message, 'alert');
  res.send(
    layout(nonce, {
      lang: languageOf(res.req),
      title: t.appTitle,
      body:
        `<p><strong>${client}</strong> ${t.consent.wants} ${permissions(view.scopes, t.consent)}. ` +
        `${t.consent.onlyRead}</p>` +
        trustStatement(t) +
        error +
        `<h3>${t.consent.newTitle}</h3>` +
        card(
          `<p>${t.consent.newIntro}</p><code class="code">${escapeHtml(view.newCode)}</code>` +
            `<p class="small muted">${t.consent.store}</p>` +
            form(
              'create',
              `<label class="check"><input type="checkbox" name="confirm" value="yes" required> ` +
                `<span>${t.consent.stored}</span></label>` +
                `<button class="btn primary" type="submit">${t.consent.create}</button>`,
            ),
        ) +
        `<h3>${t.consent.haveTitle}</h3>` +
        card(
          form(
            'existing',
            `<div class="field"><label for="code">${t.consent.password}</label>` +
              `<input id="code" type="password" name="code" required maxlength="200" ` +
              `autocomplete="current-password" spellcheck="false"></div>` +
              `<button class="btn" type="submit">${t.consent.connect}</button>`,
          ),
        ) +
        form(
          'deny',
          `<button class="btn text" type="submit" formnovalidate>${t.consent.cancel}</button>`,
        ),
    }),
  );
}
