import {
  FriendApiError,
  ShareIdentityService,
  type FriendPeerKeys,
  type ShareSyncService,
} from '@improvemess/lib-habits-share';
import { UnsafeShareHostError } from '../security/unsafe-share-host-error.js';
import { DEFAULT_ASSISTANT_NAME, type IdentityService } from '../identity/identity-service.js';
import type { VaultBlob } from '../shares/share-management.js';
import { openVault, VaultLimitError, type VaultLimits } from '../vault/seal.js';
import { updateVault } from '../vault/update-shares.js';
import type { VaultStore } from '../vault/vault-store.js';
import { toQrPath, type QrPath } from './qr.js';

const LINK_VERSION = '1';
const DEFAULT_MAX_FRIENDS = 100;

/** The fingerprint the user compared is not the one of the request (it changed or was mistyped). */
export class FingerprintMismatchError extends Error {
  constructor() {
    super('The fingerprint does not match this friend request. Compare it again.');
    this.name = 'FingerprintMismatchError';
  }
}

/** The request or friend is not (or no longer) known on the habits-server. */
export class FriendNotFoundError extends Error {
  constructor() {
    super('This friend request or friend does not exist (anymore).');
    this.name = 'FriendNotFoundError';
  }
}

/** The friend request is no longer pending (accepted, declined, cancelled or expired). */
export class FriendRequestClosedError extends Error {
  constructor() {
    super('This friend request is no longer pending.');
    this.name = 'FriendRequestClosedError';
  }
}

/** habits-server refused or could not be reached. Carries only the stable error code. */
export class FriendServerError extends Error {
  constructor(public readonly code?: string) {
    super('The habits-server did not accept the request or could not be reached.');
    this.name = 'FriendServerError';
  }
}

/** The friendship exists on habits-server but its keys could not be saved in the vault. */
export class FriendPinFailedError extends Error {
  constructor() {
    super(
      'The friend was accepted but could not be saved here. Remove the friend and ask them to send a new request.',
    );
    this.name = 'FriendPinFailedError';
  }
}

export interface FriendServiceOptions {
  vaultStore: VaultStore;
  syncService: ShareSyncService;
  identities: IdentityService;
  /** Public origin of this server; the friends link points at its `/friend` page. */
  publicBaseUrl: URL;
  identityService?: ShareIdentityService;
  limits?: VaultLimits;
  now?: () => Date;
}

export interface FriendLink {
  /** Form B of the friends link. Contains no secret: server, single-use code, public fingerprint. */
  link: string;
  /** The fingerprint of this server's identity, grouped for display. */
  fingerprint: string;
  expiresAt: string;
  serverBaseUrl: string;
  qr: QrPath;
}

interface PendingFriendRequest {
  serverBaseUrl: string;
  requestId: string;
  displayName: string | undefined;
  /** Recomputed from the requester's keys, grouped for display. Compare it with the app. */
  fingerprint: string;
  expiresAt: string;
}

export interface FriendSummary {
  serverBaseUrl: string;
  friendshipId: string;
  displayName: string | undefined;
  fingerprint: string;
  state: 'active' | 'ended';
  /** Whether the friend's keys are pinned in the vault. */
  pinned: boolean;
}

export interface FriendOverview {
  identities: { serverBaseUrl: string; fingerprint: string; displayName: string }[];
  requests: PendingFriendRequest[];
  friends: FriendSummary[];
  /** Servers that could not be queried (e.g. unreachable), by host. */
  unavailable: string[];
}

const NOT_FOUND = new Set<string>(['friend_request_not_found', 'friendship_not_found']);
const UNREACHABLE = new Set<UnsafeShareHostError['reason']>(['unresolvable', 'timeout']);
const CLOSED = new Set<string>(['friend_request_not_pending', 'friend_request_expired']);

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

function unsafeCause(error: unknown): UnsafeShareHostError | undefined {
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
 * The friends side of this server: issues friends links, lists friend requests (which the user
 * confirms here, after comparing fingerprints in the app) and friendships, and removes friends.
 * Fingerprints are always recomputed from the keys; the server's claims are ignored.
 */
export class FriendService {
  constructor(private readonly options: FriendServiceOptions) {
    this.lib = options.identityService ?? ShareIdentityService.createInstance();
  }

  private readonly lib: ShareIdentityService;

  /** Registers the identity on first use, asks habits-server for a friend code and builds the link and its QR code. */
  public async createLink(
    blob: VaultBlob,
    serverBaseUrl: string,
    displayName?: string,
  ): Promise<FriendLink> {
    const entry = await this.options.identities.ensureIdentity(blob, serverBaseUrl, displayName);
    const { sessionToken } = await this.options.identities.signIn(blob, entry.serverBaseUrl);
    let code;
    try {
      code = await this.options.syncService.createFriendCodeOrFail(
        entry.serverBaseUrl,
        sessionToken,
        // This is the name the app shows for the new friend.
        { displayName: entry.displayName ?? DEFAULT_ASSISTANT_NAME },
      );
    } catch (error) {
      throw this.mapError(error);
    }
    if (code.fingerprint !== entry.fingerprint) {
      // The server claims a different key for this identity: never hand out such a link.
      throw new FriendServerError('fingerprint_mismatch');
    }
    const params = new URLSearchParams({
      s: entry.serverBaseUrl,
      c: code.code,
      fp: entry.fingerprint,
      v: LINK_VERSION,
      // Tells the app that the friend it adds is an MCP server.
      kind: 'mcp',
    });
    const link = `${new URL('/friend', this.options.publicBaseUrl).href}#${params.toString()}`;
    return {
      link,
      fingerprint: this.format(entry.fingerprint),
      expiresAt: code.expiresAt,
      serverBaseUrl: entry.serverBaseUrl,
      qr: toQrPath(link),
    };
  }

  /** Identities, pending incoming requests and friendships of every registered server. One failing server does not fail the rest. */
  public async overview(blob: VaultBlob): Promise<FriendOverview> {
    const identities = await this.options.identities.list(blob);
    const pinned = await this.pinnedIds(blob);
    const result: FriendOverview = {
      identities: identities.map((i) => ({
        serverBaseUrl: i.serverBaseUrl,
        fingerprint: this.format(i.fingerprint),
        displayName: i.displayName ?? DEFAULT_ASSISTANT_NAME,
      })),
      requests: [],
      friends: [],
      unavailable: [],
    };
    for (const { serverBaseUrl } of identities) {
      try {
        const { sessionToken } = await this.options.identities.signIn(blob, serverBaseUrl);
        const [requests, friendships] = await Promise.all([
          this.options.syncService.listFriendRequestsOrFail(
            serverBaseUrl,
            sessionToken,
            'incoming',
          ),
          this.options.syncService.listFriendshipsOrFail(serverBaseUrl, sessionToken),
        ]);
        for (const r of requests) {
          if (r.state === 'pending') {
            result.requests.push({
              serverBaseUrl,
              requestId: r.requestId,
              displayName: r.peer.displayName,
              fingerprint: this.format(this.fingerprintOf(r.peer)),
              expiresAt: r.expiresAt,
            });
          }
        }
        for (const f of friendships) {
          if (f.state === 'active') {
            result.friends.push({
              serverBaseUrl,
              friendshipId: f.friendshipId,
              displayName: f.peer.displayName,
              // The server's claim is shown only as a hint to compare; the pin is the vault's.
              fingerprint: this.format(f.peer.fingerprint),
              state: f.state,
              pinned: pinned.has(`${serverBaseUrl}\n${f.friendshipId}`),
            });
          }
        }
      } catch (error) {
        const unsafe = unsafeCause(error);
        // A server that is gone must not hide the other servers; other refusals are reported.
        if (unsafe !== undefined && !UNREACHABLE.has(unsafe.reason)) {
          throw unsafe;
        }
        result.unavailable.push(hostOf(serverBaseUrl));
      }
    }
    return result;
  }

  /**
   * Confirms a pending request. `fingerprint` is what the user compared; it must equal the one
   * recomputed from the requester's keys right now. Order: check the vault cap, accept on
   * habits-server, then pin the keys in the vault.
   */
  public async accept(
    blob: VaultBlob,
    serverBaseUrl: string,
    requestId: string,
    fingerprint: string,
  ): Promise<FriendSummary> {
    const { sessionToken, entry } = await this.options.identities.signIn(blob, serverBaseUrl);
    const server = entry.serverBaseUrl;
    const request = await this.findPending(server, sessionToken, requestId);
    const typed = this.lib.normalizeFingerprint(fingerprint);
    const actual = this.fingerprintOf(request.peer);
    if (typed === undefined || typed !== actual) {
      throw new FingerprintMismatchError();
    }
    const maxFriends = this.options.limits?.maxFriends ?? DEFAULT_MAX_FRIENDS;
    const current = await this.pinnedIds(blob);
    if (current.size >= maxFriends) {
      throw new VaultLimitError(`At most ${maxFriends} friends are allowed`);
    }
    let accepted;
    try {
      accepted = await this.options.syncService.acceptFriendRequestOrFail(
        server,
        sessionToken,
        requestId,
      );
    } catch (error) {
      throw this.mapError(error);
    }
    const peer = accepted.peer;
    if (this.fingerprintOf(peer) !== actual) {
      // The keys changed between the check and the accept: do not pin, let the user remove the friend.
      throw new FriendPinFailedError();
    }
    try {
      await updateVault(
        this.options.vaultStore,
        blob.blobId,
        blob.blobKey,
        (doc) => ({
          ...doc,
          friends: [
            ...doc.friends.filter(
              (f) => !(f.serverBaseUrl === server && f.friendId === accepted.friendshipId),
            ),
            {
              friendId: accepted.friendshipId,
              serverBaseUrl: server,
              fingerprint: actual,
              x25519PublicKey: peer.x25519PublicKey,
              ed25519PublicKey: peer.ed25519PublicKey,
              addedAt: (this.options.now?.() ?? new Date()).toISOString(),
              ...(peer.displayName === undefined ? {} : { label: peer.displayName }),
            },
          ],
        }),
        this.options.limits,
      );
    } catch {
      throw new FriendPinFailedError();
    }
    return {
      serverBaseUrl: server,
      friendshipId: accepted.friendshipId,
      displayName: peer.displayName,
      fingerprint: this.format(actual),
      state: 'active',
      pinned: true,
    };
  }

  public async decline(blob: VaultBlob, serverBaseUrl: string, requestId: string): Promise<void> {
    const { sessionToken, entry } = await this.options.identities.signIn(blob, serverBaseUrl);
    try {
      await this.options.syncService.declineFriendRequestOrFail(
        entry.serverBaseUrl,
        sessionToken,
        requestId,
      );
    } catch (error) {
      throw this.mapError(error);
    }
  }

  /** Ends the friendship on habits-server (which revokes everything between the two) and drops the pin. */
  public async remove(blob: VaultBlob, serverBaseUrl: string, friendshipId: string): Promise<void> {
    const { sessionToken, entry } = await this.options.identities.signIn(blob, serverBaseUrl);
    const server = entry.serverBaseUrl;
    try {
      await this.options.syncService.removeFriendshipOrFail(server, sessionToken, friendshipId);
    } catch (error) {
      const mapped = this.mapError(error);
      // Already gone on the server: still drop the local pin.
      if (!(mapped instanceof FriendNotFoundError)) {
        throw mapped;
      }
    }
    await updateVault(
      this.options.vaultStore,
      blob.blobId,
      blob.blobKey,
      (doc) => ({
        ...doc,
        friends: doc.friends.filter(
          (f) => !(f.serverBaseUrl === server && f.friendId === friendshipId),
        ),
      }),
      this.options.limits,
    );
  }

  private async findPending(
    server: string,
    sessionToken: string,
    requestId: string,
  ): Promise<{ peer: FriendPeerKeys }> {
    let requests;
    try {
      requests = await this.options.syncService.listFriendRequestsOrFail(
        server,
        sessionToken,
        'incoming',
      );
    } catch (error) {
      throw this.mapError(error);
    }
    const found = requests.find((r) => r.requestId === requestId);
    if (found === undefined) {
      throw new FriendNotFoundError();
    }
    if (found.state !== 'pending') {
      throw new FriendRequestClosedError();
    }
    return found;
  }

  private fingerprintOf(peer: FriendPeerKeys): string {
    return this.lib.computeFingerprintOrFail(peer.x25519PublicKey, peer.ed25519PublicKey);
  }

  private format(fingerprint: string): string {
    return this.lib.formatFingerprint(fingerprint) ?? fingerprint;
  }

  private async pinnedIds(blob: VaultBlob): Promise<Set<string>> {
    const stored = await this.options.vaultStore.get(blob.blobId);
    if (stored === undefined) {
      return new Set();
    }
    const doc = openVault(stored, blob.blobKey, blob.blobId, this.options.limits);
    await this.options.vaultStore.touch(blob.blobId);
    return new Set(doc.friends.map((f) => `${f.serverBaseUrl}\n${f.friendId}`));
  }

  private mapError(error: unknown): Error {
    const unsafe = unsafeCause(error);
    if (unsafe !== undefined) {
      return unsafe;
    }
    if (error instanceof FriendApiError) {
      if (error.code !== undefined && NOT_FOUND.has(error.code)) {
        return new FriendNotFoundError();
      }
      if (error.code !== undefined && CLOSED.has(error.code)) {
        return new FriendRequestClosedError();
      }
      return new FriendServerError(error.code);
    }
    return new FriendServerError();
  }
}
