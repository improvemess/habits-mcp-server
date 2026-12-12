import type { Texts } from '../i18n/en.js';
import { CLIENT_CORE } from './client-core.js';
import { CLIENT_LANDING } from './client-landing.js';
import { CLIENT_OVERVIEW } from './client-overview.js';
import { CLIENT_SETUP } from './client-setup.js';

/**
 * The state of the page: which view it shows, what was loaded, and the automatic checks. While the
 * page is visible it asks for new requests often during the setup and rarely otherwise, and lets
 * the server fetch newly shared habits about once a minute (the server's own throttle), all well
 * inside the rate limits.
 */
const CLIENT_MAIN = String.raw`
  var SETUP_MS = 15000;
  var IDLE_MS = 60000;
  var INBOX_MS = 61000;
  var VIEWS = ['loading', 'login', 'add', 'request', 'share', 'overview'];
  var state = { view: '', overview: null, shares: [], adding: false, connected: null, comparing: null };
  var timer = 0;
  var inboxAt = 0;
  var checking = null;
  var rendered = '';
  // Set by a sign-in, so that the focus follows to the view it opens.
  var focusView = false;

  function viewOf() {
    if (csrf === '') { return 'login'; }
    if (state.overview === null) { return 'loading'; }
    if (state.overview.requests.length > 0 || state.comparing !== null) { return 'request'; }
    if (state.connected !== null) { return 'share'; }
    var nothing = state.overview.friends.length === 0 && state.shares.length === 0 && state.overview.unavailable.length === 0;
    return state.adding || nothing ? 'add' : 'overview';
  }

  function show(view) {
    var changed = view !== state.view;
    var first = state.view === '' || (state.view === 'loading' && !focusView);
    state.view = view;
    VIEWS.forEach(function (name) { $('view-' + name).hidden = name !== view; });
    $('advanced').hidden = view === 'login' || view === 'loading';
    $('server-settings').hidden = view !== 'add';
    if (changed && !first) {
      var heading = $('view-' + view).querySelector('h2');
      if (heading) { heading.focus(); }
    }
    if (view !== 'loading') { focusView = false; }
    return changed;
  }

  // Redraws only what changed, so that the automatic checks do not move the focus.
  function render() {
    // Drops a later comparison whose friend is gone or checked by now.
    if (state.comparing !== null && state.overview !== null) { subject(); }
    var view = viewOf();
    var changed = show(view);
    if (view === 'login' || view === 'loading') { rendered = ''; return; }
    var data = JSON.stringify([view, state.overview, state.shares]);
    $('unavailable').hidden = state.overview.unavailable.length === 0;
    $('unavailable').textContent = fill(T.unavailable, { servers: state.overview.unavailable.join(', ') });
    if (data !== rendered) {
      rendered = data;
      renderIdentities();
      if (view === 'overview') { renderOverview(); }
    }
    if (view === 'add') {
      $('back').hidden = state.overview.friends.length === 0 && state.shares.length === 0;
      if (changed) { prepareLink(); }
    }
    if (view === 'request') { renderRequest(); } else { shownData = ''; }
    if (view === 'share') { renderShare(); }
  }

  function renderShare() {
    var friend = state.overview.friends.filter(function (f) { return f.friendshipId === state.connected.friendshipId; })[0];
    var identity = state.overview.identities[0];
    $('share-unchecked').hidden = state.connected.checked;
    $('share-name').textContent = fill(T.turnOn, { name: identity ? identity.displayName : '' });
    var habits = habitsOf(state.connected.friendshipId);
    var done = habits.length > state.connected.habits;
    $('share-waiting').textContent = done
      ? fill(T.gotHabit, { name: (friend && friend.displayName) || T.friendWithoutName, habit: habitName(habits[habits.length - 1]) })
      : T.waitingHabit;
    $('share-waiting').className = done ? 'banner ok' : 'center small muted';
    $('to-overview').className = done ? 'btn primary' : 'btn';
  }

  function loadShares() {
    return api('GET', '/shares/api/shares').then(function (r) {
      if (r.status === 401) { expired(); return; }
      if (!r.ok) { if (r.status !== 0) { say(message(r, T.loadFailed), true); } return; }
      state.shares = r.data.shares || [];
      if (state.overview !== null) { render(); }
    });
  }

  function friendIds(overview) {
    return overview ? overview.friends.map(function (f) { return f.friendshipId; }).sort().join() : '';
  }

  function loadOverview() {
    return api('GET', '/shares/api/friend/overview').then(function (r) {
      if (r.status === 401) { expired(); return 0; }
      if (r.status === 429) { return 1; }
      if (!r.ok) { if (r.status !== 0) { say(message(r, T.loadFailed), true); } return 0; }
      var known = state.overview;
      state.overview = r.data;
      // Another server than the default one: keep using it for new links.
      if (known === null && r.data.identities.length > 0) { $('server').value = r.data.identities[0].serverBaseUrl; }
      if (known !== null && friendIds(known) !== friendIds(r.data)) { loadShares(); }
      render();
      return 0;
    });
  }

  // Habits shared since the last look only arrive when the server fetches them.
  function fetchHabits() {
    if (!state.overview || state.overview.identities.length === 0 || Date.now() - inboxAt < INBOX_MS) { return Promise.resolve(); }
    inboxAt = Date.now();
    return api('POST', '/shares/api/inbox', {}).then(function (r) {
      if (r.status === 401) { expired(); return undefined; }
      if (!r.ok) { return undefined; }
      $('failed-grant').hidden = !(r.data.failed > 0) && $('failed-grant').hidden;
      // Also what a connected assistant fetched in the meantime.
      return loadShares();
    });
  }

  function schedule(limited) {
    window.clearTimeout(timer);
    if (csrf === '' || document.hidden) { return; }
    var wait = state.view === 'overview' ? IDLE_MS : SETUP_MS;
    timer = window.setTimeout(tick, limited ? IDLE_MS : wait);
  }

  function tick() {
    if (csrf === '') { return Promise.resolve(); }
    if (checking !== null) { return checking; }
    var limited = 0;
    // The second look for habits counts after a sign-in, when the first overview tells that there is
    // something to look for; otherwise the throttle makes it a no-op.
    checking = fetchHabits().then(loadOverview).then(function (result) { limited = result; }).then(fetchHabits).then(function () {
      checking = null;
      schedule(limited === 1);
    });
    return checking;
  }

  function reset() {
    window.clearTimeout(timer);
    state.overview = null;
    state.shares = [];
    state.adding = false;
    state.connected = null;
    state.comparing = null;
    shownData = '';
    inboxAt = 0;
    rendered = '';
    $('expiring').hidden = true;
    $('failed-grant').hidden = true;
    $('unavailable').hidden = true;
    ['friends', 'identities'].forEach(function (id) { $(id).textContent = ''; });
    $('link-result').hidden = true;
    $('link-fp').textContent = '';
    $('qr').textContent = '';
  }

  function signedOut() {
    forgetLink();
    csrf = '';
    reset();
    render();
  }

  function expired() {
    if (csrf === '') { return; }
    signedOut();
    say(T.expired, true);
    $('code').focus();
  }

  function signedIn(data) {
    csrf = data.csrf;
    keepSession(data);
    render();
    loadShares().then(tick);
  }

  var isLanding = landing();

  $('login-form').addEventListener('submit', function (event) {
    event.preventDefault();
    var input = $('code');
    var code = input.value;
    input.value = '';
    say(T.checking, false);
    api('POST', '/shares/api/login', { code: code }).then(function (r) {
      code = '';
      if (!r.ok) { say(message(r, T.failed), true); input.focus(); return; }
      say(T.signedIn, false);
      focusView = true;
      signedIn(r.data);
    });
  });
  $('stay').addEventListener('click', function () { extendSession(true); });
  setUpSetup();
  setUpAdvanced();
  document.addEventListener('pointerdown', used);
  document.addEventListener('keydown', used);
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { window.clearTimeout(timer); } else { watchSession(); tick(); }
  });
  window.setInterval(watchSession, 10000);

  function start() {
    $('landing').hidden = true;
    $('app').hidden = false;
    show('loading');
    api('GET', '/shares/api/session').then(function (r) {
      if (r.ok && r.data.loggedIn === true) { signedIn(r.data); } else { render(); }
    });
  }

  // Somebody who only opened a friend link is not signed in or given a new link behind their back.
  if (isLanding) {
    $('app').hidden = true;
    $('landing-manage').addEventListener('click', start);
  } else {
    start();
  }
`;

/**
 * The client script of /friend: the landing page of a friend link and, signed in, the guided setup
 * and the overview. The QR code is built with createElementNS from a path the server computed.
 */
export function friendScript(words: Texts['client']): string {
  const json = JSON.stringify(words).replace(/</g, '\\u003c');
  const parts = [CLIENT_CORE, CLIENT_LANDING, CLIENT_SETUP, CLIENT_OVERVIEW, CLIENT_MAIN];
  return `(function () {\n  'use strict';\n  var T = ${json};\n${parts.join('')}})();`;
}
