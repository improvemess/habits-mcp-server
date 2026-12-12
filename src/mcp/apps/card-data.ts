import type { HabitMetadata } from '@improvemess/lib-habits-share';
import type { HabitDetails } from '../../habits/overview.js';
import { habitTones, type HabitTones } from './habit-colors.js';

/** Key of the card's data in a tool result's `_meta`: for the card only, not for the model. */
export const CARD_META_KEY = 'habits/card';

const WEEKS = 5;
const DAY_MS = 86_400_000;

/** `blank`: not shared or still to come; `partial`: a value that alone does not meet the goal. */
type DayKind = 'done' | 'partial' | 'missed' | 'skip' | 'empty' | 'blank';

interface CardDay {
  date: string;
  kind: DayKind;
  /** The number of a numerical habit. */
  value?: string | undefined;
}

/** Everything the card shows. Names, colour and days only: no ids, keys, tokens or servers. */
export interface HabitCard {
  name: string;
  friend?: string | undefined;
  streakDays: number | undefined;
  ended: boolean;
  light: HabitTones;
  dark: HabitTones;
  /** Whole weeks, Monday first. */
  days: CardDay[];
}

function isoDate(time: number): string {
  return new Date(time).toISOString().slice(0, 10);
}

/** Whether one day's value meets a daily goal; goals over several days cannot be judged by day. */
function meetsDailyGoal(value: number, meta: HabitMetadata): boolean {
  const { target, targetType, targetUpper, frequencyDenominator } = meta;
  if (frequencyDenominator !== 1 || target === undefined) {
    return false;
  }
  if (targetType === 'AT_MOST') {
    return value <= target;
  }
  if (targetType === 'BETWEEN') {
    return value >= target && value <= (targetUpper ?? target);
  }
  return value >= target;
}

function cardDay(date: string, details: HabitDetails, meta: HabitMetadata): CardDay {
  const entry = details.allEntries?.find((e) => e.date === date);
  if (entry?.state === 'VALUE' && entry.value !== undefined) {
    const value = String(Math.round(entry.value * 100) / 100);
    return { date, kind: meetsDailyGoal(entry.value, meta) ? 'done' : 'partial', value };
  }
  if (entry?.state === 'YES') {
    return { date, kind: 'done' };
  }
  if (entry?.state === 'NO') {
    return { date, kind: 'missed' };
  }
  if (entry?.state === 'SKIP') {
    return { date, kind: 'skip' };
  }
  // An avoided habit counts as done unless the owner says otherwise.
  const avoided = meta.negativeSince !== undefined && date >= meta.negativeSince;
  return { date, kind: avoided ? 'done' : 'empty' };
}

/** The card of a habit, showing the weeks up to `to` (or today). */
export function habitCard(
  details: HabitDetails,
  meta: HabitMetadata,
  now: number,
  to?: string,
): HabitCard {
  const today = isoDate(now);
  const end = to !== undefined && to < today ? to : today;
  const endTime = Date.parse(`${end}T00:00:00Z`);
  const sinceMonday = (new Date(endTime).getUTCDay() + 6) % 7;
  const start = endTime - (sinceMonday + (WEEKS - 1) * 7) * DAY_MS;
  const days = Array.from({ length: WEEKS * 7 }, (_, i): CardDay => {
    const date = isoDate(start + i * DAY_MS);
    return date > end || date < meta.historyStart
      ? { date, kind: 'blank' }
      : cardDay(date, details, meta);
  });
  return {
    name: meta.name,
    friend: details.sharedBy,
    streakDays: details.currentStreakDays,
    ended: details.status !== 'active',
    light: habitTones(meta.color, 'light'),
    dark: habitTones(meta.color, 'dark'),
    days,
  };
}
