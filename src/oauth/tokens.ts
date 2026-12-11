import { z } from 'zod';
import { openToken, sealToken } from './token-codec.js';

export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;

export interface TokenSubject {
  blobId: string;
  /** The derived vault key, raw bytes. Only ever stored inside encrypted tokens. */
  blobKey: Uint8Array;
  clientId: string;
  scopes: string[];
  /** The MCP resource URL the token is valid for. */
  resource: string;
}

export interface VerifiedToken extends TokenSubject {
  expiresAt: number;
}

const claimsSchema = z.object({
  blobId: z.string().min(1),
  blobKey: z.string().min(1),
  clientId: z.string().min(1),
  scopes: z.array(z.string()),
  resource: z.string().min(1),
  exp: z.number(),
});

async function open(purpose: 'access' | 'refresh', token: string): Promise<VerifiedToken> {
  const claims = claimsSchema.parse(await openToken(purpose, token));
  return {
    blobId: claims.blobId,
    blobKey: new Uint8Array(Buffer.from(claims.blobKey, 'base64url')),
    clientId: claims.clientId,
    scopes: claims.scopes,
    resource: claims.resource,
    expiresAt: claims.exp,
  };
}

function seal(purpose: 'access' | 'refresh', subject: TokenSubject, ttl: number): Promise<string> {
  return sealToken(
    purpose,
    {
      blobId: subject.blobId,
      blobKey: Buffer.from(subject.blobKey).toString('base64url'),
      clientId: subject.clientId,
      scopes: subject.scopes,
      resource: subject.resource,
    },
    ttl,
  );
}

/** Issues an access token (JWE) carrying blobId + blobKey. Also what tests use to get a bearer. */
export function issueAccessToken(subject: TokenSubject): Promise<string> {
  return seal('access', subject, ACCESS_TOKEN_TTL_SECONDS);
}

export function issueRefreshToken(subject: TokenSubject): Promise<string> {
  return seal('refresh', subject, REFRESH_TOKEN_TTL_SECONDS);
}

/** Throws on invalid, tampered or expired tokens. */
export function verifyAccessTokenClaims(token: string): Promise<VerifiedToken> {
  return open('access', token);
}

/** Throws on invalid, tampered or expired tokens. */
export function verifyRefreshTokenClaims(token: string): Promise<VerifiedToken> {
  return open('refresh', token);
}
