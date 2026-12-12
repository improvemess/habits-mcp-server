import {
  EmojiVerificationService,
  FriendApiError,
  SasError,
  ShareIdentityService,
  type FriendPeerKeys,
  type FriendRequest,
  type SasIssuerOutcome,
  type ShareSyncService,
} from '@improvemess/lib-habits-share';
import { UnsafeShareHostError } from '../security/unsafe-share-host-error.js';
import { DEFAULT_ASSISTANT_NAME, type IdentityService } from '../identity/identity-service.js';
import type { VaultBlob } from '../shares/share-management.js';
import { openVault, VaultLimitError, type VaultLimits } from '../vault/seal.js';
import { updateVault } from '../vault/update-shares.js';
import type { VaultDocument } from '../vault/vault-document.js';
import type { VaultStore } from '../vault/vault-store.js';
import { toQrPath, type QrPath } from './qr.js';
import { VerificationStore } from './verification-store.js';

const LINK_VERSION = '1';
const DEFAULT_MAX_FRIENDS = 100;

/** What the user compared is not what belongs to the request (it changed or was mistyped). */
export class FingerprintMismatchError extends Error {
  constructor() {
    super('This does not match the friend request any more. Compare it again.');
    this.name = 'FingerprintMismatchError';
  }
}

/** A security rule of the emoji verification failed: the request must not be accepted. */
export class VerificationRefusedError extends Error {
  constructor() {
    super('This friend request failed a security check. Do not accept it.');
    this.name = 'VerificationRefusedError';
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
  /** This server offered the emoji check before and did not now: only digits can be compared. */
  emojiCheckLost?: true;
}

/** One emoji with its names, in the order to show them. */
type Emoji = ReturnType<EmojiVerificationService['emojisFromIndicesOrFail']>['emojis'][number];

/** What the user can compare for a request or a friend. */
export type Verification =
  | { status: 'emojis'; indices: number[]; emojis: Emoji[] }
  /** Only the safety number; `not-offered` means the other side did not take part. */
  | { status: 'digits'; reason?: 'not-offered' }
  /** A security rule failed: warn, and do not offer to accept. */
  | { status: 'refused' }
  /** The emojis could not be prepared now (server or storage): try again, do not accept yet. */
  | { status: 'unavailable' };

interface PendingFriendRequest {
  serverBaseUrl: string;
  requestId: string;
  displayName: string | undefined;
  /** Recomputed from the requester's keys, grouped for display. Compare it with the app. */
  fingerprint: string;
  expiresAt: string;
  verification: Verification;
}

export interface FriendSummary {
  serverBaseUrl: string;
  friendshipId: string;
  displayName: string | undefined;
  fingerprint: string;
  state: 'active' | 'ended';
  /** Whether the friend's keys are pinned in the vault. */
  pinned: boolean;
  /** Whether the user said that emojis or safety number match. */
  checked: boolean;
  /** What can still be compared; only for a pinned friend who is not checked. */
  verification?: Verification;
}

/** The user's "they match" (or "later") for a pending request. */
export interface AcceptAnswer {
  /** The safety number that was on screen. */
  fingerprint: string;
  /** The indices of the emojis that were on screen; absent if only digits were shown. */
  emojis?: number[] | undefined;
  /** Accept now, compare later: the friend stays unchecked. */
  later?: boolean | undefined;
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

function sameIndices(a: readonly number[] | undefined, b: readonly number[] | undefined): boolean {
  return a?.join() === b?.join();
}

/**
 * The friends side of this server: issues friends links, lists friend requests (which the user
 * confirms here, after comparing emojis with the app) and friendships, and removes friends.
 * Fingerprints are always recomputed from the keys; the server's claims are ignored. This server is
 * always the issuer of the emoji verification (habits-server docs/link-less-sharing.md, 3.8).
 */
export class FriendService {
  constructor(private readonly options: FriendServiceOptions) {
    this.lib = options.identityService ?? ShareIdentityService.createInstance();
    this.verifications = new VerificationStore(
      options.vaultStore,
      options.limits,
      options.now ?? ((): Date => new Date()),
    );
  }

  private readonly lib: ShareIdentityService;
  private readonly emojis = EmojiVerificationService.createInstance();
  private readonly verifications: VerificationStore;

  /** Registers the identity on first use, asks habits-server for a friend code and builds the link and its QR code. */
  public async createLink(
    blob: VaultBlob,
    serverBaseUrl: string,
    displayName?: string,
  ): Promise<FriendLink> {
    const entry = await this.options.identities.ensureIdentity(blob, serverBaseUrl, displayName);
    const { sessionToken } = await this.options.identities.signIn(blob, entry.serverBaseUrl);
    let created;
    try {
      created = await this.options.syncService.createVerifiableFriendCodeOrFail(
        entry.serverBaseUrl,
        sessionToken,
        {
          // This is the name the app shows for the new friend.
          displayName: entry.displayName ?? DEFAULT_ASSISTANT_NAME,
          issuerFingerprint: entry.fingerprint,
        },
      );
    } catch (error) {
      throw this.mapError(error);
    }
    const { friendCode: code, sas } = created;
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
    if (sas !== undefined) {
      // Stored before the link is shown: without it the reveal would be impossible.
      await this.verifications.add(blob, sas);
      params.set('sas', '1');
    }
    const link = `${new URL('/friend', this.options.publicBaseUrl).href}#${params.toString()}`;
    return {
      link,
      fingerprint: this.format(entry.fingerprint),
      expiresAt: code.expiresAt,
      serverBaseUrl: entry.serverBaseUrl,
      qr: toQrPath(link),
      ...(sas === undefined && entry.sasOffered === true ? { emojiCheckLost: true as const } : {}),
    };
  }

  /**
   * Identities, pending incoming requests and friendships of every registered server. One failing
   * server does not fail the rest. Reveals this side's emoji value for every pending request (and
   * again for accepted ones that are not checked yet), so that the emojis can be compared.
   */
  public async overview(blob: VaultBlob): Promise<FriendOverview> {
    await this.verifications.drop(blob);
    const identities = await this.options.identities.list(blob);
    const pins = await this.pins(blob);
    const ownFingerprints = identities.map((i) => i.fingerprint);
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
        const unchecked = new Set(
          [...pins.values()]
            .filter((p) => p.serverBaseUrl === serverBaseUrl && p.verified === false)
            .map((p) => p.fingerprint),
        );
        // Fingerprints of accepted requests whose security check failed afterwards.
        const refused = new Set<string>();
        for (const r of requests) {
          const actual = this.fingerprintOf(r.peer);
          if (r.state !== 'pending' && !(r.state === 'accepted' && unchecked.has(actual))) {
            continue;
          }
          const verification = await this.verificationOf(
            blob,
            serverBaseUrl,
            sessionToken,
            r,
            ownFingerprints,
          );
          if (r.state === 'pending') {
            result.requests.push({
              serverBaseUrl,
              requestId: r.requestId,
              displayName: r.peer.displayName,
              fingerprint: this.format(actual),
              expiresAt: r.expiresAt,
              verification,
            });
          } else if (verification.status === 'refused') {
            refused.add(actual);
          }
        }
        for (const f of friendships) {
          if (f.state === 'active') {
            const pin = pins.get(`${serverBaseUrl}\n${f.friendshipId}`);
            const checked = pin !== undefined && pin.verified !== false;
            result.friends.push({
              serverBaseUrl,
              friendshipId: f.friendshipId,
              displayName: f.peer.displayName,
              // What is compared is the pin; the server's claim only stands in without one.
              fingerprint: this.format(pin?.fingerprint ?? f.peer.fingerprint),
              state: f.state,
              pinned: pin !== undefined,
              checked,
              ...(pin === undefined || checked
                ? {}
                : {
                    verification: refused.has(pin.fingerprint)
                      ? { status: 'refused' as const }
                      : this.pinnedVerification(pin.sasIndices),
                  }),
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
   * Accepts a pending request. `fingerprint` and `emojis` are what the user saw; they must equal
   * what belongs to the request right now. Order: check the vault cap, accept on habits-server,
   * check that the keys are still the compared ones, then pin them in the vault.
   */
  public async accept(
    blob: VaultBlob,
    serverBaseUrl: string,
    requestId: string,
    answer: AcceptAnswer,
  ): Promise<FriendSummary> {
    const { sessionToken, entry } = await this.options.identities.signIn(blob, serverBaseUrl);
    const server = entry.serverBaseUrl;
    const request = await this.findPending(server, sessionToken, requestId);
    const typed = this.lib.normalizeFingerprint(answer.fingerprint);
    if (typed === undefined || typed !== this.fingerprintOf(request.peer)) {
      throw new FingerprintMismatchError();
    }
    const maxFriends = this.options.limits?.maxFriends ?? DEFAULT_MAX_FRIENDS;
    const current = await this.pins(blob);
    if (current.size >= maxFriends) {
      throw new VaultLimitError(`At most ${maxFriends} friends are allowed`);
    }
    const own = (await this.options.identities.list(blob)).map((i) => i.fingerprint);
    let outcome: SasIssuerOutcome;
    try {
      outcome = await this.reveal(blob, server, sessionToken, request, own);
    } catch (error) {
      throw error instanceof SasError ? new VerificationRefusedError() : this.mapError(error);
    }
    const indices = outcome.status === 'emojis' ? outcome.indices : undefined;
    const later = answer.later === true;
    if (
      outcome.requesterFingerprint !== typed ||
      (!later && !sameIndices(answer.emojis, indices))
    ) {
      throw new FingerprintMismatchError();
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
    if (this.fingerprintOf(peer) !== outcome.requesterFingerprint) {
      // The keys changed between the check and the accept: do not pin, let the user remove the friend.
      throw new FriendPinFailedError();
    }
    try {
      await this.updateFriends(blob, (friends) => [
        ...friends.filter(
          (f) => !(f.serverBaseUrl === server && f.friendId === accepted.friendshipId),
        ),
        {
          friendId: accepted.friendshipId,
          serverBaseUrl: server,
          fingerprint: typed,
          x25519PublicKey: peer.x25519PublicKey,
          ed25519PublicKey: peer.ed25519PublicKey,
          addedAt: (this.options.now?.() ?? new Date()).toISOString(),
          ...(peer.displayName === undefined ? {} : { label: peer.displayName }),
          verified: !later,
          ...(indices === undefined ? {} : { sasIndices: indices }),
        },
      ]);
    } catch {
      throw new FriendPinFailedError();
    }
    return {
      serverBaseUrl: server,
      friendshipId: accepted.friendshipId,
      displayName: peer.displayName,
      fingerprint: this.format(typed),
      state: 'active',
      pinned: true,
      checked: !later,
    };
  }

  /** The later comparison of a friend accepted with "later": `seen` is what was on screen. */
  public async verify(
    blob: VaultBlob,
    serverBaseUrl: string,
    friendshipId: string,
    seen: Pick<AcceptAnswer, 'fingerprint' | 'emojis'>,
  ): Promise<void> {
    const typed = this.lib.normalizeFingerprint(seen.fingerprint);
    await this.updateFriends(blob, (friends) => {
      const pin = friends.find(
        (f) => f.serverBaseUrl === serverBaseUrl && f.friendId === friendshipId,
      );
      if (pin === undefined) {
        throw new FriendNotFoundError();
      }
      if (typed !== pin.fingerprint || !sameIndices(seen.emojis, pin.sasIndices)) {
        throw new FingerprintMismatchError();
      }
      return friends.map((f) => (f === pin ? { ...pin, verified: true } : f));
    });
  }

  /** Declines a request and forgets its emoji value. */
  public async decline(blob: VaultBlob, serverBaseUrl: string, requestId: string): Promise<void> {
    const { sessionToken, entry } = await this.options.identities.signIn(blob, serverBaseUrl);
    const server = entry.serverBaseUrl;
    let request: FriendRequest | undefined;
    try {
      request = await this.findPending(server, sessionToken, requestId);
    } catch {
      // Declining is still tried: it says itself what is wrong.
    }
    try {
      await this.options.syncService.declineFriendRequestOrFail(server, sessionToken, requestId);
    } catch (error) {
      throw this.mapError(error);
    }
    const commitment = request?.sas?.commitment;
    if (commitment !== undefined) {
      try {
        await this.verifications.drop(blob, (r) => r.commitment === commitment);
      } catch {
        // The record expires on its own; the request is declined either way.
      }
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
    const pin = (await this.pins(blob)).get(`${server}\n${friendshipId}`);
    await this.updateFriends(blob, (friends) =>
      friends.filter((f) => !(f.serverBaseUrl === server && f.friendId === friendshipId)),
    );
    await this.verifications.drop(
      blob,
      (r) => r.serverBaseUrl === server && r.lock?.requesterFingerprint === pin?.fingerprint,
    );
  }

  private reveal(
    blob: VaultBlob,
    server: string,
    sessionToken: string,
    request: FriendRequest,
    ownFingerprints: string[],
  ): Promise<SasIssuerOutcome> {
    return this.options.syncService.revealFriendRequestOrFail(server, sessionToken, request, {
      ownFingerprints,
      lockStore: this.verifications.lockStore(blob),
    });
  }

  private async verificationOf(
    blob: VaultBlob,
    server: string,
    sessionToken: string,
    request: FriendRequest,
    ownFingerprints: string[],
  ): Promise<Verification> {
    try {
      const outcome = await this.reveal(blob, server, sessionToken, request, ownFingerprints);
      return outcome.status === 'emojis'
        ? { status: 'emojis', indices: outcome.indices, emojis: outcome.emojis }
        : { status: 'digits', reason: 'not-offered' };
    } catch (error) {
      return { status: error instanceof SasError ? 'refused' : 'unavailable' };
    }
  }

  private pinnedVerification(indices: number[] | undefined): Verification {
    const result = indices === undefined ? undefined : this.emojis.emojisFromIndices(indices);
    return result === undefined ? { status: 'digits' } : { status: 'emojis', ...result };
  }

  private async updateFriends(
    blob: VaultBlob,
    mutate: (friends: VaultDocument['friends']) => VaultDocument['friends'],
  ): Promise<void> {
    await updateVault(
      this.options.vaultStore,
      blob.blobId,
      blob.blobKey,
      (doc) => ({ ...doc, friends: mutate(doc.friends) }),
      this.options.limits,
    );
  }

  private async findPending(
    server: string,
    sessionToken: string,
    requestId: string,
  ): Promise<FriendRequest> {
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

  /** The pinned friends by server and friendship id. */
  private async pins(blob: VaultBlob): Promise<Map<string, VaultDocument['friends'][number]>> {
    const stored = await this.options.vaultStore.get(blob.blobId);
    if (stored === undefined) {
      return new Map();
    }
    const doc = openVault(stored, blob.blobKey, blob.blobId, this.options.limits);
    await this.options.vaultStore.touch(blob.blobId);
    return new Map(doc.friends.map((f) => [`${f.serverBaseUrl}\n${f.friendId}`, f]));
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
