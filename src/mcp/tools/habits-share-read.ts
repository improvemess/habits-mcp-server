import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  DecryptionFailedError,
  ShareAccessError,
  toTsv,
  tsvCell,
  type HabitEntryItem,
  type HabitListItem,
  type HabitOverviewService,
  type ShareConfig,
} from '@improvemess/lib-habits-share';
import { redactSecrets, toShareConfigs } from '../../habits/overview.js';
import { SCOPE_MANAGE, SCOPE_READ } from '../../oauth/scopes.js';
import { openVault, VaultDecryptError, type VaultLimits } from '../../vault/seal.js';
import type { VaultStore } from '../../vault/vault-store.js';
import type { InboxService } from '../../inbox/inbox-service.js';
import { hasMcpScope, requireMcpBlob, requireMcpScope } from '../auth-context.js';
import { inboxNotice } from './inbox-notice.js';
import { FRIEND_PAGE, NOTHING_SHARED } from './wording.js';

const DEFAULT_LIST_FIELDS: (keyof HabitListItem)[] = [
  'shareId',
  'label',
  'sharedBy',
  'status',
  'name',
  'currentStatus',
  'currentStreakDays',
];
/** What the tools know about a shared habit when they tell the user about a problem with it. */
interface Subject {
  shareId: string;
  label: string;
  name?: string | undefined;
  sharedBy?: string | undefined;
}

type Mapped = { status: 'revoked' | 'stale-key'; advice: (subject: Subject) => string };

/** `"Running" from Anna (share id x)`; without a name the id alone says which one is meant. */
function describeSubject({ shareId, label, name, sharedBy }: Subject): string {
  const title = name ?? (label === shareId ? undefined : label);
  const what = title === undefined ? 'A shared habit' : `"${title}"`;
  const from = sharedBy === undefined ? '' : ` from ${sharedBy}`;
  return `${what}${from} (share id ${shareId})`;
}

const REVOKED: Mapped = {
  status: 'revoked',
  advice: (subject) =>
    `${describeSubject(subject)} is no longer shared with you. Remove it with remove_share.`,
};

const SHARE_AGAIN: Mapped = {
  status: 'stale-key',
  advice: (subject) =>
    `${describeSubject(subject)} cannot be opened anymore. Ask ` +
    `${subject.sharedBy ?? 'the person who shared it'} to share it with this assistant again, ` +
    `in the app. If you are not friends there yet, set that up first: ${FRIEND_PAGE}`,
};

/** Maps the typed lib failure reason to the status shown to the LLM. */
function mapFailure(reason: string | undefined): Mapped | undefined {
  switch (reason) {
    case 'access-revoked':
      return REVOKED;
    case 'stale-key':
    case 'reader-expired':
      return SHARE_AGAIN;
    case undefined:
    default:
      return undefined;
  }
}

/** Without the read scope nothing is fetched or decrypted: only what the vault itself holds. */
const STORED_FIELDS = ['shareId', 'label', 'sharedBy', 'serverHost', 'addedAt'];

const DEFAULT_ENTRY_FIELDS: (keyof HabitEntryItem)[] = ['date', 'state', 'value'];

const fieldsInput = z
  .array(z.string())
  .optional()
  .describe('Fields (columns) to return. Omit for a small default set.');

function text(
  message: string,
  isError = false,
): { content: { type: 'text'; text: string }[]; isError?: true } {
  return {
    content: [{ type: 'text', text: message }],
    ...(isError ? { isError: true as const } : {}),
  };
}

/** What the vault knows about a share besides its credentials, for optional columns. */
type Stored = Map<string, { serverHost: string; addedAt: string }>;

type Loaded = { shares: ShareConfig[]; stored: Stored } | { failure: ReturnType<typeof text> };

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

async function loadShares(vaultStore: VaultStore, limits?: VaultLimits): Promise<Loaded> {
  const { blobId, blobKey } = requireMcpBlob();
  const sealed = await vaultStore.get(blobId);
  if (sealed === undefined) {
    return { shares: [], stored: new Map() };
  }
  try {
    const doc = openVault(sealed, blobKey, blobId, limits);
    await vaultStore.touch(blobId);
    const stored: Stored = new Map(
      doc.shares.map((s) => [
        s.shareId,
        { serverHost: hostOf(s.serverBaseUrl), addedAt: s.addedAt },
      ]),
    );
    return { shares: toShareConfigs(doc), stored };
  } catch (err) {
    if (err instanceof VaultDecryptError) {
      return {
        failure: text(
          'The list of what is shared with you could not be decrypted. Connect this server again with your password.',
          true,
        ),
      };
    }
    throw err;
  }
}

export function registerReadTools(
  server: McpServer,
  deps: {
    vaultStore: VaultStore;
    habitOverview: HabitOverviewService;
    inbox: InboxService;
    limits?: VaultLimits;
  },
): void {
  server.registerTool(
    'habits_share_list',
    {
      title: 'List shared habits',
      description:
        'List the habits friends share with you, with who shared each one and a status summary ' +
        '(TSV). More fields: serverHost, addedAt, lastCheckInDate, completionRateLast30Days, ' +
        'unit. Status "revoked" means it is no longer shared with you, "stale-key" that it has ' +
        'to be shared again; the text below the table says what to do. Friends share habits ' +
        `after adding this assistant as a friend in the app: ${FRIEND_PAGE}`,
      inputSchema: { fields: fieldsInput },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ fields }) => {
      const canRead = hasMcpScope(SCOPE_READ);
      if (!canRead && !hasMcpScope(SCOPE_MANAGE)) {
        requireMcpScope(SCOPE_READ);
      }
      const notice = await inboxNotice(deps.inbox, requireMcpBlob());
      const loaded = await loadShares(deps.vaultStore, deps.limits);
      if ('failure' in loaded) {
        return loaded.failure;
      }
      const notices = notice === undefined ? [] : [notice];
      if (loaded.shares.length === 0) {
        return text([NOTHING_SHARED, ...notices].join('\n'));
      }
      let rows: Record<string, unknown>[];
      const advice: string[] = [];
      if (canRead) {
        const habits = await deps.habitOverview.listShares(loaded.shares);
        rows = habits.map((h) => {
          const mapped = mapFailure(h.errorReason);
          if (mapped !== undefined) {
            advice.push(mapped.advice(h));
          }
          return {
            ...h,
            ...loaded.stored.get(h.shareId),
            status: mapped?.status ?? h.status,
            error: h.error === undefined ? undefined : redactSecrets(h.error, loaded.shares),
          };
        });
      } else {
        rows = loaded.shares.map(({ shareId, label, sharedBy }) => ({
          shareId,
          label,
          sharedBy,
          ...loaded.stored.get(shareId),
        }));
      }
      const table = toTsv(rows, fields ?? (canRead ? DEFAULT_LIST_FIELDS : STORED_FIELDS));
      const extra = [...notices, ...advice];
      return {
        content: [
          { type: 'text' as const, text: table },
          ...(extra.length === 0 ? [] : [{ type: 'text' as const, text: extra.join('\n') }]),
        ],
      };
    },
  );

  server.registerTool(
    'habits_share_get_entries',
    {
      title: 'Read habit entries',
      description: 'Get the days and a status summary of one shared habit',
      inputSchema: {
        habit: z.string().describe('A share id or its label (see habits_share_list)'),
        since: z
          .number()
          .int()
          .optional()
          .describe('Only return entries with a higher revision than this'),
        fields: fieldsInput,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ habit, since, fields }) => {
      requireMcpScope(SCOPE_READ);
      const notice = await inboxNotice(deps.inbox, requireMcpBlob());
      const loaded = await loadShares(deps.vaultStore, deps.limits);
      if ('failure' in loaded) {
        return loaded.failure;
      }
      if (loaded.shares.length === 0) {
        return text([NOTHING_SHARED, ...(notice === undefined ? [] : [notice])].join('\n'), true);
      }
      let result;
      try {
        result = await deps.habitOverview.getEntries(loaded.shares, habit, since);
      } catch (err) {
        const mapped = mapFailure(
          err instanceof ShareAccessError
            ? err.reason
            : err instanceof DecryptionFailedError
              ? 'stale-key'
              : undefined,
        );
        if (mapped !== undefined) {
          const share = loaded.shares.find((s) => s.shareId === habit || s.label === habit);
          const subject = share ?? { shareId: habit, label: habit };
          return text(`status: ${mapped.status}. ${mapped.advice(subject)}`, true);
        }
        const detail =
          err instanceof Error ? redactSecrets(err.message, loaded.shares) : 'Unknown error';
        return text(`The shared habit could not be reached or opened: ${detail}`, true);
      }
      if (result === undefined) {
        return text('Unknown shared habit. See habits_share_list for the share ids.', true);
      }
      const summary = [
        'shareId\tlabel\tsharedBy\tstatus\trevision\tcurrentStatus\tlastCheckInDate\tcurrentStreakDays\tcompletionRateLast30Days',
        [
          result.shareId,
          result.label,
          tsvCell(result.sharedBy),
          result.status,
          result.revision,
          result.currentStatus,
          tsvCell(result.lastCheckInDate),
          result.currentStreakDays,
          result.completionRateLast30Days,
        ].join('\t'),
      ].join('\n');
      return {
        content: [
          { type: 'text' as const, text: summary },
          { type: 'text' as const, text: toTsv(result.entries, fields ?? DEFAULT_ENTRY_FIELDS) },
          ...(notice === undefined ? [] : [{ type: 'text' as const, text: notice }]),
        ],
      };
    },
  );
}
