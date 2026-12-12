import {
  FriendApiError,
  type FriendApiErrorCode,
  ShareIdentityService,
  type ShareIdentity,
  type ShareSyncService,
} from '@improvemess/lib-habits-share';
import { assertSafeShareHost, type SafeShareOptions } from '../security/safe-fetch.js';
import { UnsafeShareHostError } from '../security/unsafe-share-host-error.js';
import type { VaultBlob } from '../shares/share-management.js';
import { openVault, VaultLimitError, type VaultLimits } from '../vault/seal.js';
import { updateVault } from '../vault/update-shares.js';
import type { IdentityEntry } from '../vault/vault-document.js';
import type { VaultStore } from '../vault/vault-store.js';

/**
 * The name friends and sharers see for this server unless the user chose one. Neutral on purpose:
 * any MCP client can use this server.
 */
export const DEFAULT_ASSISTANT_NAME = 'AI assistant';
/** Longest name habits-server accepts in a friend code. */
export const MAX_ASSISTANT_NAME_LENGTH = 40;
/** Sessions last about 15 minutes; renew a bit early. */
const SESSION_SAFETY_MS = 60_000;

/** The server URL is not an http(s) URL without credentials, query or fragment. */
export class InvalidIdentityServerError extends Error {
  constructor() {
    super('The habits-server URL is not valid.');
    this.name = 'InvalidIdentityServerError';
  }
}

export type IdentityRejectionReason =
  'invalid-key' | 'identity-exists' | 'identity-limit' | 'unreachable';

/** habits-server refused to register the identity or could not be reached. Nothing was stored. */
export class IdentityRegistrationError extends Error {
  constructor(public readonly reason: IdentityRejectionReason) {
    super(`The habits-server did not register the identity (${reason}).`);
    this.name = 'IdentityRegistrationError';
  }
}

/** The identity is no longer known to habits-server (expired or removed). Re-register to continue. */
export class IdentityGoneError extends Error {
  constructor() {
    super('This identity is no longer registered on the habits-server. Register it again.');
    this.name = 'IdentityGoneError';
  }
}

/** The identity was registered but could not be saved; it was deregistered again if possible. */
export class IdentityPersistError extends Error {
  constructor() {
    super('The identity could not be saved. Try again.');
    this.name = 'IdentityPersistError';
  }
}

/** No identity is registered on this habits-server for the vault. */
export class NoIdentityError extends Error {
  constructor() {
    super('No identity is registered for this habits-server.');
    this.name = 'NoIdentityError';
  }
}

/** What deregistering one habits-server did. Counts only; no ids, keys or tokens. */
interface DeregistrationServerReport {
  serverHost: string;
  friendshipsRemoved: number;
  friendshipsFailed: number;
  requestsDeclined: number;
  /** Whether habits-server accepted the removal of the device key. */
  identityRemoved: boolean;
}

export interface DeregistrationReport {
  servers: DeregistrationServerReport[];
}

export interface IdentityServiceOptions {
  vaultStore: VaultStore;
  syncService: ShareSyncService;
  identityService?: ShareIdentityService;
  hostOptions?: SafeShareOptions;
  limits?: VaultLimits;
  now?: () => Date;
}

/** An identity of a vault together with a fresh session for habits-server. */
export interface IdentitySessionInfo {
  entry: IdentityEntry;
  identity: ShareIdentity;
  sessionToken: string;
}

/** What the UI may show about an identity. Never contains private keys. */
export interface IdentitySummary {
  serverBaseUrl: string;
  fingerprint: string;
  createdAt: string;
  /** The name the user chose; absent for identities registered before names existed. */
  displayName?: string;
}

const REJECTIONS: Partial<Record<FriendApiErrorCode, IdentityRejectionReason>> = {
  invalid_public_key: 'invalid-key',
  signature_invalid: 'invalid-key',
  identity_exists: 'identity-exists',
  identity_limit_reached: 'identity-limit',
};

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

function findUnsafeHost(error: unknown): UnsafeShareHostError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    if (current instanceof UnsafeShareHostError) {
      return current;
    }
    current = current.cause;
  }
  return undefined;
}

/**
 * Registers and uses this server's device identity on habits-server, one per habits-server and
 * vault. The key pairs are generated with `ShareIdentityService` from the lib and only ever live
 * inside the sealed vault. All requests go through the injected `ShareSyncService` (SSRF-safe
 * fetch). Errors are typed and never carry keys, tokens or signatures.
 */
export class IdentityService {
  constructor(private readonly options: IdentityServiceOptions) {
    this.lib = options.identityService ?? ShareIdentityService.createInstance();
  }

  private readonly sessions = new Map<string, { token: string; expiresAt: number }>();
  private readonly lib: ShareIdentityService;

  /** The identities of the vault (without secrets). */
  public async list(blob: VaultBlob): Promise<IdentitySummary[]> {
    const doc = await this.read(blob);
    return doc.map(({ serverBaseUrl, fingerprint, createdAt, displayName }) => ({
      serverBaseUrl,
      fingerprint,
      createdAt,
      ...(displayName === undefined ? {} : { displayName }),
    }));
  }

  /**
   * Returns the identity for this habits-server, registering one if the vault has none (lazy: call
   * it when the user creates a friends link). Order: SSRF check, generate keys, register, then
   * write the vault; if the write fails, the fresh identity is deregistered again (best effort).
   * A `displayName` is remembered with the identity; without one the stored name stays.
   */
  public async ensureIdentity(
    blob: VaultBlob,
    serverBaseUrl: string,
    displayName?: string,
  ): Promise<IdentityEntry> {
    const server = await this.checkedServer(serverBaseUrl);
    const existing = (await this.read(blob)).find((i) => i.serverBaseUrl === server);
    if (existing === undefined) {
      return this.register(blob, server, false, displayName);
    }
    if (displayName === undefined || displayName === existing.displayName) {
      return existing;
    }
    return this.rename(blob, existing, displayName);
  }

  /**
   * Replaces the identity for this habits-server with a fresh key pair. The old identity is
   * deregistered on a best-effort basis after the new one is stored; its friendships end with it,
   * so friends have to add the new link and share again.
   */
  public async rotateIdentity(blob: VaultBlob, serverBaseUrl: string): Promise<IdentityEntry> {
    const server = await this.checkedServer(serverBaseUrl);
    const existing = (await this.read(blob)).find((i) => i.serverBaseUrl === server);
    return this.register(blob, server, true, existing?.displayName);
  }

  /** Signs in with the stored identity and returns a session token (cached until shortly before it expires). */
  public async signIn(blob: VaultBlob, serverBaseUrl: string): Promise<IdentitySessionInfo> {
    const server = await this.checkedServer(serverBaseUrl);
    const entry = (await this.read(blob)).find((i) => i.serverBaseUrl === server);
    if (entry === undefined) {
      throw new NoIdentityError();
    }
    const identity = this.restore(entry);
    const cacheKey = `${blob.blobId}\n${entry.identityId}`;
    const cached = this.sessions.get(cacheKey);
    const now = (this.options.now?.() ?? new Date()).getTime();
    if (cached !== undefined && cached.expiresAt - SESSION_SAFETY_MS > now) {
      return { entry, identity, sessionToken: cached.token };
    }
    try {
      const session = await this.options.syncService.signInOrFail(
        server,
        entry.identityId,
        identity,
      );
      const expires = Date.parse(session.expiresAt);
      this.sessions.set(cacheKey, {
        token: session.sessionToken,
        expiresAt: Number.isNaN(expires) ? now : expires,
      });
      return { entry, identity, sessionToken: session.sessionToken };
    } catch (error) {
      this.sessions.delete(cacheKey);
      const unsafe = findUnsafeHost(error);
      if (unsafe !== undefined) {
        throw unsafe;
      }
      if (
        error instanceof FriendApiError &&
        (error.code === 'identity_not_found' || error.code === 'identity_expired')
      ) {
        throw new IdentityGoneError();
      }
      throw error;
    }
  }

  /**
   * For data deletion, while the user still holds `blobKey`: per registered habits-server, ends the
   * friendships (which revokes every reader between the two), declines pending incoming requests
   * and removes the device key. Every step is best effort; the report says what failed. Never
   * throws for a failing server, so the caller can still delete the vault. The identities stay in
   * the vault (the caller deletes it).
   */
  public async deregisterAll(blob: VaultBlob): Promise<DeregistrationReport> {
    const entries = await this.read(blob);
    const servers: DeregistrationServerReport[] = [];
    for (const entry of entries) {
      const report: DeregistrationServerReport = {
        serverHost: hostOf(entry.serverBaseUrl),
        friendshipsRemoved: 0,
        friendshipsFailed: 0,
        requestsDeclined: 0,
        identityRemoved: false,
      };
      servers.push(report);
      const sync = this.options.syncService;
      let token: string;
      try {
        token = (await this.signIn(blob, entry.serverBaseUrl)).sessionToken;
      } catch {
        // The identity is gone or the server is unreachable; nothing more can be done from here.
        continue;
      }
      try {
        const friendships = await sync.listFriendshipsOrFail(entry.serverBaseUrl, token);
        for (const f of friendships.filter((x) => x.state === 'active')) {
          try {
            await sync.removeFriendshipOrFail(entry.serverBaseUrl, token, f.friendshipId);
            report.friendshipsRemoved += 1;
          } catch {
            report.friendshipsFailed += 1;
          }
        }
      } catch {
        report.friendshipsFailed += 1;
      }
      try {
        const requests = await sync.listFriendRequestsOrFail(
          entry.serverBaseUrl,
          token,
          'incoming',
        );
        for (const r of requests.filter((x) => x.state === 'pending')) {
          try {
            await sync.declineFriendRequestOrFail(entry.serverBaseUrl, token, r.requestId);
            report.requestsDeclined += 1;
          } catch {
            // best effort: pending requests expire on their own
          }
        }
      } catch {
        // best effort
      }
      try {
        await sync.deleteIdentityOrFail(entry.serverBaseUrl, token, entry.identityId);
        report.identityRemoved = true;
      } catch {
        // reported through identityRemoved
      }
    }
    this.forgetSessions(blob.blobId);
    return { servers };
  }

  /** Forgets cached sessions of a vault (after data deletion or rotation). */
  public forgetSessions(blobId: string): void {
    for (const key of this.sessions.keys()) {
      if (key.startsWith(`${blobId}\n`)) {
        this.sessions.delete(key);
      }
    }
  }

  private async rename(
    blob: VaultBlob,
    entry: IdentityEntry,
    displayName: string,
  ): Promise<IdentityEntry> {
    const renamed = { ...entry, displayName };
    await updateVault(
      this.options.vaultStore,
      blob.blobId,
      blob.blobKey,
      (doc) => ({
        ...doc,
        identities: doc.identities.map((i) => (i.identityId === entry.identityId ? renamed : i)),
      }),
      this.options.limits,
    );
    return renamed;
  }

  private async register(
    blob: VaultBlob,
    server: string,
    replace: boolean,
    displayName: string | undefined,
  ): Promise<IdentityEntry> {
    const generated = this.lib.generateIdentity();
    let registered;
    try {
      const registration = this.lib.signRegistrationOrFail(generated, server);
      registered = await this.options.syncService.registerIdentityOrFail(server, registration, {
        name: displayName ?? DEFAULT_ASSISTANT_NAME,
      });
    } catch (error) {
      throw this.mapRegistrationError(error);
    }
    const entry: IdentityEntry = {
      serverBaseUrl: server,
      identityId: registered.identityId,
      // Recomputed from the keys; the server's claim is ignored.
      fingerprint: this.lib.fingerprintOf(generated),
      x25519PublicKey: generated.x25519.publicKey.toString('base64url'),
      ed25519PublicKey: generated.ed25519.publicKey.toString('base64url'),
      x25519PrivateKey: generated.x25519.privateKey.toString('base64url'),
      ed25519PrivateKey: generated.ed25519.privateKey.toString('base64url'),
      createdAt: (this.options.now?.() ?? new Date()).toISOString(),
      ...(displayName === undefined ? {} : { displayName }),
    };
    let previous: IdentityEntry | undefined;
    try {
      await updateVault(
        this.options.vaultStore,
        blob.blobId,
        blob.blobKey,
        (doc) => {
          previous = doc.identities.find((i) => i.serverBaseUrl === server);
          if (previous !== undefined && !replace) {
            // Registered concurrently by another request: keep that one.
            return doc;
          }
          return {
            ...doc,
            identities: [...doc.identities.filter((i) => i.serverBaseUrl !== server), entry],
          };
        },
        this.options.limits,
      );
    } catch (error) {
      await this.deregister(server, entry, generated);
      if (error instanceof VaultLimitError) {
        throw error;
      }
      throw new IdentityPersistError();
    }
    this.forgetSessions(blob.blobId);
    if (previous !== undefined && !replace) {
      // We lost a race: our freshly registered identity is not needed.
      await this.deregister(server, entry, generated);
      return previous;
    }
    if (previous !== undefined) {
      await this.deregisterStored(server, previous);
    }
    return entry;
  }

  private mapRegistrationError(error: unknown): Error {
    const unsafe = findUnsafeHost(error);
    if (unsafe !== undefined) {
      return unsafe;
    }
    if (error instanceof FriendApiError && error.code !== undefined) {
      const reason = REJECTIONS[error.code];
      if (reason !== undefined) {
        return new IdentityRegistrationError(reason);
      }
    }
    return new IdentityRegistrationError('unreachable');
  }

  private async deregister(
    server: string,
    entry: IdentityEntry,
    identity: ShareIdentity,
  ): Promise<void> {
    try {
      const session = await this.options.syncService.signInOrFail(
        server,
        entry.identityId,
        identity,
      );
      await this.options.syncService.deleteIdentityOrFail(
        server,
        session.sessionToken,
        entry.identityId,
      );
    } catch {
      // Best effort: habits-server expires unused identities on its own.
    }
  }

  private async deregisterStored(server: string, entry: IdentityEntry): Promise<void> {
    try {
      await this.deregister(server, entry, this.restore(entry));
    } catch {
      // Best effort, see above.
    }
  }

  private restore(entry: IdentityEntry): ShareIdentity {
    return this.lib.restoreIdentityOrFail(entry.x25519PrivateKey, entry.ed25519PrivateKey);
  }

  private async checkedServer(serverBaseUrl: string): Promise<string> {
    const normalized = this.lib.normalizeServerBaseUrl(serverBaseUrl);
    if (normalized === undefined) {
      throw new InvalidIdentityServerError();
    }
    await assertSafeShareHost(normalized, this.options.hostOptions);
    return normalized;
  }

  private async read(blob: VaultBlob): Promise<IdentityEntry[]> {
    const stored = await this.options.vaultStore.get(blob.blobId);
    if (stored === undefined) {
      return [];
    }
    const doc = openVault(stored, blob.blobKey, blob.blobId, this.options.limits);
    await this.options.vaultStore.touch(blob.blobId);
    return doc.identities;
  }
}
