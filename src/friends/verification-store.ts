import {
  EmojiVerificationService,
  type SasIssuerRecord,
  type SasLockStore,
} from '@improvemess/lib-habits-share';
import type { VaultBlob } from '../shares/share-management.js';
import { DEFAULT_MAX_VERIFICATIONS, openVault, type VaultLimits } from '../vault/seal.js';
import { updateVault } from '../vault/update-shares.js';
import type { VaultDocument } from '../vault/vault-document.js';
import type { VaultStore } from '../vault/vault-store.js';

/**
 * The issuer's emoji verification records, kept in the vault: one per friend code, dropped once no
 * request for that code can be open any more.
 */
export class VerificationStore {
  constructor(
    private readonly vaultStore: VaultStore,
    private readonly limits: VaultLimits | undefined,
    private readonly now: () => Date,
  ) {}

  private readonly emojis = EmojiVerificationService.createInstance();

  /**
   * Stores the record of a new friend code (before the link is shown) and remembers that this
   * server offers the verification. When full, the oldest record without a request goes first.
   */
  public async add(blob: VaultBlob, record: SasIssuerRecord): Promise<void> {
    await this.update(blob, (doc) => {
      const records = this.current(doc.verifications);
      while (records.length >= DEFAULT_MAX_VERIFICATIONS) {
        const unused = records.findIndex((r) => r.lock === undefined);
        records.splice(Math.max(unused, 0), 1);
      }
      return {
        ...doc,
        identities: doc.identities.map((i) =>
          i.serverBaseUrl === record.serverBaseUrl ? { ...i, sasOffered: true } : i,
        ),
        verifications: [...records, record],
      };
    });
  }

  /**
   * The compare-and-set the library needs before it reveals a value: an existing lock is never
   * replaced, and a failed write rejects.
   */
  public lockStore(blob: VaultBlob): SasLockStore {
    return {
      lockOnce: async (commitment, lock): Promise<SasIssuerRecord | undefined> => {
        const same = (r: SasIssuerRecord): boolean => r.commitment === commitment;
        // Already locked and therefore stored: no write on every page load.
        const known = (await this.read(blob))?.verifications.find(same);
        if (known === undefined || known.lock !== undefined) {
          return known;
        }
        const written = await this.update(blob, (doc) => ({
          ...doc,
          verifications: doc.verifications.map((r) =>
            same(r) ? this.emojis.lockIssuerRecord(r, lock) : r,
          ),
        }));
        return written.verifications.find(same);
      },
    };
  }

  /** Drops the records that match, and the expired ones. Writes only if there is something to drop. */
  public async drop(
    blob: VaultBlob,
    matches: (record: SasIssuerRecord) => boolean = (): boolean => false,
  ): Promise<void> {
    const keep = (records: SasIssuerRecord[]): SasIssuerRecord[] =>
      this.current(records).filter((r) => !matches(r));
    const records = (await this.read(blob))?.verifications ?? [];
    if (keep(records).length < records.length) {
      await this.update(blob, (doc) => ({ ...doc, verifications: keep(doc.verifications) }));
    }
  }

  private current(records: SasIssuerRecord[]): SasIssuerRecord[] {
    const now = this.now();
    return records.filter((r) => !(this.emojis.issuerRecordKeepUntil(r) < now));
  }

  private update(
    blob: VaultBlob,
    mutate: (doc: VaultDocument) => VaultDocument,
  ): Promise<VaultDocument> {
    return updateVault(this.vaultStore, blob.blobId, blob.blobKey, mutate, this.limits);
  }

  private async read(blob: VaultBlob): Promise<VaultDocument | undefined> {
    const stored = await this.vaultStore.get(blob.blobId);
    return stored === undefined
      ? undefined
      : openVault(stored, blob.blobKey, blob.blobId, this.limits);
  }
}
