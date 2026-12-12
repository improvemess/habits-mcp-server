import { en, type Texts } from '../web/i18n/en.js';
import type { DeregistrationReport } from './identity-service.js';

/**
 * Plain-language lines about what the deletion did on habits-server: nothing when no identity was
 * registered, a success line per fully cleaned server and a warning where something is left. What
 * is left expires on habits-server on its own. English for the assistant unless `words` says else.
 */
export function describeDeregistration(
  report: DeregistrationReport,
  words: Texts['deregistration'] = en.deregistration,
): string[] {
  return report.servers.map((s) => {
    const left: string[] = [];
    if (s.friendshipsFailed > 0) {
      left.push(words.friendshipsLeft.replace('{count}', String(s.friendshipsFailed)));
    }
    if (!s.identityRemoved) {
      left.push(words.keyLeft);
    }
    const line =
      left.length === 0
        ? words.ended.replace('{count}', String(s.friendshipsRemoved))
        : words.left.replace('{left}', left.join(words.and));
    return line.replace('{host}', s.serverHost);
  });
}
