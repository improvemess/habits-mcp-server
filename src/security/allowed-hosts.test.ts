import { describe, expect, it } from 'vitest';
import { isHostAllowed, parseAllowedShareHosts } from './allowed-hosts.js';

describe('parseAllowedShareHosts', () => {
  it('returns an empty list for unset or blank values', () => {
    expect(parseAllowedShareHosts(undefined)).toEqual([]);
    expect(parseAllowedShareHosts('')).toEqual([]);
    expect(parseAllowedShareHosts(' , ,')).toEqual([]);
  });

  it('trims, lowercases and drops trailing dots', () => {
    expect(parseAllowedShareHosts(' Habits.Example.com. , *.Friends.org ')).toEqual([
      'habits.example.com',
      '*.friends.org',
    ]);
  });
});

describe('isHostAllowed', () => {
  it('allows everything when the list is empty', () => {
    expect(isHostAllowed('anything.example', [])).toBe(true);
  });

  it('matches exact hosts', () => {
    expect(isHostAllowed('a.example', ['a.example'])).toBe(true);
    expect(isHostAllowed('b.example', ['a.example'])).toBe(false);
    expect(isHostAllowed('evil-a.example', ['a.example'])).toBe(false);
  });

  it('matches wildcard subdomains but not the apex or look-alikes', () => {
    expect(isHostAllowed('x.a.example', ['*.a.example'])).toBe(true);
    expect(isHostAllowed('a.example', ['*.a.example'])).toBe(false);
    expect(isHostAllowed('xa.example', ['*.a.example'])).toBe(false);
  });
});
