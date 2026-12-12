import { timingSafeEqual } from 'node:crypto';
import express, { Router, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { parseConnectCode } from '../connect-code/connect-code.js';
import { deriveFromConnectCode } from '../vault/derive.js';
import { startSession } from '../web/session.js';
import { openConsentRequest, type ConsentClaims } from './consent-request.js';
import { readConsentCookie, renderConsentPage, type ConsentView } from './consent-page.js';
import { renderMessagePage, renderPrivacyPage } from '../web/pages/message-page.js';
import { texts } from '../web/i18n/language.js';
import type { HabitsOAuthProvider } from './provider.js';

function field(req: Request, name: string): string {
  const body = req.body as Record<string, unknown> | undefined;
  const value = body?.[name];
  return typeof value === 'string' ? value : '';
}

function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function redirectTo(claims: ConsentClaims, params: Record<string, string>): string {
  const url = new URL(claims.redirectUri);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  if (claims.state !== undefined) {
    url.searchParams.set('state', claims.state);
  }
  return url.href;
}

function invalidRequest(res: Response): void {
  renderMessagePage(res, 400, 'requestExpired');
}

/** The consent form target (POST /authorize/consent) plus the privacy page. */
export function createConsentRouter(provider: HabitsOAuthProvider, secureCookies: boolean): Router {
  const router = Router();

  router.get('/docs/privacy', (_req, res) => {
    renderPrivacyPage(res);
  });

  router.use(
    '/authorize/consent',
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: 30,
      standardHeaders: true,
      legacyHeaders: false,
      message: (req: Request): string => texts(req).api.rateLimited,
    }),
    express.urlencoded({ extended: false, limit: '16kb' }),
  );

  router.post('/authorize/consent', async (req: Request, res: Response) => {
    // Only this server's own page may submit: a sibling subdomain is "same-site" and would get
    // past the SameSite cookie. Browsers that do not send the header rely on the other checks.
    const site = req.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin' && site !== 'none') {
      renderMessagePage(res, 403, 'requestRejected');
      return;
    }
    const claims = await openConsentRequest(field(req, 'request'));
    if (claims === undefined) {
      invalidRequest(res);
      return;
    }
    const cookie = readConsentCookie(req.headers.cookie, secureCookies);
    if (cookie === undefined || !sameSecret(cookie, claims.csrf)) {
      renderMessagePage(res, 403, 'requestRejected');
      return;
    }

    const mode = field(req, 'mode');
    if (mode === 'deny') {
      res.setHeader('Cache-Control', 'no-store');
      res.redirect(302, redirectTo(claims, { error: 'access_denied' }));
      return;
    }

    const view = (error: ConsentView['error']): void =>
      renderConsentPage(
        res.status(400),
        {
          clientName: claims.clientName,
          requestToken: field(req, 'request'),
          newCode: claims.newCode,
          scopes: claims.scopes,
          redirectHost: new URL(claims.redirectUri).host,
          error,
        },
        new URL(claims.redirectUri).origin,
      );

    let input: string;
    if (mode === 'create') {
      if (field(req, 'confirm') !== 'yes') {
        view('confirmMissing');
        return;
      }
      input = claims.newCode;
    } else if (mode === 'existing') {
      input = field(req, 'code');
    } else {
      invalidRequest(res);
      return;
    }

    // Any unusable code gets the same answer; the vault is never consulted, so this page cannot
    // reveal whether a blob exists (a fresh code legitimately has an empty vault).
    const bytes = parseConnectCode(input);
    if (bytes === undefined) {
      view('codeError');
      return;
    }
    const blob = deriveFromConnectCode(bytes);
    const code = provider.completeConsent(claims, blob);
    // The user just proved they hold the password, in this browser: /friend opens signed in.
    // The client never sees this cookie. See docs/threat-model.md.
    await startSession(res, blob, secureCookies);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.redirect(302, redirectTo(claims, { code }));
  });

  return router;
}
