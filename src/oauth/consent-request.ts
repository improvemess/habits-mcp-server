import { z } from 'zod';
import { openToken, sealToken } from './token-codec.js';

const CONSENT_REQUEST_TTL_SECONDS = 15 * 60;

const consentClaimsSchema = z.object({
  clientId: z.string(),
  clientName: z.string().optional(),
  redirectUri: z.string(),
  codeChallenge: z.string(),
  state: z.string().optional(),
  scopes: z.array(z.string()),
  resource: z.string(),
  /** Double-submit CSRF nonce: must equal the value of the consent cookie. */
  csrf: z.string().min(16),
  /** The connect code offered by the "create new" option; only ever inside this encrypted token. */
  newCode: z.string(),
});

export type ConsentClaims = z.infer<typeof consentClaimsSchema>;

/**
 * The state of an authorization request, carried through the consent form as an encrypted token
 * so the server keeps nothing (not even the freshly generated connect code) between the two steps.
 */
export function sealConsentRequest(claims: ConsentClaims): Promise<string> {
  return sealToken('consent', claims, CONSENT_REQUEST_TTL_SECONDS);
}

/** Returns undefined for any invalid, tampered or expired token. */
export async function openConsentRequest(token: string): Promise<ConsentClaims | undefined> {
  try {
    return consentClaimsSchema.parse(await openToken('consent', token));
  } catch {
    return undefined;
  }
}
