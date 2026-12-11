import { describe, expect, it } from 'vitest';
import { AddShareRateLimiter, AddShareRateLimitError } from './add-share-rate-limit.js';

describe('AddShareRateLimiter', () => {
  it('allows `max` attempts per blob and then rejects with a retry hint', () => {
    let now = 1_000;
    const limiter = new AddShareRateLimiter({ max: 2, windowMs: 60_000 }, () => now);
    limiter.hit('a');
    limiter.hit('a');
    limiter.hit('b');
    now += 30_000;
    expect(() => limiter.hit('a')).toThrow(AddShareRateLimitError);
    try {
      limiter.hit('a');
    } catch (error) {
      expect((error as AddShareRateLimitError).retryAfterSeconds).toBe(30);
      expect((error as Error).message).not.toContain('a"');
    }
  });

  it('starts a new window after it elapsed', () => {
    let now = 0;
    const limiter = new AddShareRateLimiter({ max: 1, windowMs: 1000 }, () => now);
    limiter.hit('a');
    expect(() => limiter.hit('a')).toThrow(AddShareRateLimitError);
    now = 1000;
    expect(() => limiter.hit('a')).not.toThrow();
  });

  it('defaults to 10 per hour and forgets expired windows', () => {
    let now = 0;
    const limiter = new AddShareRateLimiter({}, () => now);
    for (let i = 0; i < 10; i++) {
      limiter.hit('a');
    }
    expect(() => limiter.hit('a')).toThrow(AddShareRateLimitError);
    for (let i = 0; i < 1100; i++) {
      limiter.hit(`id-${i}`);
    }
    now = 3_600_000;
    expect(() => limiter.hit('a')).not.toThrow();
  });
});
