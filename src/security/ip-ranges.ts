import { isIPv4, isIPv6 } from 'node:net';

/** [network, prefix length] pairs for IPv4 ranges that are never reachable public hosts. */
const BLOCKED_V4: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8], // "this" network
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata (169.254.169.254)
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + broadcast
];

function v4ToNumber(address: string): number {
  return address.split('.').reduce((acc, part) => acc * 256 + Number.parseInt(part, 10), 0) >>> 0;
}

function inRange(value: number, network: string, bits: number): boolean {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (value & mask) >>> 0 === (v4ToNumber(network) & mask) >>> 0;
}

function isBlockedV4Number(value: number): boolean {
  return BLOCKED_V4.some(([network, bits]) => inRange(value, network, bits));
}

/** Expands an IPv6 address to eight 16-bit groups, or undefined if it cannot be parsed. */
function parseV6(address: string): number[] | undefined {
  let text = address;
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    if (!isIPv4(tail)) {
      return undefined;
    }
    const n = v4ToNumber(tail);
    text = `${text.slice(0, lastColon + 1)}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) {
    return undefined;
  }
  const head = halves[0] === '' || halves[0] === undefined ? [] : halves[0].split(':');
  const rest = halves[1] === '' || halves[1] === undefined ? [] : halves[1].split(':');
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) {
    return undefined;
  }
  const groups = [...head, ...Array<string>(fill).fill('0'), ...rest].map((g) =>
    Number.parseInt(g, 16),
  );
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : undefined;
}

function isBlockedV6(groups: readonly number[]): boolean {
  const g = (i: number): number => groups[i] ?? 0;
  const embeddedV4 = (): number => ((g(6) << 16) | g(7)) >>> 0;
  const zeros = (from: number, to: number): boolean => groups.slice(from, to).every((x) => x === 0);

  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d, incl. :: and ::1)
  if (zeros(0, 5) && (g(5) === 0xffff || g(5) === 0)) {
    return g(5) === 0 ? true : isBlockedV4Number(embeddedV4());
  }
  // NAT64 64:ff9b::/96 embeds an IPv4 address
  if (g(0) === 0x64 && g(1) === 0xff9b && zeros(2, 6)) {
    return isBlockedV4Number(embeddedV4());
  }
  // Only global unicast 2000::/3 is allowed, minus special-purpose blocks
  if ((g(0) & 0xe000) !== 0x2000) {
    return true; // covers fc00::/7, fe80::/10, fec0::/10, ff00::/8, 100::/64, ...
  }
  if (g(0) === 0x2001 && g(1) < 0x200) {
    return true; // 2001::/23 (Teredo, benchmarking, ORCHID, ...)
  }
  if (g(0) === 0x2001 && g(1) === 0xdb8) {
    return true; // documentation
  }
  if (g(0) === 0x2002) {
    return true; // 6to4
  }
  return g(0) === 0x3fff && (g(1) & 0xf000) === 0; // documentation
}

/** True if the address is not a plain public unicast address (or cannot be parsed). */
export function isBlockedAddress(address: string): boolean {
  if (isIPv4(address)) {
    return isBlockedV4Number(v4ToNumber(address));
  }
  if (isIPv6(address)) {
    const groups = parseV6(address);
    return groups === undefined ? true : isBlockedV6(groups);
  }
  return true;
}
