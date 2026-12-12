/**
 * How a share got into the vault: a grant from a friend, or `invite` (invite links are no longer
 * supported, but such entries stay readable and removable).
 */
type ShareSource = 'invite' | 'grant';

export interface ShareEntry {
  shareId: string;
  serverBaseUrl: string;
  readerToken: string;
  key: string;
  addedAt: string;
  label?: string;
  source: ShareSource;
  /**
   * The friendship (on `serverBaseUrl`) whose grant brought the share: links it to the friend's
   * pinned entry. Absent for invite shares and grants applied before this field existed.
   */
  friendId?: string;
  /** Id of the sharer's key (generation) this entry's `key` belongs to; set for grants. */
  keyId?: string;
  /** Counts key rotations of the share; a higher revision replaces a lower one. */
  revision?: number;
}

function isShareSource(value: unknown): value is ShareSource {
  return value === 'invite' || value === 'grant';
}

/** Validates a v2 share entry. v1 entries are migrated by the document parser first. */
export function isShareEntry(value: unknown): value is ShareEntry {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const v = value as Record<string, unknown>;
  return (
    typeof v['shareId'] === 'string' &&
    typeof v['serverBaseUrl'] === 'string' &&
    typeof v['readerToken'] === 'string' &&
    typeof v['key'] === 'string' &&
    typeof v['addedAt'] === 'string' &&
    (v['label'] === undefined || typeof v['label'] === 'string') &&
    isShareSource(v['source']) &&
    (v['friendId'] === undefined || typeof v['friendId'] === 'string') &&
    (v['keyId'] === undefined || typeof v['keyId'] === 'string') &&
    (v['revision'] === undefined ||
      (typeof v['revision'] === 'number' &&
        Number.isSafeInteger(v['revision']) &&
        v['revision'] >= 0))
  );
}
