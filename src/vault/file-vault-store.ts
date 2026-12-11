import { randomBytes } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, rm, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import { KeyedMutex, type VaultStore } from './vault-store.js';

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SUFFIX = '.vault';

function assertSafeId(blobId: string): void {
  if (!SAFE_ID.test(blobId)) {
    throw new TypeError('Invalid blobId');
  }
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

/** One file per blob (`<blobId>.vault`); mtime doubles as "last used". */
export class FileVaultStore implements VaultStore {
  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  private readonly mutex = new KeyedMutex();
  private readonly dataDir: string;

  public async get(blobId: string): Promise<Uint8Array | undefined> {
    try {
      return new Uint8Array(await readFile(this.fileFor(blobId)));
    } catch (error) {
      if (isNotFound(error)) {
        return undefined;
      }
      throw error;
    }
  }

  public async put(blobId: string, data: Uint8Array): Promise<void> {
    const target = this.fileFor(blobId);
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    const tmp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      const handle = await open(tmp, 'w', 0o600);
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(tmp, target);
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
    const dir = await open(this.dataDir, 'r');
    try {
      await dir.sync();
    } catch {
      // Directory fsync is not supported everywhere; the rename itself is atomic.
    } finally {
      await dir.close();
    }
  }

  public async delete(blobId: string): Promise<void> {
    await rm(this.fileFor(blobId), { force: true });
  }

  public async touch(blobId: string): Promise<void> {
    const now = new Date();
    try {
      await utimes(this.fileFor(blobId), now, now);
    } catch (error) {
      if (!isNotFound(error)) {
        throw error;
      }
    }
  }

  public async getLastUsed(blobId: string): Promise<Date | undefined> {
    try {
      return (await stat(this.fileFor(blobId))).mtime;
    } catch (error) {
      if (isNotFound(error)) {
        return undefined;
      }
      throw error;
    }
  }

  public async listIds(): Promise<string[]> {
    try {
      const names = await readdir(this.dataDir);
      return names
        .filter((n) => n.endsWith(SUFFIX))
        .map((n) => n.slice(0, -SUFFIX.length))
        .filter((id) => SAFE_ID.test(id));
    } catch (error) {
      if (isNotFound(error)) {
        return [];
      }
      throw error;
    }
  }

  public withLock<T>(blobId: string, fn: () => Promise<T>): Promise<T> {
    assertSafeId(blobId);
    return this.mutex.run(blobId, fn);
  }

  private fileFor(blobId: string): string {
    assertSafeId(blobId);
    return path.join(this.dataDir, `${blobId}${SUFFIX}`);
  }
}
