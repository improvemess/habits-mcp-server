import type { Response } from 'express';
import { languageOf, texts } from '../i18n/language.js';
import { applyPageSecurity } from '../security.js';
import { escapeHtml } from '../ui/escape.js';
import { layout } from '../ui/layout.js';
import { card } from '../ui/components.js';
import { trustStatement } from './trust.js';

const REPOSITORY = 'https://github.com/improvemess/habits-mcp-server/blob/main/docs';

export function renderMessagePage(
  res: Response,
  status: number,
  page: 'requestExpired' | 'requestRejected',
): void {
  const nonce = applyPageSecurity(res);
  const t = texts(res.req)[page];
  res.status(status).send(
    layout(nonce, {
      lang: languageOf(res.req),
      title: t.title,
      body: card(`<p>${escapeHtml(t.text)}</p>`),
    }),
  );
}

export function renderPrivacyPage(res: Response): void {
  const nonce = applyPageSecurity(res);
  const t = texts(res.req);
  const link = (file: string, label: string): string =>
    `<p><a href="${REPOSITORY}/${file}" rel="noopener noreferrer">${label}</a></p>`;
  res.send(
    layout(nonce, {
      lang: languageOf(res.req),
      title: t.privacy.title,
      body:
        trustStatement(t) +
        card(`<ul>${t.privacy.points.map((p) => `<li>${p}</li>`).join('')}</ul>`) +
        card(link('privacy.md', t.privacy.full) + link('user-guide.md', t.privacy.guide)),
    }),
  );
}
