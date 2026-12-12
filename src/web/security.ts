import { randomBytes } from 'node:crypto';
import type { Response } from 'express';
import helmet from 'helmet';

export interface PageSecurityOptions {
  /** A redirect target the page's form leads to: browsers apply `form-action` to it too. */
  formActionOrigin?: string;
  /** Allows the page's own nonced script. */
  script?: boolean;
  /** Allows that script to call this server's API. */
  api?: boolean;
}

/**
 * Strict per-response CSP: nothing external, styles and scripts only with this response's nonce.
 * Returns the nonce.
 */
export function applyPageSecurity(res: Response, options: PageSecurityOptions = {}): string {
  const nonce = randomBytes(16).toString('base64');
  const { formActionOrigin, script = false, api = false } = options;
  const own = api ? "'none'" : "'self'";
  helmet.contentSecurityPolicy({
    useDefaults: false,
    directives: {
      defaultSrc: ["'none'"],
      styleSrc: [`'nonce-${nonce}'`],
      ...(script ? { scriptSrc: [`'nonce-${nonce}'`] } : {}),
      ...(api ? { connectSrc: ["'self'"] } : {}),
      formAction: formActionOrigin === undefined ? [own] : ["'self'", formActionOrigin],
      baseUri: ["'none'"],
      frameAncestors: ["'none'"],
    },
  })(res.req, res, () => undefined);
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.vary('Accept-Language');
  return nonce;
}
