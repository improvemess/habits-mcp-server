import { timingSafeEqual } from 'node:crypto';
import express, { Router, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { parseConnectCode } from '../connect-code/connect-code.js';
import { deriveFromConnectCode } from '../vault/derive.js';
import { openConsentRequest, type ConsentClaims } from './consent-request.js';
import {
  GENERIC_CODE_ERROR,
  readConsentCookie,
  renderConsentPage,
  renderMessagePage,
  renderPrivacyPage,
} from './consent-page.js';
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
  renderMessagePage(
    res,
    400,
    'Request expired',
    'This authorization request is invalid or has expired. Go back to the app and start again.',
  );
}

/** The consent form target (POST /authorize/consent) plus the privacy page. */
export function createConsentRouter(provider: HabitsOAuthProvider): Router {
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
      message: 'Too many attempts, try again later.',
    }),
    express.urlencoded({ extended: false, limit: '16kb' }),
  );

  router.post('/authorize/consent', async (req: Request, res: Response) => {
    const claims = await openConsentRequest(field(req, 'request'));
    if (claims === undefined) {
      invalidRequest(res);
      return;
    }
    const cookie = readConsentCookie(req.headers.cookie);
    if (cookie === undefined || !sameSecret(cookie, claims.csrf)) {
      renderMessagePage(
        res,
        403,
        'Request rejected',
        'The request could not be verified. Go back to the app and start again.',
      );
      return;
    }

    const mode = field(req, 'mode');
    if (mode === 'deny') {
      res.setHeader('Cache-Control', 'no-store');
      res.redirect(302, redirectTo(claims, { error: 'access_denied' }));
      return;
    }

    const view = (error: string): void =>
      renderConsentPage(
        res.status(400),
        {
          clientName: claims.clientName,
          requestToken: field(req, 'request'),
          newCode: claims.newCode,
          scopes: claims.scopes,
          error,
        },
        new URL(claims.redirectUri).origin,
      );

    let input: string;
    if (mode === 'create') {
      if (field(req, 'confirm') !== 'yes') {
        view('Please confirm that you have stored the connect code.');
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
      view(GENERIC_CODE_ERROR);
      return;
    }
    const code = provider.completeConsent(claims, deriveFromConnectCode(bytes));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.redirect(302, redirectTo(claims, { code }));
  });

  return router;
}
