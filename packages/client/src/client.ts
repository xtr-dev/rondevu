import {
  DEFAULT_SERVER,
  generateIdentity,
  parseInviteLink,
  sdpSigningInput,
  sign,
  verify,
} from '@xtr-dev/rondevu-protocol';
import type { IceServer, Identity, ServerMessage } from '@xtr-dev/rondevu-protocol';
import { Connection } from './connection.js';
import { RondevuError } from './errors.js';
import { candidateToJson, resolveRtc } from './rtc.js';
import type { RtcImplementation } from './rtc.js';
import { SignalingSocket } from './signaling.js';

export interface ConnectOptions {
  project: string;
  app: string;
  /**
   * Public key of the host to reach. When set, the connection only succeeds if
   * the peer proves it holds this key, so not even the signaling server can
   * impersonate the host. Without it, the client trusts whichever host the
   * server introduces.
   */
  hostKey?: string;
  /** Connect token from an invite. Not needed for public apps. */
  token?: string;
  /** The client's identity. A fresh one is generated when omitted. */
  identity?: Identity;
  server?: string;
  rtc?: RtcImplementation;
  /** Overrides the ICE servers provided by the signaling server. */
  iceServers?: IceServer[];
  /**
   * Only connect through the relay, never directly. This hides the machine's
   * IP addresses from the other peer, at the cost of relay usage and latency.
   */
  relayOnly?: boolean;
  /** Total time allowed to establish the connection. Default 30 seconds. */
  timeoutMs?: number;
}

/** Runtime options that an invite link does not carry. */
export type ConnectLinkOptions = Pick<ConnectOptions, 'identity' | 'rtc' | 'iceServers' | 'relayOnly' | 'timeoutMs'>;

/**
 * Connects to a host. Accepts an invite link from `host.invite()` / `host.link`,
 * or explicit options. Resolves once the peer-to-peer connection is open and
 * the host's identity has been verified.
 */
export async function connect(link: string, options?: ConnectLinkOptions): Promise<Connection>;
export async function connect(options: ConnectOptions): Promise<Connection>;
export async function connect(target: string | ConnectOptions, extra: ConnectLinkOptions = {}): Promise<Connection> {
  const options: ConnectOptions = typeof target === 'string' ? { ...extra, ...parseInviteLink(target) } : target;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const deadline = Date.now() + timeoutMs;
  const rtc = await resolveRtc(options.rtc);
  const identity = options.identity ?? (await generateIdentity());

  const signaling = await SignalingSocket.open({
    server: options.server ?? DEFAULT_SERVER,
    project: options.project,
    app: options.app,
    role: 'client',
    identity,
    token: options.token,
    timeoutMs,
  });

  return new Promise<Connection>((resolve, reject) => {
    const ref = 'c1';
    let session: string | undefined;
    let hostKey: string | undefined;
    let pc: RTCPeerConnection | undefined;
    let remoteDescriptionSet = false;
    /** True once an answer has been accepted for processing, so a repeated answer is ignored. */
    let answerSeen = false;
    let settled = false;
    /** True when the service withheld its relay because the project's monthly allowance is used up. */
    let relayWithheld = false;
    const queuedCandidates: Record<string, unknown>[] = [];

    const fail = (error: RondevuError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (session) signaling.send({ t: 'close', session, reason: 'aborted' });
      signaling.close();
      pc?.close();
      reject(error);
    };
    const timer = setTimeout(
      () => fail(new RondevuError('timeout', 'Timed out connecting to the host')),
      Math.max(0, deadline - Date.now()),
    );

    const start = async (id: string, peer: string, iceServers: IceServer[]) => {
      if (options.hostKey && peer !== options.hostKey) {
        return fail(new RondevuError('untrusted_peer', 'The server introduced a different host than the one requested'));
      }
      session = id;
      hostKey = peer;
      pc = new rtc.RTCPeerConnection({
        iceServers: options.iceServers ?? iceServers,
        iceTransportPolicy: options.relayOnly ? 'relay' : 'all',
      });
      const channel = pc.createDataChannel('rondevu');
      // Registered before the local description is set, so no early candidate is missed.
      pc.onicecandidate = (event) => {
        if (event.candidate) {
          signaling.send({ t: 'signal', session: id, data: { kind: 'candidate', candidate: candidateToJson(event.candidate) } });
        }
      };
      pc.onconnectionstatechange = () => {
        if (pc!.connectionState !== 'failed') return;
        fail(
          new RondevuError(
            'failed',
            relayWithheld
              ? 'Could not establish a direct route to the host, and no relay was offered because the relay allowance of this project for the month is used up'
              : 'Could not establish a route to the host',
          ),
        );
      };
      channel.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        pc!.onicecandidate = null;
        channel.onopen = null;
        // Signaling is only needed for setup; closing it frees the session on the server.
        signaling.close();
        resolve(new Connection(pc!, channel, peer));
      };

      await pc.setLocalDescription(await pc.createOffer());
      const sdp = pc.localDescription!.sdp;
      const signature = await sign(identity, sdpSigningInput({ session: id, kind: 'offer', from: identity.publicKey, to: peer, sdp }));
      signaling.send({ t: 'signal', session: id, data: { kind: 'offer', sdp, signature } });
    };

    const onAnswer = async (sdp: string, signature: string) => {
      if (!pc || !session || !hostKey || answerSeen) return;
      answerSeen = true;
      let trusted = false;
      try {
        const signed = sdpSigningInput({ session, kind: 'answer', from: hostKey, to: identity.publicKey, sdp });
        trusted = await verify(hostKey, signed, signature);
      } catch {
        // An answer without a DTLS fingerprint cannot be tied to the host's identity.
      }
      if (!trusted) return fail(new RondevuError('untrusted_peer', 'The host could not prove its identity'));
      await pc.setRemoteDescription({ type: 'answer', sdp });
      remoteDescriptionSet = true;
      for (const candidate of queuedCandidates.splice(0)) pc.addIceCandidate(candidate).catch(() => {});
    };

    const onError = (error: unknown) =>
      fail(error instanceof RondevuError ? error : new RondevuError('failed', `Negotiation failed: ${String(error)}`));

    signaling.onClose = () => fail(new RondevuError('unavailable', 'Signaling connection lost while connecting'));
    signaling.onMessage = (message: ServerMessage) => {
      switch (message.t) {
        case 'session':
          if (message.ref !== ref || session) return;
          relayWithheld = message.relay === 'quota_exceeded';
          start(message.session, message.peer, message.iceServers).catch(onError);
          return;
        case 'signal':
          if (message.session !== session) return;
          if (message.data.kind === 'answer') {
            onAnswer(message.data.sdp, message.data.signature).catch(onError);
          } else if (message.data.kind === 'candidate' && message.data.candidate) {
            if (pc && remoteDescriptionSet) pc.addIceCandidate(message.data.candidate).catch(() => {});
            else queuedCandidates.push(message.data.candidate);
          }
          return;
        case 'closed':
          if (message.session !== session) return;
          session = undefined;
          return fail(
            message.reason === 'unauthorized'
              ? new RondevuError('rejected', 'The host refused the connection')
              : new RondevuError('failed', `The host ended the connection attempt: ${message.reason}`),
          );
        case 'error':
          if (message.ref === ref || (session && message.session === session)) {
            fail(new RondevuError(message.code, message.message));
          }
          return;
      }
    };

    signaling.send({ t: 'connect', ref, host: options.hostKey });
  });
}

export interface Usage {
  /** Calendar month the numbers cover, as `YYYY-MM` in UTC. */
  period: string;
  plan: string;
  relay: {
    /** Bytes relayed this period by all projects of the organisation. */
    usedBytes: number;
    /** Monthly relay allowance of the organisation's plan. */
    limitBytes: number;
    /** True when the allowance is used up and new sessions are not offered the relay. */
    exceeded: boolean;
  };
}

/** Reads the relay usage of the organisation that owns the project. Needs the project secret key. */
export async function getUsage(options: { apiKey: string; server?: string }): Promise<Usage> {
  const response = await fetch(new URL('/v1/usage', options.server ?? DEFAULT_SERVER), {
    headers: { Authorization: `Bearer ${options.apiKey}` },
  });
  if (!response.ok) {
    throw new RondevuError(response.status === 401 ? 'unauthorized' : 'unavailable', `HTTP ${response.status}`);
  }
  return (await response.json()) as Usage;
}

/**
 * Asks the signaling server for a connect token over HTTPS. For backends that
 * hand out access themselves; it needs the project secret key, so never call it
 * from a browser or ship the key to clients.
 */
export async function createConnectToken(options: {
  apiKey: string;
  app: string;
  ttlSeconds?: number;
  server?: string;
}): Promise<{ token: string; expiresAt: number }> {
  const response = await fetch(new URL('/v1/tokens', options.server ?? DEFAULT_SERVER), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${options.apiKey}` },
    body: JSON.stringify({ app: options.app, ttlSeconds: options.ttlSeconds }),
  });
  const body = (await response.json().catch(() => ({}))) as { token?: string; expiresAt?: number; error?: string };
  if (!response.ok || !body.token || !body.expiresAt) {
    throw new RondevuError(response.status === 401 ? 'unauthorized' : 'unavailable', body.error ?? `HTTP ${response.status}`);
  }
  return { token: body.token, expiresAt: body.expiresAt };
}
