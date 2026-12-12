import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  DecryptionFailedError,
  InvalidDateRangeError,
  ShareAccessError,
  toTsv,
  tsvCell,
  type HabitEntryItem,
  type HabitListItem,
  type HabitOverviewService,
  type ShareConfig,
} from '@improvemess/lib-habits-share';
import { findHabit, type HabitSearch } from '../../habits/find-habit.js';
import { CARD_META_KEY, habitCard } from '../apps/card-data.js';
import { CARD_TOOL_META, registerHabitCard } from '../apps/habit-card.js';
import { redactSecrets, toShareConfigs, type HabitDetails } from '../../habits/overview.js';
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

const UNKNOWN_HABIT = 'Unknown shared habit. See habits_share_list for what is shared.';

/** Names and texts come from friends: no tabs or line breaks inside a table. */
function cellText(value: unknown): string {
  return tsvCell(value).replace(/\s+/g, ' ');
}

function summaryTable(result: HabitDetails): string {
  const meta = result.metadata;
  const columns: Record<string, unknown> = {
    shareId: result.shareId,
    label: result.label,
    sharedBy: result.sharedBy,
    status: result.status,
    revision: result.revision,
    currentStatus: result.currentStatus,
    lastCheckInDate: result.lastCheckInDate,
    currentStreakDays: result.currentStreakDays,
    completionRateLast30Days: result.completionRateLast30Days,
    name: meta?.name,
    type: meta?.type,
    unit: meta?.unit,
    target: meta?.target,
    targetType: meta?.targetType,
    targetUpper: meta?.targetUpper,
    frequency:
      meta === undefined
        ? undefined
        : `${meta.frequencyNumerator} per ${meta.frequencyDenominator} days`,
  };
  return [Object.keys(columns).join('\t'), Object.values(columns).map(cellText).join('\t')].join(
    '\n',
  );
}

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

/** The answer when the habit the user means is not exactly one. */
function describeSearch(search: Exclude<HabitSearch, { kind: 'found' }>): ReturnType<typeof text> {
  if (search.kind === 'unknown-friend') {
    const friends =
      search.friends.length === 0
        ? 'No friend is known for what is shared.'
        : `Friends who share with you: ${search.friends.join(', ')}.`;
    return text(`No shared habit from a friend of that name. ${friends}`, true);
  }
  const table = toTsv(
    search.candidates.map((c) => ({
      shareId: c.shareId,
      name: cellText(c.name),
      sharedBy: cellText(c.sharedBy),
    })),
    ['shareId', 'name', 'sharedBy'],
  );
  return search.kind === 'several'
    ? text(`Several shared habits match. Call again with one of these share ids.\n${table}`)
    : text(`No shared habit matches. These are shared with you:\n${table}`, true);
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
  registerHabitCard(server);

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
      description:
        'Get the days of one shared habit, with its unit, target and status summary. Say which ' +
        'habit by its name, share id or label, and add the friend if several friends share one ' +
        'like it. If several habits match, the candidates are returned. Use from/to for a period ' +
        '("this week", "in November"); the summary (streak, completion rate) describes today, ' +
        'not the period. Days without a row have no entry.',
      inputSchema: {
        habit: z.string().min(1).max(200).describe('Habit name, share id or label'),
        friend: z.string().min(1).max(100).optional().describe('Name of the friend who shares it'),
        from: z.string().optional().describe('First day, YYYY-MM-DD (inclusive)'),
        to: z.string().optional().describe('Last day, YYYY-MM-DD (inclusive)'),
        fields: fieldsInput,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
      _meta: CARD_TOOL_META,
    },
    async ({ habit, friend, from, to, fields }) => {
      requireMcpScope(SCOPE_READ);
      const notice = await inboxNotice(deps.inbox, requireMcpBlob());
      const notices = notice === undefined ? [] : [{ type: 'text' as const, text: notice }];
      const loaded = await loadShares(deps.vaultStore, deps.limits);
      if ('failure' in loaded) {
        return loaded.failure;
      }
      if (loaded.shares.length === 0) {
        return text([NOTHING_SHARED, ...(notice === undefined ? [] : [notice])].join('\n'), true);
      }
      const search = await findHabit(deps.habitOverview, loaded.shares, habit, friend);
      if (search.kind !== 'found') {
        const answer = describeSearch(search);
        return { ...answer, content: [...answer.content, ...notices] };
      }
      const { shareId } = search.share;
      let result: HabitDetails | undefined;
      try {
        result = await deps.habitOverview.getEntries([search.share], shareId, undefined, {
          from,
          to,
        });
      } catch (err) {
        if (err instanceof InvalidDateRangeError) {
          return text(err.message, true);
        }
        const mapped = mapFailure(
          err instanceof ShareAccessError
            ? err.reason
            : err instanceof DecryptionFailedError
              ? 'stale-key'
              : undefined,
        );
        if (mapped !== undefined) {
          return text(`status: ${mapped.status}. ${mapped.advice(search.share)}`, true);
        }
        const detail =
          err instanceof Error ? redactSecrets(err.message, loaded.shares) : 'Unknown error';
        return text(`The shared habit could not be reached or opened: ${detail}`, true);
      }
      if (result === undefined) {
        return text(UNKNOWN_HABIT, true);
      }
      const { metadata } = result;
      return {
        ...(metadata === undefined
          ? {}
          : { _meta: { [CARD_META_KEY]: habitCard(result, metadata, Date.now(), to) } }),
        content: [
          { type: 'text' as const, text: summaryTable(result) },
          { type: 'text' as const, text: toTsv(result.entries, fields ?? DEFAULT_ENTRY_FIELDS) },
          ...notices,
        ],
      };
    },
  );
}
