export type UnsafeShareHostReason =
  | 'invalid-url'
  | 'insecure-scheme'
  | 'credentials-in-url'
  | 'host-not-allowed'
  | 'private-address'
  | 'unresolvable'
  | 'too-many-redirects'
  | 'invalid-redirect'
  | 'response-too-large'
  | 'timeout'
  | 'unsupported-body';

/**
 * Thrown when an outbound share request is refused. The message carries the reason and at most the
 * host name; it never contains a path, query or fragment (invite URLs hold the share key in `#k=`).
 */
export class UnsafeShareHostError extends Error {
  constructor(
    public readonly reason: UnsafeShareHostReason,
    host?: string,
  ) {
    super(
      host === undefined
        ? `Share host rejected: ${reason}`
        : `Share host rejected: ${reason} (${host})`,
    );
    this.name = 'UnsafeShareHostError';
  }
}
