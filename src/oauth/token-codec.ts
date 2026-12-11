import { hkdfSync } from 'node:crypto';
import { EncryptJWT, jwtDecrypt, type JWTPayload } from 'jose';
import { config } from '../config.js';

/**
 * Every token this server hands out (client ids, access/refresh tokens, consent request tokens) is
 * an encrypted JWT (JWE, `dir` + `A256GCM`): AES-GCM gives confidentiality and integrity, so the
 * embedded `blobKey` is unreadable to anyone holding the token. Each purpose has its own derived
 * key, so a token of one kind can never be accepted as another.
 */
const ALG = 'dir';
const ENC = 'A256GCM';

export type TokenPurpose = 'client' | 'access' | 'refresh' | 'consent' | 'session';

const keys = new Map<TokenPurpose, Uint8Array>();

function keyFor(purpose: TokenPurpose): Uint8Array {
  let key = keys.get(purpose);
  if (key === undefined) {
    key = new Uint8Array(
      hkdfSync(
        'sha256',
        config.jwtSecret,
        '',
        `habits-mcp-server token encryption v1:${purpose}`,
        32,
      ),
    );
    keys.set(purpose, key);
  }
  return key;
}

export async function sealToken(
  purpose: TokenPurpose,
  claims: Record<string, unknown>,
  expiresInSeconds: number,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new EncryptJWT(claims)
    .setProtectedHeader({ alg: ALG, enc: ENC })
    .setIssuedAt(now)
    .setExpirationTime(now + expiresInSeconds)
    .encrypt(keyFor(purpose));
}

/** Decrypts and validates a token. Throws on any invalid, tampered, wrong-purpose or expired token. */
export async function openToken(purpose: TokenPurpose, token: string): Promise<JWTPayload> {
  const { payload } = await jwtDecrypt(token, keyFor(purpose), {
    keyManagementAlgorithms: [ALG],
    contentEncryptionAlgorithms: [ENC],
    requiredClaims: ['exp'],
  });
  return payload;
}
