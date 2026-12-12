import type { Response } from 'express';
import {
  DEFAULT_ASSISTANT_NAME,
  MAX_ASSISTANT_NAME_LENGTH,
} from '../../identity/identity-service.js';
import type { Texts } from '../i18n/en.js';
import { languageOf, texts } from '../i18n/language.js';
import { trustStatement } from '../pages/trust.js';
import { applyPageSecurity } from '../security.js';
import { AI_AVATAR, banner, card } from '../ui/components.js';
import { escapeHtml } from '../ui/escape.js';
import { layout } from '../ui/layout.js';
import { USERNAME } from '../password-field.js';
import { friendScript } from './script.js';

function field(id: string, label: string, attributes: string): string {
  return `<div class="field"><label for="${id}">${label}</label><input id="${id}" ${attributes}></div>`;
}

function section(title: string, html: string): string {
  return `<h3>${title}</h3>${card(html)}`;
}

function list(id: string, emptyId: string, empty: string): string {
  return `<p id="${emptyId}" class="muted">${empty}</p><ul id="${id}" class="list"></ul>`;
}

function body(t: Texts['friend'], trust: string, defaultServer: string): string {
  return `${trust}
<div id="status" class="banner info" role="status" aria-live="polite"></div>
<section id="landing" hidden>
${card(
  `<h2>${t.landingTitle}</h2><p>${t.landingText}</p>` +
    `<a id="app-link" class="btn primary" href="#">${t.openInApp}</a>` +
    `<p id="landing-fp-row">${t.safetyNumber}: <code id="landing-fp" class="digits"></code>${t.landingCompare}</p>`,
)}
</section>
<section id="login" hidden>
${card(
  `<h2>${t.signIn}</h2><form id="login-form">` +
    `<input type="text" name="username" autocomplete="username" value="${USERNAME}" class="visually-hidden" tabindex="-1" aria-hidden="true" readonly>` +
    field(
      'code',
      t.password,
      'type="password" required maxlength="200" autocomplete="current-password" spellcheck="false"',
    ) +
    `<button class="btn primary" type="submit">${t.signIn}</button></form>`,
)}
</section>
<section id="manage" hidden>
<h2 id="manage-title" tabindex="-1">${t.linkTitle}</h2>
${card(
  `<form id="link-form" autocomplete="off">` +
    field(
      'server',
      t.server,
      `type="text" required maxlength="300" value="${escapeHtml(defaultServer)}" spellcheck="false"`,
    ) +
    field(
      'name',
      t.name,
      `type="text" maxlength="${MAX_ASSISTANT_NAME_LENGTH}" placeholder="${DEFAULT_ASSISTANT_NAME}"`,
    ) +
    `<p class="small muted">${t.nameHint}</p>` +
    `<button id="link-button" class="btn primary" type="submit">${t.createLink}</button></form>` +
    `<div id="link-result" hidden>` +
    `<div id="qr" class="qr" data-label="${t.qrLabel}" hidden></div>` +
    `<p class="small muted center">${t.linkExpires} <span id="link-expires"></span></p>` +
    field('link-text', t.linkText, 'type="text" readonly') +
    `<button id="copy" class="btn" type="button">${t.copyLink}</button>` +
    `<p>${t.linkFingerprint}: <code id="link-fp" class="digits"></code></p></div>`,
)}
${section(t.requests, `${list('requests', 'no-requests', t.noRequests)}<p class="small muted">${t.compareHint}</p>`)}
${section(t.friends, list('friends', 'no-friends', t.noFriends))}
${section(t.shares, list('list', 'no-shares', t.noShares))}
${section(t.identities, list('identities', 'no-identities', t.noIdentities))}
<p id="unavailable" class="muted" role="status"></p>
<button id="refresh" class="btn" type="button">${t.refresh}</button>
<button id="logout" class="btn text" type="button">${t.signOut}</button>
<h3>${t.deleteTitle}</h3>
<form id="delete-form" autocomplete="off">
${banner('error', `<strong>${t.deleteWarning}</strong>${t.deleteText}`)}
<label class="check"><input id="delete-ack" type="checkbox"> <span>${t.deleteAck}</span></label>
<button id="delete-button" type="submit" disabled class="btn danger">${t.deleteButton}</button>
</form>
</section>
<noscript>${banner('error', t.noScript)}</noscript>`;
}

/** GET /friend: static HTML apart from the default server; the fragment is only read client-side. */
export function renderFriendPage(res: Response, defaultServer: string): void {
  const nonce = applyPageSecurity(res, { script: true, api: true });
  const t = texts(res.req);
  res.send(
    layout(nonce, {
      lang: languageOf(res.req),
      title: t.friend.title,
      heading: `<div class="title-row">${AI_AVATAR}<h1>${t.friend.title}</h1></div>`,
      body: body(t.friend, trustStatement(t), defaultServer),
      script: friendScript(t.client),
    }),
  );
}
