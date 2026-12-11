import { randomBytes } from 'node:crypto';
import type { TokenSubject } from './tokens.js';

const CODE_TTL_MS = 5 * 60 * 1000;
const MAX_PENDING_CODES = 10_000;

export interface AuthCodeGrant extends TokenSubject {
  redirectUri: string;
  codeChallenge: string;
}

interface Entry {
  grant: AuthCodeGrant;
  expiresAt: number;
  /** Set once the PKCE challenge was handed out: from then on the code is spent. */
  claimed: boolean;
}

/**
 * Authorization codes live in memory only: they carry the `blobKey`, so they are never persisted.
 * A code is single use and expires quickly; once its challenge has been looked up (the first step
 * of the token exchange) it cannot be used for another attempt, even if PKCE verification fails.
 */
export class AuthCodeStore {
  private readonly entries = new Map<string, Entry>();

  public issue(grant: AuthCodeGrant): string | undefined {
    this.purge();
    if (this.entries.size >= MAX_PENDING_CODES) {
      return undefined;
    }
    const code = randomBytes(32).toString('base64url');
    this.entries.set(code, { grant, expiresAt: Date.now() + CODE_TTL_MS, claimed: false });
    return code;
  }

  /** Marks the code as spent and returns its grant (for the PKCE check), or undefined. A code presented by another client is destroyed. */
  public claim(code: string, clientId: string): AuthCodeGrant | undefined {
    const entry = this.entries.get(code);
    if (entry === undefined || entry.claimed || entry.expiresAt < Date.now()) {
      return undefined;
    }
    if (entry.grant.clientId !== clientId) {
      this.entries.delete(code);
      return undefined;
    }
    entry.claimed = true;
    return entry.grant;
  }

  /** Completes the exchange of a previously claimed code; the code is gone afterwards. */
  public redeem(code: string): AuthCodeGrant | undefined {
    const entry = this.entries.get(code);
    this.entries.delete(code);
    if (entry === undefined || !entry.claimed || entry.expiresAt < Date.now()) {
      return undefined;
    }
    return entry.grant;
  }

  private purge(): void {
    const now = Date.now();
    for (const [code, entry] of this.entries) {
      if (entry.expiresAt < now) {
        this.entries.delete(code);
      }
    }
  }
}
