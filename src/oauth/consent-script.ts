import type { Texts } from '../web/i18n/en.js';

/**
 * The only script of the consent page: the copy button for the new password. The page works
 * without it (the button then stays hidden).
 */
const SCRIPT = String.raw`(function () {
  'use strict';
  var button = document.getElementById('copy');
  var code = document.getElementById('new-password');
  var status = document.getElementById('copy-status');
  if (!button || !code) { return; }

  function select() {
    var range = document.createRange();
    range.selectNodeContents(code);
    var selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    status.textContent = T.copyFailed;
  }

  button.hidden = false;
  button.addEventListener('click', function () {
    if (!navigator.clipboard || !navigator.clipboard.writeText) { select(); return; }
    navigator.clipboard.writeText(code.textContent).then(function () { status.textContent = T.copied; }, select);
  });
})();`;

/** The script with the words of the page's language; `<` is escaped so no text ends the tag. */
export function consentScript(words: Texts['consent']): string {
  const json = JSON.stringify({ copied: words.copied, copyFailed: words.copyFailed }).replace(
    /</g,
    '\\u003c',
  );
  return `var T = ${json};\n${SCRIPT}`;
}
