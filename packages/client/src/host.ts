import {
  DEFAULT_SERVER,
  formatInviteLink,
  generateIdentity,
  sdpSigningInput,
  sign,
  verify,
} from '@xtr-dev/rondevu-protocol';
import type { Access, IceServer, Identity, ServerMessage, SignalData } from '@xtr-dev/rondevu-protocol';
import { Connection } from './connection.js';
import { Emitter } from './emitter.js';
import { RondevuError } from './errors.js';
import { serveHttp } from './http.js';
import type { HttpHandler } from './http.js';
import { candidateToJson, resolveRtc } from './rtc.js';
import type { RtcImplementation } from './rtc.js';
import { SignalingSocket } from './signaling.js';

export interface ServeOptions {
  /** Project id, `prj_...`. */
  project: string;
  /** App name within the project. Clients connect to this name. */
  app: string;
  /** Project secret key, `rdv_sk_...`. Keep it on the machine that hosts the app. */
  apiKey: string;
  /**
   * The host's identity. Pass a stored identity so the public key, which clients
   * pin, stays the same across restarts. A fresh one is generated when omitted.
   */
  identity?: Identity;
  /**
   * `token` (default): only clients holding an invite from `invite()` are introduced.
   * `public`: anyone who knows the project and app name can connect.
   */
  access?: Access;
  /**
   * Decides whether a client may connect, given its verified public key.
   * Runs after the client's identity has been checked, before any connection is made.
   */
  authorize?: (peer: { publicKey: string }) => boolean | Promise<boolean>;
  /** Signaling server origin. Defaults to the hosted Rondevu service. */
  server?: string;
  /** WebRTC implementation, needed in Node when `@roamhq/wrtc` is not installed. */
  rtc?: RtcImplementation;
  /** Overrides the ICE servers provided by the signaling server. */
  iceServers?: IceServer[];
  /**
   * Only connect through the relay, never directly. This hides the machine's
   * IP addresses from the other peer, at the cost of relay usage and latency.
   */
  relayOnly?: boolean;
  /** How long a client has to complete a connection after being introduced. Default 30 seconds. */
  connectTimeoutMs?: number;
  /**
   * Serves a web app: every connection answers HTTP requests with this handler, and invite
   * links open the app when someone opens them in a browser. Use `staticFiles()` or `proxyTo()`
   * from `@xtr-dev/rondevu-client/node`, or any function from a Request to a Response.
   * Connections of such a host carry only HTTP; `send` and `message` are not available on them.
   */
  http?: HttpHandler;
}

export interface HostEvents extends Record<string, unknown> {
  /** A client connected and its identity was verified. */
  connection: Connection;
  /** The link to the signaling server went down or came back. Existing connections are unaffected. */
  signaling: 'connected' | 'disconnected';
  /** The host stopped permanently, for example because its API key was revoked. */
  error: RondevuError;
}

export interface InviteResult {
  /** Shareable link that `connect()` accepts. Contains the token and this host's public key. */
  link: string;
  token: string;
  /** Expiry of the token in milliseconds since the Unix epoch. */
  expiresAt: number;
}

/** A client that has been introduced by the server but is not connected yet. */
interface PendingSession {
  peer: string;
  iceServers: IceServer[];
  pc?: RTCPeerConnection;
  /** True once an offer has been accepted for processing, so a repeated offer is ignored. */
  offerSeen: boolean;
  remoteDescriptionSet: boolean;
  /** Candidates that arrived before the remote description was set and cannot be added yet. */
  queuedCandidates: Record<string, unknown>[];
  timer: ReturnType<typeof setTimeout>;
}

const SIGNALING_OPEN_TIMEOUT_MS = 15_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

/** Makes an app reachable: registers with the signaling server and accepts client connections. */
export async function serve(options: ServeOptions): Promise<Host> {
  const rtc = await resolveRtc(options.rtc);
  const identity = options.identity ?? (await generateIdentity());
  const host = new Host(options, identity, rtc);
  await host.start();
  return host;
}

export class Host extends Emitter<HostEvents> {
  /** This host's public key. Clients pin it to be sure they reach this host. */
  readonly publicKey: string;

  private signaling?: SignalingSocket;
  private closed = false;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private readonly sessions = new Map<string, PendingSession>();
  private readonly pendingMints = new Map<string, { resolve: (r: InviteResult) => void; reject: (e: Error) => void }>();
  private readonly connections = new Set<Connection>();
  private mintCounter = 0;

  /** @internal Use `serve()`. */
  constructor(
    private readonly options: ServeOptions,
    private readonly identity: Identity,
    private readonly rtc: RtcImplementation,
  ) {
    super();
    this.publicKey = identity.publicKey;
  }

  /** @internal */
  async start(): Promise<void> {
    await this.openSignaling();
  }

  /**
   * Link for clients when the app is `public`. It pins this host's key but
   * carries no token, so it only works while `access` is `public`.
   */
  get link(): string {
    return formatInviteLink({ ...this.linkBase(), hostKey: this.publicKey });
  }

  /** Creates an invite link that lets a client connect to this host until it expires. Default lifetime is 24 hours. */
  invite(options: { ttlSeconds?: number } = {}): Promise<InviteResult> {
    if (!this.signaling) {
      return Promise.reject(new RondevuError('unavailable', 'Not connected to the signaling server'));
    }
    const ref = `m${++this.mintCounter}`;
    return new Promise((resolve, reject) => {
      this.pendingMints.set(ref, { resolve, reject });
      this.signaling!.send({ t: 'mint', ref, ttlSeconds: options.ttlSeconds });
    });
  }

  /** Stops accepting clients and closes every connection made through this host. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.reconnectTimer);
    this.signaling?.close();
    this.signaling = undefined;
    this.failPendingMints(new RondevuError('closed', 'Host closed'));
    for (const session of [...this.sessions.keys()]) this.dropSession(session);
    for (const connection of [...this.connections]) connection.close();
  }

  private linkBase() {
    const { project, app, server } = this.options;
    return { project, app, server: server && server !== DEFAULT_SERVER ? server : undefined, web: this.options.http ? true : undefined };
  }

  private async openSignaling(): Promise<void> {
    const socket = await SignalingSocket.open({
      server: this.options.server ?? DEFAULT_SERVER,
      project: this.options.project,
      app: this.options.app,
      role: 'host',
      identity: this.identity,
      apiKey: this.options.apiKey,
      access: this.options.access,
      timeoutMs: SIGNALING_OPEN_TIMEOUT_MS,
    });
    if (this.closed) return socket.close();
    socket.onMessage = (message) => this.onMessage(message);
    socket.onClose = () => {
      this.signaling = undefined;
      this.failPendingMints(new RondevuError('unavailable', 'Signaling connection lost'));
      this.emit('signaling', 'disconnected');
      this.scheduleReconnect(RECONNECT_MIN_MS);
    };
    this.signaling = socket;
  }

  /**
   * Re-registers with the signaling server after the link dropped, backing off
   * up to 30 seconds. Gives up only when the server rejects the credentials,
   * since retrying cannot fix that.
   */
  private scheduleReconnect(delayMs: number): void {
    if (this.closed) return;
    const jittered = delayMs * (0.5 + Math.random() * 0.5);
    this.reconnectTimer = setTimeout(async () => {
      try {
        await this.openSignaling();
        if (!this.closed) this.emit('signaling', 'connected');
      } catch (error) {
        const code = error instanceof RondevuError ? error.code : 'unavailable';
        if (code === 'unauthorized' || code === 'forbidden') {
          this.close();
          this.emit('error', error as RondevuError);
        } else {
          this.scheduleReconnect(Math.min(delayMs * 2, RECONNECT_MAX_MS));
        }
      }
    }, jittered);
  }

  private failPendingMints(error: Error): void {
    for (const pending of this.pendingMints.values()) pending.reject(error);
    this.pendingMints.clear();
  }

  private onMessage(message: ServerMessage): void {
    switch (message.t) {
      case 'session': {
        const timer = setTimeout(
          () => this.dropSession(message.session, 'timeout'),
          this.options.connectTimeoutMs ?? 30_000,
        );
        this.sessions.set(message.session, {
          peer: message.peer,
          iceServers: message.iceServers,
          offerSeen: false,
          remoteDescriptionSet: false,
          queuedCandidates: [],
          timer,
        });
        return;
      }
      case 'signal': {
        const session = this.sessions.get(message.session);
        if (session) void this.onSignal(message.session, session, message.data);
        return;
      }
      case 'closed': {
        // A client that disconnects from signaling may simply have finished connecting and no longer
        // need it, so only an explicit close from the client aborts a connection still being set up.
        if (message.reason !== 'peer_disconnected') this.dropSession(message.session);
        return;
      }
      case 'token': {
        const pending = this.pendingMints.get(message.ref);
        this.pendingMints.delete(message.ref);
        pending?.resolve({
          token: message.token,
          expiresAt: message.expiresAt,
          link: formatInviteLink({ ...this.linkBase(), hostKey: this.publicKey, token: message.token }),
        });
        return;
      }
      case 'error': {
        if (!message.ref) return;
        const pending = this.pendingMints.get(message.ref);
        this.pendingMints.delete(message.ref);
        pending?.reject(new RondevuError(message.code, message.message));
        return;
      }
    }
  }

  private async onSignal(id: string, session: PendingSession, data: SignalData): Promise<void> {
    if (data.kind === 'candidate') {
      if (!data.candidate) return;
      if (session.pc && session.remoteDescriptionSet) {
        // A candidate the implementation cannot use is not fatal; other candidates may still connect.
        session.pc.addIceCandidate(data.candidate).catch(() => {});
      } else {
        session.queuedCandidates.push(data.candidate);
      }
      return;
    }
    if (data.kind !== 'offer' || session.offerSeen) return;
    session.offerSeen = true;

    try {
      let trusted = false;
      try {
        const signed = sdpSigningInput({ session: id, kind: 'offer', from: session.peer, to: this.publicKey, sdp: data.sdp });
        trusted = await verify(session.peer, signed, data.signature);
      } catch {
        // An offer without a DTLS fingerprint cannot be tied to the client's identity.
      }
      if (!trusted) return this.dropSession(id, 'bad_signature');
      if (this.options.authorize && !(await this.options.authorize({ publicKey: session.peer }))) {
        return this.dropSession(id, 'unauthorized');
      }
      // The session may have timed out or been closed while the checks above were running.
      if (this.sessions.get(id) !== session) return;

      const pc = new this.rtc.RTCPeerConnection({
        iceServers: this.options.iceServers ?? session.iceServers,
        iceTransportPolicy: this.options.relayOnly ? 'relay' : 'all',
      });
      session.pc = pc;
      pc.onicecandidate = (event) => {
        if (event.candidate) {
          this.signaling?.send({ t: 'signal', session: id, data: { kind: 'candidate', candidate: candidateToJson(event.candidate) } });
        }
      };
      pc.ondatachannel = (event) => {
        const channel = event.channel;
        const onOpen = () => this.onConnected(id, session, pc, channel);
        if (channel.readyState === 'open') onOpen();
        else channel.onopen = onOpen;
      };

      await pc.setRemoteDescription({ type: 'offer', sdp: data.sdp });
      session.remoteDescriptionSet = true;
      for (const candidate of session.queuedCandidates.splice(0)) pc.addIceCandidate(candidate).catch(() => {});

      await pc.setLocalDescription(await pc.createAnswer());
      const sdp = pc.localDescription!.sdp;
      const signature = await sign(
        this.identity,
        sdpSigningInput({ session: id, kind: 'answer', from: this.publicKey, to: session.peer, sdp }),
      );
      this.signaling?.send({ t: 'signal', session: id, data: { kind: 'answer', sdp, signature } });
    } catch {
      this.dropSession(id, 'failed');
    }
  }

  private onConnected(id: string, session: PendingSession, pc: RTCPeerConnection, channel: RTCDataChannel): void {
    if (this.sessions.get(id) !== session) return;
    clearTimeout(session.timer);
    this.sessions.delete(id);
    pc.onicecandidate = null;
    pc.ondatachannel = null;
    channel.onopen = null;

    const connection = new Connection(pc, channel, session.peer);
    this.connections.add(connection);
    connection.on('close', () => this.connections.delete(connection));
    if (this.options.http) serveHttp(connection, this.options.http);
    this.emit('connection', connection);
  }

  /** Abandons a session that is still being set up. With a reason, also tells the client why. */
  private dropSession(id: string, reason?: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    this.sessions.delete(id);
    clearTimeout(session.timer);
    session.pc?.close();
    if (reason) this.signaling?.send({ t: 'close', session: id, reason });
  }
}
