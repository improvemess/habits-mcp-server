import type { Language } from '../i18n/language.js';
import { escapeHtml } from './escape.js';
import { STYLES } from './styles.js';

export interface Page {
  lang: Language;
  title: string;
  /** Everything below the headline, as trusted HTML. */
  body: string;
  /** Replaces the plain headline, as trusted HTML. */
  heading?: string;
  script?: string;
}

export function layout(nonce: string, page: Page): string {
  const title = escapeHtml(page.title);
  return `<!doctype html>
<html lang="${page.lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${title}</title>
<style nonce="${nonce}">${STYLES}</style>
</head>
<body>
<main>
${page.heading ?? `<h1>${title}</h1>`}
${page.body}
</main>
${page.script === undefined ? '' : `<script nonce="${nonce}">\n${page.script}\n</script>`}
</body>
</html>`;
}
