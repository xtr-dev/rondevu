import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, resolve, sep } from 'node:path';
import { generateIdentity, isPublicKey } from '@xtr-dev/rondevu-protocol';
import type { Identity } from '@xtr-dev/rondevu-protocol';
import { PEER_HEADER } from './http.js';
import type { HttpHandler } from './http.js';

/**
 * Loads the identity stored at `path`, creating it on first use. A host should
 * use this so its public key, which clients pin, survives restarts.
 *
 * The file holds a secret key. It is written readable by the owner only, and a
 * file that other users on the machine can read is refused rather than trusted.
 */
export async function loadOrCreateIdentity(path: string): Promise<Identity> {
  let raw: string | undefined;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  if (raw !== undefined) {
    // Windows does not report POSIX permission bits, so the check only applies elsewhere.
    if (process.platform !== 'win32' && ((await stat(path)).mode & 0o077) !== 0) {
      throw new Error(`Identity file ${path} is readable by other users. Run: chmod 600 ${path}`);
    }
    const identity = JSON.parse(raw) as Partial<Identity>;
    if (!isPublicKey(identity.publicKey) || typeof identity.secretKey !== 'string') {
      throw new Error(`Identity file ${path} is not a valid Rondevu identity`);
    }
    return { publicKey: identity.publicKey, secretKey: identity.secretKey };
  }

  const identity = await generateIdentity();
  await mkdir(dirname(path), { recursive: true });
  // `wx` fails if another process created the file in the meantime, instead of overwriting its key.
  await writeFile(path, JSON.stringify(identity), { mode: 0o600, flag: 'wx' });
  await chmod(path, 0o600);
  return identity;
}

/** Everything `serve()` needs except the app name, as set up by `rondevu init`. */
export interface ProjectConfig {
  project: string;
  apiKey: string;
  identity: Identity;
  /** Present only when the project uses a signaling server other than the hosted one. */
  server?: string;
}

/** Directory, relative to the project root, where `rondevu init` keeps its files. */
export const CONFIG_DIR = '.rondevu';

async function readJsonFile<T>(path: string): Promise<Partial<T>> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as Partial<T>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}

/**
 * Loads the project set up by `rondevu init` in `dir`: the project id from
 * `.rondevu/project.json`, the secret key from `.rondevu/credentials.json`, and
 * the host identity from `.rondevu/identity.json` (created on first use).
 *
 * The environment variables RONDEVU_PROJECT, RONDEVU_API_KEY and RONDEVU_SERVER
 * take precedence, so a deployed app can be configured without the files.
 *
 * Use it as `serve({ ...(await loadConfig()), app: 'my-app' })`.
 */
export async function loadConfig(dir: string = process.cwd()): Promise<ProjectConfig> {
  const base = `${dir}/${CONFIG_DIR}`;
  const file = await readJsonFile<{ project: string; server: string }>(`${base}/project.json`);
  const credentials = await readJsonFile<{ apiKey: string }>(`${base}/credentials.json`);

  const project = process.env.RONDEVU_PROJECT ?? file.project;
  const apiKey = process.env.RONDEVU_API_KEY ?? credentials.apiKey;
  if (!project || !apiKey) {
    throw new Error(
      `No Rondevu project is set up in ${dir}. Run \`npx @xtr-dev/rondevu-cli init\` there, ` +
        'or set RONDEVU_PROJECT and RONDEVU_API_KEY.',
    );
  }
  const server = process.env.RONDEVU_SERVER ?? file.server;
  return { project, apiKey, identity: await loadOrCreateIdentity(`${base}/identity.json`), ...(server ? { server } : {}) };
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.pdf': 'application/pdf',
};

/**
 * An HTTP handler that serves the files in a directory, for `serve({ http: staticFiles('dist') })`.
 * A path that names a directory gets its `index.html`. With `spa`, a path that matches no file
 * and has no file extension also gets the top-level `index.html`, which is what apps with
 * client-side routing need.
 *
 * Only GET and HEAD are answered, and nothing outside the directory can be reached.
 */
export function staticFiles(dir: string, options: { spa?: boolean } = {}): HttpHandler {
  const root = resolve(dir);

  const read = async (path: string): Promise<{ bytes: Buffer; path: string } | null> => {
    try {
      const info = await stat(path);
      if (info.isDirectory()) return await read(`${path}${sep}index.html`);
      return info.isFile() ? { bytes: await readFile(path), path } : null;
    } catch {
      return null;
    }
  };

  return async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(request.url).pathname);
    } catch {
      return new Response('Bad request', { status: 400 });
    }
    // resolve() collapses any "..", so a path that tries to climb out of the directory no longer starts with it.
    const target = resolve(root, `.${pathname}`);
    if (pathname.includes('\0') || (target !== root && !target.startsWith(root + sep))) return new Response('Not found', { status: 404 });

    let file = await read(target);
    if (!file && options.spa && extname(pathname) === '') file = await read(`${root}${sep}index.html`);
    if (!file) return new Response('Not found', { status: 404 });
    return new Response(request.method === 'HEAD' ? null : new Uint8Array(file.bytes), {
      headers: {
        'content-type': CONTENT_TYPES[extname(file.path).toLowerCase()] ?? 'application/octet-stream',
        'content-length': String(file.bytes.byteLength),
      },
    });
  };
}

/**
 * An HTTP handler that passes every request on to a web server running on this machine, for
 * `serve({ http: proxyTo('http://localhost:3000') })`. This puts an existing web app behind
 * an invite link without changing it.
 *
 * The local server receives the visitor's verified public key in the `x-rondevu-peer` header.
 * WebSockets are not carried; streaming responses and server-sent events are.
 */
export function proxyTo(origin: string): HttpHandler {
  const base = new URL(origin);
  return async (request) => {
    const incoming = new URL(request.url);
    const headers = new Headers(request.headers);
    // The local server is addressed by its own name, and decides for itself how to encode the answer.
    headers.delete('host');
    headers.delete('accept-encoding');
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    try {
      const response = await fetch(new URL(incoming.pathname + incoming.search, base), {
        method: request.method,
        headers,
        body: hasBody ? await request.arrayBuffer() : undefined,
        // A redirect is the browser's to follow, so that the address it shows stays correct.
        redirect: 'manual',
        signal: request.signal,
      });
      const responseHeaders = new Headers(response.headers);
      // fetch has already decoded the body, so the headers describing its encoded form no longer apply.
      responseHeaders.delete('content-encoding');
      responseHeaders.delete('content-length');
      responseHeaders.delete('transfer-encoding');
      responseHeaders.delete('connection');
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers: responseHeaders });
    } catch (error) {
      if (request.signal.aborted) throw error;
      return new Response(`The app's local server at ${base.origin} did not answer.`, { status: 502 });
    }
  };
}

export { PEER_HEADER };
