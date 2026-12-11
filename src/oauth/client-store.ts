import { z } from 'zod';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import { InvalidClientMetadataError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { openToken, sealToken } from './token-codec.js';

const MAX_REDIRECT_URIS = 5;
const MAX_REDIRECT_URI_LENGTH = 512;
const MAX_NAME_LENGTH = 100;
const CLIENT_LIFETIME_SECONDS = 365 * 24 * 60 * 60;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const clientClaimsSchema = z.object({
  redirect_uris: z.array(z.string()).min(1).max(MAX_REDIRECT_URIS),
  client_name: z.string().optional(),
});

/** Redirect URIs must be https, or http on a loopback host (RFC 8252); no fragments, no userinfo. */
function isAllowedRedirectUri(value: string): boolean {
  if (value.length > MAX_REDIRECT_URI_LENGTH) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash !== '' || url.username !== '' || url.password !== '') {
    return false;
  }
  return (
    url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))
  );
}

function toClient(
  clientId: string,
  redirectUris: string[],
  clientName: string | undefined,
): OAuthClientInformationFull {
  return {
    client_id: clientId,
    redirect_uris: redirectUris,
    client_name: clientName,
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  };
}

/**
 * Stateless Dynamic Client Registration: the `client_id` is an encrypted token that carries the
 * registered redirect URIs and name, so no client table is needed and nothing can be forged.
 * All clients are public (PKCE, no client secret).
 */
export class StatelessClientStore implements OAuthRegisteredClientsStore {
  public async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    try {
      const claims = clientClaimsSchema.parse(await openToken('client', clientId));
      return toClient(clientId, claims.redirect_uris, claims.client_name);
    } catch {
      return undefined;
    }
  }

  public async registerClient(
    client: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>,
  ): Promise<OAuthClientInformationFull> {
    const uris = client.redirect_uris;
    if (uris.length === 0 || uris.length > MAX_REDIRECT_URIS) {
      throw new InvalidClientMetadataError(
        `Between 1 and ${MAX_REDIRECT_URIS} redirect_uris required`,
      );
    }
    if (!uris.every(isAllowedRedirectUri)) {
      throw new InvalidClientMetadataError(
        'redirect_uris must use https, or http on localhost/127.0.0.1/[::1]',
      );
    }
    const name = client.client_name?.slice(0, MAX_NAME_LENGTH);
    const clientId = await sealToken(
      'client',
      { redirect_uris: uris, ...(name !== undefined && { client_name: name }) },
      CLIENT_LIFETIME_SECONDS,
    );
    return {
      ...toClient(clientId, uris, name),
      client_id_issued_at: Math.floor(Date.now() / 1000),
    };
  }
}
