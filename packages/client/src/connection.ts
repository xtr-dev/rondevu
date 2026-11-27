import { Emitter } from './emitter.js';
import { RondevuError } from './errors.js';

export interface ConnectionEvents extends Record<string, unknown> {
  /** Text arrives as a string, binary data as an ArrayBuffer. */
  message: string | ArrayBuffer;
  /** Emitted once, when the connection ends for any reason. */
  close: void;
}

/** Above this many buffered bytes, `send` callers should wait for `drained()` before sending more. */
const HIGH_WATER_MARK = 1024 * 1024;
const LOW_WATER_MARK = 256 * 1024;
const DRAIN_POLL_MS = 20;

/**
 * An established, end-to-end authenticated peer-to-peer connection.
 * Messages are delivered reliably and in order.
 */
export class Connection extends Emitter<ConnectionEvents> {
  private isClosed = false;

  /** @internal Use `connect()` or a host's `connection` event to obtain a connection. */
  constructor(
    /** The underlying peer connection, for advanced use such as adding media tracks. */
    readonly pc: RTCPeerConnection,
    /** The underlying data channel. */
    readonly channel: RTCDataChannel,
    /** Public key of the other peer, verified against the encrypted connection itself. */
    readonly peer: string,
  ) {
    super();
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = LOW_WATER_MARK;
    channel.onmessage = (event) => this.emit('message', event.data as string | ArrayBuffer);
    channel.onclose = () => this.close();
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') this.close();
    };
  }

  get closed(): boolean {
    return this.isClosed;
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.isClosed) throw new RondevuError('closed', 'Connection is closed');
    // The DOM typings split send() into overloads per type; the cast selects one without changing behaviour.
    this.channel.send(data as string);
  }

  /**
   * Resolves once it is safe to send more without growing the send buffer
   * unboundedly. Await this between sends when streaming large amounts of data.
   */
  drained(): Promise<void> {
    if (this.isClosed || this.channel.bufferedAmount < HIGH_WATER_MARK) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        this.channel.removeEventListener('bufferedamountlow', done);
        clearInterval(poll);
        stopListening();
        resolve();
      };
      const stopListening = this.on('close', done);
      this.channel.addEventListener('bufferedamountlow', done);
      // @roamhq/wrtc reports bufferedAmount but never fires `bufferedamountlow`,
      // so the buffer level is also polled to keep senders from waiting forever in Node.
      const poll = setInterval(() => {
        if (this.channel.bufferedAmount <= LOW_WATER_MARK) done();
      }, DRAIN_POLL_MS);
    });
  }

  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.channel.onmessage = null;
    this.channel.onclose = null;
    this.pc.onconnectionstatechange = null;
    try {
      this.channel.close();
      this.pc.close();
    } catch {
      // Already closed by the other side.
    }
    this.emit('close', undefined);
  }
}
