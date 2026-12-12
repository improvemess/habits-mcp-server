import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { config } from '../../config.js';
import { SCOPE_MANAGE, SCOPE_READ } from '../../oauth/scopes.js';
import {
  AmbiguousShareError,
  UnknownShareError,
  type ShareSummary,
} from '../../shares/share-management.js';
import { sharedByText } from '../../shares/shared-by.js';
import { VaultDecryptError, VaultLimitError } from '../../vault/seal.js';
import { requireMcpBlob, requireMcpScope } from '../auth-context.js';
import { describeDeregistration } from '../../identity/describe-deregistration.js';
import { inboxNotice } from './inbox-notice.js';
import type { ToolDeps } from './index.js';

interface ToolResult {
  [key: string]: unknown;
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

function text(value: string, isError = false): ToolResult {
  return { content: [{ type: 'text', text: value }], ...(isError ? { isError: true } : {}) };
}

/** User-facing message for an expected failure. Never includes keys or tokens. */
function describeError(error: unknown): string {
  if (error instanceof UnknownShareError || error instanceof AmbiguousShareError) {
    return error.message;
  }
  if (error instanceof VaultDecryptError) {
    return 'Your share list could not be decrypted. Reconnect with the correct connect code.';
  }
  if (error instanceof VaultLimitError) {
    return 'Your share list is full. Remove a share first.';
  }
  return 'Unexpected error.';
}

/** The share as the assistant sees it: the friend by name, not by friendship id. */
function toolShare({ friend, ...share }: ShareSummary): object {
  const sharedBy = sharedByText(friend);
  return sharedBy === undefined ? share : { ...share, sharedBy };
}

async function guarded(run: () => Promise<string>): Promise<ToolResult> {
  try {
    return text(await run());
  } catch (error) {
    if (error instanceof McpError) {
      throw error;
    }
    return text(describeError(error), true);
  }
}

function requireReadOrManage(): void {
  try {
    requireMcpScope(SCOPE_READ);
  } catch {
    requireMcpScope(SCOPE_MANAGE);
  }
}

/** `remove_share`, `list_shares` and `delete_all_shares`. Shares are added by grants from friends. */
export function registerShareManagementTools(server: McpServer, deps: ToolDeps): void {
  const friendPage = new URL('/friend', config.publicBaseUrl).toString();
  const howToAdd =
    'To get shares, add this server as a friend in the Improvemess Habits app with a friends ' +
    `link from ${friendPage} and share habits to it.`;

  server.registerTool(
    'remove_share',
    {
      description:
        'Remove a share from your list by share id or label. Forgets the share key on this ' +
        'server. Requires the habits-share:manage scope.',
      inputSchema: {
        share: z.string().min(1).max(200).describe('Share id (see list_shares) or exact label'),
      },
    },
    ({ share }) =>
      guarded(async () => {
        requireMcpScope(SCOPE_MANAGE);
        const removed = await deps.shares.removeShare(requireMcpBlob(), share);
        return `Share removed.\n${JSON.stringify(toolShare(removed))}`;
      }),
  );

  server.registerTool(
    'delete_all_shares',
    {
      description:
        'Permanently delete your whole share list from this server: every share key and reader ' +
        'token it holds. If this server is registered as a friend on a habits-server, its device ' +
        'key and friendships are removed there first. This cannot be undone; your friends would have to share their habits with this server ' +
        'again. Your connect code and tokens keep working but find an empty list. You must pass ' +
        'confirm=true. Requires the habits-share:manage scope.',
      inputSchema: {
        confirm: z.boolean().describe('Must be true to confirm the irreversible deletion'),
      },
    },
    ({ confirm }) =>
      guarded(async () => {
        requireMcpScope(SCOPE_MANAGE);
        if (!confirm) {
          return 'Nothing was deleted. Pass confirm=true to delete all your shares permanently.';
        }
        const report = await deps.shares.deleteAll(requireMcpBlob());
        return [
          'All your shares were deleted from this server.',
          ...describeDeregistration(report),
        ].join('\n');
      }),
  );

  server.registerTool(
    'list_shares',
    {
      description:
        'List your shares: share id, label, who shared it, habits-server host and when it was ' +
        'added. Never ' +
        `shows keys or tokens. ${howToAdd} Requires the habits-share:read or ` +
        'habits-share:manage scope.',
      inputSchema: {},
    },
    () =>
      guarded(async () => {
        requireReadOrManage();
        const blob = requireMcpBlob();
        const notice = await inboxNotice(deps.inbox, blob);
        const shares = await deps.shares.listShares(blob);
        const list =
          shares.length === 0
            ? `No shares yet. ${howToAdd}`
            : JSON.stringify(shares.map(toolShare));
        return notice === undefined ? list : `${notice}\n${list}`;
      }),
  );
}
