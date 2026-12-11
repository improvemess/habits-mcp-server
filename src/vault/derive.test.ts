import { describe, expect, it } from 'vitest';
import { deriveFromConnectCode } from './derive.js';

describe('deriveFromConnectCode', () => {
  const bytes = new Uint8Array(16).fill(7);

  it('is deterministic', () => {
    const a = deriveFromConnectCode(bytes);
    const b = deriveFromConnectCode(new Uint8Array(bytes));
    expect(a.blobId).toBe(b.blobId);
    expect(a.blobKey).toEqual(b.blobKey);
  });

  it('produces a url-safe id and a 32-byte key', () => {
    const { blobId, blobKey } = deriveFromConnectCode(bytes);
    expect(blobId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(blobKey.length).toBe(32);
  });

  it('separates labels: the id is not derivable from the key', () => {
    const { blobId, blobKey } = deriveFromConnectCode(bytes);
    expect(Buffer.from(blobKey).toString('base64url')).not.toBe(blobId);
  });

  it('differs for different codes', () => {
    const other = deriveFromConnectCode(new Uint8Array(16).fill(8));
    expect(other.blobId).not.toBe(deriveFromConnectCode(bytes).blobId);
  });
});
