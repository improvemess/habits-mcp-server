import type { Response } from 'express';
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import {
  InvalidGrantError,
  InvalidScopeError,
  InvalidTargetError,
  InvalidTokenError,
  ServerError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type {
  OAuthClientInformationFull,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { AuthCodeStore } from './auth-code-store.js';
import { StatelessClientStore } from './client-store.js';
import { sealConsentRequest, type ConsentClaims } from './consent-request.js';
import { newCsrfNonce, renderConsentPage, setConsentCookie } from './consent-page.js';
import { generateConnectCode } from '../connect-code/connect-code.js';
import { SUPPORTED_SCOPES } from './scopes.js';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  issueAccessToken,
  issueRefreshToken,
  verifyAccessTokenClaims,
  verifyRefreshTokenClaims,
  type TokenSubject,
} from './tokens.js';

function normalizeResource(url: URL): string {
  return url.href.replace(/#.*$/, '').replace(/\/$/, '');
}

/** Everything the consent step needs to turn a connect code into an authorization code. */
export interface ConsentGrant {
  blobId: string;
  blobKey: Uint8Array;
}

export class HabitsOAuthProvider implements OAuthServerProvider {
  constructor(resourceUrl: URL, secureCookies: boolean) {
    this.resourceUrl = resourceUrl;
    this.secureCookies = secureCookies;
  }

  public readonly clientsStore = new StatelessClientStore();
  private readonly resourceUrl: URL;
  private readonly secureCookies: boolean;
  private readonly codes = new AuthCodeStore();

  /** Shows the consent page; the OAuth request travels in an encrypted hidden field. */
  public async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ): Promise<void> {
    const requested = params.scopes ?? [];
    const scopes = requested.length === 0 ? [...SUPPORTED_SCOPES] : requested;
    if (!scopes.every((s) => SUPPORTED_SCOPES.includes(s))) {
      throw new InvalidScopeError('Unsupported scope requested');
    }
    this.assertResource(params.resource);

    const claims: ConsentClaims = {
      clientId: client.client_id,
      clientName: client.client_name,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      state: params.state,
      scopes,
      resource: normalizeResource(this.resourceUrl),
      csrf: newCsrfNonce(),
      newCode: generateConnectCode(),
    };
    setConsentCookie(res, claims.csrf, this.secureCookies);
    renderConsentPage(
      res,
      {
        clientName: client.client_name,
        requestToken: await sealConsentRequest(claims),
        newCode: claims.newCode,
        scopes,
        redirectHost: new URL(params.redirectUri).host,
      },
      new URL(params.redirectUri).origin,
    );
  }

  /** Called by the consent POST once the user supplied a valid connect code. */
  public completeConsent(claims: ConsentClaims, grant: ConsentGrant): string {
    const code = this.codes.issue({
      blobId: grant.blobId,
      blobKey: grant.blobKey,
      clientId: claims.clientId,
      scopes: claims.scopes,
      resource: claims.resource,
      redirectUri: claims.redirectUri,
      codeChallenge: claims.codeChallenge,
    });
    if (code === undefined) {
      throw new ServerError('Too many pending authorizations');
    }
    return code;
  }

  public challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    const grant = this.codes.claim(authorizationCode, client.client_id);
    if (grant === undefined) {
      return Promise.reject(new InvalidGrantError('Invalid or expired authorization code'));
    }
    return Promise.resolve(grant.codeChallenge);
  }

  public async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const grant = this.codes.redeem(authorizationCode);
    if (grant?.clientId !== client.client_id) {
      throw new InvalidGrantError('Invalid or expired authorization code');
    }
    if (redirectUri !== undefined && redirectUri !== grant.redirectUri) {
      throw new InvalidGrantError('redirect_uri does not match the authorization request');
    }
    this.assertResource(resource);
    return this.issueTokens(grant);
  }

  public async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    let subject: TokenSubject;
    try {
      subject = await verifyRefreshTokenClaims(refreshToken);
    } catch {
      throw new InvalidGrantError('Invalid or expired refresh token');
    }
    if (subject.clientId !== client.client_id) {
      throw new InvalidGrantError('Refresh token was issued to another client');
    }
    this.assertResource(resource);
    if (scopes !== undefined && !scopes.every((s) => subject.scopes.includes(s))) {
      throw new InvalidScopeError('Cannot widen the scopes of a refresh token');
    }
    return this.issueTokens({ ...subject, scopes: scopes ?? subject.scopes });
  }

  public async verifyAccessToken(token: string): Promise<AuthInfo> {
    try {
      const claims = await verifyAccessTokenClaims(token);
      return {
        token,
        clientId: claims.clientId,
        scopes: claims.scopes,
        expiresAt: claims.expiresAt,
        resource: new URL(claims.resource),
        extra: { blobId: claims.blobId, blobKey: claims.blobKey },
      };
    } catch {
      throw new InvalidTokenError('Invalid or expired access token');
    }
  }

  private assertResource(resource: URL | undefined): void {
    if (
      resource !== undefined &&
      normalizeResource(resource) !== normalizeResource(this.resourceUrl)
    ) {
      throw new InvalidTargetError('Unknown resource');
    }
  }

  /** Refresh tokens rotate: every exchange yields a fresh pair with a new 30 day lifetime. */
  private async issueTokens(subject: TokenSubject): Promise<OAuthTokens> {
    return {
      access_token: await issueAccessToken(subject),
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: await issueRefreshToken(subject),
      scope: subject.scopes.join(' '),
    };
  }
}
