import { deriveFromConnectCode } from '../vault/derive.js';
import { generateConnectCode, parseConnectCode } from '../connect-code/connect-code.js';
import { issueAccessToken } from '../oauth/tokens.js';
import { SCOPE_MANAGE, SCOPE_READ } from '../oauth/scopes.js';

const TEST_RESOURCE = 'http://localhost:3000/mcp';

/** A fresh vault identity (blobId + blobKey) derived from a new connect code. */
export function newVaultIdentity(): { blobId: string; blobKey: Uint8Array } {
  const bytes = parseConnectCode(generateConnectCode());
  if (bytes === undefined) {
    throw new Error('generated connect code must parse');
  }
  return deriveFromConnectCode(bytes);
}

/** Builds an `Authorization` header value for a blob, as OAuth would issue it. */
export async function bearer(
  identity: { blobId: string; blobKey: Uint8Array } = newVaultIdentity(),
  scopes: string[] = [SCOPE_READ, SCOPE_MANAGE],
): Promise<string> {
  return `Bearer ${await issueAccessToken({ ...identity, clientId: 'test-client', scopes, resource: TEST_RESOURCE })}`;
}
