import { randomBytes } from 'node:crypto';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { openToken, sealToken } from '../oauth/token-codec.js';
import type { VaultBlob } from '../shares/share-management.js';

const COOKIE = 'shares_session';
const COOKIE_PATH = '/shares';
const SESSION_TTL_SECONDS = 15 * 60;

const claimsSchema = z.object({
  blobId: z.string().min(1),
  blobKey: z.string().min(1),
  csrf: z.string().min(16),
});

export interface WebSession {
  blob: VaultBlob;
  /** Must be echoed in the `X-CSRF-Token` header of every state-changing request. */
  csrf: string;
}

function readCookie(header: string | undefined): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const [name, ...value] = part.trim().split('=');
    if (name === COOKIE) {
      return value.join('=');
    }
  }
  return undefined;
}

/**
 * Starts a session: an encrypted token (JWE, own HKDF key) with blobId + blobKey, kept in an
 * HttpOnly, SameSite=Strict cookie. The server holds no session state.
 */
export async function startSession(
  res: Response,
  blob: VaultBlob,
  secure: boolean,
): Promise<string> {
  const csrf = randomBytes(24).toString('base64url');
  const token = await sealToken(
    'session',
    { blobId: blob.blobId, blobKey: Buffer.from(blob.blobKey).toString('base64url'), csrf },
    SESSION_TTL_SECONDS,
  );
  res.cookie(COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure,
    path: COOKIE_PATH,
    maxAge: SESSION_TTL_SECONDS * 1000,
  });
  return csrf;
}

export function endSession(res: Response, secure: boolean): void {
  res.clearCookie(COOKIE, { httpOnly: true, sameSite: 'strict', secure, path: COOKIE_PATH });
}

/** Returns undefined for a missing, tampered or expired session. */
export async function readSession(req: Request): Promise<WebSession | undefined> {
  const token = readCookie(req.headers.cookie);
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
    };
  } catch {
    return undefined;
  }
}
