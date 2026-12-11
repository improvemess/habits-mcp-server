import 'dotenv/config';
import { parseAllowedShareHosts } from './security/allowed-hosts.js';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function parsePublicBaseUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('PUBLIC_BASE_URL must be an absolute URL');
  }
  if (url.search !== '' || url.hash !== '' || url.pathname !== '/') {
    throw new Error('PUBLIC_BASE_URL must be an origin only (no path, query or fragment)');
  }
  return url;
}

const publicBaseUrl = parsePublicBaseUrl(requireEnv('PUBLIC_BASE_URL'));

export const config = {
  port: parseInt(process.env['PORT'] ?? '3000', 10),
  /** Host names that invite links may point to; empty = any public host. */
  allowedShareHosts: parseAllowedShareHosts(process.env['ALLOWED_SHARE_HOSTS']),
  /** Source of the HKDF-derived key that encrypts every token this server issues. */
  jwtSecret: requireEnv('JWT_SECRET'),
  /** Public origin of this server (issuer of the OAuth tokens), without trailing slash. */
  publicBaseUrl,
  /** Directory of the encrypted per-user vault files. */
  dataDir: process.env['DATA_DIR'] ?? './data',
  /** Number of reverse proxies in front of the server (Express `trust proxy`), for rate limiting. */
  trustProxy: parseInt(process.env['TRUST_PROXY'] ?? '0', 10),
};
