import { randomBytes } from 'node:crypto';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { openToken, sealToken } from '../oauth/token-codec.js';
import type { VaultBlob } from '../shares/share-management.js';

const SESSION_TTL_SECONDS = 15 * 60;
/** A session renewed by use still ends this long after the password was entered. */
const SESSION_MAX_SECONDS = 60 * 60;

/**
 * Over https the cookie has the `__Host-` prefix, so no sibling subdomain can plant a session of
 * its own vault in this browser (and get the user to add their phone to it).
 */
function sessionCookie(secure: boolean): { name: string; path: string } {
  return secure
    ? { name: '__Host-shares_session', path: '/' }
    : { name: 'shares_session', path: '/shares' };
}

const claimsSchema = z.object({
  blobId: z.string().min(1),
  blobKey: z.string().min(1),
  csrf: z.string().min(16),
  /** When the password was entered (seconds); renewing keeps it. */
  since: z.number().int(),
  exp: z.number().int(),
});

export interface WebSession {
  blob: VaultBlob;
  /** Must be echoed in the `X-CSRF-Token` header of every state-changing request. */
  csrf: string;
  since: number;
  expiresAt: number;
}

/** What the page needs to warn before the session ends. */
export interface SessionLifetime {
  /** Seconds until the session ends. */
  expiresIn: number;
  /** Whether renewing would move that end. */
  canExtend: boolean;
}

function now(): number {
  return Math.floor(Date.now() / 1000);
}

export function lifetimeOf(session: Pick<WebSession, 'since' | 'expiresAt'>): SessionLifetime {
  return {
    expiresIn: Math.max(0, session.expiresAt - now()),
    canExtend: session.expiresAt < session.since + SESSION_MAX_SECONDS,
  };
}

function readCookie(header: string | undefined, cookie: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const [name, ...value] = part.trim().split('=');
    if (name === cookie) {
      return value.join('=');
    }
  }
  return undefined;
}

async function writeSession(
  res: Response,
  session: Pick<WebSession, 'blob' | 'csrf' | 'since'>,
  secure: boolean,
): Promise<SessionLifetime> {
  const { blob, csrf, since } = session;
  const ttl = Math.min(SESSION_TTL_SECONDS, since + SESSION_MAX_SECONDS - now());
  const token = await sealToken(
    'session',
    { blobId: blob.blobId, blobKey: Buffer.from(blob.blobKey).toString('base64url'), csrf, since },
    ttl,
  );
  const { name, path } = sessionCookie(secure);
  res.cookie(name, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure,
    path,
    maxAge: ttl * 1000,
  });
  return lifetimeOf({ since, expiresAt: now() + ttl });
}

/**
 * Starts a session: an encrypted token (JWE, own HKDF key) with blobId + blobKey, kept in an
 * HttpOnly, SameSite=Strict cookie. The server holds no session state.
 */
export async function startSession(
  res: Response,
  blob: VaultBlob,
  secure: boolean,
): Promise<SessionLifetime & { csrf: string }> {
  const csrf = randomBytes(24).toString('base64url');
  return { csrf, ...(await writeSession(res, { blob, csrf, since: now() }, secure)) };
}

/** Renews a valid session, up to its maximum age. The CSRF nonce stays, for other open tabs. */
export function extendSession(
  res: Response,
  session: WebSession,
  secure: boolean,
): Promise<SessionLifetime> {
  return writeSession(res, session, secure);
}

export function endSession(res: Response, secure: boolean): void {
  const { name, path } = sessionCookie(secure);
  res.clearCookie(name, { httpOnly: true, sameSite: 'strict', secure, path });
}

/** Returns undefined for a missing, tampered or expired session. */
export async function readSession(req: Request, secure: boolean): Promise<WebSession | undefined> {
  const token = readCookie(req.headers.cookie, sessionCookie(secure).name);
  if (token === undefined || token === '') {
    return undefined;
  }
  try {
    const claims = claimsSchema.parse(await openToken('session', token));
    return {
      blob: {
        blobId: claims.blobId,
        blobKey: new Uint8Array(Buffer.from(claims.blobKey, 'base64url')),
      },
      csrf: claims.csrf,
      since: claims.since,
      expiresAt: claims.exp,
    };
  } catch {
    return undefined;
  }
}
