import 'dotenv/config';
import { DEFAULT_ADD_SHARE_MAX_PER_HOUR } from './shares/add-share-rate-limit.js';
import { parseAllowedShareHosts } from './security/allowed-hosts.js';
import { DEFAULT_MAX_BLOB_BYTES, DEFAULT_MAX_SHARES } from './vault/seal.js';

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

/** Reads a whole number from the environment; unset or empty gives the default. */
function intFromEnv(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name} must be a whole number >= ${min}`);
  }
  return value;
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
  /** habits-server pre-filled on the /friend page. */
  defaultHabitsServer: process.env['DEFAULT_HABITS_SERVER'] ?? 'https://habits.improvemess.com',
  /** Minimum seconds between two inbox runs (grants from friends) per vault. */
  inboxThrottleSeconds: intFromEnv('INBOX_THROTTLE_SECONDS', 60, 0),
  /** Directory of the encrypted per-user vault files. */
  dataDir: process.env['DATA_DIR'] ?? './data',
  /** Number of reverse proxies in front of the server (Express `trust proxy`), for rate limiting. */
  trustProxy: parseInt(process.env['TRUST_PROXY'] ?? '0', 10),
  /** Most shares one vault may hold. */
  maxSharesPerBlob: intFromEnv('MAX_SHARES_PER_BLOB', DEFAULT_MAX_SHARES, 1),
  /** Largest sealed vault in bytes. */
  maxBlobBytes: intFromEnv('MAX_BLOB_BYTES', DEFAULT_MAX_BLOB_BYTES, 1024),
  /** `add_share` attempts per vault and hour (MCP tool and web API together). */
  addShareMaxPerHour: intFromEnv('ADD_SHARE_MAX_PER_HOUR', DEFAULT_ADD_SHARE_MAX_PER_HOUR, 1),
  /** Vaults unused for this many days are deleted; 0 disables the cleanup. */
  blobRetentionDays: intFromEnv('BLOB_RETENTION_DAYS', 365, 0),
  /** Hours between cleanup runs. */
  cleanupIntervalHours: intFromEnv('CLEANUP_INTERVAL_HOURS', 24, 1),
};
