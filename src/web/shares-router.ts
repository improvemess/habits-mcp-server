import { timingSafeEqual } from 'node:crypto';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { parseConnectCode } from '../connect-code/connect-code.js';
import { GENERIC_CODE_ERROR } from '../oauth/consent-page.js';
import {
  DuplicateShareError,
  InvalidInviteError,
  InviteConsumedError,
  InviteExpiredError,
  PersistFailedAfterRedeemError,
  ShareLimitError,
  ShareServerError,
  UnknownShareError,
  AmbiguousShareError,
  type ShareManagementService,
} from '../shares/share-management.js';
import { AddShareRateLimitError } from '../shares/add-share-rate-limit.js';
import { UnsafeShareHostError } from '../security/unsafe-share-host-error.js';
import { VaultLimitError } from '../vault/seal.js';
import { deriveFromConnectCode } from '../vault/derive.js';
import { endSession, readSession, startSession, type WebSession } from './session.js';
import { renderSharesPage } from './shares-page.js';

const WINDOW_MS = 15 * 60 * 1000;
const MAX_INVITE_LENGTH = 2048;
const MAX_NAME_LENGTH = 100;

interface ApiError {
  status: number;
  error: string;
  message: string;
}

const CONSUMED_ADVICE = 'Ask the person who shared with you for a new invite link.';

function mapError(error: unknown): ApiError {
  if (error instanceof AddShareRateLimitError) {
    return {
      status: 429,
      error: 'rate_limited',
      message: 'Too many attempts to add shares. Try again later.',
    };
  }
  if (error instanceof DuplicateShareError) {
    return { status: 409, error: 'duplicate', message: 'This share has already been added.' };
  }
  if (error instanceof InviteConsumedError) {
    return {
      status: 410,
      error: 'invite_consumed',
      message: `This invite link has already been used. ${CONSUMED_ADVICE}`,
    };
  }
  if (error instanceof InviteExpiredError) {
    return {
      status: 410,
      error: 'invite_expired',
      message: `This invite link has expired. ${CONSUMED_ADVICE}`,
    };
  }
  if (error instanceof UnsafeShareHostError) {
    return {
      status: 400,
      error: 'unsafe_host',
      message: 'The server in this invite link is not allowed.',
    };
  }
  if (error instanceof InvalidInviteError) {
    return {
      status: 400,
      error: 'invalid_invite',
      message: 'This is not a valid invite link, or the share has ended. Check the link.',
    };
  }
  if (error instanceof ShareLimitError) {
    return {
      status: 422,
      error: 'share_limit',
      message: `You can have at most ${error.maxShares} shares. Remove one first.`,
    };
  }
  if (error instanceof VaultLimitError) {
    return {
      status: 422,
      error: 'vault_full',
      message: 'Your share list is full. Remove a share first.',
    };
  }
  if (error instanceof PersistFailedAfterRedeemError) {
    return {
      status: 500,
      error: 'persist_failed',
      message: `The invite was consumed but the share could not be saved. ${CONSUMED_ADVICE}`,
    };
  }
  if (error instanceof ShareServerError) {
    return {
      status: 502,
      error: 'share_server',
      message:
        'The server of this share could not be reached. The invite was not used, try again later.',
    };
  }
  if (error instanceof UnknownShareError) {
    return { status: 404, error: 'unknown_share', message: 'This share does not exist.' };
  }
  if (error instanceof AmbiguousShareError) {
    return { status: 409, error: 'ambiguous_share', message: 'Several shares match.' };
  }
  return { status: 500, error: 'internal', message: 'Something went wrong. Try again.' };
}

function sendError(res: Response, error: unknown): void {
  const mapped = mapError(error);
  res.status(mapped.status).json({ error: mapped.error, message: mapped.message });
}

function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function stringField(req: Request, name: string, max: number): string | undefined {
  const body = req.body as Record<string, unknown> | undefined;
  const value = body?.[name];
  return typeof value === 'string' && value.length <= max ? value : undefined;
}

function limiter(limit: number, onlyReads?: boolean): ReturnType<typeof rateLimit> {
  return rateLimit({
    ...(onlyReads === undefined
      ? {}
      : { skip: (req: Request): boolean => (req.method === 'GET') !== onlyReads }),
    windowMs: WINDOW_MS,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'rate_limited', message: 'Too many attempts, try again later.' },
  });
}

function noStore(_req: Request, res: Response, next: NextFunction): void {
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
function requireJson(req: Request, res: Response, next: NextFunction): void {
  if (req.is('application/json') === false || req.is('application/json') === null) {
    res.status(415).json({ error: 'bad_request', message: 'Send JSON.' });
    return;
  }
  next();
}

/** Web page + JSON API to add, list and remove shares without the key passing through a chat. */
export function createSharesRouter(shares: ShareManagementService, secureCookies: boolean): Router {
  const router = Router();
  const authed = async (req: Request, res: Response): Promise<WebSession | undefined> => {
    const session = await readSession(req);
    if (session === undefined) {
      res
        .status(401)
        .json({ error: 'unauthenticated', message: 'Sign in with your connect code.' });
    }
    return session;
  };
  const authedWithCsrf = async (req: Request, res: Response): Promise<WebSession | undefined> => {
    const session = await authed(req, res);
    if (session === undefined) {
      return undefined;
    }
    const token = req.headers['x-csrf-token'];
    if (typeof token !== 'string' || !sameSecret(token, session.csrf)) {
      res.status(403).json({ error: 'csrf', message: 'The request could not be verified.' });
      return undefined;
    }
    return session;
  };

  router.get('/shares/add', limiter(120), (_req, res) => {
    renderSharesPage(res);
  });

  router.use('/shares/api', noStore, express.json({ limit: '8kb' }));
  router.use('/shares/api/login', limiter(10));
  router.use('/shares/api', limiter(120, true), limiter(30, false));

  router.post('/shares/api/login', requireJson, (req, res) => {
    const bytes = parseConnectCode(stringField(req, 'code', 200) ?? '');
    if (bytes === undefined) {
      res.status(401).json({ error: 'invalid_code', message: GENERIC_CODE_ERROR });
      return;
    }
    // The vault is not consulted, so a login cannot reveal whether a vault exists.
    void startSession(res, deriveFromConnectCode(bytes), secureCookies).then(
      (csrf) => res.json({ csrf }),
      (error: unknown) => sendError(res, error),
    );
  });

  router.post('/shares/api/logout', requireJson, async (req, res) => {
    if ((await authedWithCsrf(req, res)) === undefined) {
      return;
    }
    endSession(res, secureCookies);
    res.json({ ok: true });
  });

  router.get('/shares/api/session', async (req, res) => {
    const session = await readSession(req);
    res.json(session === undefined ? { loggedIn: false } : { loggedIn: true, csrf: session.csrf });
  });

  router.get('/shares/api/shares', async (req, res) => {
    const session = await authed(req, res);
    if (session === undefined) {
      return;
    }
    try {
      res.json({ shares: await shares.listShares(session.blob) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post('/shares/api/shares', requireJson, async (req, res) => {
    const session = await authedWithCsrf(req, res);
    if (session === undefined) {
      return;
    }
    const inviteUrl = stringField(req, 'inviteUrl', MAX_INVITE_LENGTH);
    const rawName = (req.body as Record<string, unknown> | undefined)?.['displayName'];
    const displayName = typeof rawName === 'string' ? rawName.trim() : undefined;
    if (
      inviteUrl === undefined ||
      (rawName !== undefined && (displayName === undefined || displayName.length > MAX_NAME_LENGTH))
    ) {
      res.status(400).json({ error: 'bad_request', message: 'The request is incomplete.' });
      return;
    }
    try {
      const added = await shares.addShare(
        session.blob,
        inviteUrl,
        displayName === '' ? undefined : displayName,
      );
      res.status(201).json({ share: added });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.delete('/shares/api/shares/:shareId', async (req, res) => {
    const session = await authedWithCsrf(req, res);
    if (session === undefined) {
      return;
    }
    try {
      res.json({ removed: await shares.removeShare(session.blob, String(req.params['shareId'])) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.delete('/shares/api/blob', requireJson, async (req, res) => {
    const session = await authedWithCsrf(req, res);
    if (session === undefined) {
      return;
    }
    const body = req.body as Record<string, unknown> | undefined;
    if (body?.['confirm'] !== true) {
      res.status(400).json({ error: 'confirm_required', message: 'Confirm the deletion.' });
      return;
    }
    try {
      await shares.deleteAll(session.blob);
      endSession(res, secureCookies);
      res.json({ deleted: true });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.use(
    '/shares/api',
    (error: unknown, _req: Request, res: Response, _next: NextFunction): void => {
      // Malformed or oversized JSON: answer generically, never echo or log the body.
      void error;
      res.status(400).json({ error: 'bad_request', message: 'The request could not be read.' });
    },
  );

  return router;
}
