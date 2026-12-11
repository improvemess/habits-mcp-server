import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  toTsv,
  tsvCell,
  type HabitEntryItem,
  type HabitListItem,
  type HabitOverviewService,
  type ShareConfig,
} from '@improvemess/lib-habits-share';
import { redactSecrets, toShareConfig } from '../../habits/overview.js';
import { SCOPE_READ } from '../../oauth/scopes.js';
import { openShares, VaultDecryptError, type VaultLimits } from '../../vault/seal.js';
import type { VaultStore } from '../../vault/vault-store.js';
import { requireMcpBlob, requireMcpScope } from '../auth-context.js';

const DEFAULT_LIST_FIELDS: (keyof HabitListItem)[] = [
  'shareId',
  'label',
  'status',
  'name',
  'currentStatus',
  'currentStreakDays',
];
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
    const shares = openShares(sealed, blobKey, blobId, limits).map(toShareConfig);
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
  deps: { vaultStore: VaultStore; habitOverview: HabitOverviewService; limits?: VaultLimits },
): void {
  server.registerTool(
    'habits_share_list',
    {
      description:
        'List the habits of every share you added, with a status summary (TSV). A share that cannot be read is listed with status "error". The list is empty until you add shares (add_share tool or the web page).',
      inputSchema: { fields: fieldsInput },
    },
    async ({ fields }) => {
      requireMcpScope(SCOPE_READ);
      const loaded = await loadShares(deps.vaultStore, deps.limits);
      if ('failure' in loaded) {
        return loaded.failure;
      }
      const habits = await deps.habitOverview.listShares(loaded.shares);
      const safe = habits.map((h) => ({
        ...h,
        error: h.error === undefined ? undefined : redactSecrets(h.error, loaded.shares),
      }));
      return text(toTsv(safe, fields ?? DEFAULT_LIST_FIELDS));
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
      const loaded = await loadShares(deps.vaultStore, deps.limits);
      if ('failure' in loaded) {
        return loaded.failure;
      }
      let result;
      try {
        result = await deps.habitOverview.getEntries(loaded.shares, habit, since);
      } catch (err) {
        const detail =
          err instanceof Error ? redactSecrets(err.message, loaded.shares) : 'Unknown error';
        return text(`Share could not be reached or decrypted: ${detail}`, true);
      }
      if (result === undefined) {
        return text('Unknown share', true);
      }
      const summary = [
        'shareId\tlabel\tstatus\trevision\tcurrentStatus\tlastCheckInDate\tcurrentStreakDays\tcompletionRateLast30Days',
        [
          result.shareId,
          result.label,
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
        ],
      };
    },
  );
}
