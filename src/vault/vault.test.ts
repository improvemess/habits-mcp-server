import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileVaultStore } from './file-vault-store.js';
import { MemoryVaultStore } from './memory-vault-store.js';
import { createCipheriv, randomBytes } from 'node:crypto';
import {
  openShares,
  openVault,
  sealShares,
  sealVault,
  VaultDecryptError,
  VaultLimitError,
} from './seal.js';
import type { ShareEntry } from './share-entry.js';
import { emptyVault, type IdentityEntry, type VaultDocument } from './vault-document.js';
import { updateShares, updateVault } from './update-shares.js';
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
    source: 'invite',
    ...(label === undefined ? {} : { label }),
  };
}

const record = (i: number, lock?: { requesterFingerprint: string; requesterNonce: string }) => ({
  serverBaseUrl: 'https://habits.example.com',
  issuerFingerprint: '1'.repeat(60),
  issuerNonce: 'n'.repeat(43),
  commitment: `${i}`.padEnd(43, 'c'),
  code: 'Zq3v1mT0cX8yWb2nA5rK4g',
  expiresAt: '2027-01-01T00:00:00.000Z',
  ...(lock === undefined ? {} : { lock }),
});

describe('vault with verification records', () => {
  const key = randomBytes(32);
  const id = 'blob';

  it('is written as version 3 only while it holds records', () => {
    const doc = {
      ...emptyVault(),
      verifications: [record(1), record(2, { requesterFingerprint: 'f', requesterNonce: 'n' })],
    };
    const sealed = sealVault(doc, key, id);
    expect(sealed[0]).toBe(3);
    expect(openVault(sealed, key, id)).toEqual(doc);
    expect(sealVault(emptyVault(), key, id)[0]).toBe(2);
  });

  it('keeps within the size budget with every cap used up', () => {
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        record(i, { requesterFingerprint: '2'.repeat(60), requesterNonce: 'r'.repeat(43) }),
      );
    expect(sealVault({ ...emptyVault(), verifications: many(20) }, key, id).length).toBeLessThan(
      12 * 1024,
    );
    expect(() => sealVault({ ...emptyVault(), verifications: many(21) }, key, id)).toThrow(
      VaultLimitError,
    );
  });
});

describe('seal/open', () => {
  it('round-trips', () => {
    const entries = [entry(1, 'a'), entry(2)];
    expect(openShares(sealShares(entries, key, id), key, id)).toEqual(entries);
  });

  it('uses a fresh nonce and a version prefix', () => {
    const a = sealShares([entry(1)], key, id);
    const b = sealShares([entry(1)], key, id);
    expect(a[0]).toBe(2);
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
    const big = [{ ...entry(1), label: 'x'.repeat(140_000) }];
    expect(() => sealShares(big, key, id)).toThrow(VaultLimitError);
    const sealed = sealShares([entry(1)], key, id);
    expect(() => openShares(sealed, key, id, { maxBytes: 20 })).toThrow(VaultDecryptError);
  });

  it('rejects well-encrypted but malformed documents', () => {
    const bad = sealShares([{ shareId: 1 } as unknown as ShareEntry], key, id);
    expect(() => openShares(bad, key, id)).toThrow(VaultDecryptError);
  });
});

const identity: IdentityEntry = {
  serverBaseUrl: 'https://h.example',
  identityId: 'id-1',
  fingerprint: '1'.repeat(60),
  x25519PublicKey: 'a'.repeat(43),
  ed25519PublicKey: 'b'.repeat(43),
  x25519PrivateKey: 'c'.repeat(43),
  ed25519PrivateKey: 'd'.repeat(43),
  createdAt: '2026-01-01T00:00:00Z',
};

function fullDoc(): VaultDocument {
  return {
    ...emptyVault(),
    identities: [identity],
    friends: [
      {
        friendId: 'f1',
        serverBaseUrl: 'https://h.example',
        fingerprint: 'fp',
        x25519PublicKey: 'a'.repeat(43),
        ed25519PublicKey: 'b'.repeat(43),
        addedAt: 'x',
      },
    ],
    shares: [{ ...entry(1), source: 'grant', keyId: 'key-1', revision: 3 }],
  };
}

/** Seals arbitrary plaintext the way the given envelope version would. */
function sealRaw(version: number, plaintext: unknown): Uint8Array {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const idBytes = Buffer.from(id);
  cipher.setAAD(version === 1 ? idBytes : Buffer.concat([Buffer.from([version]), idBytes]));
  const body = Buffer.concat([cipher.update(JSON.stringify(plaintext), 'utf8'), cipher.final()]);
  return new Uint8Array(Buffer.concat([Buffer.from([version]), nonce, body, cipher.getAuthTag()]));
}

/** A v1 share: no `source`. */
function legacyEntry(n: number, label?: string): Omit<ShareEntry, 'source'> {
  const copy: Partial<ShareEntry> = entry(n, label);
  delete copy.source;
  return copy as Omit<ShareEntry, 'source'>;
}

describe('vault document v2', () => {
  it('round-trips identities, friends and shares with source/keyId/revision', () => {
    const doc = fullDoc();
    expect(openVault(sealVault(doc, key, id), key, id)).toEqual(doc);
  });

  it('writes the v2 envelope', () => {
    expect(sealVault(emptyVault(), key, id)[0]).toBe(2);
    expect(sealShares([entry(1)], key, id)[0]).toBe(2);
  });

  it('reads a v1 vault as v2 with empty identities/friends and invite shares', () => {
    const legacy = legacyEntry(1, 'a');
    const doc = openVault(sealRaw(1, { shares: [legacy] }), key, id);
    expect(doc).toEqual({ ...emptyVault(), shares: [entry(1, 'a')] });
    expect(doc.shares[0]?.source).toBe('invite');
  });

  it('writes a v1 vault back as v2 on the next update', async () => {
    const store = new MemoryVaultStore();
    const legacy = legacyEntry(1);
    await store.put(id, sealRaw(1, { shares: [legacy] }));
    await updateShares(store, id, key, (cur) => [...cur, entry(2)]);
    const stored = (await store.get(id)) ?? new Uint8Array();
    expect(stored[0]).toBe(2);
    expect(openVault(stored, key, id)).toEqual({ ...emptyVault(), shares: [entry(1), entry(2)] });
  });

  it('keeps identities and friends when only shares are updated', async () => {
    const store = new MemoryVaultStore();
    await store.put(id, sealVault(fullDoc(), key, id));
    await updateShares(store, id, key, (cur) => [...cur, entry(2)]);
    const doc = openVault((await store.get(id)) ?? new Uint8Array(), key, id);
    expect(doc.identities).toEqual([identity]);
    expect(doc.friends).toHaveLength(1);
    expect(doc.shares).toHaveLength(2);
  });

  it('fails closed on unknown versions', () => {
    const doc = fullDoc();
    expect(() => openVault(sealRaw(2, { ...doc, version: 3 }), key, id)).toThrow(VaultDecryptError);
    expect(() => openVault(sealRaw(2, { ...doc, version: 1 }), key, id)).toThrow(VaultDecryptError);
    expect(() => openVault(sealRaw(2, { ...doc, version: undefined }), key, id)).toThrow(
      VaultDecryptError,
    );
    expect(() => openVault(sealRaw(3, doc), key, id)).toThrow(VaultDecryptError);
    expect(() => openVault(sealRaw(0, doc), key, id)).toThrow(VaultDecryptError);
  });

  it('rejects documents whose envelope and document version disagree', () => {
    expect(() => openVault(sealRaw(1, fullDoc()), key, id)).toThrow(VaultDecryptError);
    expect(() => openVault(sealRaw(2, { shares: [] }), key, id)).toThrow(VaultDecryptError);
  });

  it('rejects unknown top-level keys and malformed members instead of dropping them', () => {
    const doc = fullDoc();
    expect(() => openVault(sealRaw(2, { ...doc, extra: 1 }), key, id)).toThrow(VaultDecryptError);
    expect(() => openVault(sealRaw(2, { ...doc, identities: [{}] }), key, id)).toThrow(
      VaultDecryptError,
    );
    expect(() => openVault(sealRaw(2, { ...doc, friends: 'x' }), key, id)).toThrow(
      VaultDecryptError,
    );
    for (const bad of [{ source: 'other' }, { keyId: 1 }, { revision: -1 }, { revision: 1.5 }]) {
      expect(() =>
        openVault(sealRaw(2, { ...doc, shares: [{ ...entry(1), ...bad }] }), key, id),
      ).toThrow(VaultDecryptError);
    }
    expect(() => openVault(sealRaw(2, [doc]), key, id)).toThrow(VaultDecryptError);
  });

  it('detects tampering, including a swapped envelope version (AAD)', () => {
    const sealed = sealVault(fullDoc(), key, id);
    for (const pos of [0, 1, 13, sealed.length - 17, sealed.length - 1]) {
      const copy = new Uint8Array(sealed);
      copy[pos] = (copy[pos] ?? 0) ^ 1;
      expect(() => openVault(copy, key, id)).toThrow(VaultDecryptError);
    }
    const downgraded = new Uint8Array(sealed);
    downgraded[0] = 1;
    expect(() => openVault(downgraded, key, id)).toThrow(VaultDecryptError);
    expect(() => openVault(sealed, key, 'other')).toThrow(VaultDecryptError);
  });

  it('enforces identity and friend caps', () => {
    const many = (n: number): IdentityEntry[] => Array.from({ length: n }, () => identity);
    expect(() => sealVault({ ...emptyVault(), identities: many(11) }, key, id)).toThrow(
      VaultLimitError,
    );
    expect(sealVault({ ...emptyVault(), identities: many(10) }, key, id).length).toBeGreaterThan(0);
    expect(() =>
      sealVault({ ...emptyVault(), identities: many(2) }, key, id, { maxIdentities: 1 }),
    ).toThrow(VaultLimitError);
    const friends = Array.from({ length: 3 }, (_, i) => ({
      friendId: `f${i}`,
      serverBaseUrl: 'https://h.example',
      fingerprint: 'fp',
      x25519PublicKey: 'a',
      ed25519PublicKey: 'b',
      addedAt: 'x',
    }));
    expect(() => sealVault({ ...emptyVault(), friends }, key, id, { maxFriends: 2 })).toThrow(
      VaultLimitError,
    );
  });

  it('fits the default caps for a realistic maximal vault within 128 KiB', () => {
    const doc: VaultDocument = {
      ...emptyVault(),
      identities: Array.from({ length: 10 }, () => ({
        ...identity,
        identityId: `i${'x'.repeat(35)}`,
      })),
      friends: Array.from({ length: 100 }, (_, i) => ({
        friendId: `friend-${i}`,
        serverBaseUrl: 'https://habits.improvemess.com',
        fingerprint: 'f'.repeat(60),
        x25519PublicKey: 'a'.repeat(43),
        ed25519PublicKey: 'b'.repeat(43),
        addedAt: '2026-01-01T00:00:00.000Z',
        label: 'l'.repeat(40),
      })),
      shares: Array.from({ length: 50 }, (_, i) => ({
        ...entry(i, 'l'.repeat(80)),
        shareId: 's'.repeat(36),
        readerToken: 't'.repeat(512),
        key: 'k'.repeat(43),
        source: 'grant' as const,
        keyId: 'k'.repeat(36),
        revision: 12,
      })),
    };
    expect(sealVault(doc, key, id).length).toBeLessThan(128 * 1024);
  });

  it('does not lose identities under concurrent mixed updates', async () => {
    const store = new MemoryVaultStore();
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        i % 2 === 0
          ? updateVault(store, id, key, (cur) => ({
              ...cur,
              identities: [...cur.identities, { ...identity, identityId: `k${i}` }],
            }))
          : updateShares(store, id, key, (cur) => [...cur, entry(i)]),
      ),
    );
    const doc = openVault((await store.get(id)) ?? new Uint8Array(), key, id);
    expect(doc.identities).toHaveLength(10);
    expect(doc.shares).toHaveLength(10);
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
