import type { Response } from 'express';
import { applyPageSecurity, layout } from '../oauth/consent-page.js';

/**
 * The client script. Order matters and is tested: the fragment (which holds the share key) is read
 * and removed from the address bar via history.replaceState BEFORE any network request is made.
 * The invite only ever lives in the `pendingInvite` variable, never in storage or the DOM.
 */
const SCRIPT = String.raw`(function () {
  'use strict';
  var pendingInvite = '';
  var csrf = '';

  function extractInvite(hash) {
    var raw = hash.charAt(0) === '#' ? hash.slice(1) : hash;
    if (raw === '') { return ''; }
    if (raw.indexOf('invite=') === 0) { raw = raw.slice(7); }
    if (raw.indexOf('://') < 0) {
      try { raw = decodeURIComponent(raw); } catch (e) { return ''; }
    }
    return /^https?:\/\//i.test(raw) ? raw : '';
  }

  pendingInvite = extractInvite(window.location.hash);
  if (window.location.hash !== '') {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }

  var $ = function (id) { return document.getElementById(id); };
  var status = $('status');
  var loginSection = $('login');
  var manageSection = $('manage');

  function say(text, isError) {
    status.textContent = text;
    status.className = isError ? 'status error' : 'status';
    if (isError) { status.setAttribute('role', 'alert'); } else { status.removeAttribute('role'); }
  }

  function api(method, path, body) {
    var headers = { 'Content-Type': 'application/json' };
    if (csrf !== '') { headers['X-CSRF-Token'] = csrf; }
    return fetch(path, {
      method: method,
      headers: headers,
      credentials: 'same-origin',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      body: body === undefined ? undefined : JSON.stringify(body)
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        return { ok: res.ok, status: res.status, data: data };
      });
    });
  }

  function message(result, fallback) {
    return result.data && typeof result.data.message === 'string' ? result.data.message : fallback;
  }

  function inviteHost() {
    try { return new URL(pendingInvite).host; } catch (e) { return ''; }
  }

  function renderPending() {
    var has = pendingInvite !== '';
    $('pending').hidden = !has;
    $('invite-field').hidden = has;
    if (has) {
      $('pending-host').textContent = inviteHost();
    }
  }

  function show(loggedIn) {
    loginSection.hidden = loggedIn;
    manageSection.hidden = !loggedIn;
    renderPending();
    if (loggedIn) {
      $('manage-title').focus();
      loadShares();
    } else {
      $('code').focus();
    }
  }

  function loadShares() {
    return api('GET', '/shares/api/shares').then(function (r) {
      if (r.status === 401) { csrf = ''; show(false); say('Your session expired. Enter your connect code again.', true); return; }
      if (!r.ok) { say(message(r, 'The list could not be loaded.'), true); return; }
      var list = $('list');
      list.textContent = '';
      var shares = r.data.shares || [];
      $('empty').hidden = shares.length > 0;
      shares.forEach(function (share) {
        var li = document.createElement('li');
        var info = document.createElement('span');
        var name = share.label || 'Unnamed share';
        var added = share.addedAt ? new Date(share.addedAt).toLocaleDateString() : '';
        info.textContent = name + ' – ' + share.serverHost + (added ? ' – added ' + added : '');
        var button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Remove';
        button.setAttribute('aria-label', 'Remove ' + name);
        button.addEventListener('click', function () { removeShare(share.shareId, name); });
        li.appendChild(info);
        li.appendChild(button);
        list.appendChild(li);
      });
    });
  }

  function removeShare(shareId, name) {
    say('Removing...', false);
    api('DELETE', '/shares/api/shares/' + encodeURIComponent(shareId)).then(function (r) {
      if (r.ok) { say('Removed ' + name + '.', false); loadShares(); } else { say(message(r, 'Removing failed.'), true); }
    });
  }

  $('login-form').addEventListener('submit', function (event) {
    event.preventDefault();
    var input = $('code');
    var code = input.value;
    input.value = '';
    say('Checking...', false);
    api('POST', '/shares/api/login', { code: code }).then(function (r) {
      code = '';
      if (!r.ok) { say(message(r, 'That did not work.'), true); input.focus(); return; }
      csrf = r.data.csrf;
      say('Signed in. The session ends after 15 minutes.', false);
      show(true);
    });
  });

  $('add-form').addEventListener('submit', function (event) {
    event.preventDefault();
    var invite = pendingInvite;
    if (invite === '') {
      invite = $('invite').value.trim();
      $('invite').value = '';
    }
    if (invite === '') { say('Paste an invite link first.', true); $('invite').focus(); return; }
    var name = $('display-name').value.trim();
    var button = $('add-button');
    button.disabled = true;
    say('Adding the share...', false);
    api('POST', '/shares/api/shares', { inviteUrl: invite, displayName: name === '' ? undefined : name }).then(function (r) {
      invite = '';
      button.disabled = false;
      if (r.ok) {
        pendingInvite = '';
        $('display-name').value = '';
        renderPending();
        say(r.data && r.data.outcome === 'updated' ? 'Share updated with the new key.' : 'Share added.', false);
        loadShares();
      } else {
        if (r.status === 401) { csrf = ''; show(false); }
        say(message(r, 'Adding the share failed.'), true);
      }
    });
  });

  $('delete-ack').addEventListener('change', function () {
    $('delete-button').disabled = !$('delete-ack').checked;
  });

  $('delete-form').addEventListener('submit', function (event) {
    event.preventDefault();
    if (!$('delete-ack').checked) { return; }
    $('delete-button').disabled = true;
    say('Deleting...', false);
    api('DELETE', '/shares/api/blob', { confirm: true }).then(function (r) {
      $('delete-ack').checked = false;
      if (r.ok) {
        csrf = '';
        $('list').textContent = '';
        show(false);
        var notes = r.data && Array.isArray(r.data.notes) ? r.data.notes.join(' ') : '';
        say('All your shares were deleted from this server. ' + notes, false);
      } else {
        say(message(r, 'Deleting failed.'), true);
      }
    });
  });

  $('logout').addEventListener('click', function () {
    api('POST', '/shares/api/logout').then(function () {
      csrf = '';
      $('list').textContent = '';
      show(false);
      say('Signed out.', false);
    });
  });

  api('GET', '/shares/api/session').then(function (r) {
    if (r.ok && r.data.loggedIn === true) { csrf = r.data.csrf; show(true); } else { show(false); }
    if (pendingInvite !== '') { say('An invite link was received. Sign in with your connect code to add it.', false); }
  });
})();`;

const BODY = `<h1>Add a shared habit list</h1>
<p><strong>How this works.</strong> This server acts like a <em>friend</em> of the people who shared
habits with you: it holds the share key and can read your shared habits while a request is
processed, as can the operator of this server. See the <a href="/docs/privacy">privacy and trust
model</a>.</p>
<p>This page keeps the invite link out of your chat. The part after <code>#</code> in the address
never leaves your browser, is removed from the address bar immediately and is sent only to this
server, over the API, when you add the share.</p>
<p id="status" class="status" aria-live="polite"></p>
<section id="login" hidden>
<h2>Sign in</h2>
<form id="login-form" autocomplete="off">
<label for="code">Connect code</label>
<input id="code" type="password" required maxlength="200" autocomplete="off" spellcheck="false">
<button type="submit">Sign in</button>
</form>
</section>
<section id="manage" hidden>
<h2 id="manage-title" tabindex="-1">Your shares</h2>
<p id="empty" hidden>You have not added any share yet.</p>
<ul id="list" class="shares"></ul>
<h3>Add a share</h3>
<p id="pending" hidden>An invite link from <strong id="pending-host"></strong> is ready to be added.</p>
<form id="add-form" autocomplete="off">
<div id="invite-field">
<label for="invite">Invite link</label>
<input id="invite" type="password" maxlength="2048" autocomplete="off" spellcheck="false">
</div>
<label for="display-name">Name for this share (optional)</label>
<input id="display-name" type="text" maxlength="100" autocomplete="off">
<button id="add-button" type="submit">Add share</button>
</form>
<p><button id="logout" type="button">Sign out</button></p>
<h3>Delete all my data</h3>
<form id="delete-form" autocomplete="off">
<p class="error"><strong>Warning: this cannot be undone.</strong> It permanently deletes your whole
share list, including every share key and reader token, from this server. If you connected this
server as a friend in the Habits app, it first ends those friendships and removes its device key on
the habits-server. To read those shares again you would have to ask your friends to share again. Your connect code keeps working but
finds an empty list.</p>
<label><input id="delete-ack" type="checkbox"> I understand that all my shares will be deleted for good.</label>
<button id="delete-button" type="submit" disabled>Delete all my shares</button>
</form>
</section>
<noscript><p class="error">This page needs JavaScript to keep the invite link out of server logs.</p></noscript>`;

/** GET /shares/add: static HTML; the response never depends on the (never transmitted) fragment. */
export function renderSharesPage(res: Response): void {
  const nonce = applyPageSecurity(res, undefined, { scripts: true });
  res.send(layout(nonce, 'Add a share', BODY, SCRIPT));
}
