import { isPublicKey, isSignature } from './identity.js';

/** `host` serves an app and accepts connections; `client` connects to a host. */
export type Role = 'host' | 'client';

/**
 * Who the signaling server will introduce to a host.
 * `token`: only clients holding a connect token for this app.
 * `public`: any client that knows the project and app name.
 */
export type Access = 'token' | 'public';

export interface IceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

/** Payload peers exchange through the server to set up WebRTC. Opaque to the server. */
export type SignalData =
  | { kind: 'offer' | 'answer'; sdp: string; signature: string }
  | { kind: 'candidate'; candidate: Record<string, unknown> | null };

// ---- Peer → server ----

export interface HelloMessage {
  t: 'hello';
  publicKey: string;
  /** Signature over `helloSigningInput`, proving the peer holds the secret key. */
  signature: string;
  /** Project secret key. Required for hosts. */
  apiKey?: string;
  /** Connect token. Required for clients unless the host is public. */
  token?: string;
  /** Hosts only. Defaults to `token`. */
  access?: Access;
}

export interface ConnectMessage {
  t: 'connect';
  /** Chosen by the client and echoed back, to match the reply to the request. */
  ref: string;
  /** Public key of the host to reach. Omit to let the server pick any available host. */
  host?: string;
}

export interface SignalMessage {
  t: 'signal';
  session: string;
  data: SignalData;
}

export interface CloseMessage {
  t: 'close';
  session: string;
  reason?: string;
}

/** Hosts only: asks the server for a connect token that lets one client reach this app. */
export interface MintMessage {
  t: 'mint';
  ref: string;
  ttlSeconds?: number;
}

export type PeerMessage = HelloMessage | ConnectMessage | SignalMessage | CloseMessage | MintMessage;

// ---- Server → peer ----

export interface ChallengeMessage {
  t: 'challenge';
  nonce: string;
}

export interface ReadyMessage {
  t: 'ready';
}

export interface SessionMessage {
  t: 'session';
  session: string;
  /** Public key of the other peer, as proven to the server by its hello signature. */
  peer: string;
  /** Present for the client: the `ref` of its connect request. */
  ref?: string;
  iceServers: IceServer[];
  /**
   * Present when the service has a relay but did not offer it for this session
   * because the organisation used up its relay allowance for the month. The
   * peers can still connect directly; only connections that need the relay fail.
   */
  relay?: 'quota_exceeded';
}

export interface ClosedMessage {
  t: 'closed';
  session: string;
  reason: string;
}

export interface TokenMessage {
  t: 'token';
  ref: string;
  token: string;
  expiresAt: number;
}

export type ErrorCode =
  | 'bad_request'
  | 'unauthorized'
  | 'forbidden'
  | 'no_host'
  | 'rate_limited'
  | 'limit_reached'
  | 'unavailable';

export interface ErrorMessage {
  t: 'error';
  code: ErrorCode;
  message: string;
  ref?: string;
  session?: string;
}

export type ServerMessage =
  | ChallengeMessage
  | ReadyMessage
  | SessionMessage
  | SignalMessage
  | ClosedMessage
  | TokenMessage
  | ErrorMessage;

// ---- Limits and identifiers ----

export const LIMITS = {
  /** Largest signaling frame the server accepts. SDPs are a few KB; this leaves ample room. */
  maxMessageBytes: 64 * 1024,
  /** A socket that has not completed hello within this time is closed. */
  helloTimeoutMs: 10_000,
  /** Sessions exist only to set up a connection and are removed after this time. */
  sessionTtlMs: 5 * 60_000,
  maxTokenTtlSeconds: 30 * 24 * 3600,
  defaultTokenTtlSeconds: 24 * 3600,
} as const;

/** Text frames answered by the server without waking the room, used by peers to detect dead sockets. */
export const KEEPALIVE = { ping: 'ping', pong: 'pong' } as const;

const PROJECT_ID_PATTERN = /^prj_[a-z0-9]{16}$/;
const APP_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const SHORT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function isProjectId(value: unknown): value is string {
  return typeof value === 'string' && PROJECT_ID_PATTERN.test(value);
}

/** App names are lowercase letters, digits and inner hyphens, 1-64 characters. */
export function isAppName(value: unknown): value is string {
  return typeof value === 'string' && APP_NAME_PATTERN.test(value);
}

function isShortId(value: unknown): value is string {
  return typeof value === 'string' && SHORT_ID_PATTERN.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseSignalData(value: unknown): SignalData | null {
  if (!isRecord(value)) return null;
  if (value.kind === 'offer' || value.kind === 'answer') {
    if (typeof value.sdp !== 'string' || !isSignature(value.signature)) return null;
    return { kind: value.kind, sdp: value.sdp, signature: value.signature };
  }
  if (value.kind === 'candidate') {
    if (value.candidate !== null && !isRecord(value.candidate)) return null;
    return { kind: 'candidate', candidate: value.candidate };
  }
  return null;
}

/**
 * Validates a frame received from a peer. Returns null for anything malformed,
 * so the server never acts on fields of the wrong type. Unknown fields are dropped.
 */
export function parsePeerMessage(raw: string): PeerMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;

  switch (value.t) {
    case 'hello': {
      if (!isPublicKey(value.publicKey) || !isSignature(value.signature)) return null;
      if (value.apiKey !== undefined && typeof value.apiKey !== 'string') return null;
      if (value.token !== undefined && typeof value.token !== 'string') return null;
      if (value.access !== undefined && value.access !== 'token' && value.access !== 'public') return null;
      return {
        t: 'hello',
        publicKey: value.publicKey,
        signature: value.signature,
        apiKey: value.apiKey,
        token: value.token,
        access: value.access,
      };
    }
    case 'connect': {
      if (!isShortId(value.ref)) return null;
      if (value.host !== undefined && !isPublicKey(value.host)) return null;
      return { t: 'connect', ref: value.ref, host: value.host };
    }
    case 'signal': {
      const data = parseSignalData(value.data);
      if (!isShortId(value.session) || !data) return null;
      return { t: 'signal', session: value.session, data };
    }
    case 'close': {
      if (!isShortId(value.session)) return null;
      if (value.reason !== undefined && (typeof value.reason !== 'string' || value.reason.length > 200)) return null;
      return { t: 'close', session: value.session, reason: value.reason };
    }
    case 'mint': {
      if (!isShortId(value.ref)) return null;
      const ttl = value.ttlSeconds;
      if (ttl === undefined) return { t: 'mint', ref: value.ref };
      if (typeof ttl !== 'number' || !Number.isInteger(ttl) || ttl < 1 || ttl > LIMITS.maxTokenTtlSeconds) return null;
      return { t: 'mint', ref: value.ref, ttlSeconds: ttl };
    }
    default:
      return null;
  }
}
