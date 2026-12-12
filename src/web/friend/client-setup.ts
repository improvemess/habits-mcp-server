/**
 * The guided setup: add this assistant on the phone (friend link and QR code), compare the emojis
 * (or the safety number), share a habit. The comparison view also serves unchecked friends later.
 */
export const CLIENT_SETUP = String.raw`
  var LINK_KEY = 'friend-link';
  var creating = false;
  var linkFailed = false;
  // What is on screen: an answer is about this, also if newer data arrived meanwhile.
  var shown = null;
  var shownData = '';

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
    var background = document.createElementNS(ns, 'rect');
    background.setAttribute('width', String(total));
    background.setAttribute('height', String(total));
    background.setAttribute('fill', '#fff');
    var path = document.createElementNS(ns, 'path');
    path.setAttribute('d', qr.path);
    path.setAttribute('transform', 'translate(' + margin + ' ' + margin + ')');
    path.setAttribute('fill', '#000');
    path.setAttribute('shape-rendering', 'crispEdges');
    svg.appendChild(background);
    svg.appendChild(path);
    holder.appendChild(svg);
  }

  // The link survives a reload of the tab, so that reloading does not use up new codes.
  function storedLink() {
    try {
      var stored = JSON.parse(window.sessionStorage.getItem(LINK_KEY));
      return stored && stored.session === csrf && Date.parse(stored.link.expiresAt) > Date.now() ? stored.link : null;
    } catch (error) { return null; }
  }

  function storeLink(link) {
    try {
      if (link) { window.sessionStorage.setItem(LINK_KEY, JSON.stringify({ session: csrf, link: link })); }
      else { window.sessionStorage.removeItem(LINK_KEY); }
    } catch (error) { /* without storage a reload makes a new code */ }
  }

  function showLink(link) {
    drawQr(link.qr);
    $('open-app').href = 'improvemess-habits://friend?' + link.link.slice(link.link.indexOf('#') + 1);
    $('link-fp').textContent = link.fingerprint;
    $('link-warning').hidden = link.emojiCheckLost !== true;
    $('waiting').textContent = fill(T.waiting, { date: new Date(link.expiresAt).toLocaleDateString(lang) });
    $('link-loading').hidden = true;
    $('link-failed').hidden = true;
    $('link-result').hidden = false;
  }

  function createLink() {
    if (creating) { return; }
    creating = true;
    linkFailed = false;
    $('link-result').hidden = true;
    $('link-failed').hidden = true;
    $('link-loading').hidden = false;
    api('POST', '/shares/api/friend/link', { serverBaseUrl: $('server').value.trim(), name: $('name').value.trim() }).then(function (r) {
      creating = false;
      if (r.status === 401) { expired(); return; }
      $('link-loading').hidden = true;
      if (!r.ok) {
        linkFailed = true;
        $('link-error').textContent = message(r, T.failed);
        $('link-failed').hidden = false;
        $('advanced-details').open = true;
        return;
      }
      storeLink(r.data);
      showLink(r.data);
      tick();
    });
  }

  // Called whenever the first step is shown.
  function prepareLink() {
    var link = storedLink();
    if (link) { showLink(link); } else if (!linkFailed) { createLink(); }
  }

  function forgetLink() {
    storeLink(null);
    linkFailed = false;
    $('link-result').hidden = true;
  }

  // The friend being compared later, or otherwise the oldest pending request.
  function subject() {
    if (state.comparing !== null) {
      var friend = state.overview.friends.filter(function (f) { return f.friendshipId === state.comparing && f.verification; })[0];
      if (friend) { return friend; }
      state.comparing = null;
    }
    return state.overview.requests[0] || null;
  }

  // All seven, in order, each with its name; screen readers hear the position and the name.
  function drawEmojis(emojis) {
    var list = $('request-emojis');
    list.textContent = '';
    emojis.forEach(function (emoji, index) {
      var item = element('li', '');
      var glyph = element('span', 'e', emoji.emoji);
      glyph.setAttribute('aria-hidden', 'true');
      item.appendChild(glyph);
      item.appendChild(element('span', 'visually-hidden', fill(T.position, { n: index + 1 }) + ' '));
      item.appendChild(element('span', 'n', emoji.names[lang] || emoji.names.en));
      list.appendChild(item);
    });
  }

  function renderRequest() {
    var next = subject();
    var data = JSON.stringify([next, state.comparing]);
    if (next === null || data === shownData) { return; }
    shown = next;
    shownData = data;
    var later = state.comparing !== null;
    var verification = next.verification;
    var status = verification.status;
    var name = next.displayName || T.friendWithoutName;
    var comparable = status === 'emojis' || status === 'digits';
    var emojis = status === 'emojis';
    $('request-steps').hidden = later;
    $('request-title').textContent = emojis ? T.compareEmojisTitle : T.compareNumberTitle;
    $('request-question').textContent = fill(later ? (emojis ? T.sameEmojisLater : T.sameNumberLater) : (emojis ? T.wantsEmojis : comparable ? T.wantsNumber : T.wants), { name: name });
    $('request-warning').hidden = status !== 'refused';
    $('request-warning').textContent = T.refused;
    var reason = status === 'unavailable' ? T.unavailableCheck : status === 'digits' && verification.reason ? T.notOffered : '';
    $('request-reason').hidden = reason === '';
    $('request-reason').textContent = reason;
    drawEmojis(emojis ? verification.emojis : []);
    $('request-emoji-card').hidden = !emojis;
    $('request-number-card').hidden = status !== 'digits';
    $('request-number').textContent = next.fingerprint;
    $('request-details').hidden = !emojis;
    $('request-detail-number').textContent = next.fingerprint;
    $('request-hint').hidden = !comparable;
    $('request-hint').textContent = emojis ? T.emojiHint : T.numberHint;
    $('match').hidden = !comparable;
    $('no-match').textContent = comparable ? T.noMatch : later ? T.removeFriend : T.decline;
    $('later').hidden = !later && !comparable;
  }

  function answer(path, body, done) {
    var buttons = [$('match'), $('no-match'), $('later')];
    buttons.forEach(function (b) { b.disabled = true; });
    api('POST', path, body).then(function (r) {
      buttons.forEach(function (b) { b.disabled = false; });
      if (r.status === 401) { expired(); return; }
      if (!r.ok) { say(message(r, T.failed), true); shownData = ''; tick(); return; }
      forgetLink();
      shownData = '';
      done(r.data);
    });
  }

  function seen(request) {
    var body = { serverBaseUrl: request.serverBaseUrl, fingerprint: request.fingerprint };
    if (request.verification.status === 'emojis') { body.emojis = request.verification.indices; }
    return body;
  }

  function accept(later) {
    var request = shown;
    var body = seen(request);
    body.requestId = request.requestId;
    body.later = later;
    answer('/shares/api/friend/accept', body, function (data) {
      state.adding = false;
      state.connected = { friendshipId: data.friend.friendshipId, habits: habitsOf(data.friend.friendshipId).length, checked: data.friend.checked };
      state.overview.requests.shift();
      say('', false);
      render();
      tick();
    });
  }

  function backToOverview() {
    state.comparing = null;
    say('', false);
    render();
  }

  function onMatch() {
    if (state.comparing === null) { accept(false); return; }
    var body = seen(shown);
    body.friendshipId = shown.friendshipId;
    answer('/shares/api/friend/verify', body, function () {
      backToOverview();
      say(T.nowChecked, false);
      tick();
    });
  }

  function onNoMatch() {
    var request = shown;
    // Declining after a refused or unfinished check needs no explanation of a mismatch.
    var compared = request.verification.status === 'emojis' || request.verification.status === 'digits';
    if (state.comparing !== null) {
      answer('/shares/api/friend/remove', { serverBaseUrl: request.serverBaseUrl, friendshipId: request.friendshipId }, function () {
        state.comparing = null;
        state.overview.friends = state.overview.friends.filter(function (f) { return f.friendshipId !== request.friendshipId; });
        render();
        say(T.mismatchRemoved, true);
        tick().then(loadShares);
      });
      return;
    }
    answer('/shares/api/friend/decline', { serverBaseUrl: request.serverBaseUrl, requestId: request.requestId }, function () {
      state.overview.requests.shift();
      render();
      say(compared ? T.mismatch : T.declined, compared);
      tick();
    });
  }

  function setUpSetup() {
    // On a phone the app is on the same device: its button comes before the QR code.
    if (window.matchMedia('(max-width: 599px)').matches) { $('link-result').insertBefore($('open-app'), $('qr')); }
    $('use-name').addEventListener('click', function () { forgetLink(); createLink(); });
    $('use-server').addEventListener('click', function () { forgetLink(); createLink(); });
    $('retry-link').addEventListener('click', createLink);
    $('copy').addEventListener('click', function () {
      var link = storedLink();
      if (!link || !navigator.clipboard || !navigator.clipboard.writeText) { say(T.copyFailed, true); return; }
      navigator.clipboard.writeText(link.link).then(function () { say(T.copied, false); }, function () { say(T.copyFailed, true); });
    });
    $('match').addEventListener('click', onMatch);
    $('no-match').addEventListener('click', onNoMatch);
    $('later').addEventListener('click', function () {
      if (state.comparing !== null) { backToOverview(); } else { accept(true); }
    });
    $('add-friend').addEventListener('click', function () { state.adding = true; say('', false); render(); });
    $('back').addEventListener('click', function () { state.adding = false; render(); });
    $('to-overview').addEventListener('click', function () { state.connected = null; render(); });
  }
`;
