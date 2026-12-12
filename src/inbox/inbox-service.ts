import {
  FriendGrantService,
  GrantRedeemError,
  GrantSenderUnverifiedError,
  ShareIdentityService,
  type InboxItem,
  type ShareSyncService,
} from '@improvemess/lib-habits-share';
import { DEFAULT_ASSISTANT_NAME, type IdentityService } from '../identity/identity-service.js';
import type { VaultBlob } from '../shares/share-management.js';
import { DEFAULT_MAX_SHARES, openVault, sealShares, type VaultLimits } from '../vault/seal.js';
import type { ShareEntry } from '../vault/share-entry.js';
import { updateShares } from '../vault/update-shares.js';
import type { IdentityEntry, VaultDocument } from '../vault/vault-document.js';
import type { VaultStore } from '../vault/vault-store.js';

const DEFAULT_THROTTLE_MS = 60_000;
/** Most grants handled per identity and run; the rest waits for the next run. */
const MAX_ITEMS_PER_IDENTITY = 50;
const PERSIST_ATTEMPTS = 3;

export type InboxProblemReason =
  | 'server-unavailable'
  | 'unknown-friend'
  | 'unverified'
  | 'invalid-grant'
  | 'older-grant'
  | 'limit'
  | 'already-redeemed'
  | 'expired'
  | 'friendship-ended'
  | 'share-ended'
  | 'key-rotated'
  | 'redeem-failed'
  | 'save-failed';

export interface InboxAdded {
  shareId: string;
  label?: string;
  /** Host (and port) of the habits-server of the share. Never a key or token. */
  serverHost: string;
  outcome: 'added' | 'updated';
  /** The friend's name, if the friend has one. */
  friend?: string;
}

interface InboxProblem {
  serverHost: string;
  reason: InboxProblemReason;
  count: number;
  /** The friend's name, if the problem is about one friend who has a name. */
  friend?: string;
}

/** What one run did. Contains no keys, tokens, grant ids or share ids of skipped grants. */
export interface InboxReport {
  added: InboxAdded[];
  problems: InboxProblem[];
}

export interface InboxServiceOptions {
  vaultStore: VaultStore;
  syncService: ShareSyncService;
  identities: IdentityService;
  limits?: VaultLimits;
  /** Minimum time between two runs for the same vault. Defaults to one minute. */
  throttleMs?: number;
  grantService?: FriendGrantService;
  identityService?: ShareIdentityService;
  now?: () => Date;
}

const EMPTY: InboxReport = { added: [], problems: [] };

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/** Reasons a failed redeem maps to; everything else is `redeem-failed`. */
function redeemReason(error: unknown): InboxProblemReason {
  if (error instanceof GrantRedeemError) {
    switch (error.reason) {
      case 'already-redeemed':
      case 'expired':
      case 'key-rotated':
      case 'share-ended':
        return error.reason;
      case 'friendship-ended':
        return 'friendship-ended';
      case 'unknown':
        return 'redeem-failed';
    }
  }
  return 'redeem-failed';
}

/**
 * Applies the grants waiting for this server's identities. It can only run while a request carries
 * the user's `blobKey`, so it is called at the start of a tool call, at most once per throttle
 * interval and vault, and never more than once at a time per vault (concurrent callers wait for the
 * running one and get an empty report). One broken grant or unreachable server never fails the rest.
 *
 * Per grant, in this order (spec section 6.2): the friend must be pinned in the vault, the sender
 * device must verify against the pinned root, the grant must open (sender signature first), the
 * caps must allow it, only then it is redeemed and the share written to the vault. Nothing is
 * redeemed that cannot be saved; if the write fails after the redeem, that is reported.
 */
export class InboxService {
  constructor(private readonly options: InboxServiceOptions) {
    this.grants = options.grantService ?? FriendGrantService.createInstance();
    this.lib = options.identityService ?? ShareIdentityService.createInstance();
  }

  private readonly grants: FriendGrantService;
  private readonly lib: ShareIdentityService;
  private readonly lastRun = new Map<string, number>();
  private readonly running = new Map<string, Promise<InboxReport>>();

  public async process(blob: VaultBlob): Promise<InboxReport> {
    const active = this.running.get(blob.blobId);
    if (active !== undefined) {
      await active.catch(() => undefined);
      return EMPTY;
    }
    const nowMs = (this.options.now?.() ?? new Date()).getTime();
    const last = this.lastRun.get(blob.blobId);
    if (last !== undefined && nowMs - last < (this.options.throttleMs ?? DEFAULT_THROTTLE_MS)) {
      return EMPTY;
    }
    this.lastRun.set(blob.blobId, nowMs);
    const run = this.run(blob);
    this.running.set(blob.blobId, run);
    try {
      return await run;
    } finally {
      this.running.delete(blob.blobId);
    }
  }

  private async run(blob: VaultBlob): Promise<InboxReport> {
    const doc = await this.readVault(blob);
    if (doc === undefined || doc.identities.length === 0) {
      return EMPTY;
    }
    const report: InboxReport = { added: [], problems: [] };
    for (const identity of doc.identities) {
      try {
        await this.processIdentity(blob, identity, report);
      } catch {
        this.problem(report, identity.serverBaseUrl, 'server-unavailable');
      }
    }
    return report;
  }

  private async processIdentity(
    blob: VaultBlob,
    identity: IdentityEntry,
    report: InboxReport,
  ): Promise<void> {
    const server = identity.serverBaseUrl;
    const session = await this.options.identities.signIn(blob, server);
    const items = (
      await this.options.syncService.listInboxOrFail(server, session.sessionToken)
    ).slice(0, MAX_ITEMS_PER_IDENTITY);
    const verifiedSenders = new Map<string, Map<string, { x: string; ed: string }>>();
    for (const item of items) {
      // Reread each time: earlier items of this run (and other requests) may have changed the vault.
      const doc = await this.readVault(blob);
      if (doc === undefined) {
        return;
      }
      try {
        await this.processItem(blob, doc, identity, session, item, verifiedSenders, report);
      } catch {
        this.problem(report, server, 'redeem-failed');
      }
    }
  }

  private async processItem(
    blob: VaultBlob,
    doc: VaultDocument,
    identity: IdentityEntry,
    session: {
      sessionToken: string;
      identity: ReturnType<ShareIdentityService['generateIdentity']>;
    },
    item: InboxItem,
    verifiedSenders: Map<string, Map<string, { x: string; ed: string }>>,
    report: InboxReport,
  ): Promise<void> {
    const server = identity.serverBaseUrl;
    const friend = doc.friends.find(
      (f) => f.serverBaseUrl === server && f.friendId === item.friendshipId,
    );
    if (friend === undefined) {
      this.problem(report, server, 'unknown-friend');
      return;
    }
    const name = friend.label?.trim() === '' ? undefined : friend.label?.trim();
    const skip = (reason: InboxProblemReason): void => this.problem(report, server, reason, name);
    let senders = verifiedSenders.get(item.friendshipId);
    if (senders === undefined) {
      senders = new Map();
      try {
        const friendship = await this.options.syncService.getFriendshipOrFail(
          server,
          session.sessionToken,
          item.friendshipId,
        );
        const verified = this.lib.verifyPeerDevices(
          server,
          { x25519PublicKey: friend.x25519PublicKey, ed25519PublicKey: friend.ed25519PublicKey },
          friendship.peer.devices,
        );
        for (const device of verified) {
          if (device.state === 'active') {
            senders.set(device.identityId, {
              x: device.x25519PublicKey,
              ed: device.ed25519PublicKey,
            });
          }
        }
      } catch {
        skip('unverified');
        return;
      }
      verifiedSenders.set(item.friendshipId, senders);
    }
    const sender = senders.get(item.senderIdentityId);
    if (sender === undefined) {
      skip('unverified');
      return;
    }

    const existing = doc.shares.find((s) => s.shareId === item.shareId);
    if (existing?.revision !== undefined && existing.revision > item.keyRevision) {
      skip('older-grant');
      return;
    }
    const maxShares = this.options.limits?.maxShares ?? DEFAULT_MAX_SHARES;
    if (existing === undefined && doc.shares.length >= maxShares) {
      skip('limit');
      return;
    }

    let shareKey: Buffer;
    try {
      shareKey = this.grants.openGrantOrFail({
        item,
        serverBaseUrl: server,
        sender: { x25519PublicKey: sender.x, ed25519PublicKey: sender.ed },
        recipient: session.identity,
      });
    } catch (error) {
      skip(error instanceof GrantSenderUnverifiedError ? 'unverified' : 'invalid-grant');
      return;
    }

    const key = shareKey.toString('base64url');
    // Redeeming is irreversible: make sure a generously sized entry still fits first.
    try {
      sealShares(
        [
          ...doc.shares.filter((s) => s.shareId !== item.shareId),
          this.entry(item, server, 'x'.repeat(512), key, undefined, 'x'.repeat(64)),
        ],
        blob.blobKey,
        blob.blobId,
        this.options.limits,
      );
    } catch {
      skip('limit');
      return;
    }

    let redeemed;
    try {
      redeemed = await this.options.syncService.redeemGrantOrFail(
        server,
        session.sessionToken,
        item.grantId,
        // The name the sharer sees in the list of readers.
        identity.displayName ?? DEFAULT_ASSISTANT_NAME,
      );
    } catch (error) {
      skip(redeemReason(error));
      return;
    }

    const added = await this.persist(
      blob,
      this.entry(item, server, redeemed.readerToken, key, existing?.label, redeemed.shareId),
      redeemed.keyRevision,
    );
    if (added === undefined) {
      skip('save-failed');
      return;
    }
    report.added.push(name === undefined ? added : { ...added, friend: name });
  }

  private entry(
    item: InboxItem,
    server: string,
    readerToken: string,
    key: string,
    label: string | undefined,
    shareId: string,
  ): ShareEntry {
    return {
      shareId,
      serverBaseUrl: server,
      readerToken,
      key,
      addedAt: (this.options.now?.() ?? new Date()).toISOString(),
      source: 'grant',
      friendId: item.friendshipId,
      revision: item.keyRevision,
      ...(label === undefined ? {} : { label }),
    };
  }

  private async persist(
    blob: VaultBlob,
    entry: ShareEntry,
    keyRevision: number,
  ): Promise<InboxAdded | undefined> {
    const maxShares = this.options.limits?.maxShares ?? DEFAULT_MAX_SHARES;
    let outcome: 'added' | 'updated' = 'added';
    let stored: ShareEntry = entry;
    const next = { ...entry, revision: keyRevision };
    for (let attempt = 1; attempt <= PERSIST_ATTEMPTS; attempt++) {
      try {
        await updateShares(
          this.options.vaultStore,
          blob.blobId,
          blob.blobKey,
          (shares) => {
            const existing = shares.find((s) => s.shareId === next.shareId);
            if (existing === undefined) {
              if (shares.length >= maxShares) {
                throw new Error('limit');
              }
              outcome = 'added';
              stored = next;
              return [...shares, next];
            }
            // A newer or equal key revision replaces key, token and revision; the label stays.
            outcome = 'updated';
            stored = {
              ...next,
              ...(existing.label === undefined ? {} : { label: existing.label }),
            };
            return shares.map((s) => (s === existing ? stored : s));
          },
          this.options.limits,
        );
        return {
          shareId: stored.shareId,
          ...(stored.label === undefined ? {} : { label: stored.label }),
          serverHost: hostOf(stored.serverBaseUrl),
          outcome,
        };
      } catch {
        // retry: the redeem cannot be repeated, so the write gets a few more chances
      }
    }
    return undefined;
  }

  private problem(
    report: InboxReport,
    server: string,
    reason: InboxProblemReason,
    friend?: string,
  ): void {
    const serverHost = hostOf(server);
    const existing = report.problems.find(
      (p) => p.serverHost === serverHost && p.reason === reason && p.friend === friend,
    );
    if (existing === undefined) {
      report.problems.push({
        serverHost,
        reason,
        count: 1,
        ...(friend === undefined ? {} : { friend }),
      });
    } else {
      existing.count += 1;
    }
  }

  private async readVault(blob: VaultBlob): Promise<VaultDocument | undefined> {
    const stored = await this.options.vaultStore.get(blob.blobId);
    if (stored === undefined) {
      return undefined;
    }
    // No touch: the tool that called us reads the vault (and touches it) itself.
    return openVault(stored, blob.blobKey, blob.blobId, this.options.limits);
  }
}
