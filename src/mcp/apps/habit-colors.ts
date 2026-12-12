/** The app's habit colours (`PaletteColor` and `DarkTheme` of Improvemess Habits), by index. */
const LIGHT = (
  'D32F2F E64A19 F57C00 FF8F00 F9A825 AFB42B 7CB342 388E3C 00897B 00ACC1 039BE5 1976D2 ' +
  '303F9F 5E35B1 8E24AA D81B60 5D4037 303030 757575 AAAAAA 09594F 3E3382 5C657B'
).split(' ');
const DARK = (
  'EF9A9A FFAB91 FFCC80 FFECB3 FFF59D E6EE9C C5E1A5 69F0AE 80CBC4 80DEEA 81D4FA 64B5F6 ' +
  '9FA8DA B39DDB CE93D8 F48FB1 BCAAA4 F5F5F5 E0E0E0 9E9E9E 7FD4C4 B8B0F0 B0B6C3'
).split(' ');
const FALLBACK = 11;
const CARD = { light: '#FFFFFF', dark: '#212121' };

export interface HabitTones {
  /** Fill of a done day. */
  main: string;
  /** Text on `main`. */
  onMain: string;
  /** The habit colour, readable as text on the card. */
  ink: string;
  /** Tinted background for a day with a value. */
  soft: string;
}

function channels(hex: string): number[] {
  return [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
}

function luminance(hex: string): number {
  const [r = 0, g = 0, b = 0] = channels(hex).map((value) => {
    const v = value / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [low = 0, high = 0] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (high + 0.05) / (low + 0.05);
}

function mix(a: string, b: string, weight: number): string {
  const other = channels(b);
  const mixed = channels(a).map((v, i) => Math.round(v * (1 - weight) + (other[i] ?? v) * weight));
  return `#${mixed.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

/** The same derivation as `HabitColorScheme` in the app. */
export function habitTones(color: number, theme: 'light' | 'dark'): HabitTones {
  const palette = theme === 'light' ? LIGHT : DARK;
  const main = `#${palette[color] ?? palette[FALLBACK] ?? ''}`;
  const card = CARD[theme];
  let ink = main;
  for (let weight = 0.05; contrast(ink, card) < 4.5 && weight <= 1; weight += 0.05) {
    ink = mix(main, theme === 'light' ? '#000000' : '#FFFFFF', weight);
  }
  return {
    main,
    onMain: contrast(main, '#FFFFFF') >= contrast(main, '#000000') ? '#FFFFFF' : '#000000',
    ink,
    soft: theme === 'light' ? mix(main, '#FFFFFF', 0.86) : mix(card, main, 0.28),
  };
}
