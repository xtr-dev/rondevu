import type { ErrorCode } from '@xtr-dev/rondevu-protocol';

export type RondevuErrorCode =
  | ErrorCode
  /** The operation did not complete in time. */
  | 'timeout'
  /** The other peer failed identity verification; the connection was not established. */
  | 'untrusted_peer'
  /** The other peer or its `authorize` callback refused the connection. */
  | 'rejected'
  /** The host or connection was closed locally before the operation finished. */
  | 'closed'
  /** WebRTC negotiation failed. */
  | 'failed';

export class RondevuError extends Error {
  constructor(
    readonly code: RondevuErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'RondevuError';
  }
}
