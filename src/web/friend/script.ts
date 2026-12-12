import type { Texts } from '../i18n/en.js';

/**
 * The client script of /friend. It has two jobs:
 *
 * 1. Landing page of a friends link (`/friend#s=...&c=...&fp=...&v=1&kind=mcp`, form B of the spec):
 *    offers the link to the app. The fragment holds no secret and is read client-side only, so it
 *    never reaches a log. It is never sent to this server and never checked here (the code lives on
 *    the habits-server).
 * 2. After signing in with the password: create a friends link and QR code, confirm or decline
 *    friend requests (after comparing the safety number), remove friends, list and remove shared
 *    habits and delete all data.
 *
 * Everything dynamic is set with textContent or DOM calls; the QR code is built with
 * createElementNS from a path the server computed, never from markup.
 */
const SCRIPT = String.raw`(function () {
  'use strict';
  var csrf = '';
  var $ = function (id) { return document.getElementById(id); };
  var status = $('status');
  var lang = document.documentElement.lang;

  function fill(template, values) {
    return template.replace(/\{(\w+)\}/g, function (all, key) { return String(values[key]); });
  }

  function say(text, isError) {
    status.textContent = text;
    status.className = isError ? 'banner error' : 'banner info';
    status.setAttribute('role', isError ? 'alert' : 'status');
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

  function expired() { csrf = ''; show(false); say(T.expired, true); }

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
        svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', holder.getAttribute('data-label'));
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
    holder.hidden = false;
  }

  // The server sends safety numbers in groups of five digits, like the app shows them.
  function addDigits(parent, digits) {
    var code = document.createElement('code');
    code.className = 'digits';
    code.textContent = digits;
    parent.appendChild(code);
  }

  function element(tag, className, text) {
    var node = document.createElement(tag);
    node.className = className;
    if (text !== undefined) { node.textContent = text; }
    return node;
  }

  function actionButton(label, kind, onClick) {
    var button = element('button', 'btn inline ' + kind, label);
    button.type = 'button';
    button.addEventListener('click', onClick);
    return button;
  }

  // The first letter in a circle, tinted by the id so that it stays the same.
  function avatar(name, id) {
    var sum = 0;
    for (var i = 0; i < id.length; i++) { sum += id.charCodeAt(i); }
    var node = element('span', sum % 2 === 0 ? 'avatar' : 'avatar b', name.charAt(0).toUpperCase());
    node.setAttribute('aria-hidden', 'true');
    return node;
  }

  function row(list, options) {
    var li = document.createElement('li');
    if (options.avatar) { li.appendChild(options.avatar); }
    var info = element('span', 'grow');
    info.appendChild(element('span', 'value', options.title));
    if (options.label) { info.appendChild(element('span', 'label', options.label)); }
    li.appendChild(info);
    if (options.digits) {
      var block = element('span', 'wide');
      addDigits(block, options.digits);
      li.appendChild(block);
    }
    var actions = element('span', 'actions');
    (options.actions || []).forEach(function (node) { actions.appendChild(node); });
    li.appendChild(actions);
    list.appendChild(li);
    return li;
  }

  function loadShares() {
    return api('GET', '/shares/api/shares').then(function (r) {
      if (r.status === 401) { expired(); return; }
      if (!r.ok) { say(message(r, T.loadFailed), true); return; }
      var list = $('list');
      list.textContent = '';
      var shares = r.data.shares || [];
      $('no-shares').hidden = shares.length > 0;
      shares.forEach(function (share) {
        var name = share.name || share.label || T.unreadableHabit;
        var details = [];
        if (share.friend) { details.push(fill(T.from, { name: share.friend.name || T.friendWithoutName })); }
        details.push(share.serverHost);
        if (share.addedAt) { details.push(fill(T.added, { date: new Date(share.addedAt).toLocaleDateString(lang) })); }
        row(list, { title: name, label: details.join(' · '), actions: [actionButton(T.remove, 'text', function () {
          api('DELETE', '/shares/api/shares/' + encodeURIComponent(share.shareId)).then(function (r2) {
            if (r2.ok) { say(fill(T.removed, { name: name }), false); loadShares(); } else { say(message(r2, T.failed), true); }
          });
        })] });
      });
    });
  }

  function refresh() {
    return api('GET', '/shares/api/friend/overview').then(function (r) {
      if (r.status === 401) { expired(); return; }
      if (!r.ok) { say(message(r, T.loadFailed), true); return; }
      var data = r.data;
      var ids = $('identities');
      ids.textContent = '';
      (data.identities || []).forEach(function (i) {
        row(ids, { title: fill(T.identity, { name: i.displayName, server: i.serverBaseUrl }), digits: i.fingerprint });
      });
      $('no-identities').hidden = (data.identities || []).length > 0;
      var reqs = $('requests');
      reqs.textContent = '';
      (data.requests || []).forEach(function (req) {
        var name = req.displayName || T.friendWithoutName;
        var ack = document.createElement('input');
        ack.type = 'checkbox';
        var ackLabel = element('label', 'check wide');
        ackLabel.appendChild(ack);
        ackLabel.appendChild(element('span', '', T.ack));
        var accept = actionButton(T.accept, 'primary', function () {
          if (!ack.checked) { say(T.ackMissing, true); return; }
          api('POST', '/shares/api/friend/accept', { serverBaseUrl: req.serverBaseUrl, requestId: req.requestId, fingerprint: req.fingerprint }).then(function (r2) {
            if (r2.ok) { say(T.friendAdded, false); refresh(); } else { say(message(r2, T.failed), true); }
          });
        });
        var decline = actionButton(T.decline, 'danger', function () {
          api('POST', '/shares/api/friend/decline', { serverBaseUrl: req.serverBaseUrl, requestId: req.requestId }).then(function (r2) {
            if (r2.ok) { say(T.declined, false); refresh(); } else { say(message(r2, T.failed), true); }
          });
        });
        var li = row(reqs, { avatar: avatar(name, req.requestId), title: name, digits: req.fingerprint, actions: [accept, decline] });
        li.insertBefore(ackLabel, li.lastChild);
      });
      $('no-requests').hidden = (data.requests || []).length > 0;
      var friends = $('friends');
      friends.textContent = '';
      (data.friends || []).forEach(function (f) {
        var name = f.displayName || T.friendWithoutName;
        row(friends, { avatar: avatar(name, f.friendshipId), title: name, label: f.pinned ? '' : T.notPinned, digits: f.fingerprint, actions: [actionButton(T.remove, 'text', function () {
          api('POST', '/shares/api/friend/remove', { serverBaseUrl: f.serverBaseUrl, friendshipId: f.friendshipId }).then(function (r2) {
            if (r2.ok) { say(T.friendRemoved, false); refresh(); loadShares(); } else { say(message(r2, T.failed), true); }
          });
        })] });
      });
      $('no-friends').hidden = (data.friends || []).length > 0;
      $('unavailable').textContent = (data.unavailable || []).length > 0
        ? fill(T.unavailable, { servers: data.unavailable.join(', ') }) : '';
    });
  }

  $('login-form').addEventListener('submit', function (event) {
    event.preventDefault();
    var input = $('code');
    var code = input.value;
    input.value = '';
    say(T.checking, false);
    api('POST', '/shares/api/login', { code: code }).then(function (r) {
      code = '';
      if (!r.ok) { say(message(r, T.failed), true); input.focus(); return; }
      csrf = r.data.csrf;
      say(T.signedIn, false);
      show(true);
    });
  });

  $('link-form').addEventListener('submit', function (event) {
    event.preventDefault();
    var button = $('link-button');
    button.disabled = true;
    say(T.creating, false);
    api('POST', '/shares/api/friend/link', { serverBaseUrl: $('server').value.trim(), name: $('name').value.trim() }).then(function (r) {
      button.disabled = false;
      if (r.status === 401) { expired(); return; }
      if (!r.ok) { say(message(r, T.failed), true); return; }
      $('link-result').hidden = false;
      $('link-text').value = r.data.link;
      $('link-fp').textContent = r.data.fingerprint;
      $('link-expires').textContent = new Date(r.data.expiresAt).toLocaleString(lang);
      drawQr(r.data.qr);
      say(T.created, false);
      refresh();
    });
  });

  $('copy').addEventListener('click', function () {
    var text = $('link-text').value;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { say(T.copied, false); }, function () { $('link-text').select(); say(T.copyByHand, false); });
    } else { $('link-text').select(); say(T.copyByHand, false); }
  });

  $('refresh').addEventListener('click', function () { refresh(); loadShares(); });

  $('delete-ack').addEventListener('change', function () {
    $('delete-button').disabled = !$('delete-ack').checked;
  });

  $('delete-form').addEventListener('submit', function (event) {
    event.preventDefault();
    if (!$('delete-ack').checked) { return; }
    $('delete-button').disabled = true;
    say(T.deleting, false);
    api('DELETE', '/shares/api/blob', { confirm: true }).then(function (r) {
      $('delete-ack').checked = false;
      if (r.ok) {
        csrf = '';
        $('list').textContent = '';
        $('link-result').hidden = true;
        $('link-text').value = '';
        show(false);
        var notes = r.data && Array.isArray(r.data.notes) ? r.data.notes.join(' ') : '';
        say(T.deleted + ' ' + notes, false);
      } else {
        say(message(r, T.failed), true);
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
      say(T.signedOut, false);
    });
  });

  api('GET', '/shares/api/session').then(function (r) {
    if (r.ok && r.data.loggedIn === true) { csrf = r.data.csrf; show(true); } else { show(false); }
  });
})();`;

/** The script with the words of the page's language; `<` is escaped so no text ends the tag. */
export function friendScript(words: Texts['client']): string {
  const json = JSON.stringify(words).replace(/</g, '\\u003c');
  return `var T = ${json};\n${SCRIPT}`;
}
