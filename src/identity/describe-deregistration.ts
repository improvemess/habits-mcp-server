import type { DeregistrationReport } from './identity-service.js';

/**
 * Plain-language lines about what the deletion did on habits-server: nothing when no identity was
 * registered, a success line per fully cleaned server and a warning where something is left. What
 * is left expires on habits-server on its own.
 */
export function describeDeregistration(report: DeregistrationReport): string[] {
  const lines: string[] = [];
  for (const s of report.servers) {
    const left: string[] = [];
    if (s.friendshipsFailed > 0) {
      left.push(`${s.friendshipsFailed} friendship(s) could not be ended`);
    }
    if (!s.identityRemoved) {
      left.push('the device key could not be removed');
    }
    lines.push(
      left.length === 0
        ? `On ${s.serverHost}: ${s.friendshipsRemoved} friendship(s) ended and the device key removed.`
        : `On ${s.serverHost}: ${left.join(' and ')}. That server expires unused keys on its own.`,
    );
  }
  return lines;
}
