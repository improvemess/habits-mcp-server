import type { Response } from 'express';
import { DEFAULT_ASSISTANT_NAME, MAX_ASSISTANT_NAME_LENGTH } from '../identity/identity-service.js';
import { applyPageSecurity, escapeHtml, layout } from '../oauth/consent-page.js';

/**
 * The client script. The page has two jobs:
 *
 * 1. Landing page of a friends link (`/friend#s=...&c=...&fp=...&v=1&kind=mcp`, form B of the spec): offers
 *    the link to the app. The fragment holds no secret and is read client-side only, so it never
 *    reaches a log. It is never sent to this server and never checked here (the code lives on the
 *    habits-server).
 * 2. After signing in with the connect code: create a friends link and QR code, confirm or
 *    decline friend requests (after comparing the fingerprint), remove friends, list and remove
 *    shares and delete all data.
 *
 * Everything dynamic is set with textContent or DOM calls; the QR code is built with
 * createElementNS from a path the server computed, never from markup.
 */
const SCRIPT = String.raw`(function () {
  'use strict';
  var csrf = '';
  var $ = function (id) { return document.getElementById(id); };
  var status = $('status');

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

  function expired() { csrf = ''; show(false); say('Your session expired. Enter your connect code again.', true); }

  // Landing: a friends link opened in the browser.
  (function landing() {
    var raw = window.location.hash.charAt(0) === '#' ? window.location.hash.slice(1) : '';
    if (raw === '') { return; }
    var p = new URLSearchParams(raw);
    var s = p.get('s'), c = p.get('c'), fp = p.get('fp'), v = p.get('v');
    if (!s || !c || !/^[A-Za-z0-9_-]{16,64}$/.test(c) || !/^https:\/\//i.test(s)) { return; }
    var q = new URLSearchParams();
    q.set('s', s);
    q.set('c', c);
    if (fp && /^[0-9]{60}$/.test(fp)) { q.set('fp', fp); }
    q.set('v', v && /^[0-9]{1,3}$/.test(v) ? v : '1');
    if (p.get('kind') === 'mcp') { q.set('kind', 'mcp'); }
    $('landing').hidden = false;
    $('app-link').href = 'improvemess-habits://friend?' + q.toString();
    if (fp && /^[0-9]{60}$/.test(fp)) {
      $('landing-fp').textContent = fp.replace(/(\d{5})(?=\d)/g, '$1 ');
    } else {
      $('landing-fp-row').hidden = true;
    }
  })();

  function show(loggedIn) {
    $('login').hidden = loggedIn;
    $('manage').hidden = !loggedIn;
    if (loggedIn) { $('manage-title').focus(); refresh(); loadShares(); } else { $('code').focus(); }
  }

  function drawQr(qr) {
    var holder = $('qr');
    holder.textContent = '';
    var ns = 'http://www.w3.org/2000/svg';
    var margin = 4;
    var total = qr.size + margin * 2;
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + total + ' ' + total);
    svg.setAttribute('width', '240');
    svg.setAttribute('height', '240');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'QR code of the friends link');
    var bg = document.createElementNS(ns, 'rect');
    bg.setAttribute('width', String(total));
    bg.setAttribute('height', String(total));
    bg.setAttribute('fill', '#fff');
    var path = document.createElementNS(ns, 'path');
    path.setAttribute('d', qr.path);
    path.setAttribute('transform', 'translate(' + margin + ' ' + margin + ')');
    path.setAttribute('fill', '#000');
    path.setAttribute('shape-rendering', 'crispEdges');
    svg.appendChild(bg);
    svg.appendChild(path);
    holder.appendChild(svg);
  }

  // The server sends fingerprints in groups of five digits, like the app shows them.
  function addFingerprint(parent, fingerprint) {
    var code = document.createElement('code');
    code.className = 'fingerprint';
    code.textContent = fingerprint;
    parent.appendChild(code);
  }

  function row(list, text, label, onClick, extra, fingerprint) {
    var li = document.createElement('li');
    var info = document.createElement('span');
    info.className = 'info';
    info.textContent = text;
    if (fingerprint) { addFingerprint(info, fingerprint); }
    li.appendChild(info);
    var actions = document.createElement('span');
    actions.className = 'actions';
    (extra || []).forEach(function (b) { actions.appendChild(b); });
    var button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.addEventListener('click', onClick);
    actions.appendChild(button);
    li.appendChild(actions);
    list.appendChild(li);
  }

  function loadShares() {
    return api('GET', '/shares/api/shares').then(function (r) {
      if (r.status === 401) { expired(); return; }
      if (!r.ok) { say(message(r, 'The shares could not be loaded.'), true); return; }
      var list = $('list');
      list.textContent = '';
      var shares = r.data.shares || [];
      $('no-shares').hidden = shares.length > 0;
      shares.forEach(function (share) {
        var name = share.name || share.label || 'Habit that cannot be read';
        var from = share.friend ? ' – from ' + (share.friend.name || 'a friend without a name') : '';
        var added = share.addedAt ? new Date(share.addedAt).toLocaleDateString() : '';
        row(list, name + from + ' – ' + share.serverHost + (added ? ' – added ' + added : ''), 'Remove', function () {
          api('DELETE', '/shares/api/shares/' + encodeURIComponent(share.shareId)).then(function (r2) {
            if (r2.ok) { say('Removed ' + name + '.', false); loadShares(); } else { say(message(r2, 'Removing failed.'), true); }
          });
        });
      });
    });
  }

  function refresh() {
    return api('GET', '/shares/api/friend/overview').then(function (r) {
      if (r.status === 401) { expired(); return; }
      if (!r.ok) { say(message(r, 'The friends could not be loaded.'), true); return; }
      var data = r.data;
      var ids = $('identities');
      ids.textContent = '';
      (data.identities || []).forEach(function (i) {
        var li = document.createElement('li');
        li.textContent = i.serverBaseUrl + ' – named "' + i.displayName + '" – fingerprint';
        addFingerprint(li, i.fingerprint);
        ids.appendChild(li);
      });
      $('no-identities').hidden = (data.identities || []).length > 0;
      var reqs = $('requests');
      reqs.textContent = '';
      (data.requests || []).forEach(function (req) {
        var name = req.displayName || 'Friend without a name';
        var ack = document.createElement('input');
        ack.type = 'checkbox';
        var ackLabel = document.createElement('label');
        ackLabel.className = 'ack';
        ackLabel.appendChild(ack);
        ackLabel.appendChild(document.createTextNode(' I compared this fingerprint with the app, it is identical.'));
        var accept = document.createElement('button');
        accept.type = 'button';
        accept.textContent = 'Accept';
        accept.addEventListener('click', function () {
          if (!ack.checked) { say('Compare the fingerprint with the one in the app and tick the box first.', true); return; }
          api('POST', '/shares/api/friend/accept', { serverBaseUrl: req.serverBaseUrl, requestId: req.requestId, fingerprint: req.fingerprint }).then(function (r2) {
            if (r2.ok) { say('Friend added.', false); refresh(); } else { say(message(r2, 'Accepting failed.'), true); }
          });
        });
        row(reqs, name + ' – fingerprint', 'Decline', function () {
          api('POST', '/shares/api/friend/decline', { serverBaseUrl: req.serverBaseUrl, requestId: req.requestId }).then(function (r2) {
            if (r2.ok) { say('Request declined.', false); refresh(); } else { say(message(r2, 'Declining failed.'), true); }
          });
        }, [ackLabel, accept], req.fingerprint);
      });
      $('no-requests').hidden = (data.requests || []).length > 0;
      var friends = $('friends');
      friends.textContent = '';
      (data.friends || []).forEach(function (f) {
        var name = f.displayName || 'Friend without a name';
        row(friends, name + (f.pinned ? '' : ' (key not saved here, remove and ask for a new request)') + ' – fingerprint', 'Remove', function () {
          api('POST', '/shares/api/friend/remove', { serverBaseUrl: f.serverBaseUrl, friendshipId: f.friendshipId }).then(function (r2) {
            if (r2.ok) { say('Friend removed.', false); refresh(); } else { say(message(r2, 'Removing failed.'), true); }
          });
        }, [], f.fingerprint);
      });
      $('no-friends').hidden = (data.friends || []).length > 0;
      $('unavailable').textContent = (data.unavailable || []).length > 0
        ? 'Could not reach: ' + data.unavailable.join(', ') : '';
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

  $('link-form').addEventListener('submit', function (event) {
    event.preventDefault();
    var button = $('link-button');
    button.disabled = true;
    say('Creating the friends link...', false);
    api('POST', '/shares/api/friend/link', { serverBaseUrl: $('server').value.trim(), name: $('name').value.trim() }).then(function (r) {
      button.disabled = false;
      if (r.status === 401) { expired(); return; }
      if (!r.ok) { say(message(r, 'The link could not be created.'), true); return; }
      $('link-result').hidden = false;
      $('link-text').value = r.data.link;
      $('link-fp').textContent = r.data.fingerprint;
      $('link-expires').textContent = new Date(r.data.expiresAt).toLocaleString();
      drawQr(r.data.qr);
      say('Friends link created. Open it on your phone or scan the QR code.', false);
      refresh();
    });
  });

  $('copy').addEventListener('click', function () {
    var text = $('link-text').value;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { say('Link copied.', false); }, function () { $('link-text').select(); say('Press Ctrl+C to copy.', false); });
    } else { $('link-text').select(); say('Press Ctrl+C to copy.', false); }
  });

  $('refresh').addEventListener('click', function () { refresh(); loadShares(); });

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
        $('link-result').hidden = true;
        $('link-text').value = '';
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
      $('link-result').hidden = true;
      $('link-text').value = '';
      $('list').textContent = '';
      show(false);
      say('Signed out.', false);
    });
  });

  api('GET', '/shares/api/session').then(function (r) {
    if (r.ok && r.data.loggedIn === true) { csrf = r.data.csrf; show(true); } else { show(false); }
  });
})();`;

function body(defaultServer: string): string {
  return `<h1>Connect Improvemess Habits to this server</h1>
<p><strong>How this works.</strong> This server acts like a <em>friend</em> in the Habits app. You
connect once, then share habits to it like to any other friend: no link per habit and no key
in a chat. The share keys still end up here, so this server and its operator can read your shared
habits while a request is processed. The Improvemess Habits sync server cannot. See the
<a href="/docs/privacy">privacy and trust model</a>.</p>
<p id="status" class="status" aria-live="polite"></p>
<section id="landing" hidden>
<h2>Friends link</h2>
<p>This link asks to add a server as your friend in the Habits app. It contains no secret.</p>
<p><a id="app-link" href="#">Open in Improvemess Habits</a></p>
<p id="landing-fp-row">Fingerprint: <code id="landing-fp"></code><br>
The app shows this number too. Compare them before you confirm.</p>
</section>
<section id="login" hidden>
<h2>Sign in</h2>
<form id="login-form" autocomplete="off">
<label for="code">Connect code</label>
<input id="code" type="password" required maxlength="200" autocomplete="off" spellcheck="false">
<button type="submit">Sign in</button>
</form>
</section>
<section id="manage" hidden>
<h2 id="manage-title" tabindex="-1">Friends link</h2>
<form id="link-form" autocomplete="off">
<label for="server">habits-server</label>
<input id="server" type="text" required maxlength="300" value="${escapeHtml(defaultServer)}" spellcheck="false">
<label for="name">Name shown in the app (optional)</label>
<input id="name" type="text" maxlength="${MAX_ASSISTANT_NAME_LENGTH}" placeholder="${DEFAULT_ASSISTANT_NAME}">
<p>Leave it empty to keep the current name. Choose your own to tell two assistants apart. A new
name applies to links you create from now on; friends you already have keep the old one.</p>
<button id="link-button" type="submit">Create friends link</button>
</form>
<div id="link-result" hidden>
<p>The link holds no secret (server, a single-use code and a public fingerprint) and expires on
<span id="link-expires"></span>.</p>
<label for="link-text">Friends link</label>
<input id="link-text" type="text" readonly>
<button id="copy" type="button">Copy link</button>
<div id="qr"></div>
<p>Fingerprint of this server for you: <code id="link-fp"></code></p>
</div>
<h3>Friend requests</h3>
<p id="no-requests">No pending requests.</p>
<ul id="requests" class="shares"></ul>
<p>Compare the fingerprint of a request with the one shown in the Habits app. Tick the box and
accept only if they are identical.</p>
<h3>Friends</h3>
<p id="no-friends">No friends yet.</p>
<ul id="friends" class="shares"></ul>
<h3>Identities</h3>
<p id="no-identities">Nothing registered yet. Creating a link registers this server's identity on the habits-server.</p>
<ul id="identities"></ul>
<p id="unavailable"></p>
<h3>Shares</h3>
<p id="no-shares">Nothing is shared with this server yet.</p>
<ul id="list" class="shares"></ul>
<p><button id="refresh" type="button">Refresh</button> <button id="logout" type="button">Sign out</button></p>
<h3>Delete all my data</h3>
<form id="delete-form" autocomplete="off">
<p class="error"><strong>Warning: this cannot be undone.</strong> It permanently deletes your whole
share list, including every share key and reader token, from this server. It also ends your
friendships and removes this server's device key on the habits-server. To read those shares again
your friends would have to share them again. Your connect code keeps working but finds an empty
list.</p>
<label><input id="delete-ack" type="checkbox"> I understand that all my shares will be deleted for good.</label>
<button id="delete-button" type="submit" disabled>Delete all my shares</button>
</form>
</section>
<noscript><p class="error">This page needs JavaScript.</p></noscript>`;
}

/** GET /friend: static HTML apart from the default server; the fragment is only read client-side. */
export function renderFriendPage(res: Response, defaultServer: string): void {
  const nonce = applyPageSecurity(res, undefined, { scripts: true });
  res.send(layout(nonce, 'Connect Improvemess Habits', body(defaultServer), SCRIPT));
}
