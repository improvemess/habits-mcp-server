import { KeyedMutex, type VaultStore } from './vault-store.js';

export class MemoryVaultStore implements VaultStore {
  private readonly blobs = new Map<string, { data: Uint8Array; lastUsed: Date }>();
  private readonly mutex = new KeyedMutex();

  public get(blobId: string): Promise<Uint8Array | undefined> {
    const entry = this.blobs.get(blobId);
    return Promise.resolve(entry === undefined ? undefined : new Uint8Array(entry.data));
  }

  public put(blobId: string, data: Uint8Array): Promise<void> {
    this.blobs.set(blobId, { data: new Uint8Array(data), lastUsed: new Date() });
    return Promise.resolve();
  }

  public delete(blobId: string): Promise<void> {
    this.blobs.delete(blobId);
    return Promise.resolve();
  }

  public touch(blobId: string): Promise<void> {
    const entry = this.blobs.get(blobId);
    if (entry !== undefined) {
      entry.lastUsed = new Date();
    }
    return Promise.resolve();
  }

  public getLastUsed(blobId: string): Promise<Date | undefined> {
    return Promise.resolve(this.blobs.get(blobId)?.lastUsed);
  }

  public listIds(): Promise<string[]> {
    return Promise.resolve([...this.blobs.keys()]);
  }

  public withLock<T>(blobId: string, fn: () => Promise<T>): Promise<T> {
    return this.mutex.run(blobId, fn);
  }
}
