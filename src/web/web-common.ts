import { timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { config } from '../config.js';
import { readSession, type WebSession } from './session.js';
import { texts } from './i18n/language.js';

const SECURE = config.publicBaseUrl.protocol === 'https:';
const WINDOW_MS = 15 * 60 * 1000;

function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function stringField(req: Request, name: string, max: number): string | undefined {
  const body = req.body as Record<string, unknown> | undefined;
  const value = body?.[name];
  return typeof value === 'string' && value.length <= max ? value : undefined;
}

/** `except` names a path with a limit of its own. */
export function limiter(
  limit: number,
  onlyReads?: boolean,
  except?: string,
): ReturnType<typeof rateLimit> {
  return rateLimit({
    ...(onlyReads === undefined
      ? {}
      : {
          skip: (req: Request): boolean =>
            (req.method === 'GET') !== onlyReads || req.path === except,
        }),
    windowMs: WINDOW_MS,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    message: (req: Request): object => ({
      error: 'rate_limited',
      message: texts(req).api.rateLimited,
    }),
  });
}

export function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
}

/**
 * CSRF defence for state-changing requests, layered: the session cookie is SameSite=Strict, the
 * body must be JSON (a non-simple content type, so cross-origin pages cannot send it without a
 * CORS preflight, and this server sends no CORS headers) and `X-CSRF-Token` must equal the nonce
 * inside the encrypted session (double submit; the nonce is only readable by same-origin script).
 */
export function requireJson(req: Request, res: Response, next: NextFunction): void {
  if (req.is('application/json') === false || req.is('application/json') === null) {
    res.status(415).json({ error: 'bad_request', message: texts(req).api.notJson });
    return;
  }
  next();
}

export async function authed(req: Request, res: Response): Promise<WebSession | undefined> {
  const session = await readSession(req, SECURE);
  if (session === undefined) {
    res.status(401).json({ error: 'unauthenticated', message: texts(req).api.unauthenticated });
  }
  return session;
}

export async function authedWithCsrf(req: Request, res: Response): Promise<WebSession | undefined> {
  const session = await authed(req, res);
  if (session === undefined) {
    return undefined;
  }
  const token = req.headers['x-csrf-token'];
  if (typeof token !== 'string' || !sameSecret(token, session.csrf)) {
    res.status(403).json({ error: 'csrf', message: texts(req).api.csrf });
    return undefined;
  }
  return session;
}
