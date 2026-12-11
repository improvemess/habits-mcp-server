/** Storage of opaque vault ciphertext by blobId. Implementations never see plaintext or keys. */
export interface VaultStore {
  get(blobId: string): Promise<Uint8Array | undefined>;
  put(blobId: string, data: Uint8Array): Promise<void>;
  delete(blobId: string): Promise<void>;
  /** Marks the blob as used now (for retention cleanup). No-op for unknown blobs. */
  touch(blobId: string): Promise<void>;
  /** Last write/touch time, or undefined for unknown blobs. */
  getLastUsed(blobId: string): Promise<Date | undefined>;
  listIds(): Promise<string[]>;
  /** Serialises async work per blobId within this process. */
  withLock<T>(blobId: string, fn: () => Promise<T>): Promise<T>;
}

export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>();

  public async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.tails.set(key, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === tail) {
        this.tails.delete(key);
      }
    }
  }
}
