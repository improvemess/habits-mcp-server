import type { VaultStore } from './vault-store.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export interface CleanupOptions {
  store: VaultStore;
  /** Blobs not used for this many days are deleted. 0 disables the cleanup. */
  retentionDays: number;
  /** Time between runs (after the initial run at start). */
  intervalHours: number;
  now?: () => Date;
  /** Receives one summary line per run; it contains counts only, never blob ids. */
  log?: (line: string) => void;
}

export interface CleanupJob {
  stop(): void;
  /** Runs one pass now and returns how many blobs were deleted. */
  runOnce(): Promise<number>;
}

/** Deletes blobs whose last use is older than the retention period. Returns the count. */
export async function cleanupExpiredBlobs(
  store: VaultStore,
  retentionDays: number,
  now: Date = new Date(),
): Promise<number> {
  if (retentionDays <= 0) {
    return 0;
  }
  const cutoff = now.getTime() - retentionDays * DAY_MS;
  let removed = 0;
  for (const blobId of await store.listIds()) {
    const expired = async (): Promise<boolean> => {
      const lastUsed = await store.getLastUsed(blobId);
      return lastUsed !== undefined && lastUsed.getTime() < cutoff;
    };
    if (!(await expired())) {
      continue;
    }
    // Re-check under the lock so a blob that was just used is not deleted.
    const deleted = await store.withLock(blobId, async () => {
      if (!(await expired())) {
        return false;
      }
      await store.delete(blobId);
      return true;
    });
    if (deleted) {
      removed++;
    }
  }
  return removed;
}

/**
 * Runs the cleanup now and then every `intervalHours`. The timer is unref'ed so it never keeps
 * the process alive. A failing run is logged without details and retried at the next interval.
 */
export function startCleanup(options: CleanupOptions): CleanupJob {
  const log = options.log ?? ((line: string): void => console.log(line));
  const runOnce = async (): Promise<number> => {
    try {
      const removed = await cleanupExpiredBlobs(
        options.store,
        options.retentionDays,
        options.now?.() ?? new Date(),
      );
      log(`Vault cleanup: removed ${removed} unused vault(s)`);
      return removed;
    } catch {
      log('Vault cleanup failed');
      return 0;
    }
  };
  if (options.retentionDays <= 0) {
    return { stop: (): void => undefined, runOnce };
  }
  void runOnce();
  const timer = setInterval(() => void runOnce(), options.intervalHours * HOUR_MS);
  timer.unref();
  return { stop: (): void => clearInterval(timer), runOnce };
}
