import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupExpiredBlobs, startCleanup } from './cleanup.js';
import { MemoryVaultStore } from './memory-vault-store.js';

const DAY = 24 * 60 * 60 * 1000;

async function seed(store: MemoryVaultStore, ids: string[]): Promise<void> {
  for (const id of ids) {
    await store.put(id, new Uint8Array([1]));
  }
}

describe('cleanupExpiredBlobs', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('deletes only blobs unused for longer than the retention period', async () => {
    const store = new MemoryVaultStore();
    await seed(store, ['old']);
    vi.setSystemTime(Date.now() + 100 * DAY);
    await seed(store, ['recent']);
    vi.setSystemTime(Date.now() + 30 * DAY);
    expect(await cleanupExpiredBlobs(store, 90)).toBe(1);
    expect(await store.listIds()).toEqual(['recent']);
  });

  it('keeps a blob that was touched (read) in the meantime', async () => {
    const store = new MemoryVaultStore();
    await seed(store, ['a']);
    vi.setSystemTime(Date.now() + 80 * DAY);
    await store.touch('a');
    vi.setSystemTime(Date.now() + 80 * DAY);
    expect(await cleanupExpiredBlobs(store, 90)).toBe(0);
    expect(await store.listIds()).toEqual(['a']);
  });

  it('does nothing when disabled with 0 days', async () => {
    const store = new MemoryVaultStore();
    await seed(store, ['a']);
    vi.setSystemTime(Date.now() + 10_000 * DAY);
    expect(await cleanupExpiredBlobs(store, 0)).toBe(0);
    expect(await store.listIds()).toEqual(['a']);
  });

  it('does not delete a blob that was used while the cleanup waited for the lock', async () => {
    const store = new MemoryVaultStore();
    await seed(store, ['a']);
    vi.setSystemTime(Date.now() + 100 * DAY);
    const original = store.withLock.bind(store);
    vi.spyOn(store, 'withLock').mockImplementation(async (id, fn) => {
      await store.touch(id);
      return original(id, fn);
    });
    expect(await cleanupExpiredBlobs(store, 90)).toBe(0);
    expect(await store.listIds()).toEqual(['a']);
  });
});

describe('startCleanup', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs at start and every interval, logging counts only', async () => {
    const store = new MemoryVaultStore();
    await seed(store, ['secret-blob-id-1']);
    const log = vi.fn();
    const job = startCleanup({ store, retentionDays: 10, intervalHours: 24, log });
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toHaveBeenLastCalledWith('Vault cleanup: removed 0 unused vault(s)');

    await seed(store, ['secret-blob-id-2']);
    await vi.advanceTimersByTimeAsync(11 * DAY);
    expect(await store.listIds()).toEqual([]);
    expect(log.mock.calls.flat().join('\n')).not.toContain('secret-blob-id');
    expect(log.mock.calls.flat().join('\n')).toContain('removed 2 unused');

    const calls = log.mock.calls.length;
    job.stop();
    await vi.advanceTimersByTimeAsync(5 * DAY);
    expect(log.mock.calls.length).toBe(calls);
  });

  it('unrefs its timer so it never keeps the process alive', () => {
    const unref = vi.fn();
    const real = globalThis.setInterval;
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms: number) => {
      const timer = real(fn, ms);
      timer.unref = ((): typeof timer => {
        unref();
        return timer;
      }) as typeof timer.unref;
      return timer;
    }) as typeof setInterval);
    const job = startCleanup({
      store: new MemoryVaultStore(),
      retentionDays: 1,
      intervalHours: 1,
      log: vi.fn(),
    });
    expect(unref).toHaveBeenCalled();
    job.stop();
  });

  it('does not schedule anything when retention is 0, and survives store failures', async () => {
    const store = new MemoryVaultStore();
    const log = vi.fn();
    const off = startCleanup({ store, retentionDays: 0, intervalHours: 1, log });
    await vi.advanceTimersByTimeAsync(2 * DAY);
    expect(log).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    off.stop();

    vi.spyOn(store, 'listIds').mockRejectedValue(new Error('disk secret-path'));
    const on = startCleanup({ store, retentionDays: 1, intervalHours: 1, log });
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toHaveBeenCalledWith('Vault cleanup failed');
    expect(log.mock.calls.flat().join()).not.toContain('secret-path');
    on.stop();
  });
});
