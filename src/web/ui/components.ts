/** Building blocks of the pages. Every parameter named `html` must already be escaped. */

export type BannerKind = 'warn' | 'error' | 'info' | 'ai' | 'ok';

/** The avatar of an AI assistant: never a letter, so it is not mistaken for a person. */
export const AI_AVATAR =
  '<span class="avatar ai" aria-hidden="true"><svg viewBox="0 0 24 24" fill="currentColor">' +
  '<path d="M12 2l2.2 6.3 6.3 2.2-6.3 2.2L12 19l-2.2-6.3-6.3-2.2 6.3-2.2zM19 15l.9 2.6 2.6.9-2.6.9L19 22l-.9-2.6-2.6-.9 2.6-.9z"/>' +
  '</svg></span>';

export function card(html: string): string {
  return `<div class="card">${html}</div>`;
}

export function banner(kind: BannerKind, html: string, role?: 'alert' | 'status'): string {
  const attribute = role === undefined ? '' : ` role="${role}"`;
  return `<div class="banner ${kind}"${attribute}>${html}</div>`;
}

export function details(summary: string, html: string): string {
  return `<details><summary>${summary}</summary>${html}</details>`;
}
