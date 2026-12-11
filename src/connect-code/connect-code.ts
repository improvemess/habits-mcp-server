/**
 * Connect codes: a random 128-bit secret shown to the user exactly once. It is turned into a
 * blobId + blobKey (see ../vault/derive.ts); the server NEVER persists or logs the code itself.
 *
 * Indistinguishability requirement: code that consumes a connect code must answer identically
 * (same status, same body, same timing class) for "malformed code", "unknown blob" and "wrong
 * code", so that a response never reveals whether a blob exists. `parseConnectCode` therefore
 * only returns `undefined` for every failure and never says why.
 *
 * Format: Crockford base32, 26 data characters (128 bits + 2 zero pad bits) followed by 4
 * checksum characters (first 20 bits of SHA-256 over the raw bytes), shown in six groups of five
 * separated by dashes.
 */
import { createHash, randomBytes } from 'node:crypto';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_BYTES = 16;
const DATA_CHARS = 26;
const CHECK_CHARS = 4;
const GROUP_SIZE = 5;

function encodeBase32(bytes: Uint8Array, chars: number): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET.charAt((value >>> (bits - 5)) & 31);
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) {
    out += ALPHABET.charAt((value << (5 - bits)) & 31);
  }
  return out.slice(0, chars);
}

function checksum(bytes: Uint8Array): string {
  const digest = createHash('sha256').update(bytes).digest();
  return encodeBase32(digest.subarray(0, 3), CHECK_CHARS);
}

function normalize(input: string): string {
  return input.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
}

function decodeData(chars: string): Uint8Array | undefined {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of chars) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) {
      return undefined;
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
    value &= (1 << bits) - 1;
  }
  // The remaining 2 pad bits must be zero, otherwise the encoding is not canonical.
  if (value !== 0) {
    return undefined;
  }
  return Uint8Array.from(out);
}

function group(text: string): string {
  const parts: string[] = [];
  for (let i = 0; i < text.length; i += GROUP_SIZE) {
    parts.push(text.slice(i, i + GROUP_SIZE));
  }
  return parts.join('-');
}

export function generateConnectCode(): string {
  const bytes = randomBytes(CODE_BYTES);
  return group(encodeBase32(bytes, DATA_CHARS) + checksum(bytes));
}

export function parseConnectCode(input: string): Uint8Array | undefined {
  if (input.length > 200) {
    return undefined;
  }
  const text = normalize(input);
  if (text.length !== DATA_CHARS + CHECK_CHARS) {
    return undefined;
  }
  const bytes = decodeData(text.slice(0, DATA_CHARS));
  if (bytes?.length !== CODE_BYTES) {
    return undefined;
  }
  return text.slice(DATA_CHARS) === checksum(bytes) ? bytes : undefined;
}
