/** Too many `add_share` attempts for one vault in the current window. */
export class AddShareRateLimitError extends Error {
  constructor(public readonly retryAfterSeconds: number) {
    super(
      `Too many attempts to add shares. Try again in ${Math.max(1, Math.ceil(retryAfterSeconds / 60))} minute(s).`,
    );
    this.name = 'AddShareRateLimitError';
  }
}

export interface AddShareRateLimitOptions {
  /** Attempts allowed per window and blob. */
  max: number;
  windowMs: number;
}

export const DEFAULT_ADD_SHARE_MAX_PER_HOUR = 10;
const HOUR_MS = 60 * 60 * 1000;
const SWEEP_THRESHOLD = 1000;

/**
 * In-memory fixed-window counter per blobId, shared by the MCP tool and the web API (both go
 * through `ShareManagementService.addShare`). Every attempt counts, successful or not, because
 * each one makes the server contact a habits-server. State is lost on restart, which is fine:
 * the limit only bounds abuse, it is not a security boundary for secrets.
 */
export class AddShareRateLimiter {
  constructor(
    options: Partial<AddShareRateLimitOptions> = {},
    now: () => number = () => Date.now(),
  ) {
    this.options = {
      max: options.max ?? DEFAULT_ADD_SHARE_MAX_PER_HOUR,
      windowMs: options.windowMs ?? HOUR_MS,
    };
    this.now = now;
  }

  private readonly windows = new Map<string, { count: number; resetAt: number }>();
  private readonly options: AddShareRateLimitOptions;
  private readonly now: () => number;

  /** Counts one attempt; throws AddShareRateLimitError when the blob is over its limit. */
  public hit(blobId: string): void {
    const now = this.now();
    if (this.windows.size > SWEEP_THRESHOLD) {
      this.sweep(now);
    }
    let window = this.windows.get(blobId);
    if (window === undefined || window.resetAt <= now) {
      window = { count: 0, resetAt: now + this.options.windowMs };
      this.windows.set(blobId, window);
    }
    if (window.count >= this.options.max) {
      throw new AddShareRateLimitError(Math.ceil((window.resetAt - now) / 1000));
    }
    window.count++;
  }

  private sweep(now: number): void {
    for (const [key, window] of this.windows) {
      if (window.resetAt <= now) {
        this.windows.delete(key);
      }
    }
  }
}
