import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import type { HabitMetadata } from '@improvemess/lib-habits-share';
import type { HabitDetails } from '../../habits/overview.js';
import { CARD_META_KEY, habitCard } from './card-data.js';
import { CARD_PAGE } from './card-page.js';
import { contrast, habitTones } from './habit-colors.js';

const meta: HabitMetadata = {
  name: 'Running',
  description: '',
  category: '',
  color: 8,
  frequencyNumerator: 1,
  frequencyDenominator: 1,
  frequencyUnit: undefined,
  intervalMode: 0,
  type: 'NUMERICAL',
  unit: 'km',
  target: 5,
  targetType: 'AT_LEAST',
  targetUpper: undefined,
  historyStart: '2026-11-25',
  negativeSince: undefined,
  calendarPeriod: false,
  countDays: false,
  recordOnly: false,
  pauses: [],
};

function details(
  entries: [string, 'YES' | 'NO' | 'SKIP' | 'UNKNOWN' | 'VALUE', number?][],
): HabitDetails {
  return {
    shareId: 'share-id-1',
    label: 'Run',
    sharedBy: 'Anna',
    status: 'active',
    revision: 1,
    entries: [],
    currentStatus: 'YES',
    lastCheckInDate: undefined,
    currentStreakDays: 3,
    completionRateLast30Days: 0.5,
    allEntries: entries.map(([date, state, value]) => ({
      date,
      state,
      value,
      updatedAt: 'x',
      deviceId: 'device-id-1',
    })),
  };
}

// A Saturday.
const NOW = Date.parse('2026-12-12T12:00:00Z');

function kinds(card: ReturnType<typeof habitCard>): Record<string, string> {
  return Object.fromEntries(card.days.map((d) => [d.date, d.kind]));
}

describe('habit card data', () => {
  it('shows five weeks up to today, without ids', () => {
    const card = habitCard(
      details([
        ['2026-12-12', 'VALUE', 6],
        ['2026-12-11', 'VALUE', 2.345],
        ['2026-12-10', 'SKIP'],
        ['2026-12-09', 'NO'],
        ['2026-12-08', 'YES'],
        ['2026-12-07', 'UNKNOWN'],
      ]),
      meta,
      NOW,
    );
    expect(card.days).toHaveLength(35);
    expect(card.days[0]?.date).toBe('2026-11-09');
    expect(kinds(card)).toMatchObject({
      '2026-11-24': 'blank',
      '2026-11-25': 'empty',
      '2026-12-07': 'empty',
      '2026-12-08': 'done',
      '2026-12-09': 'missed',
      '2026-12-10': 'skip',
      '2026-12-11': 'partial',
      '2026-12-12': 'done',
      '2026-12-13': 'blank',
    });
    expect(card.days.find((d) => d.date === '2026-12-11')?.value).toBe('2.35');
    expect(card).toMatchObject({ name: 'Running', friend: 'Anna', streakDays: 3, ended: false });
    expect(JSON.stringify(card)).not.toMatch(/share-id-1|device-id-1/);
  });

  it('ends at the asked day and judges other goals', () => {
    const values: [string, 'VALUE', number][] = [['2026-11-30', 'VALUE', 4]];
    const day = (over: Partial<HabitMetadata>): string | undefined =>
      kinds(habitCard(details(values), { ...meta, ...over }, NOW, '2026-12-01'))['2026-11-30'];
    expect(day({})).toBe('partial');
    expect(day({ targetType: 'AT_MOST' })).toBe('done');
    expect(day({ targetType: 'BETWEEN', target: 3, targetUpper: 4 })).toBe('done');
    expect(day({ frequencyDenominator: 7, target: 1 })).toBe('partial');
    const card = habitCard(
      details([]),
      { ...meta, negativeSince: '2026-11-30' },
      NOW,
      '2026-12-01',
    );
    expect(kinds(card)).toMatchObject({
      '2026-11-29': 'empty',
      '2026-12-01': 'done',
      '2026-12-02': 'blank',
    });
  });

  it('keeps the habit name readable in both themes', () => {
    for (let color = 0; color <= 22; color++) {
      expect(contrast(habitTones(color, 'light').ink, '#FFFFFF')).toBeGreaterThanOrEqual(4.5);
      expect(contrast(habitTones(color, 'dark').ink, '#212121')).toBeGreaterThanOrEqual(4.5);
    }
    expect(habitTones(99, 'light').main).toBe('#1976D2');
  });
});

/** Runs the card's script against a minimal host and DOM. */
function runCard(): {
  posted: { id?: number; method?: string; params?: Record<string, unknown> }[];
  root: FakeNode;
  receive: (data: object) => void;
} {
  const posted: ReturnType<typeof runCard>['posted'] = [];
  const nodes: FakeNode = createNode();
  let listener: ((event: object) => void) | undefined;
  const parent = { postMessage: (message: (typeof posted)[number]) => posted.push(message) };
  const window = {
    parent,
    matchMedia: () => ({ matches: false }),
    addEventListener: (_type: string, fn: (event: object) => void) => (listener = fn),
  };
  const document = {
    documentElement: { setAttribute: vi.fn(), getBoundingClientRect: () => ({}) },
    getElementById: () => nodes,
    createElement: createNode,
  };
  const script = /<script>([\s\S]*)<\/script>/.exec(CARD_PAGE)?.[1] ?? '';
  runInNewContext(script, {
    window,
    document,
    ResizeObserver: class {
      public observe = vi.fn();
    },
  });
  return {
    posted,
    root: nodes,
    receive: (data) => listener?.({ source: parent, data: { jsonrpc: '2.0', ...data } }),
  };
}

interface FakeNode {
  className: string;
  textContent: string;
  title: string;
  hidden: boolean;
  children: FakeNode[];
  style: { setProperty: () => void };
  setAttribute: () => void;
  appendChild: (child: FakeNode) => void;
  replaceChildren: () => void;
}

function createNode(): FakeNode {
  const node: FakeNode = {
    className: '',
    textContent: '',
    title: '',
    hidden: false,
    children: [],
    style: { setProperty: vi.fn() },
    setAttribute: vi.fn(),
    appendChild: (child) => node.children.push(child),
    replaceChildren: () => (node.children.length = 0),
  };
  return node;
}

describe('habit card page', () => {
  it('does the MCP Apps handshake and renders the tool result', () => {
    const { posted, root, receive } = runCard();
    expect(posted[0]).toMatchObject({
      id: 1,
      method: 'ui/initialize',
      params: { protocolVersion: '2026-01-26' },
    });
    receive({ id: 1, result: { hostContext: { theme: 'dark' } } });
    expect(posted[1]?.method).toBe('ui/notifications/initialized');
    const card = habitCard(details([['2026-12-12', 'YES']]), meta, NOW);
    receive({
      method: 'ui/notifications/tool-result',
      params: { content: [], _meta: { [CARD_META_KEY]: card } },
    });
    expect(root.hidden).toBe(false);
    expect(root.children.map((c) => c.textContent).slice(0, 3)).toEqual([
      'Running',
      'From Anna',
      'Streak: 3 days',
    ]);
    expect(root.children.at(-1)?.children).toHaveLength(7 + 35);
  });

  it('stays empty for a result without a card and answers pings', () => {
    const { posted, root, receive } = runCard();
    receive({ method: 'ui/notifications/tool-result', params: { content: [] } });
    expect(root.hidden).toBe(true);
    receive({ id: 7, method: 'ping' });
    expect(posted.at(-1)).toMatchObject({ id: 7, result: {} });
  });

  it('loads nothing from anywhere', () => {
    expect(CARD_PAGE).not.toMatch(/https?:\/\/|innerHTML|__/);
  });
});
