import { fromBase64Url, fromUtf8 } from './encoding.js';

/**
 * Claims inside a connect token. A token lets its holder ask the signaling
 * server for an introduction to hosts of one app. It is issued and verified by
 * the server; peers treat it as opaque apart from reading these claims.
 */
export interface ConnectTokenClaims {
  /** Project id. */
  p: string;
  /** App name. */
  a: string;
  /** Expiry as a Unix timestamp in seconds. */
  exp: number;
}

/**
 * Reads the claims of a connect token WITHOUT verifying it. Useful for showing
 * when an invite expires; never use the result for an access decision.
 */
export function decodeConnectToken(token: string): ConnectTokenClaims | null {
  const [payload] = token.split('.');
  if (!payload) return null;
  try {
    const claims = JSON.parse(fromUtf8(fromBase64Url(payload))) as Partial<ConnectTokenClaims>;
    if (typeof claims.p !== 'string' || typeof claims.a !== 'string' || typeof claims.exp !== 'number') return null;
    return { p: claims.p, a: claims.a, exp: claims.exp };
  } catch {
    return null;
  }
}
