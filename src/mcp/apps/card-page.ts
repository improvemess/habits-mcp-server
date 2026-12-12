import { CARD_META_KEY } from './card-data.js';

/** Version of the MCP Apps specification the card speaks. */
const PROTOCOL_VERSION = '2026-01-26';

const STYLE = String.raw`
:root { --card: #FFFFFF; --line: #E4E7F0; --text: #424242; --muted: #5C657B; color-scheme: light; }
:root[data-theme="dark"] { --card: #212121; --line: #333333; --text: #F5F5F5; --muted: #B0B6C3; color-scheme: dark; }
* { box-sizing: border-box; margin: 0; }
body { background: transparent; color: var(--text); font: 0.9375rem system-ui, sans-serif; }
article { max-width: 22rem; background: var(--card); border: 1px solid var(--line); border-radius: 20px; padding: 16px 18px; overflow-wrap: anywhere; }
h1 { font-size: 1.25rem; color: var(--ink); }
.from { color: var(--muted); font-size: 0.8125rem; }
.streak { margin-top: 8px; font-size: 1.0625rem; font-weight: 700; }
.grid { display: grid; grid-template-columns: repeat(7, 1fr); gap: 4px; margin-top: 12px; }
.weekday { color: var(--muted); font-size: 0.75rem; font-weight: 700; text-align: center; }
.day { aspect-ratio: 1; display: flex; align-items: center; justify-content: center; border-radius: 8px; border: 1px solid var(--line); font-size: 0.75rem; overflow: hidden; }
.done { background: var(--main); border-color: var(--main); color: var(--on-main); font-weight: 700; }
.partial { background: var(--soft); border-color: var(--soft); }
.missed { color: var(--muted); }
.skip { border: 1px dashed var(--ink); color: var(--ink); }
.blank { visibility: hidden; }
`;

const SCRIPT = String.raw`
(function () {
  var MARKS = { done: '✓', missed: '✕', skip: '–' };
  var LABELS = { done: 'done', partial: 'entered', missed: 'not done', skip: 'skipped', empty: 'no entry' };
  var card;
  var theme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';

  function send(message) {
    message.jsonrpc = '2.0';
    window.parent.postMessage(message, '*');
  }

  function element(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function render() {
    document.documentElement.setAttribute('data-theme', theme);
    var root = document.getElementById('card');
    root.replaceChildren();
    root.hidden = !card;
    if (!card) return;
    var tones = card[theme];
    root.style.setProperty('--main', tones.main);
    root.style.setProperty('--on-main', tones.onMain);
    root.style.setProperty('--ink', tones.ink);
    root.style.setProperty('--soft', tones.soft);
    root.appendChild(element('h1', '', card.name));
    if (card.friend) root.appendChild(element('p', 'from', 'From ' + card.friend));
    if (card.ended) root.appendChild(element('p', 'from', 'No longer shared'));
    if (typeof card.streakDays === 'number') {
      var days = card.streakDays === 1 ? ' day' : ' days';
      root.appendChild(element('p', 'streak', 'Streak: ' + card.streakDays + days));
    }
    var grid = element('div', 'grid');
    ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'].forEach(function (name) {
      grid.appendChild(element('span', 'weekday', name));
    });
    card.days.forEach(function (day) {
      var cell = element('span', 'day ' + day.kind, day.value || MARKS[day.kind]);
      if (day.kind !== 'blank') {
        cell.title = day.date + ': ' + (day.value || LABELS[day.kind]);
        cell.setAttribute('role', 'img');
        cell.setAttribute('aria-label', cell.title);
      }
      grid.appendChild(cell);
    });
    root.appendChild(grid);
  }

  function applyContext(context) {
    if (context && (context.theme === 'light' || context.theme === 'dark')) theme = context.theme;
    render();
  }

  function reportSize() {
    var box = document.documentElement.getBoundingClientRect();
    send({
      method: 'ui/notifications/size-changed',
      params: { width: Math.ceil(box.width), height: Math.ceil(box.height) }
    });
  }

  window.addEventListener('message', function (event) {
    var message = event.data;
    if (event.source !== window.parent || !message || message.jsonrpc !== '2.0') return;
    if (message.id === 1 && message.result) {
      applyContext(message.result.hostContext);
      send({ method: 'ui/notifications/initialized', params: {} });
      new ResizeObserver(reportSize).observe(document.documentElement);
    } else if (message.method === 'ui/notifications/tool-result') {
      var meta = message.params && message.params._meta;
      card = meta && meta['__META_KEY__'];
      render();
    } else if (message.method === 'ui/notifications/host-context-changed') {
      applyContext(message.params);
    } else if (message.method && message.id !== undefined) {
      send({ id: message.id, result: {} });
    }
  });

  send({
    id: 1,
    method: 'ui/initialize',
    params: {
      appInfo: { name: 'habit-card', version: '1' },
      appCapabilities: {},
      protocolVersion: '__PROTOCOL__'
    }
  });
})();
`;

/**
 * The card as one self-contained page: no external resources, so the host's strictest content
 * security policy applies. Names come from friends and are only ever set as text.
 */
export const CARD_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Shared habit</title>
<style>${STYLE}</style>
</head>
<body>
<article id="card" hidden></article>
<script>${SCRIPT.replace('__META_KEY__', CARD_META_KEY).replace('__PROTOCOL__', PROTOCOL_VERSION)}</script>
</body>
</html>
`;
