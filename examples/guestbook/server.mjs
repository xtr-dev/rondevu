// A guestbook that runs on your machine and opens from a link in anyone's browser.
//
// Nothing is deployed and no port is opened: the page, and every request it makes, travels
// over a peer-to-peer connection to this program.
//
//   npx @xtr-dev/rondevu-cli login
//   npx @xtr-dev/rondevu-cli init
//   node server.mjs
import { fileURLToPath } from 'node:url';
import { serve } from '@xtr-dev/rondevu-client';
import { loadConfig, staticFiles } from '@xtr-dev/rondevu-client/node';

const entries = [];
/** Open event streams, one per visitor who has the page open. */
const listeners = new Set();
const encoder = new TextEncoder();

const publish = (event) => {
  const data = encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
  for (const listener of listeners) listener.enqueue(data);
};

const files = staticFiles(fileURLToPath(new URL('./public', import.meta.url)));

/** The app's whole backend: two API routes and the files of the page. */
async function http(request, { peer }) {
  const { pathname } = new URL(request.url);

  if (pathname === '/api/entries' && request.method === 'GET') return Response.json(entries);

  if (pathname === '/api/entries' && request.method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const text = String(body.text ?? '').trim().slice(0, 500);
    if (!text) return Response.json({ error: 'Write something first.' }, { status: 400 });
    const entry = {
      name: String(body.name ?? '').trim().slice(0, 40) || 'Anonymous',
      // Rondevu verified this key for the visitor; a name is only what they typed.
      key: peer.slice(0, 8),
      text,
      at: Date.now(),
    };
    entries.push(entry);
    publish({ entry });
    return Response.json(entry, { status: 201 });
  }

  if (pathname === '/api/events') {
    let listener;
    const stream = new ReadableStream({
      start(controller) {
        listener = controller;
        listeners.add(listener);
        publish({ visitors: listeners.size });
      },
      // Runs when the visitor closes the page or the connection drops.
      cancel() {
        listeners.delete(listener);
        publish({ visitors: listeners.size });
      },
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } });
  }

  return files(request, { peer });
}

// The directory holding .rondevu/ can be given as an argument; by default it is where the command runs.
const host = await serve({ ...(await loadConfig(process.argv[2])), app: 'guestbook', http });
const { link } = await host.invite({ ttlSeconds: 24 * 3600 });
console.log('The guestbook is running. Anyone who opens this link in a browser can sign it for the next 24 hours:\n');
console.log(link);
