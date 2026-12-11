import {
  HabitOverviewService,
  ShareReaderService,
  ShareSyncService,
  type ShareConfig,
} from '@improvemess/lib-habits-share';
import type { ShareEntry } from '../vault/share-entry.js';

/** A habit overview service whose every outbound request goes through `fetchImpl`. */
export function createHabitOverview(fetchImpl: typeof fetch): HabitOverviewService {
  const sync = ShareSyncService.createInstance(fetchImpl);
  return HabitOverviewService.createInstance(
    ShareReaderService.createInstance(undefined, undefined, sync),
  );
}

export function toShareConfig(entry: ShareEntry): ShareConfig {
  return {
    shareId: entry.shareId,
    label: entry.label ?? entry.shareId,
    serverBaseUrl: entry.serverBaseUrl,
    readerToken: entry.readerToken,
    key: entry.key,
  };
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
