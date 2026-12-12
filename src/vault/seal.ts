import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { ShareEntry } from './share-entry.js';
import {
  emptyVault,
  parseVaultDocument,
  VAULT_DOCUMENT_VERSION,
  VAULT_DOCUMENT_VERSION_VERIFICATIONS,
  type VaultDocument,
} from './vault-document.js';

/**
 * Envelope byte, equal to the document version. 1 = legacy `{ shares }`, 2 = versioned document,
 * 3 = the same with emoji verification records. 1 is never written.
 */
const LEGACY_FORMAT_VERSION = 1;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export const DEFAULT_MAX_BLOB_BYTES = 128 * 1024;
export const DEFAULT_MAX_SHARES = 50;
const DEFAULT_MAX_IDENTITIES = 10;
const DEFAULT_MAX_FRIENDS = 100;
/** Friend codes whose emoji values are kept; habits-server allows 5 open codes at a time. */
export const DEFAULT_MAX_VERIFICATIONS = 20;
// Size budget (a test pins it): the default caps together (50 shares at ~0.9 KiB, 100 friends at
// ~0.25 KiB, 10 identities at ~0.25 KiB, 20 verification records at ~0.5 KiB) need about 80 KiB, which is why the byte limit is 128 KiB
// (v1 had 64 KiB for shares only). The byte limit still bounds the total.

export interface VaultLimits {
  maxBytes?: number;
  maxShares?: number;
  maxIdentities?: number;
  maxFriends?: number;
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

function aad(formatVersion: number, blobId: string): Buffer {
  const id = Buffer.from(blobId, 'utf8');
  // v1 bound only the blobId; v2 also binds the envelope version so it cannot be swapped.
  return formatVersion === LEGACY_FORMAT_VERSION
    ? id
    : Buffer.concat([Buffer.from([formatVersion]), id]);
}

function checkLimits(doc: VaultDocument, limits: VaultLimits): void {
  const maxShares = limits.maxShares ?? DEFAULT_MAX_SHARES;
  const maxIdentities = limits.maxIdentities ?? DEFAULT_MAX_IDENTITIES;
  const maxFriends = limits.maxFriends ?? DEFAULT_MAX_FRIENDS;
  if (doc.shares.length > maxShares) {
    throw new VaultLimitError(`At most ${maxShares} shares are allowed`);
  }
  if (doc.identities.length > maxIdentities) {
    throw new VaultLimitError(`At most ${maxIdentities} identities are allowed`);
  }
  if (doc.friends.length > maxFriends) {
    throw new VaultLimitError(`At most ${maxFriends} friends are allowed`);
  }
  if (doc.verifications.length > DEFAULT_MAX_VERIFICATIONS) {
    throw new VaultLimitError(`At most ${DEFAULT_MAX_VERIFICATIONS} verifications are allowed`);
  }
}

function serialize(doc: VaultDocument): { version: number; plaintext: Buffer } {
  const { identities, friends, shares, verifications } = doc;
  const version =
    verifications.length > 0 ? VAULT_DOCUMENT_VERSION_VERIFICATIONS : VAULT_DOCUMENT_VERSION;
  const body = {
    version,
    identities,
    friends,
    shares,
    ...(verifications.length > 0 ? { verifications } : {}),
  };
  return { version, plaintext: Buffer.from(JSON.stringify(body), 'utf8') };
}

/** Format: version(1) || nonce(12) || ciphertext || tag(16); version and blobId are bound as AAD. */
export function sealVault(
  doc: VaultDocument,
  blobKey: Uint8Array,
  blobId: string,
  limits: VaultLimits = {},
): Uint8Array {
  checkKey(blobKey);
  const maxBytes = limits.maxBytes ?? DEFAULT_MAX_BLOB_BYTES;
  checkLimits(doc, limits);
  const { version, plaintext } = serialize(doc);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', blobKey, nonce);
  cipher.setAAD(aad(version, blobId));
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const out = Buffer.concat([Buffer.from([version]), nonce, body, cipher.getAuthTag()]);
  if (out.length > maxBytes) {
    throw new VaultLimitError(`Vault exceeds ${maxBytes} bytes`);
  }
  return new Uint8Array(out);
}

/**
 * Opens a vault of any known format version and returns it as a v2 document (v1 is migrated in
 * memory; the next write stores v2 or v3). Unknown versions, wrong keys and tampering all fail the same
 * way, with `VaultDecryptError`.
 */
export function openVault(
  ciphertext: Uint8Array,
  blobKey: Uint8Array,
  blobId: string,
  limits: VaultLimits = {},
): VaultDocument {
  checkKey(blobKey);
  const maxBytes = limits.maxBytes ?? DEFAULT_MAX_BLOB_BYTES;
  const buf = Buffer.from(ciphertext);
  const formatVersion = buf[0];
  if (
    buf.length > maxBytes ||
    buf.length < 1 + NONCE_BYTES + TAG_BYTES ||
    (formatVersion !== LEGACY_FORMAT_VERSION &&
      formatVersion !== VAULT_DOCUMENT_VERSION &&
      formatVersion !== VAULT_DOCUMENT_VERSION_VERIFICATIONS)
  ) {
    throw new VaultDecryptError();
  }
  try {
    const nonce = buf.subarray(1, 1 + NONCE_BYTES);
    const tag = buf.subarray(buf.length - TAG_BYTES);
    const body = buf.subarray(1 + NONCE_BYTES, buf.length - TAG_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', blobKey, nonce);
    decipher.setAAD(aad(formatVersion, blobId));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(body), decipher.final()]);
    const doc = parseVaultDocument(JSON.parse(plaintext.toString('utf8')), formatVersion);
    if (doc === undefined) {
      throw new VaultDecryptError();
    }
    return doc;
  } catch {
    throw new VaultDecryptError();
  }
}

/** Seals a vault that holds only these shares (no identities or friends). */
export function sealShares(
  entries: readonly ShareEntry[],
  blobKey: Uint8Array,
  blobId: string,
  limits: VaultLimits = {},
): Uint8Array {
  return sealVault({ ...emptyVault(), shares: [...entries] }, blobKey, blobId, limits);
}

export function openShares(
  ciphertext: Uint8Array,
  blobKey: Uint8Array,
  blobId: string,
  limits: VaultLimits = {},
): ShareEntry[] {
  return openVault(ciphertext, blobKey, blobId, limits).shares;
}
