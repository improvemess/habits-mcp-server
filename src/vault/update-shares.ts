import { openShares, sealShares, type VaultLimits } from './seal.js';
import type { ShareEntry } from './share-entry.js';
import type { VaultStore } from './vault-store.js';

const MAX_ATTEMPTS = 5;

function sameBytes(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
  return a === undefined || b === undefined ? a === b : Buffer.from(a).equals(Buffer.from(b));
}

/**
 * Read-decrypt-mutate-seal-write under the per-blob lock. A missing blob starts as an empty list.
 * Before writing, the stored bytes are re-read; if they changed (e.g. another process), the
 * update is retried. A throwing `mutate` aborts without writing. Returns the stored entries.
 */
export async function updateShares(
  store: VaultStore,
  blobId: string,
  blobKey: Uint8Array,
  mutate: (current: ShareEntry[]) => ShareEntry[] | Promise<ShareEntry[]>,
  limits?: VaultLimits,
): Promise<ShareEntry[]> {
  return store.withLock(blobId, async () => {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const before = await store.get(blobId);
      const current = before === undefined ? [] : openShares(before, blobKey, blobId, limits);
      const next = await mutate(current);
      const sealed = sealShares(next, blobKey, blobId, limits);
      if (sameBytes(await store.get(blobId), before)) {
        await store.put(blobId, sealed);
        return next;
      }
    }
    throw new Error('Vault update kept conflicting');
  });
}
