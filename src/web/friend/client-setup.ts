/**
 * The guided setup: add this assistant on the phone (friend link and QR code), compare the safety
 * number, share a habit.
 */
export const CLIENT_SETUP = String.raw`
  var LINK_KEY = 'friend-link';
  var creating = false;
  var linkFailed = false;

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

  function answer(path, body, done) {
    var buttons = [$('match'), $('no-match')];
    buttons.forEach(function (b) { b.disabled = true; });
    api('POST', path, body).then(function (r) {
      buttons.forEach(function (b) { b.disabled = false; });
      if (r.status === 401) { expired(); return; }
      if (!r.ok) { say(message(r, T.failed), true); tick(); return; }
      forgetLink();
      done(r.data);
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
    $('match').addEventListener('click', function () {
      var request = state.overview.requests[0];
      answer('/shares/api/friend/accept', { serverBaseUrl: request.serverBaseUrl, requestId: request.requestId, fingerprint: request.fingerprint }, function (data) {
        state.adding = false;
        state.connected = { friendshipId: data.friend.friendshipId, habits: habitsOf(data.friend.friendshipId).length };
        state.overview.requests.shift();
        say('', false);
        render();
        tick();
      });
    });
    $('no-match').addEventListener('click', function () {
      var request = state.overview.requests[0];
      answer('/shares/api/friend/decline', { serverBaseUrl: request.serverBaseUrl, requestId: request.requestId }, function () {
        state.overview.requests.shift();
        say(T.declined, false);
        render();
        tick();
      });
    });
    $('add-friend').addEventListener('click', function () { state.adding = true; say('', false); render(); });
    $('back').addEventListener('click', function () { state.adding = false; render(); });
    $('to-overview').addEventListener('click', function () { state.connected = null; render(); });
  }
`;
