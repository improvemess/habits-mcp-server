export interface ShareEntry {
  shareId: string;
  serverBaseUrl: string;
  readerToken: string;
  key: string;
  addedAt: string;
  label?: string;
}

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
    (v['label'] === undefined || typeof v['label'] === 'string')
  );
}
