import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileVaultStore } from './file-vault-store.js';
import { MemoryVaultStore } from './memory-vault-store.js';
import { openShares, sealShares, VaultDecryptError, VaultLimitError } from './seal.js';
import type { ShareEntry } from './share-entry.js';
import { updateShares } from './update-shares.js';
import { KeyedMutex, type VaultStore } from './vault-store.js';

const key = new Uint8Array(32).fill(1);
const id = 'blob-id_1';

function entry(n: number, label?: string): ShareEntry {
  return {
    shareId: `s${n}`,
    serverBaseUrl: 'https://h.example',
    readerToken: 'tok',
    key: 'k',
    addedAt: '2026-01-01T00:00:00Z',
    ...(label === undefined ? {} : { label }),
  };
}

describe('seal/open', () => {
  it('round-trips', () => {
    const entries = [entry(1, 'a'), entry(2)];
    expect(openShares(sealShares(entries, key, id), key, id)).toEqual(entries);
  });

  it('uses a fresh nonce and a version prefix', () => {
    const a = sealShares([entry(1)], key, id);
    const b = sealShares([entry(1)], key, id);
    expect(a[0]).toBe(1);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
  });

  it('rejects the wrong key', () => {
    const sealed = sealShares([entry(1)], key, id);
    expect(() => openShares(sealed, new Uint8Array(32).fill(2), id)).toThrow(VaultDecryptError);
  });

  it('rejects a wrong blobId (AAD)', () => {
    const sealed = sealShares([entry(1)], key, id);
    expect(() => openShares(sealed, key, 'other')).toThrow(VaultDecryptError);
  });

  it('detects tampering at every region', () => {
    const sealed = sealShares([entry(1)], key, id);
    for (const pos of [0, 1, 13, sealed.length - 1]) {
      const copy = new Uint8Array(sealed);
      copy[pos] = (copy[pos] ?? 0) ^ 1;
      expect(() => openShares(copy, key, id)).toThrow(VaultDecryptError);
    }
    expect(() => openShares(sealed.subarray(0, 10), key, id)).toThrow(VaultDecryptError);
  });

  it('rejects invalid key length', () => {
    expect(() => sealShares([], new Uint8Array(5), id)).toThrow(TypeError);
    expect(() => openShares(new Uint8Array(40), new Uint8Array(5), id)).toThrow(TypeError);
  });

  it('enforces the share cap (default 50, configurable)', () => {
    const many = Array.from({ length: 51 }, (_, i) => entry(i));
    expect(() => sealShares(many, key, id)).toThrow(VaultLimitError);
    expect(sealShares(many.slice(0, 50), key, id).length).toBeGreaterThan(0);
    expect(() => sealShares(many.slice(0, 3), key, id, { maxShares: 2 })).toThrow(VaultLimitError);
  });

  it('enforces the size limit on seal and open', () => {
    const big = [{ ...entry(1), label: 'x'.repeat(70_000) }];
    expect(() => sealShares(big, key, id)).toThrow(VaultLimitError);
    const sealed = sealShares([entry(1)], key, id);
    expect(() => openShares(sealed, key, id, { maxBytes: 20 })).toThrow(VaultDecryptError);
  });

  it('rejects well-encrypted but malformed documents', () => {
    const bad = sealShares([{ shareId: 1 } as unknown as ShareEntry], key, id);
    expect(() => openShares(bad, key, id)).toThrow(VaultDecryptError);
  });
});

describe('KeyedMutex', () => {
  it('serialises per key', async () => {
    const mutex = new KeyedMutex();
    const log: string[] = [];
    const task = async (name: string): Promise<void> => {
      await mutex.run('k', async () => {
        log.push(`${name}-start`);
        await new Promise((r) => setTimeout(r, 5));
        log.push(`${name}-end`);
      });
    };
    await Promise.all([task('a'), task('b')]);
    expect(log).toEqual(['a-start', 'a-end', 'b-start', 'b-end']);
  });

  it('releases after a failure', async () => {
    const mutex = new KeyedMutex();
    await expect(mutex.run('k', () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    await expect(mutex.run('k', () => Promise.resolve(1))).resolves.toBe(1);
  });
});

function storeContract(name: string, make: () => Promise<VaultStore>): void {
  describe(`${name} contract`, () => {
    let store: VaultStore;
    beforeEach(async () => {
      store = await make();
    });

    it('get/put/delete/list/touch', async () => {
      expect(await store.get(id)).toBeUndefined();
      expect(await store.getLastUsed(id)).toBeUndefined();
      await store.touch(id);
      await store.put(id, new Uint8Array([1, 2, 3]));
      expect(await store.get(id)).toEqual(new Uint8Array([1, 2, 3]));
      expect(await store.listIds()).toEqual([id]);
      await store.touch(id);
      expect(await store.getLastUsed(id)).toBeInstanceOf(Date);
      await store.delete(id);
      expect(await store.get(id)).toBeUndefined();
      expect(await store.listIds()).toEqual([]);
    });

    it('does not lose concurrent updates', async () => {
      await Promise.all(
        Array.from({ length: 25 }, (_, i) =>
          updateShares(store, id, key, (cur) => [...cur, entry(i)]),
        ),
      );
      const stored = await store.get(id);
      expect(stored).toBeDefined();
      expect(openShares(stored ?? new Uint8Array(), key, id)).toHaveLength(25);
    });

    it('does not write when mutate throws, and surfaces wrong keys', async () => {
      await updateShares(store, id, key, () => [entry(1)]);
      await expect(
        updateShares(store, id, key, () => {
          throw new Error('nope');
        }),
      ).rejects.toThrow('nope');
      await expect(updateShares(store, id, new Uint8Array(32), () => [])).rejects.toThrow(
        VaultDecryptError,
      );
      const stored = await store.get(id);
      expect(openShares(stored ?? new Uint8Array(), key, id)).toHaveLength(1);
    });

    it('retries when the blob changes underneath', async () => {
      let calls = 0;
      const result = await updateShares(store, id, key, async (cur) => {
        calls++;
        if (calls === 1) {
          await store.put(id, sealShares([entry(9)], key, id));
        }
        return [...cur, entry(calls)];
      });
      expect(calls).toBe(2);
      expect(result.map((e) => e.shareId)).toEqual(['s9', 's2']);
    });

    it('gives up after repeated conflicts', async () => {
      await expect(
        updateShares(store, id, key, async () => {
          await store.put(id, sealShares([entry(Math.random())], key, id));
          return [];
        }),
      ).rejects.toThrow('conflicting');
    });
  });
}

storeContract('MemoryVaultStore', () => Promise.resolve(new MemoryVaultStore()));

describe('FileVaultStore', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'vault-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  storeContract(
    'FileVaultStore',
    async () => new FileVaultStore(await mkdtemp(path.join(os.tmpdir(), 'vault-c-'))),
  );

  it('rejects path traversal and unsafe ids', async () => {
    const store = new FileVaultStore(dir);
    for (const bad of ['../x', 'a/b', '..', '', 'a.b', 'a\\b', 'x'.repeat(200), 'a\0b']) {
      await expect(store.get(bad)).rejects.toThrow(TypeError);
      await expect(store.put(bad, new Uint8Array(1))).rejects.toThrow(TypeError);
      await expect(store.delete(bad)).rejects.toThrow(TypeError);
      await expect(store.touch(bad)).rejects.toThrow(TypeError);
      await expect(store.getLastUsed(bad)).rejects.toThrow(TypeError);
      expect(() => store.withLock(bad, () => Promise.resolve())).toThrow(TypeError);
    }
  });

  it('creates the data dir lazily, leaves no tmp files and ignores foreign files', async () => {
    const nested = path.join(dir, 'a', 'b');
    const store = new FileVaultStore(nested);
    expect(await store.listIds()).toEqual([]);
    await store.put(id, new Uint8Array([1]));
    await writeFile(path.join(nested, 'notes.txt'), 'x');
    expect(await store.listIds()).toEqual([id]);
    expect((await readdir(nested)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('keeps blobs across store instances (restart with a persistent volume)', async () => {
    await new FileVaultStore(dir).put(id, new Uint8Array([1, 2, 3]));
    const afterRestart = new FileVaultStore(dir);
    expect(await afterRestart.get(id)).toEqual(new Uint8Array([1, 2, 3]));
    expect(await afterRestart.listIds()).toEqual([id]);
  });

  it('cleans up the tmp file when the write fails', async () => {
    const store = new FileVaultStore(dir);
    await mkdir(path.join(dir, `${id}.vault`));
    await expect(store.put(id, new Uint8Array(1))).rejects.toThrow();
    expect((await readdir(dir)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });
});
