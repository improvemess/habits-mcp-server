/**
 * Shared helpers of the /friend client script: texts, DOM, API calls and the session. Everything
 * dynamic is set with textContent or DOM calls, never from markup. `T` holds the words.
 */
export const CLIENT_CORE = String.raw`
  var csrf = '';
  var sessionEnds = 0;
  var canExtend = false;
  var extendedAt = 0;
  var $ = function (id) { return document.getElementById(id); };
  var lang = document.documentElement.lang;

  function fill(template, values) {
    return template.replace(/\{(\w+)\}/g, function (all, key) { return String(values[key]); });
  }

  function say(text, isError) {
    var status = $('status');
    status.textContent = text;
    status.className = isError ? 'banner error' : 'banner info';
    status.setAttribute('role', isError ? 'alert' : 'status');
  }

  // Resolves also when the server cannot be reached, so callers have one path.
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
      $('offline').hidden = true;
      return res.json().catch(function () { return {}; }).then(function (data) {
        return { ok: res.ok, status: res.status, data: data };
      });
    }, function () {
      $('offline').hidden = false;
      return { ok: false, status: 0, data: {} };
    });
  }

  function message(result, fallback) {
    if (result.status === 0) { return T.offline; }
    return result.data && typeof result.data.message === 'string' ? result.data.message : fallback;
  }

  function element(tag, className, text) {
    var node = document.createElement(tag);
    if (className) { node.className = className; }
    if (text !== undefined) { node.textContent = text; }
    return node;
  }

  function button(label, kind, onClick) {
    var node = element('button', 'btn ' + kind, label);
    node.type = 'button';
    node.addEventListener('click', onClick);
    return node;
  }

  // The first letter in a circle, tinted by the id so that it stays the same.
  function avatar(name, id) {
    var sum = 0;
    for (var i = 0; i < id.length; i++) { sum += id.charCodeAt(i); }
    var node = element('span', sum % 2 === 0 ? 'avatar' : 'avatar b', name.charAt(0).toUpperCase());
    node.setAttribute('aria-hidden', 'true');
    return node;
  }

  // The session: renewed while the page is used, with a warning before it ends.
  function keepSession(data) {
    sessionEnds = Date.now() + data.expiresIn * 1000;
    canExtend = data.canExtend === true;
    extendedAt = Date.now();
    $('expiring').hidden = true;
  }

  function extendSession(announce) {
    extendedAt = Date.now();
    api('POST', '/shares/api/session/extend', {}).then(function (r) {
      if (r.status === 401) { expired(); return; }
      if (!r.ok) { return; }
      keepSession(r.data);
      if (announce) { say(T.extended, false); }
    });
  }

  function watchSession() {
    if (csrf === '') { return; }
    var left = sessionEnds - Date.now();
    if (left <= 0) { expired(); return; }
    if (left > 120000) { $('expiring').hidden = true; return; }
    $('expiring-text').textContent = canExtend ? T.expiring : T.expiringFinal;
    $('stay').hidden = !canExtend;
    $('expiring').hidden = false;
  }

  // Use of the page renews the session; the automatic checks do not.
  function used() {
    if (csrf !== '' && canExtend && Date.now() - extendedAt > 300000) { extendSession(false); }
  }
`;
