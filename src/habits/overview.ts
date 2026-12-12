import {
  HabitOverviewService,
  HabitSummaryService,
  ShareReaderService,
  ShareSyncService,
  type DatedHabitEntry,
  type EntryDateRange,
  type HabitEntriesResult,
  type HabitListItem,
  type HabitMetadata,
  type ShareConfig,
} from '@improvemess/lib-habits-share';
import { friendOfShare, sharedByText } from '../shares/shared-by.js';
import type { VaultDocument } from '../vault/vault-document.js';

/**
 * A habit's entries with what the lib's result leaves out: the master data (unit, target, colour)
 * and the entries outside the asked period.
 */
export type HabitDetails = HabitEntriesResult & {
  metadata?: HabitMetadata | undefined;
  allEntries?: DatedHabitEntry[] | undefined;
};

class DetailedHabitOverview extends HabitOverviewService {
  constructor(private readonly source: ShareReaderService) {
    super(source, HabitSummaryService.createInstance());
  }

  public override async getEntries(
    shares: ShareConfig[],
    shareIdOrLabel: string,
    since?: number,
    range?: EntryDateRange,
  ): Promise<HabitDetails | undefined> {
    let metadata: HabitMetadata | undefined;
    let allEntries: DatedHabitEntry[] | undefined;
    // Keeps what the lib reads anyway, instead of asking the habits-server twice.
    const reader = {
      readShareOrFail: async (
        ...args: Parameters<ShareReaderService['readShareOrFail']>
      ): ReturnType<ShareReaderService['readShareOrFail']> => {
        const shared = await this.source.readShareOrFail(...args);
        ({ metadata, entries: allEntries } = shared);
        return shared;
      },
    } as unknown as ShareReaderService;
    const result = await HabitOverviewService.createInstance(reader).getEntries(
      shares,
      shareIdOrLabel,
      since,
      range,
    );
    return result === undefined ? undefined : { ...result, metadata, allEntries };
  }
}

/** A habit overview service whose every outbound request goes through `fetchImpl`. */
export function createHabitOverview(fetchImpl: typeof fetch): HabitOverviewService {
  const sync = ShareSyncService.createInstance(fetchImpl);
  return new DetailedHabitOverview(ShareReaderService.createInstance(undefined, undefined, sync));
}

/** The lib's view of every share of a vault, with the name of the friend who shared it. */
export function toShareConfigs(doc: VaultDocument): ShareConfig[] {
  return doc.shares.map((entry) => ({
    shareId: entry.shareId,
    label: entry.label ?? entry.shareId,
    serverBaseUrl: entry.serverBaseUrl,
    readerToken: entry.readerToken,
    key: entry.key,
    sharedBy: sharedByText(friendOfShare(doc, entry)),
  }));
}

/** `revoked` and `stale-key` name the failures a user can act on; everything else is the lib's status. */
export function shareStatus(item: HabitListItem): string {
  switch (item.errorReason) {
    case 'access-revoked':
      return 'revoked';
    case 'stale-key':
    case 'reader-expired':
      return 'stale-key';
    case 'not-found':
    case 'other':
    case undefined:
      return item.status;
  }
}

/** Removes a share's secrets from a message, in case an upstream error echoes them. */
export function redactSecrets(message: string, shares: readonly ShareConfig[]): string {
  let out = message;
  for (const share of shares) {
    for (const secret of [share.readerToken, share.key]) {
      if (secret !== '') {
        out = out.split(secret).join('[redacted]');
      }
    }
  }
  return out;
}
