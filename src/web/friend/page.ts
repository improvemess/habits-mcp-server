import type { Response } from 'express';
import {
  DEFAULT_ASSISTANT_NAME,
  MAX_ASSISTANT_NAME_LENGTH,
} from '../../identity/identity-service.js';
import type { Texts } from '../i18n/en.js';
import { languageOf, texts } from '../i18n/language.js';
import { trustStatement } from '../pages/trust.js';
import { USERNAME } from '../password-field.js';
import { applyPageSecurity } from '../security.js';
import { AI_AVATAR, banner, card, details } from '../ui/components.js';
import { escapeHtml } from '../ui/escape.js';
import { layout } from '../ui/layout.js';
import { friendScript } from './script.js';

const APP_RELEASES = 'https://github.com/improvemess/habits/releases/latest';

type Words = Texts['friend'];

function field(id: string, label: string, attributes: string): string {
  return `<div class="field"><label for="${id}">${label}</label><input id="${id}" ${attributes}></div>`;
}

function button(id: string, kind: string, label: string): string {
  return `<button id="${id}" class="btn ${kind}" type="button">${label}</button>`;
}

function heading(title: string): string {
  return `<h2 tabindex="-1">${title}</h2>`;
}

function view(name: string, html: string): string {
  return `<section id="view-${name}" hidden>${html}</section>`;
}

function steps(t: Words, current: number): string {
  const dots = [1, 2, 3]
    .map((n) => `<span class="dot${n <= current ? ' on' : ''}">${n}</span>`)
    .join('<i></i>');
  return `<div class="steps" role="img" aria-label="${t.step.replace('{n}', String(current))}">${dots}</div>`;
}

function landing(t: Words): string {
  return `<section id="landing" hidden>
${card(
  `<h2>${t.landingTitle}</h2><p>${t.landingText}</p>` +
    banner('ai', t.landingAi) +
    `<a id="app-link" class="btn primary" href="#">${t.openInApp}</a>` +
    `<a class="btn" href="${APP_RELEASES}" rel="noopener noreferrer">${t.getApp}</a>` +
    `<p id="landing-emojis" hidden>${t.landingEmojis}</p>` +
    `<p id="landing-fp-row">${t.safetyNumber}: <code id="landing-fp" class="digits"></code><span id="landing-compare">${t.landingCompare}</span></p>`,
)}
${button('landing-manage', 'text', t.landingManage)}
</section>`;
}

function login(t: Words): string {
  return view(
    'login',
    card(
      `${heading(t.signIn)}<form id="login-form">` +
        `<input type="text" name="username" autocomplete="username" value="${USERNAME}" class="visually-hidden" tabindex="-1" aria-hidden="true" readonly>` +
        field(
          'code',
          t.password,
          'type="password" required maxlength="200" autocomplete="current-password" spellcheck="false"',
        ) +
        `<button class="btn primary" type="submit">${t.signIn}</button></form>` +
        `<p class="small muted">${t.passwordHint}</p>`,
    ),
  );
}

/** Step 1: the friend link as a button for this phone and as a QR code for another screen. */
function add(t: Words): string {
  return view(
    'add',
    steps(t, 1) +
      heading(t.addTitle) +
      `<p>${t.addText}</p>` +
      `<p id="link-loading" class="muted center" role="status">${t.makingCode}</p>` +
      `<div id="link-failed" hidden>${banner('error', '<span id="link-error"></span>', 'alert')}${button('retry-link', 'primary', t.tryAgain)}</div>` +
      `<div id="link-result" hidden>` +
      `<div id="qr" class="qr" data-label="${t.qrLabel}"></div>` +
      `<a id="open-app" class="btn" href="#">${t.openInApp}</a>` +
      button('copy', 'text', t.copyLink) +
      `<p id="waiting" class="center small muted" role="status"></p>` +
      `<div id="link-warning" class="banner warn" role="alert" hidden>${t.emojiCheckLost}</div>` +
      details(t.details, `<p>${t.linkFingerprint}: <code id="link-fp" class="digits"></code></p>`) +
      `</div>` +
      card(
        field(
          'name',
          t.name,
          `type="text" maxlength="${MAX_ASSISTANT_NAME_LENGTH}" placeholder="${DEFAULT_ASSISTANT_NAME}" autocomplete="off"`,
        ) + button('use-name', '', t.useName),
      ) +
      `<p class="small muted">${t.noApp} <a href="${APP_RELEASES}" rel="noopener noreferrer">${t.getApp}</a></p>` +
      button('back', 'text', t.backToOverview),
  );
}

/**
 * Step 2, and the later comparison of an unchecked friend: seven emojis, or the safety number where
 * only that is possible. Answering is always the user's own click.
 */
function request(t: Words): string {
  return view(
    'request',
    `<div id="request-steps">${steps(t, 2)}</div>` +
      `<h2 id="request-title" tabindex="-1"></h2>` +
      `<p id="request-question"></p>` +
      `<div id="request-warning" class="banner error" role="alert" hidden></div>` +
      `<div id="request-reason" class="banner warn" role="status" hidden></div>` +
      `<div id="request-emoji-card" class="card"><ul id="request-emojis" class="emojis"></ul></div>` +
      `<div id="request-number-card" class="card"><code id="request-number" class="digits center"></code></div>` +
      `<details id="request-details"><summary>${t.details}</summary><p>${t.safetyNumber}: <code id="request-detail-number" class="digits"></code></p></details>` +
      `<p id="request-hint" class="small muted"></p>` +
      button('match', 'primary', t.match) +
      button('no-match', 'danger', t.noMatch) +
      button('later', 'text', t.later),
  );
}

/** Step 3: what to tap in the app; the first habit appears by itself. */
function share(t: Words): string {
  return view(
    'share',
    steps(t, 3) +
      heading(t.shareTitle) +
      banner('ok', `<strong>${t.connected}</strong>${t.shareIntro}`) +
      `<div id="share-unchecked" class="banner warn" hidden>${t.shareUnchecked}</div>` +
      card(
        `<ol class="list"><li>1. ${t.shareOpen}</li><li>2. ${t.shareTap}</li>` +
          `<li><span>3. <span id="share-name"></span></span></li></ol>`,
      ) +
      `<p id="share-waiting" role="status"></p>` +
      button('to-overview', '', t.toOverview),
  );
}

function overview(t: Words): string {
  return view(
    'overview',
    heading(t.overviewTitle) +
      `<p id="no-friends" class="muted">${t.noFriends}</p>` +
      `<div id="friends"></div>` +
      button('add-friend', '', t.addFriend),
  );
}

/** Rarely needed: another server (step 1), the identities, signing out and deleting everything. */
function advanced(t: Words, defaultServer: string): string {
  const server = field(
    'server',
    t.server,
    `type="text" maxlength="300" value="${escapeHtml(defaultServer)}" spellcheck="false" autocomplete="off"`,
  );
  return `<div id="advanced" hidden><details id="advanced-details"><summary>${t.advanced}</summary>
<div id="server-settings" hidden>${card(server + button('use-server', '', t.useServer))}</div>
<h3>${t.identities}</h3>
${card(`<p id="no-identities" class="muted">${t.noIdentities}</p><ul id="identities" class="list"></ul>`)}
${button('logout', '', t.signOut)}
<h3>${t.deleteTitle}</h3>
<form id="delete-form" autocomplete="off">
${banner('error', `<strong>${t.deleteWarning}</strong>${t.deleteText}`)}
<label class="check"><input id="delete-ack" type="checkbox"> <span>${t.deleteAck}</span></label>
<button id="delete-button" type="submit" disabled class="btn danger">${t.deleteButton}</button>
</form></details></div>`;
}

function body(all: Texts, defaultServer: string): string {
  const t = all.friend;
  return `<div id="status" class="banner info" role="status" aria-live="polite"></div>
<div id="offline" class="banner warn" role="alert" hidden>${all.client.offline}</div>
<div id="expiring" class="banner warn" role="alert" hidden><span id="expiring-text"></span> ${button('stay', 'inline', t.stay)}</div>
<div id="unavailable" class="banner warn" role="status" hidden></div>
<div id="failed-grant" class="banner error" role="alert" hidden>${all.client.failedGrant}</div>
${landing(t)}
<div id="app">
${view('loading', `<div role="status" aria-label="${t.loading}">${card('<span class="skeleton"></span><span class="skeleton short"></span>').repeat(2)}</div>`)}
${login(t)}
${add(t)}
${request(t)}
${share(t)}
${overview(t)}
${advanced(t, defaultServer)}
</div>
${trustStatement(all)}
<noscript>${banner('error', t.noScript)}</noscript>`;
}

/** GET /friend: static HTML apart from the default server; the fragment is only read client-side. */
export function renderFriendPage(res: Response, defaultServer: string): void {
  const nonce = applyPageSecurity(res, { script: true, api: true });
  const all = texts(res.req);
  res.send(
    layout(nonce, {
      lang: languageOf(res.req),
      title: all.friend.title,
      heading: `<div class="title-row">${AI_AVATAR}<h1>${all.friend.title}</h1></div>`,
      body: body(all, defaultServer),
      script: friendScript(all.client),
    }),
  );
}
