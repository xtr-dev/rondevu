import type { Connection } from './connection.js';
import { RondevuError } from './errors.js';

/**
 * HTTP requests and responses carried over a Rondevu connection.
 *
 * This is what lets a host serve a web app to browsers: the page that opens an
 * invite link fetches the app's files and API calls through the peer-to-peer
 * connection instead of from a web server. A program can use it too, with
 * `createFetch` on the connecting side and `serveHttp` on the host.
 *
 * On the wire, each request has a number chosen by the client. Text messages are
 * JSON and carry the head of a request or response, the end of a body, an error
 * or a cancellation. Binary messages carry body bytes: four bytes with the
 * request number, then the data. A connection used this way carries nothing else.
 */

/** Answers one request. `info.peer` is the verified public key of whoever sent it. */
export type HttpHandler = (request: Request, info: { peer: string }) => Response | Promise<Response>;

type HeaderList = [string, string][];
type Frame =
  | { t: 'req'; id: number; method: string; url: string; headers: HeaderList; body: boolean }
  | { t: 'res'; id: number; status: number; statusText: string; headers: HeaderList }
  | { t: 'end'; id: number }
  | { t: 'err'; id: number; message: string }
  | { t: 'cancel'; id: number };

/** Body bytes per message. With the 4-byte request number this stays under the 16 KB that every WebRTC implementation delivers. */
const CHUNK_BYTES = 15 * 1024;
/** A request or response head must fit one message. Larger ones are refused rather than split. */
const MAX_HEAD_BYTES = 15 * 1024;
/** Request bodies are collected in memory before the handler runs, so they are capped. */
const MAX_REQUEST_BODY_BYTES = 64 * 1024 * 1024;
/** Header through which a handler learns who is asking. A value sent by the client is discarded. */
export const PEER_HEADER = 'x-rondevu-peer';
/** Responses with these statuses cannot have a body, and constructing one with a body throws. */
const BODILESS = new Set([101, 204, 205, 304]);

function headerList(headers: Headers): HeaderList {
  const list: HeaderList = [];
  headers.forEach((value, name) => list.push([name, value]));
  return list;
}

function parseFrame(text: string): Frame | null {
  try {
    const frame = JSON.parse(text) as Frame;
    return frame && typeof frame === 'object' && typeof frame.t === 'string' && Number.isInteger(frame.id) ? frame : null;
  } catch {
    return null;
  }
}

function bodyChunk(id: number, bytes: Uint8Array): Uint8Array {
  const message = new Uint8Array(4 + bytes.byteLength);
  new DataView(message.buffer).setUint32(0, id);
  message.set(bytes, 4);
  return message;
}

/** Sends a body in order, waiting for the connection to drain so a large body never piles up in memory. */
async function sendBody(connection: Connection, id: number, bytes: Uint8Array, stillWanted: () => boolean): Promise<void> {
  for (let offset = 0; offset < bytes.byteLength && stillWanted(); offset += CHUNK_BYTES) {
    await connection.drained();
    if (connection.closed) return;
    connection.send(bodyChunk(id, bytes.subarray(offset, offset + CHUNK_BYTES)));
  }
}

/**
 * Host side: answers the HTTP requests arriving on a connection with `handler`.
 * Returns a function that stops serving. `serve({ http })` calls this for every
 * connection, so most apps never call it themselves.
 */
export function serveHttp(connection: Connection, handler: HttpHandler): () => void {
  interface Incoming {
    head: Extract<Frame, { t: 'req' }>;
    chunks: Uint8Array[];
    size: number;
    abort: AbortController;
    /** Set when the handler has been called, so a repeated end-of-body message cannot run it twice. */
    started: boolean;
  }
  const requests = new Map<number, Incoming>();

  const send = (frame: Frame) => {
    if (!connection.closed) connection.send(JSON.stringify(frame));
  };

  const respond = async (incoming: Incoming) => {
    if (incoming.started) return;
    incoming.started = true;
    const { head, abort } = incoming;
    let headSent = false;
    try {
      const headers = new Headers(head.headers);
      headers.set(PEER_HEADER, connection.peer);
      const hasBody = head.body && head.method !== 'GET' && head.method !== 'HEAD';
      const body = hasBody ? await new Blob(incoming.chunks as BlobPart[]).arrayBuffer() : undefined;
      incoming.chunks = [];
      // The handler only ever sees a path; the host name is a placeholder that cannot be reached.
      const request = new Request(new URL(head.url, 'http://rondevu.invalid'), { method: head.method, headers, body, signal: abort.signal });
      const response = await handler(request, { peer: connection.peer });

      const responseHead: Frame = {
        t: 'res',
        id: head.id,
        status: response.status,
        statusText: response.statusText,
        headers: headerList(response.headers),
      };
      if (JSON.stringify(responseHead).length > MAX_HEAD_BYTES) throw new Error('The response headers are too large');
      send(responseHead);
      headSent = true;

      const reader = response.body?.getReader();
      if (reader) {
        abort.signal.addEventListener('abort', () => void reader.cancel().catch(() => undefined));
        for (;;) {
          const { value, done } = await reader.read();
          if (done || abort.signal.aborted) break;
          await sendBody(connection, head.id, value, () => !abort.signal.aborted);
        }
      }
      if (!abort.signal.aborted) send({ t: 'end', id: head.id });
    } catch (error) {
      if (!abort.signal.aborted) {
        // Before the head is sent this becomes a 502 for the client; after it, the body ends with an error.
        send({ t: 'err', id: head.id, message: headSent ? 'The response was cut short' : `The app failed to answer: ${(error as Error).message}` });
      }
    } finally {
      requests.delete(head.id);
    }
  };

  const stopMessages = connection.on('message', (data) => {
    if (typeof data !== 'string') {
      if (data.byteLength < 4) return;
      const incoming = requests.get(new DataView(data).getUint32(0));
      if (!incoming || incoming.abort.signal.aborted) return;
      incoming.size += data.byteLength - 4;
      if (incoming.size > MAX_REQUEST_BODY_BYTES) {
        incoming.abort.abort();
        requests.delete(incoming.head.id);
        send({ t: 'res', id: incoming.head.id, status: 413, statusText: 'Payload Too Large', headers: [] });
        send({ t: 'end', id: incoming.head.id });
        return;
      }
      incoming.chunks.push(new Uint8Array(data, 4));
      return;
    }
    const frame = parseFrame(data);
    if (!frame) return;
    if (frame.t === 'req' && typeof frame.url === 'string' && typeof frame.method === 'string' && Array.isArray(frame.headers)) {
      const incoming: Incoming = { head: frame, chunks: [], size: 0, abort: new AbortController(), started: false };
      requests.set(frame.id, incoming);
      // A request without a body is complete as it is; one with a body runs when its end arrives.
      if (!frame.body) void respond(incoming);
    } else if (frame.t === 'end') {
      const incoming = requests.get(frame.id);
      if (incoming) void respond(incoming);
    } else if (frame.t === 'cancel') {
      requests.get(frame.id)?.abort.abort();
      requests.delete(frame.id);
    }
  });

  const stop = () => {
    stopMessages();
    stopClose();
    for (const incoming of requests.values()) incoming.abort.abort();
    requests.clear();
  };
  const stopClose = connection.on('close', stop);
  return stop;
}

/**
 * Connecting side: returns a `fetch` that sends its requests to the host over the
 * connection. Only the path and query of a URL are used. Responses stream, so
 * server-sent events and large downloads work; aborting a request or cancelling
 * its body tells the host to stop.
 */
export function createFetch(connection: Connection): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
  interface Pending {
    resolve: (response: Response) => void;
    reject: (error: Error) => void;
    /** Set once the response head has arrived and its body is being streamed. */
    body?: ReadableStreamDefaultController<Uint8Array>;
  }
  const pending = new Map<number, Pending>();
  let nextId = 1;

  const fail = (id: number, error: Error) => {
    const entry = pending.get(id);
    pending.delete(id);
    if (entry?.body) entry.body.error(error);
    else entry?.reject(error);
  };

  connection.on('message', (data) => {
    if (typeof data !== 'string') {
      if (data.byteLength >= 4) pending.get(new DataView(data).getUint32(0))?.body?.enqueue(new Uint8Array(data, 4));
      return;
    }
    const frame = parseFrame(data);
    const entry = frame && pending.get(frame.id);
    if (!frame || !entry) return;
    if (frame.t === 'res') {
      const id = frame.id;
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => void (entry.body = controller),
        cancel: () => {
          pending.delete(id);
          if (!connection.closed) connection.send(JSON.stringify({ t: 'cancel', id } satisfies Frame));
        },
      });
      const status = frame.status >= 200 && frame.status <= 599 ? frame.status : 502;
      entry.resolve(new Response(BODILESS.has(status) ? null : stream, { status, statusText: frame.statusText, headers: frame.headers }));
      if (BODILESS.has(status)) entry.body = undefined;
    } else if (frame.t === 'end') {
      pending.delete(frame.id);
      entry.body?.close();
    } else if (frame.t === 'err') {
      if (entry.body) fail(frame.id, new Error(frame.message));
      else {
        pending.delete(frame.id);
        entry.resolve(new Response(frame.message, { status: 502, headers: { 'content-type': 'text/plain; charset=utf-8' } }));
      }
    }
  });
  connection.on('close', () => {
    for (const id of [...pending.keys()]) fail(id, new RondevuError('closed', 'The connection closed before the response was complete'));
  });

  return async (input, init) => {
    if (connection.closed) throw new RondevuError('closed', 'Connection is closed');
    // Building a Request normalises every way fetch can be called. The base only makes relative paths parseable.
    const request = new Request(input instanceof Request ? input : new URL(input, 'http://rondevu.invalid'), init);
    const url = new URL(request.url);
    const body = request.body ? new Uint8Array(await request.arrayBuffer()) : null;
    const id = nextId++;
    const head: Frame = { t: 'req', id, method: request.method, url: url.pathname + url.search, headers: headerList(request.headers), body: body !== null };
    if (JSON.stringify(head).length > MAX_HEAD_BYTES) throw new RondevuError('failed', 'The request headers are too large');

    const response = new Promise<Response>((resolve, reject) => pending.set(id, { resolve, reject }));
    request.signal.addEventListener('abort', () => {
      if (!pending.has(id)) return;
      if (!connection.closed) connection.send(JSON.stringify({ t: 'cancel', id } satisfies Frame));
      fail(id, new DOMException('The request was aborted', 'AbortError'));
    });
    connection.send(JSON.stringify(head));
    if (body) {
      await sendBody(connection, id, body, () => pending.has(id));
      if (pending.has(id) && !connection.closed) connection.send(JSON.stringify({ t: 'end', id } satisfies Frame));
    }
    return response;
  };
}
