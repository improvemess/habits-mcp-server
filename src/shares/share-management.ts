import type { HabitOverviewService } from '@improvemess/lib-habits-share';
import { shareStatus, toShareConfigs } from '../habits/overview.js';
import type { DeregistrationReport } from '../identity/identity-service.js';
import { openVault, type VaultLimits } from '../vault/seal.js';
import type { ShareEntry } from '../vault/share-entry.js';
import { updateVault } from '../vault/update-shares.js';
import { emptyVault, type VaultDocument } from '../vault/vault-document.js';
import type { VaultStore } from '../vault/vault-store.js';
import { friendOfShare, type ShareFriend } from './shared-by.js';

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
  /** The friend who shared it, if the vault knows. */
  friend?: ShareFriend;
}

/** A share with what can only be read from the habits-server, during the request. */
export interface ShareDetails extends ShareSummary {
  /** The habit's name; absent if the share cannot be read. */
  name?: string;
  status: string;
  /** Added from an invite link by an earlier version. */
  invite?: true;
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
  limits?: VaultLimits;
  /**
   * Runs before the vault is deleted, while the caller still holds `blobKey`: deregisters the
   * identities and friendships on habits-server. Must not throw; its report is returned.
   */
  beforeDelete?: (blob: VaultBlob) => Promise<DeregistrationReport>;
}

function summarize(doc: VaultDocument, entry: ShareEntry): ShareSummary {
  const friend = friendOfShare(doc, entry);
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
    ...(friend === undefined ? {} : { friend }),
  };
}

/**
 * Transport-independent management of a user's shares (MCP tools, web page). Shares are added only
 * by grants from friends (`InboxService`). Errors are typed and their messages never contain keys
 * or tokens.
 */
export class ShareManagementService {
  constructor(private readonly options: ShareManagementOptions) {}

  /** Removes a share by exact share id or, failing that, exact label. */
  public async removeShare(blob: VaultBlob, shareIdOrLabel: string): Promise<ShareSummary> {
    let removed: ShareSummary | undefined;
    await updateVault(
      this.options.vaultStore,
      blob.blobId,
      blob.blobKey,
      (doc) => {
        const byId = doc.shares.filter((s) => s.shareId === shareIdOrLabel);
        const matches =
          byId.length > 0 ? byId : doc.shares.filter((s) => s.label === shareIdOrLabel);
        const [match] = matches;
        if (match === undefined) {
          throw new UnknownShareError();
        }
        if (matches.length > 1) {
          throw new AmbiguousShareError();
        }
        removed = summarize(doc, match);
        return { ...doc, shares: doc.shares.filter((s) => s !== match) };
      },
      this.options.limits,
    );
    if (removed === undefined) {
      throw new UnknownShareError();
    }
    return removed;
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
    const doc = await this.read(blob);
    return doc.shares.map((entry) => summarize(doc, entry));
  }

  /**
   * Like `listShares`, plus each habit's name and status. They are encrypted, so this asks the
   * habits-servers and decrypts during the request; nothing of it is stored.
   */
  public async describeShares(
    blob: VaultBlob,
    habits: HabitOverviewService,
  ): Promise<ShareDetails[]> {
    const doc = await this.read(blob);
    const items = await habits.listShares(toShareConfigs(doc));
    const byId = new Map(items.map((item) => [item.shareId, item]));
    return doc.shares.map((entry) => {
      const item = byId.get(entry.shareId);
      return {
        ...summarize(doc, entry),
        status: item === undefined ? 'error' : shareStatus(item),
        ...(item?.name === undefined ? {} : { name: item.name }),
        ...(entry.source === 'invite' ? { invite: true as const } : {}),
      };
    });
  }

  private async read(blob: VaultBlob): Promise<VaultDocument> {
    const stored = await this.options.vaultStore.get(blob.blobId);
    if (stored === undefined) {
      return emptyVault();
    }
    const doc = openVault(stored, blob.blobKey, blob.blobId, this.options.limits);
    // Reads count as use, so retention cleanup keeps vaults that are still in use.
    await this.options.vaultStore.touch(blob.blobId);
    return doc;
  }
}
