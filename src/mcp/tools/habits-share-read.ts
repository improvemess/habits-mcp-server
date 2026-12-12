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
import { config } from '../../config.js';
import { redactSecrets, toShareConfigs } from '../../habits/overview.js';
import { SCOPE_READ } from '../../oauth/scopes.js';
import { openVault, VaultDecryptError, type VaultLimits } from '../../vault/seal.js';
import type { VaultStore } from '../../vault/vault-store.js';
import type { InboxService } from '../../inbox/inbox-service.js';
import { requireMcpBlob, requireMcpScope } from '../auth-context.js';
import { inboxNotice } from './inbox-notice.js';

const DEFAULT_LIST_FIELDS: (keyof HabitListItem)[] = [
  'shareId',
  'label',
  'sharedBy',
  'status',
  'name',
  'currentStatus',
  'currentStreakDays',
];
const ADVICE_REVOKED =
  'Access to this share was removed by the sharer. Remove the share with remove_share.';
const FRIEND_PAGE = new URL('/friend', config.publicBaseUrl).toString();
const ADVICE_STALE_KEY =
  'The share key is outdated or the reader access expired. Ask the sharer to share the habit ' +
  `with this server again, as a friend (friends link: ${FRIEND_PAGE}).`;

type Mapped = { status: string; advice: string };

/** Maps the typed lib failure reason to the status shown to the LLM. */
function mapFailure(reason: string | undefined): Mapped | undefined {
  switch (reason) {
    case 'access-revoked':
      return { status: 'revoked', advice: ADVICE_REVOKED };
    case 'stale-key':
    case 'reader-expired':
      return { status: 'stale-key', advice: ADVICE_STALE_KEY };
    case undefined:
    default:
      return undefined;
  }
}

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

type Loaded = { shares: ShareConfig[] } | { failure: ReturnType<typeof text> };

async function loadShares(vaultStore: VaultStore, limits?: VaultLimits): Promise<Loaded> {
  const { blobId, blobKey } = requireMcpBlob();
  const sealed = await vaultStore.get(blobId);
  if (sealed === undefined) {
    return { shares: [] };
  }
  try {
    const shares = toShareConfigs(openVault(sealed, blobKey, blobId, limits));
    await vaultStore.touch(blobId);
    return { shares };
  } catch (err) {
    if (err instanceof VaultDecryptError) {
      return {
        failure: text(
          'Your share vault could not be decrypted. Reconnect this server with your connect code.',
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
      description:
        'List the habits of every share shared with you, with a status summary (TSV). A share that cannot be read is listed with status "error"; "revoked" means the sharer removed your access (remove the share), "stale-key" means the key or reader access is outdated (ask the sharer to share again). The list is empty until a friend shares a habit with this server: add it as a friend in the Improvemess Habits app with a friends link from ' +
        `${FRIEND_PAGE}.`,
      inputSchema: { fields: fieldsInput },
    },
    async ({ fields }) => {
      requireMcpScope(SCOPE_READ);
      const notice = await inboxNotice(deps.inbox, requireMcpBlob());
      const loaded = await loadShares(deps.vaultStore, deps.limits);
      if ('failure' in loaded) {
        return loaded.failure;
      }
      const habits = await deps.habitOverview.listShares(loaded.shares);
      const advice = new Set<string>();
      const safe = habits.map((h) => {
        const mapped = mapFailure(h.errorReason);
        if (mapped !== undefined) {
          advice.add(`${h.shareId}: ${mapped.advice}`);
        }
        return {
          ...h,
          status: mapped?.status ?? h.status,
          error: h.error === undefined ? undefined : redactSecrets(h.error, loaded.shares),
        };
      });
      const table = text(toTsv(safe, fields ?? DEFAULT_LIST_FIELDS));
      const extra = [...(notice === undefined ? [] : [notice]), ...advice];
      if (extra.length === 0) {
        return table;
      }
      return {
        content: [...table.content, { type: 'text' as const, text: extra.join('\n') }],
      };
    },
  );

  server.registerTool(
    'habits_share_get_entries',
    {
      description: 'Get decrypted entries and a status summary for one share',
      inputSchema: {
        habit: z.string().describe('A share id or its label (see habits_share_list)'),
        since: z
          .number()
          .int()
          .optional()
          .describe('Only return entries with a higher revision than this'),
        fields: fieldsInput,
      },
    },
    async ({ habit, since, fields }) => {
      requireMcpScope(SCOPE_READ);
      const notice = await inboxNotice(deps.inbox, requireMcpBlob());
      const loaded = await loadShares(deps.vaultStore, deps.limits);
      if ('failure' in loaded) {
        return loaded.failure;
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
          return text(`status: ${mapped.status}. ${mapped.advice}`, true);
        }
        const detail =
          err instanceof Error ? redactSecrets(err.message, loaded.shares) : 'Unknown error';
        return text(`Share could not be reached or decrypted: ${detail}`, true);
      }
      if (result === undefined) {
        return text('Unknown share', true);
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
