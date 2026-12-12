import type { InboxProblemReason, InboxReport, InboxService } from '../../inbox/inbox-service.js';
import { SCOPE_MANAGE } from '../../oauth/scopes.js';
import { hasMcpScope } from '../auth-context.js';
import type { VaultBlob } from '../../shares/share-management.js';

const PROBLEM_TEXT: Record<InboxProblemReason, string> = {
  'server-unavailable': 'the habits-server could not be reached',
  'unknown-friend': 'it came from someone who is not confirmed as a friend on the /friend page',
  unverified: 'its sender could not be verified against the pinned friend',
  'invalid-grant': 'it could not be opened',
  'older-grant': 'a newer key for this share is already stored',
  limit: 'your share list is full, remove a share first',
  'already-redeemed': 'it was already used, ask the sharer to share again',
  expired: 'it expired, ask the sharer to share again',
  'friendship-ended': 'the friendship ended',
  'share-ended': 'the share ended',
  'key-rotated': 'the sharer rotated the key meanwhile, a newer grant is expected',
  'redeem-failed': 'it could not be redeemed, it stays in the inbox',
  'save-failed': 'it was redeemed but could not be saved, ask the sharer to share the habit again',
};

/** A short, key-free summary of a run, or `undefined` if there is nothing to tell. */
export function describeInboxReport(report: InboxReport): string | undefined {
  const lines: string[] = [];
  for (const a of report.added) {
    const name = a.label ?? a.shareId;
    lines.push(
      a.outcome === 'added'
        ? `Added a new share from a friend: ${name} (${a.serverHost}).`
        : `Updated the key of the share ${name} (${a.serverHost}) from a new grant.`,
    );
  }
  for (const p of report.problems) {
    const times = p.count === 1 ? 'A grant' : `${p.count} grants`;
    lines.push(`${times} for ${p.serverHost} was skipped: ${PROBLEM_TEXT[p.reason]}.`);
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
