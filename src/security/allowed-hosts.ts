/**
 * Parses `ALLOWED_SHARE_HOSTS` (comma separated host names, optionally `*.example.com`).
 * Empty or unset means "any public host".
 */
export function parseAllowedShareHosts(value: string | undefined): string[] {
  if (value === undefined) {
    return [];
  }
  return value
    .split(',')
    .map((entry) => entry.trim().toLowerCase().replace(/\.$/, ''))
    .filter((entry) => entry !== '');
}

export function isHostAllowed(host: string, allowed: readonly string[]): boolean {
  if (allowed.length === 0) {
    return true;
  }
  return allowed.some((entry) =>
    entry.startsWith('*.') ? host.endsWith(entry.slice(1)) : host === entry,
  );
}
