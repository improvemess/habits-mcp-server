import {
  InvalidInviteUrlError,
  InviteRedeemError,
  parseInviteUrl,
  type ShareSyncService,
} from '@improvemess/lib-habits-share';
import type { DeregistrationReport } from '../identity/identity-service.js';
import { assertSafeShareHost, type SafeShareOptions } from '../security/safe-fetch.js';
import { UnsafeShareHostError } from '../security/unsafe-share-host-error.js';
import { AddShareRateLimiter } from './add-share-rate-limit.js';
import { DEFAULT_MAX_SHARES, openShares, sealShares, type VaultLimits } from '../vault/seal.js';
import type { ShareEntry } from '../vault/share-entry.js';
import { updateShares } from '../vault/update-shares.js';
import type { VaultStore } from '../vault/vault-store.js';

export interface VaultBlob {
  blobId: string;
  blobKey: Uint8Array;
}

/** A share as shown to the user. Deliberately without key and reader token. */
export interface ShareSummary {
  shareId: string;
  label?: string;
  /** Host (and port) of the habits-server the share lives on. */
  serverHost: string;
  addedAt: string;
}

/** Whether redeeming an invite created a new entry or refreshed the existing one for that share. */
export type AddShareOutcome = 'added' | 'updated';

export interface AddShareResult {
  share: ShareSummary;
  outcome: AddShareOutcome;
}

/** The invite link is malformed, unknown to its server or its share has ended. */
export class InvalidInviteError extends Error {
  constructor(public readonly reason: string) {
    super(`The invite link is not valid (${reason}).`);
    this.name = 'InvalidInviteError';
  }
}

/** The invite was already redeemed. The sharer must create a new one. */
export class InviteConsumedError extends Error {
  constructor() {
    super('This invite link has already been used. Ask the sharer for a new one.');
    this.name = 'InviteConsumedError';
  }
}

/** The invite expired. The sharer must create a new one. */
export class InviteExpiredError extends Error {
  constructor() {
    super('This invite link has expired. Ask the sharer for a new one.');
    this.name = 'InviteExpiredError';
  }
}

/** The list is full. */
export class ShareLimitError extends Error {
  constructor(public readonly maxShares: number) {
    super(`At most ${maxShares} shares are allowed. Remove one first.`);
    this.name = 'ShareLimitError';
  }
}

/** The habits-server could not be reached or answered unexpectedly. The invite was not consumed. */
export class ShareServerError extends Error {
  constructor() {
    super('The habits-server of this share could not be reached or refused the invite.');
    this.name = 'ShareServerError';
  }
}

/** The invite was redeemed but saving failed, so it is consumed and the share was NOT added. */
export class PersistFailedAfterRedeemError extends Error {
  constructor() {
    super(
      'The invite was redeemed but the share could not be saved, so the invite link is now used up. ' +
        'Ask the sharer to create a new invite and try again.',
    );
    this.name = 'PersistFailedAfterRedeemError';
  }
}

/** No share matches the given id or label. */
export class UnknownShareError extends Error {
  constructor() {
    super('No share with this id or label.');
    this.name = 'UnknownShareError';
  }
}

/** The label matches several shares; use the share id. */
export class AmbiguousShareError extends Error {
  constructor() {
    super('Several shares have this label. Use the share id instead.');
    this.name = 'AmbiguousShareError';
  }
}

export interface ShareManagementOptions {
  vaultStore: VaultStore;
  syncService: ShareSyncService;
  /** SSRF guard options for the invite host check (allow-list, test resolver, ...). */
  hostOptions?: SafeShareOptions;
  limits?: VaultLimits;
  /** Per-vault limit on `add_share` attempts. Defaults to 10 per hour. */
  addShareLimiter?: AddShareRateLimiter;
  /**
   * Runs before the vault is deleted, while the caller still holds `blobKey`: deregisters the
   * identities and friendships on habits-server. Must not throw; its report is returned.
   */
  beforeDelete?: (blob: VaultBlob) => Promise<DeregistrationReport>;
  now?: () => Date;
}

const PERSIST_ATTEMPTS = 3;

function summarize(entry: ShareEntry): ShareSummary {
  let serverHost = '';
  try {
    serverHost = new URL(entry.serverBaseUrl).host;
  } catch {
    // keep empty: the entry is still listed and removable
  }
  return {
    shareId: entry.shareId,
    ...(entry.label === undefined ? {} : { label: entry.label }),
    serverHost,
    addedAt: entry.addedAt,
  };
}

function hasUnsafeHostCause(error: unknown): UnsafeShareHostError | undefined {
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
 * Transport-independent management of a user's shares (MCP tools, web page). Errors are typed and
 * their messages never contain invite URLs, keys or tokens.
 */
export class ShareManagementService {
  constructor(private readonly options: ShareManagementOptions) {
    this.addShareLimiter = options.addShareLimiter ?? new AddShareRateLimiter();
  }

  private readonly addShareLimiter: AddShareRateLimiter;

  /**
   * Order matters because redeeming is irreversible: parse, rate limit, SSRF check, open the blob and check
   * the cap, then redeem, then write. Throws AddShareRateLimitError, InvalidInviteError, UnsafeShareHostError,
   * VaultDecryptError (wrong blob key), ShareLimitError, VaultLimitError (before redeeming), InviteConsumedError, InviteExpiredError,
   * ShareServerError or PersistFailedAfterRedeemError.
   *
   * A share id that is already in the vault is UPDATED (key, reader token, server URL, addedAt; the label
   * stays unless a new display name is given), which is how a key rotation reaches the user. This is safe:
   * only someone holding a fresh invite from the sharer can get here, and it only touches their own vault.
   * The share id is only known after redeeming, so the pre-redeem cap check stays conservative; an update
   * itself never counts against the cap.
   */
  public async addShare(
    blob: VaultBlob,
    inviteUrl: string,
    displayName?: string,
  ): Promise<AddShareResult> {
    let invite;
    try {
      invite = parseInviteUrl(inviteUrl);
    } catch (error) {
      if (error instanceof InvalidInviteUrlError) {
        throw new InvalidInviteError(error.reason);
      }
      throw new InvalidInviteError('malformed-url');
    }
    // Counted once the link parses: from here on every attempt costs DNS and network traffic.
    this.addShareLimiter.hit(blob.blobId);
    await assertSafeShareHost(invite.serverBaseUrl, this.options.hostOptions);

    const maxShares = this.options.limits?.maxShares ?? DEFAULT_MAX_SHARES;
    const current = await this.read(blob);
    if (current.length >= maxShares) {
      throw new ShareLimitError(maxShares);
    }

    // Redeeming is irreversible: make sure a generously sized entry still fits before spending it.
    sealShares(
      [
        ...current,
        {
          shareId: 'x'.repeat(64),
          serverBaseUrl: invite.serverBaseUrl,
          readerToken: 'x'.repeat(512),
          key: invite.key,
          addedAt: new Date(0).toISOString(),
          source: 'invite' as const,
          ...(displayName === undefined ? {} : { label: displayName }),
        },
      ],
      blob.blobKey,
      blob.blobId,
      this.options.limits,
    );

    const credentials = await this.redeem(invite.serverBaseUrl, invite.code, displayName);
    const entry: ShareEntry = {
      shareId: credentials.shareId,
      serverBaseUrl: invite.serverBaseUrl,
      readerToken: credentials.readerToken,
      key: invite.key,
      addedAt: (this.options.now?.() ?? new Date()).toISOString(),
      source: 'invite',
      ...(displayName === undefined || displayName === '' ? {} : { label: displayName }),
    };
    const { stored, outcome } = await this.persist(blob, entry);
    return { share: summarize(stored), outcome };
  }

  /** Removes a share by exact share id or, failing that, exact label. */
  public async removeShare(blob: VaultBlob, shareIdOrLabel: string): Promise<ShareSummary> {
    let removed: ShareEntry | undefined;
    await updateShares(
      this.options.vaultStore,
      blob.blobId,
      blob.blobKey,
      (shares) => {
        const byId = shares.filter((s) => s.shareId === shareIdOrLabel);
        const matches = byId.length > 0 ? byId : shares.filter((s) => s.label === shareIdOrLabel);
        if (matches.length === 0) {
          throw new UnknownShareError();
        }
        if (matches.length > 1) {
          throw new AmbiguousShareError();
        }
        removed = matches[0];
        return shares.filter((s) => s !== removed);
      },
      this.options.limits,
    );
    if (removed === undefined) {
      throw new UnknownShareError();
    }
    return summarize(removed);
  }

  /**
   * Deletes the user's whole vault file. Tokens issued earlier then find an empty vault. Before
   * that, the identities and friendships are deregistered on habits-server (best effort, the
   * deletion happens either way); the report lists what could not be removed. The automatic
   * retention cleanup has no `blobKey` and cannot do this; habits-server expires unused keys itself.
   */
  public async deleteAll(blob: VaultBlob): Promise<DeregistrationReport> {
    let deregistration: DeregistrationReport = { servers: [] };
    if (this.options.beforeDelete !== undefined) {
      try {
        deregistration = await this.options.beforeDelete(blob);
      } catch {
        // An undecryptable vault or a failing step must not block the deletion the user asked for.
      }
    }
    await this.options.vaultStore.withLock(blob.blobId, () =>
      this.options.vaultStore.delete(blob.blobId),
    );
    return deregistration;
  }

  public async listShares(blob: VaultBlob): Promise<ShareSummary[]> {
    return (await this.read(blob)).map(summarize);
  }

  private async read(blob: VaultBlob): Promise<ShareEntry[]> {
    const stored = await this.options.vaultStore.get(blob.blobId);
    if (stored === undefined) {
      return [];
    }
    const shares = openShares(stored, blob.blobKey, blob.blobId, this.options.limits);
    // Reads count as use, so retention cleanup keeps vaults that are still in use.
    await this.options.vaultStore.touch(blob.blobId);
    return shares;
  }

  private async redeem(
    serverBaseUrl: string,
    code: string,
    displayName: string | undefined,
  ): Promise<{ shareId: string; readerToken: string }> {
    try {
      return await this.options.syncService.redeemInviteOrFail(serverBaseUrl, code, displayName);
    } catch (error) {
      const unsafe = hasUnsafeHostCause(error);
      if (unsafe !== undefined) {
        throw unsafe;
      }
      if (error instanceof InviteRedeemError) {
        switch (error.reason) {
          case 'already-redeemed':
            throw new InviteConsumedError();
          case 'expired':
            throw new InviteExpiredError();
          case 'invalid':
          case 'share-ended':
            throw new InvalidInviteError(error.reason);
        }
      }
      throw new ShareServerError();
    }
  }

  private async persist(
    blob: VaultBlob,
    entry: ShareEntry,
  ): Promise<{ stored: ShareEntry; outcome: AddShareOutcome }> {
    const maxShares = this.options.limits?.maxShares ?? DEFAULT_MAX_SHARES;
    let outcome: AddShareOutcome | undefined;
    let stored = entry;
    for (let attempt = 1; attempt <= PERSIST_ATTEMPTS; attempt++) {
      try {
        await updateShares(
          this.options.vaultStore,
          blob.blobId,
          blob.blobKey,
          (shares) => {
            const existing = shares.find((s) => s.shareId === entry.shareId);
            if (existing === undefined) {
              if (shares.length >= maxShares) {
                throw new ShareLimitError(maxShares);
              }
              outcome = 'added';
              stored = entry;
              return [...shares, entry];
            }
            // The label stays unless the user gave a new one.
            const label = entry.label ?? existing.label;
            stored = { ...entry, ...(label === undefined ? {} : { label }) };
            // Our own write of an earlier attempt that reported failure: keep its outcome.
            if (existing.readerToken === entry.readerToken && existing.key === entry.key) {
              outcome ??= 'updated';
              return shares;
            }
            outcome = 'updated';
            return shares.map((s) => (s === existing ? stored : s));
          },
          this.options.limits,
        );
        return { stored, outcome: outcome ?? 'updated' };
      } catch (error) {
        if (error instanceof ShareLimitError) {
          throw error;
        }
        if (attempt === PERSIST_ATTEMPTS) {
          throw new PersistFailedAfterRedeemError();
        }
      }
    }
    throw new PersistFailedAfterRedeemError();
  }
}
