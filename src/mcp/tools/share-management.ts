import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { config } from '../../config.js';
import { SCOPE_MANAGE, SCOPE_READ } from '../../oauth/scopes.js';
import { AddShareRateLimitError } from '../../shares/add-share-rate-limit.js';
import { UnsafeShareHostError } from '../../security/unsafe-share-host-error.js';
import {
  AmbiguousShareError,
  InvalidInviteError,
  InviteConsumedError,
  InviteExpiredError,
  PersistFailedAfterRedeemError,
  ShareLimitError,
  ShareServerError,
  UnknownShareError,
} from '../../shares/share-management.js';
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

/** User-facing message for an expected failure. Never includes the invite URL, key or tokens. */
function describeError(error: unknown): string {
  if (
    error instanceof InvalidInviteError ||
    error instanceof InviteConsumedError ||
    error instanceof InviteExpiredError ||
    error instanceof ShareLimitError ||
    error instanceof ShareServerError ||
    error instanceof PersistFailedAfterRedeemError ||
    error instanceof UnknownShareError ||
    error instanceof AmbiguousShareError ||
    error instanceof AddShareRateLimitError ||
    error instanceof UnsafeShareHostError
  ) {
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

/** `add_share`, `remove_share`, `list_shares` and `delete_all_shares`. */
export function registerShareManagementTools(server: McpServer, deps: ToolDeps): void {
  const addPage = new URL('/shares/add', config.publicBaseUrl).toString();

  server.registerTool(
    'add_share',
    {
      description:
        'Add a habit share from an invite link that a friend gave you. ' +
        'WARNING: the invite link contains the share key. Pasting it into this chat sends the key ' +
        'to the LLM provider. The safer way is to add the share on the web page ' +
        `${addPage} (the key then never passes through the chat). ` +
        'If the share is already in your list, the invite updates it with the new key (for example after the sharer rotated it). An invite link can be redeemed only once; if saving fails afterwards the sharer must ' +
        'create a new invite. Requires the habits-share:manage scope.',
      inputSchema: {
        inviteUrl: z
          .string()
          .min(1)
          .max(2000)
          .describe('The invite link, including the #k=... part'),
        displayName: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe('Name for this share, shown to the sharer and used as its label'),
      },
    },
    ({ inviteUrl, displayName }) =>
      guarded(async () => {
        requireMcpScope(SCOPE_MANAGE);
        const { share, outcome } = await deps.shares.addShare(
          requireMcpBlob(),
          inviteUrl,
          displayName,
        );
        return outcome === 'updated'
          ? `Share updated with the new key. The label was kept unless you gave a new name.\n${JSON.stringify(share)}`
          : `Share added.\n${JSON.stringify(share)}`;
      }),
  );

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
        return `Share removed.\n${JSON.stringify(removed)}`;
      }),
  );

  server.registerTool(
    'delete_all_shares',
    {
      description:
        'Permanently delete your whole share list from this server: every share key and reader ' +
        'token it holds. If this server is registered as a friend on a habits-server, its device ' +
        'key and friendships are removed there first. This cannot be undone; you would have to ask your friends for new invite ' +
        'links. Your connect code and tokens keep working but find an empty list. You must pass ' +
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
        'List your shares: share id, label, habits-server host and when it was added. Never ' +
        'shows keys or tokens. Requires the habits-share:read or habits-share:manage scope.',
      inputSchema: {},
    },
    () =>
      guarded(async () => {
        requireReadOrManage();
        const blob = requireMcpBlob();
        const notice = await inboxNotice(deps.inbox, blob);
        const shares = await deps.shares.listShares(blob);
        const list = shares.length === 0 ? 'No shares yet.' : JSON.stringify(shares);
        return notice === undefined ? list : `${notice}\n${list}`;
      }),
  );
}
