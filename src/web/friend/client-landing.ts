/**
 * Landing page of a friend link (`/friend#s=...&c=...&fp=...&v=1&kind=mcp&sas=1`, form B of the spec):
 * offers the link to the app. The fragment holds no secret and is read client-side only, so it
 * never reaches a log. It is never sent to this server and never checked here (the code lives on
 * the habits-server).
 */
export const CLIENT_LANDING = String.raw`
  function landing() {
    var raw = window.location.hash.charAt(0) === '#' ? window.location.hash.slice(1) : '';
    if (raw === '') { return false; }
    var p = new URLSearchParams(raw);
    var s = p.get('s'), c = p.get('c'), fp = p.get('fp'), v = p.get('v');
    if (!s || !c || !/^[A-Za-z0-9_-]{16,64}$/.test(c) || !/^https:\/\//i.test(s)) { return false; }
    var q = new URLSearchParams();
    q.set('s', s);
    q.set('c', c);
    if (fp && /^[0-9]{60}$/.test(fp)) { q.set('fp', fp); }
    q.set('v', v && /^[0-9]{1,3}$/.test(v) ? v : '1');
    if (p.get('kind') === 'mcp') { q.set('kind', 'mcp'); }
    if (p.get('sas') === '1') {
      q.set('sas', '1');
      $('landing-emojis').hidden = false;
      $('landing-compare').hidden = true;
    }
    $('landing').hidden = false;
    $('app-link').href = 'improvemess-habits://friend?' + q.toString();
    if (fp && /^[0-9]{60}$/.test(fp)) {
      $('landing-fp').textContent = fp.replace(/(\d{5})(?=\d)/g, '$1 ');
    } else {
      $('landing-fp-row').hidden = true;
    }
    return true;
  }
`;
