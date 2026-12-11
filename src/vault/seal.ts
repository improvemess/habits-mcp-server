import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { isShareEntry, type ShareEntry } from './share-entry.js';

const FORMAT_VERSION = 1;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export const DEFAULT_MAX_BLOB_BYTES = 64 * 1024;
export const DEFAULT_MAX_SHARES = 50;

export interface VaultLimits {
  maxBytes?: number;
  maxShares?: number;
}

/** Wrong key, wrong blobId, tampered or malformed ciphertext. Deliberately carries no detail. */
export class VaultDecryptError extends Error {
  constructor() {
    super('Vault could not be decrypted');
    this.name = 'VaultDecryptError';
  }
}

/** The document would exceed the configured size or share-count limit. */
export class VaultLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VaultLimitError';
  }
}

function checkKey(blobKey: Uint8Array): void {
  if (blobKey.length !== 32) {
    throw new TypeError('blobKey must be 32 bytes');
  }
}

/** Format: version(1) || nonce(12) || ciphertext || tag(16); blobId is bound as AAD. */
export function sealShares(
  entries: readonly ShareEntry[],
  blobKey: Uint8Array,
  blobId: string,
  limits: VaultLimits = {},
): Uint8Array {
  checkKey(blobKey);
  const maxShares = limits.maxShares ?? DEFAULT_MAX_SHARES;
  const maxBytes = limits.maxBytes ?? DEFAULT_MAX_BLOB_BYTES;
  if (entries.length > maxShares) {
    throw new VaultLimitError(`At most ${maxShares} shares are allowed`);
  }
  const plaintext = Buffer.from(JSON.stringify({ shares: entries }), 'utf8');
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', blobKey, nonce);
  cipher.setAAD(Buffer.from(blobId, 'utf8'));
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const out = Buffer.concat([Buffer.from([FORMAT_VERSION]), nonce, body, cipher.getAuthTag()]);
  if (out.length > maxBytes) {
    throw new VaultLimitError(`Vault exceeds ${maxBytes} bytes`);
  }
  return new Uint8Array(out);
}

export function openShares(
  ciphertext: Uint8Array,
  blobKey: Uint8Array,
  blobId: string,
  limits: VaultLimits = {},
): ShareEntry[] {
  checkKey(blobKey);
  const maxBytes = limits.maxBytes ?? DEFAULT_MAX_BLOB_BYTES;
  const buf = Buffer.from(ciphertext);
  if (
    buf.length > maxBytes ||
    buf.length < 1 + NONCE_BYTES + TAG_BYTES ||
    buf[0] !== FORMAT_VERSION
  ) {
    throw new VaultDecryptError();
  }
  try {
    const nonce = buf.subarray(1, 1 + NONCE_BYTES);
    const tag = buf.subarray(buf.length - TAG_BYTES);
    const body = buf.subarray(1 + NONCE_BYTES, buf.length - TAG_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', blobKey, nonce);
    decipher.setAAD(Buffer.from(blobId, 'utf8'));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(body), decipher.final()]);
    const parsed: unknown = JSON.parse(plaintext.toString('utf8'));
    const shares = (parsed as { shares?: unknown }).shares;
    if (!Array.isArray(shares) || !shares.every(isShareEntry)) {
      throw new VaultDecryptError();
    }
    return shares;
  } catch {
    throw new VaultDecryptError();
  }
}
