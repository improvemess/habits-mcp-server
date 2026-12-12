import type {
  HabitListItem,
  HabitOverviewService,
  ShareConfig,
} from '@improvemess/lib-habits-share';

/** A shared habit the user may have meant. */
export interface Candidate {
  shareId: string;
  /** The habit's name, or the label if the habit cannot be read. */
  name: string | undefined;
  sharedBy: string | undefined;
}

export type HabitSearch =
  | { kind: 'found'; share: ShareConfig }
  | { kind: 'several'; candidates: Candidate[] }
  | { kind: 'none'; candidates: Candidate[] }
  | { kind: 'unknown-friend'; friends: string[] };

function normalize(value: string): string {
  return value.normalize('NFC').trim().toLocaleLowerCase();
}

/** The exact matches, or else the ones that contain the query. */
function best<T>(items: T[], query: string, values: (item: T) => (string | undefined)[]): T[] {
  const wanted = normalize(query);
  const matching = (test: (value: string) => boolean): T[] =>
    items.filter((item) => values(item).some((v) => v !== undefined && test(normalize(v))));
  const exact = matching((v) => v === wanted);
  return exact.length > 0 || wanted === '' ? exact : matching((v) => v.includes(wanted));
}

function candidate(item: HabitListItem): Candidate {
  const label = item.label === item.shareId ? undefined : item.label;
  return { shareId: item.shareId, name: item.name ?? label, sharedBy: item.sharedBy };
}

/**
 * Finds the shared habit meant by a share id, label or habit name, optionally of one friend. Names
 * are encrypted, so matching by name reads the habits of the friend (or all of them).
 */
export async function findHabit(
  overview: HabitOverviewService,
  shares: ShareConfig[],
  habit: string,
  friend?: string,
): Promise<HabitSearch> {
  const pool = friend === undefined ? shares : best(shares, friend, (s) => [s.sharedBy]);
  if (pool.length === 0) {
    const friends = shares.flatMap((s) => s.sharedBy ?? []);
    return { kind: 'unknown-friend', friends: [...new Set(friends)] };
  }
  const byId = pool.find((s) => s.shareId === habit);
  if (byId !== undefined) {
    return { kind: 'found', share: byId };
  }
  const items = await overview.listShares(pool);
  const matches = best(items, habit, (i) => [i.name, i.label]);
  const [first] = matches;
  if (first !== undefined && matches.length === 1) {
    const share = pool.find((s) => s.shareId === first.shareId);
    if (share !== undefined) {
      return { kind: 'found', share };
    }
  }
  return matches.length > 0
    ? { kind: 'several', candidates: matches.map(candidate) }
    : { kind: 'none', candidates: items.map(candidate) };
}
