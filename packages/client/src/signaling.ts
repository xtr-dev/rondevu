import { KEEPALIVE, helloSigningInput, sign } from '@xtr-dev/rondevu-protocol';
import type { Access, Identity, PeerMessage, Role, ServerMessage } from '@xtr-dev/rondevu-protocol';
import { RondevuError } from './errors.js';

const KEEPALIVE_INTERVAL_MS = 20_000;
const KEEPALIVE_TIMEOUT_MS = 10_000;

export interface SignalingOptions {
  server: string;
  project: string;
  app: string;
  role: Role;
  identity: Identity;
  apiKey?: string;
  token?: string;
  access?: Access;
  timeoutMs: number;
}

/** An authenticated WebSocket to the signaling room of one app. */
export class SignalingSocket {
  /** Called for every server message after the socket is ready. Assign right after `open` resolves. */
  onMessage: (message: ServerMessage) => void = () => {};
  /** Called once when the socket closes for any reason other than a local `close()`. */
  onClose: () => void = () => {};

  private closed = false;
  private keepaliveTimer?: ReturnType<typeof setInterval>;
  private pongTimer?: ReturnType<typeof setTimeout>;

  private constructor(private readonly ws: WebSocket) {}

  /** Opens the socket and completes the challenge-response hello. Rejects with the server's error if it refuses. */
  static open(options: SignalingOptions): Promise<SignalingSocket> {
    const base = new URL(options.server);
    base.protocol = base.protocol === 'http:' ? 'ws:' : 'wss:';
    base.pathname = `/v1/signal/${options.project}/${options.app}`;
    base.search = `?role=${options.role}`;

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(base);
      const socket = new SignalingSocket(ws);
      let ready = false;
      let settled = false;

      const failOpen = (error: RondevuError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.closed = true;
        ws.close();
        reject(error);
      };
      const timer = setTimeout(
        () => failOpen(new RondevuError('timeout', 'Timed out opening the signaling connection')),
        options.timeoutMs,
      );

      ws.onmessage = (event) => {
        if (event.data === KEEPALIVE.pong) return socket.onPong();
        if (typeof event.data !== 'string') return;
        let message: ServerMessage;
        try {
          message = JSON.parse(event.data) as ServerMessage;
        } catch {
          return;
        }
        if (ready) return socket.onMessage(message);

        if (message.t === 'challenge') {
          const input = helloSigningInput({ ...options, nonce: message.nonce });
          sign(options.identity, input).then(
            (signature) =>
              socket.send({
                t: 'hello',
                publicKey: options.identity.publicKey,
                signature,
                apiKey: options.apiKey,
                token: options.token,
                access: options.access,
              }),
            () => failOpen(new RondevuError('failed', 'Could not sign with the given identity')),
          );
        } else if (message.t === 'ready') {
          ready = true;
          settled = true;
          clearTimeout(timer);
          socket.startKeepalive();
          resolve(socket);
        } else if (message.t === 'error') {
          failOpen(new RondevuError(message.code, message.message));
        }
      };

      ws.onclose = () => {
        if (!ready) {
          failOpen(
            new RondevuError(
              'unavailable',
              'Could not open the signaling connection. Check the server URL and that the project exists.',
            ),
          );
        } else {
          socket.handleClose();
        }
      };
      // An error is always followed by a close event, which carries the handling.
      ws.onerror = () => {};
    });
  }

  /** Sends a message. Silently dropped when the socket is no longer open. */
  send(message: PeerMessage): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
  }

  /** Closes the socket without triggering `onClose`. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopKeepalive();
    this.ws.close();
  }

  private handleClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopKeepalive();
    this.onClose();
  }

  /** Detects connections that died without a close frame, such as after a network change or laptop sleep. */
  private startKeepalive(): void {
    this.keepaliveTimer = setInterval(() => {
      if (this.ws.readyState !== WebSocket.OPEN) return;
      this.ws.send(KEEPALIVE.ping);
      this.pongTimer ??= setTimeout(() => {
        this.ws.close();
        this.handleClose();
      }, KEEPALIVE_TIMEOUT_MS);
    }, KEEPALIVE_INTERVAL_MS);
  }

  private onPong(): void {
    clearTimeout(this.pongTimer);
    this.pongTimer = undefined;
  }

  private stopKeepalive(): void {
    clearInterval(this.keepaliveTimer);
    clearTimeout(this.pongTimer);
  }
}
