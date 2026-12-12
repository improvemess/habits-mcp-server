import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CARD_PAGE } from './card-page.js';

/** MCP Apps (`io.modelcontextprotocol/ui`): the UI resource of the habit card. */
const CARD_URI = 'ui://habits/habit-card.html';
const CARD_MIME_TYPE = 'text/html;profile=mcp-app';

/**
 * `_meta` of a tool whose result has a card. Hosts without MCP Apps ignore it. The flat key is the
 * deprecated form that older hosts read.
 */
export const CARD_TOOL_META = { ui: { resourceUri: CARD_URI }, 'ui/resourceUri': CARD_URI };

export function registerHabitCard(server: McpServer): void {
  // The card brings its own border.
  const meta = { ui: { prefersBorder: false } };
  server.registerResource(
    'habit_card',
    CARD_URI,
    { title: 'Shared habit card', mimeType: CARD_MIME_TYPE, _meta: meta },
    () => ({
      contents: [{ uri: CARD_URI, mimeType: CARD_MIME_TYPE, text: CARD_PAGE, _meta: meta }],
    }),
  );
}
