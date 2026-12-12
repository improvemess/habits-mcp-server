import type { DeregistrationReport } from '../identity/identity-service.js';
import { openShares, type VaultLimits } from '../vault/seal.js';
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

/**
 * Transport-independent management of a user's shares (MCP tools, web page). Shares are added only
 * by grants from friends (`InboxService`). Errors are typed and their messages never contain keys
 * or tokens.
 */
export class ShareManagementService {
  constructor(private readonly options: ShareManagementOptions) {}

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
}
