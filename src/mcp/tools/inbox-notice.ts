import type { InboxProblemReason, InboxReport, InboxService } from '../../inbox/inbox-service.js';
import { SCOPE_MANAGE } from '../../oauth/scopes.js';
import { hasMcpScope } from '../auth-context.js';
import type { VaultBlob } from '../../shares/share-management.js';
import { FRIEND_PAGE } from './wording.js';

/** Why a shared habit did not arrive; `who` is the friend's name or "your friend". */
const PROBLEM_TEXT: Record<InboxProblemReason, (who: string) => string> = {
  'server-unavailable': () => 'the server could not be reached',
  'unknown-friend': () =>
    `it came from someone you have not accepted as a friend. Check ${FRIEND_PAGE}`,
  unverified: (who) => `it could not be verified as coming from ${who}`,
  'invalid-grant': () => 'it could not be opened',
  'older-grant': () => 'a newer version of it is already there',
  limit: () => 'your list of shared habits is full, remove one first',
  'already-redeemed': (who) => `it was already used, ask ${who} to share it again`,
  expired: (who) => `it waited too long, ask ${who} to share it again`,
  'friendship-ended': () => 'the friendship ended',
  'share-ended': (who) => `${who} stopped sharing it`,
  'key-rotated': (who) =>
    `${who} changed its key meanwhile, it should arrive again with the next call`,
  'redeem-failed': () => 'it could not be fetched, this is tried again later',
  'save-failed': (who) => `it could not be saved, ask ${who} to share it again`,
};

/** A short, key-free summary of a run, or `undefined` if there is nothing to tell. */
export function describeInboxReport(report: InboxReport): string | undefined {
  const lines: string[] = [];
  for (const a of report.added) {
    const who = a.friend ?? 'A friend';
    const which = a.label === undefined ? `share id ${a.shareId}` : `"${a.label}"`;
    lines.push(
      a.outcome === 'added'
        ? `${who} shared a new habit with you (${which}).`
        : `${who} shared a habit again, it can be read with the new key (${which}).`,
    );
  }
  for (const p of report.problems) {
    if (p.reason === 'server-unavailable') {
      lines.push(`Could not look for newly shared habits on ${p.serverHost}: it did not answer.`);
      continue;
    }
    const what = p.count === 1 ? 'A shared habit' : `${p.count} shared habits`;
    const from = p.friend === undefined ? '' : ` from ${p.friend}`;
    const why = PROBLEM_TEXT[p.reason](p.friend ?? 'your friend');
    lines.push(`${what}${from} did not arrive: ${why}.`);
  }
  return lines.length === 0 ? undefined : lines.join('\n');
}

/**
 * Applies waiting grants at the start of a tool call, but only for a token with the
 * `habits-share:manage` scope: redeeming adds to the vault, which a read-only client must not do.
 * Never throws: a failing inbox must not break the tool the user asked for.
 */
export async function inboxNotice(
  inbox: InboxService,
  blob: VaultBlob,
): Promise<string | undefined> {
  if (!hasMcpScope(SCOPE_MANAGE)) {
    return undefined;
  }
  try {
    return describeInboxReport(await inbox.process(blob));
  } catch {
    return undefined;
  }
}
