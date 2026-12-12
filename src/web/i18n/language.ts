import type { Request } from 'express';
import { de } from './de.js';
import { en, type Texts } from './en.js';

export type Language = 'en' | 'de';

/** English or German, whichever the browser prefers (`Accept-Language`); English otherwise. */
export function languageOf(req: Request): Language {
  return req.acceptsLanguages('en', 'de') === 'de' ? 'de' : 'en';
}

export function texts(req: Request): Texts {
  return languageOf(req) === 'de' ? de : en;
}
