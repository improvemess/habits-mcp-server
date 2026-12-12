import type { Texts } from '../i18n/en.js';
import { banner, details } from '../ui/components.js';

/** The note that the operator can read habits is always visible; the rest is behind "Details". */
export function trustStatement(t: Texts): string {
  const how = t.trust.how.map((p) => `<p class="small muted">${p}</p>`).join('');
  return (
    banner('ai', `<strong>${t.trust.visibleTitle}</strong>${t.trust.visible}`) +
    details(
      t.trust.howTitle,
      `${how}<p class="small"><a href="/docs/privacy">${t.trust.more}</a></p>`,
    )
  );
}
