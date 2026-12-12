import { config } from '../../config.js';

/** The words of the tool texts, the same as in the app and on the web pages. */
export const FRIEND_PAGE = new URL('/friend', config.publicBaseUrl).toString();

export const NOTHING_SHARED =
  'Nothing is shared with you yet. Add this assistant as a friend in the app, then share a habit. ' +
  `Setup: ${FRIEND_PAGE}`;

/** Server instructions: what this is about and the usual flow. */
export const INSTRUCTIONS =
  'Improvemess Habits is a habit tracker app. Friends share single habits with this assistant. ' +
  'You can read them (name, days, streak) but not change them; notes are never shared. ' +
  'Start with habits_share_list to see which habits are shared and by whom, then use ' +
  'habits_share_get_entries for the days of one habit (by name, optionally with the friend, and ' +
  'from/to for a period). If nothing is shared yet, tell the user ' +
  `to open ${FRIEND_PAGE}, add this assistant as a friend in the app and then share a habit. ` +
  'Only remove or delete something when the user asks for it.';
