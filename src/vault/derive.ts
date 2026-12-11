import { hkdfSync } from 'node:crypto';

const SALT = Buffer.from('improvemess-habits-mcp-server/vault/v1');
const INFO_BLOB_ID = Buffer.from('blob-id');
const INFO_BLOB_KEY = Buffer.from('blob-key');

/**
 * Derives the storage id and the encryption key from a connect code's raw bytes (HKDF-SHA256,
 * distinct info labels). Only `blobId` may be stored server-side; never log either value.
 */
export function deriveFromConnectCode(codeBytes: Uint8Array): {
  blobId: string;
  blobKey: Uint8Array;
} {
  const derive = (info: Buffer): Buffer =>
    Buffer.from(hkdfSync('sha256', codeBytes, SALT, info, 32));
  return {
    blobId: derive(INFO_BLOB_ID).toString('base64url'),
    blobKey: new Uint8Array(derive(INFO_BLOB_KEY)),
  };
}
