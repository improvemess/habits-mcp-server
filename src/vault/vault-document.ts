import type { SasIssuerRecord } from '@improvemess/lib-habits-share';
import { isShareEntry, type ShareEntry } from './share-entry.js';

/** Version of the decrypted document (not the envelope byte of the ciphertext). */
export const VAULT_DOCUMENT_VERSION = 2;
/**
 * Written instead of 2 only while the vault holds emoji verification records, so that vaults
 * without them stay readable by earlier releases.
 */
export const VAULT_DOCUMENT_VERSION_VERIFICATIONS = 3;

/**
 * A device identity registered on one habits-server: an X25519 key pair (grants) and an Ed25519
 * key pair (signatures), all keys base64url. No v2 vault with an identity was ever written before
 * this shape, so it replaces the earlier single-key draft without a migration.
 */
export interface IdentityEntry {
  /** Normalized habits-server base URL; one identity per server. */
  serverBaseUrl: string;
  /** The server-side id of the registered identity. */
  identityId: string;
  /** Canonical 60-digit fingerprint of both public keys. */
  fingerprint: string;
  x25519PublicKey: string;
  ed25519PublicKey: string;
  /** Secret. Only ever stored inside the vault, which is sealed with blobKey. */
  x25519PrivateKey: string;
  /** Secret. Only ever stored inside the vault, which is sealed with blobKey. */
  ed25519PrivateKey: string;
  createdAt: string;
  /** The name the user chose for this server; absent means the default name. */
  displayName?: string;
  /** This habits-server echoed an emoji commitment once: warn if it stops doing so. */
  sasOffered?: boolean;
}

/**
 * A pinned friend (a person who shares habits with this server's identity). The root keys are
 * pinned when the user confirms the friend request after comparing fingerprints; later device
 * lists of that friend are verified against them.
 */
interface FriendEntry {
  /** The friendship id on habits-server. */
  friendId: string;
  serverBaseUrl: string;
  /** Canonical 60-digit fingerprint of the pinned root keys. */
  fingerprint: string;
  x25519PublicKey: string;
  ed25519PublicKey: string;
  addedAt: string;
  label?: string;
  /**
   * `false`: the user put the comparison off. `true` or absent (friends of earlier releases, who
   * were only accepted after comparing the safety number): the user said that it matches.
   */
  verified?: boolean;
  /** The seven emojis of the request, to compare later; absent if only digits were possible. */
  sasIndices?: number[];
}

export interface VaultDocument {
  identities: IdentityEntry[];
  friends: FriendEntry[];
  shares: ShareEntry[];
  /** Emoji verification values per friend code; `issuerNonce` is secret until revealed. */
  verifications: SasIssuerRecord[];
}

export function emptyVault(): VaultDocument {
  return { identities: [], friends: [], shares: [], verifications: [] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIdentityEntry(value: unknown): value is IdentityEntry {
  return (
    isRecord(value) &&
    typeof value['serverBaseUrl'] === 'string' &&
    typeof value['identityId'] === 'string' &&
    typeof value['fingerprint'] === 'string' &&
    typeof value['x25519PublicKey'] === 'string' &&
    typeof value['ed25519PublicKey'] === 'string' &&
    typeof value['x25519PrivateKey'] === 'string' &&
    typeof value['ed25519PrivateKey'] === 'string' &&
    typeof value['createdAt'] === 'string' &&
    (value['displayName'] === undefined || typeof value['displayName'] === 'string') &&
    (value['sasOffered'] === undefined || typeof value['sasOffered'] === 'boolean')
  );
}

function isFriendEntry(value: unknown): value is FriendEntry {
  return (
    isRecord(value) &&
    typeof value['friendId'] === 'string' &&
    typeof value['serverBaseUrl'] === 'string' &&
    typeof value['fingerprint'] === 'string' &&
    typeof value['x25519PublicKey'] === 'string' &&
    typeof value['ed25519PublicKey'] === 'string' &&
    typeof value['addedAt'] === 'string' &&
    (value['label'] === undefined || typeof value['label'] === 'string') &&
    (value['verified'] === undefined || typeof value['verified'] === 'boolean') &&
    (value['sasIndices'] === undefined ||
      (Array.isArray(value['sasIndices']) &&
        value['sasIndices'].every((i) => typeof i === 'number')))
  );
}

function isVerificationRecord(value: unknown): value is SasIssuerRecord {
  if (!isRecord(value)) {
    return false;
  }
  const lock = value['lock'];
  return (
    typeof value['serverBaseUrl'] === 'string' &&
    typeof value['issuerFingerprint'] === 'string' &&
    typeof value['issuerNonce'] === 'string' &&
    typeof value['commitment'] === 'string' &&
    typeof value['code'] === 'string' &&
    typeof value['expiresAt'] === 'string' &&
    (lock === undefined ||
      (isRecord(lock) &&
        typeof lock['requesterFingerprint'] === 'string' &&
        typeof lock['requesterNonce'] === 'string'))
  );
}

/** A v1 share has no `source`; every v1 share came from an invite. */
function migrateV1Share(value: unknown): unknown {
  return isRecord(value) && value['source'] === undefined ? { ...value, source: 'invite' } : value;
}

/**
 * Parses a decrypted vault document, failing closed: anything that is not exactly a known version
 * with exactly the known shape (including unknown top-level keys, which a write would silently
 * drop) returns `undefined`.
 *
 * - `formatVersion` 1: `{ shares }` without a `version` field; read as v2 with empty
 *   identities/friends, shares marked `source: 'invite'`.
 * - `formatVersion` 2: `{ version: 2, identities, friends, shares }`, read with no verifications.
 * - `formatVersion` 3: the same with `verifications`.
 *
 * The version of the ciphertext envelope and of the document must agree.
 */
export function parseVaultDocument(raw: unknown, formatVersion: number): VaultDocument | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  if (formatVersion === 1) {
    const keys = Object.keys(raw);
    const shares = raw['shares'];
    if (keys.length !== 1 || !Array.isArray(shares)) {
      return undefined;
    }
    const migrated: unknown[] = shares.map(migrateV1Share);
    if (!migrated.every(isShareEntry)) {
      return undefined;
    }
    return { ...emptyVault(), shares: migrated };
  }
  if (
    formatVersion !== VAULT_DOCUMENT_VERSION &&
    formatVersion !== VAULT_DOCUMENT_VERSION_VERIFICATIONS
  ) {
    return undefined;
  }
  const withVerifications = formatVersion === VAULT_DOCUMENT_VERSION_VERIFICATIONS;
  const { version, identities, friends, shares } = raw;
  const verifications = withVerifications ? raw['verifications'] : [];
  if (
    version !== formatVersion ||
    Object.keys(raw).length !== (withVerifications ? 5 : 4) ||
    !Array.isArray(identities) ||
    !identities.every(isIdentityEntry) ||
    !Array.isArray(friends) ||
    !friends.every(isFriendEntry) ||
    !Array.isArray(shares) ||
    !shares.every(isShareEntry) ||
    !Array.isArray(verifications) ||
    !verifications.every(isVerificationRecord)
  ) {
    return undefined;
  }
  return { identities, friends, shares, verifications };
}
