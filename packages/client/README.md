<!-- A copy of the README at the root of the repository, with absolute links, so the npm page shows it. Edit the root README and copy it here. -->

# Rondevu

Rondevu lets apps connect to each other directly, peer-to-peer, from any machine: a laptop behind a
home router, a CI runner, a browser tab. An app calls `serve()`, hands out an invite link, and clients
call `connect()`. Data flows over WebRTC between the two peers; the Rondevu service only introduces them.

It is built for apps that are written and run by coding agents, which need a way to let other people or
programs reach what they just built without deploying it or opening ports.

> **Status: alpha.** This is a rewrite of the earlier `@xtr-dev/rondevu-client` (0.x). The API is not
> compatible with 0.x, and the hosted service does not run this version yet.

## Quick start

```bash
npm install @xtr-dev/rondevu-client
npm install @roamhq/wrtc   # only in Node; browsers have WebRTC built in
```

Sign in and set the app's directory up, once:

```bash
npx @xtr-dev/rondevu-cli login    # approve in your browser
npx @xtr-dev/rondevu-cli init     # creates a project and writes .rondevu/
```

Host an app (Node 22+):

```ts
import { serve } from '@xtr-dev/rondevu-client';
import { loadConfig } from '@xtr-dev/rondevu-client/node';

// loadConfig() reads the project id, secret key and host identity that `init` put in .rondevu/
const host = await serve({ ...(await loadConfig()), app: 'my-app' });   // any app name; clients connect to it

host.on('connection', (connection) => {
  console.log('connected:', connection.peer);          // the client's verified public key
  connection.on('message', (data) => connection.send(`echo ${data}`));
});

const { link } = await host.invite({ ttlSeconds: 3600 });
console.log('Share this link:', link);
```

Connect to it (Node or browser):

```ts
import { connect } from '@xtr-dev/rondevu-client';

const connection = await connect(link);
connection.on('message', (data) => console.log(data));
connection.send('hello');
```

## Serve a web app from a link

A host can also serve a web app. Whoever opens the invite link in a browser sees the app, with nothing
to install and nothing deployed: the page, its scripts and its API calls all travel over the
peer-to-peer connection to your machine.

```ts
import { serve } from '@xtr-dev/rondevu-client';
import { loadConfig, staticFiles, proxyTo } from '@xtr-dev/rondevu-client/node';

const host = await serve({
  ...(await loadConfig()),
  app: 'my-app',
  http: staticFiles('dist', { spa: true }), // a folder of built files
  // http: proxyTo('http://localhost:3000'), // or a web server already running on this machine
  // http: (request, { peer }) => new Response('hello'), // or your own handler
});

const { link } = await host.invite();
console.log('Open in a browser:', link);
```

How it behaves:

- **Requests:** `fetch()`, form posts, streaming responses and server-sent events reach the handler.
  WebSockets and cookies are not carried.
- **Visitors:** every request carries the visitor's verified public key in the `x-rondevu-peer` header.
  It stays the same across visits from the same browser, so it can stand in for a login.
- **Addresses:** each app is shown on an address of its own, derived from the project, the app name and
  the host's key. Browsers therefore keep apps apart: one app cannot read what another stored.
- **Programs:** `createFetch(await connect(link))` gives a program a `fetch` for the same app.

## For coding agents

The CLI doubles as an MCP server, so an agent can sign in (with a person approving in their browser),
set a project up and create invite links by calling tools. Its `docs` tool returns a guide written for
agents. See [`packages/cli`](https://github.com/xtr-dev/rondevu/tree/main/packages/cli).

```bash
claude mcp add rondevu -- npx -y @xtr-dev/rondevu-cli mcp
```

## Who can connect

A host chooses how clients are admitted:

| `access` | Who the service introduces to the host |
| --- | --- |
| `token` (default) | Only clients holding an invite created by `host.invite()` or `createConnectToken()`. |
| `public` | Anyone who has `host.link`. |

On top of that, a host can pass `authorize: (peer) => boolean` to accept or refuse each client by its
public key. That check runs on the host itself, after the client's identity has been verified.

## Security model

- Every peer has an Ed25519 identity. Its public key is its address.
- When two peers set up a connection, each signs the fingerprint of the certificate it will use for the
  encrypted WebRTC connection. The other side verifies that signature before connecting.
- An invite link contains the host's public key, so a client that connects through a link only accepts
  that exact host. Neither the signaling service nor a relay can read, alter or impersonate the traffic.
- A client that calls `connect()` with a project and app but **no** `hostKey` trusts the service to
  introduce an honest host. Use links, or pass `hostKey`, whenever that matters.
- The project secret key (`rdv_sk_...`) lets its holder host apps in the project. Keep it on the host;
  never ship it to clients or browsers.

## API

| | |
| --- | --- |
| `serve(options)` | Registers a host and resolves to a `Host`. Reconnects to the service on its own. |
| `host.invite({ ttlSeconds })` | Creates an invite link (default lifetime 24 hours). |
| `host.link` | Link without a token, for `public` apps. |
| `host.on('connection' \| 'signaling' \| 'error', ...)` | New client; link to the service went down or came back; host stopped for good. |
| `connect(link)` / `connect(options)` | Resolves to a `Connection` once it is open and verified. |
| `connection.send(data)` | Sends a string or binary message, reliably and in order. |
| `connection.drained()` | Await between sends when streaming, so the send buffer stays bounded. |
| `connection.on('message' \| 'close', ...)` | Incoming data; the connection ended. |
| `connection.peer` | The other side's verified public key. |
| `serve({ ..., http })` | Serves a web app: answers HTTP requests on every connection, and invite links open the app in a browser. |
| `createFetch(connection)` | A `fetch` whose requests go to a host that serves HTTP. |
| `serveHttp(connection, handler)` | Answers HTTP requests on one connection. `serve({ http })` does this for you. |
| `staticFiles(dir, { spa })` | From `@xtr-dev/rondevu-client/node`: an HTTP handler that serves a directory. |
| `proxyTo(origin)` | From `@xtr-dev/rondevu-client/node`: an HTTP handler that passes requests to a local web server. |
| `createConnectToken({ apiKey, app })` | For backends: issues a connect token over HTTPS. |
| `getUsage({ apiKey })` | Relay usage and allowance of the project's organisation for the current month. |
| `loadConfig(dir?)` | From `@xtr-dev/rondevu-client/node`: the project, secret key and identity set up by `rondevu init`, ready to spread into `serve()`. |
| `loadOrCreateIdentity(path)` | From `@xtr-dev/rondevu-client/node`: a persistent identity, stored owner-readable only. |

Failed calls reject with a `RondevuError` whose `code` says why: `unauthorized`, `no_host`, `rejected`,
`untrusted_peer`, `timeout`, `failed`, and others listed in `src/errors.ts`.

## Direct and relayed connections

Peers connect directly whenever their networks allow it. When they do not, traffic goes through the
Rondevu relay, still encrypted end-to-end. Relayed traffic counts against the organisation's monthly
allowance; once that is used up, new sessions are no longer offered the relay and only direct
connections succeed. Pass `relayOnly: true` to `serve()` or `connect()` to always use the relay, which
hides your IP addresses from the other peer.

A dropped connection is not re-established automatically: listen for `close` and call `connect()` again.

## Packages

| Package | |
| --- | --- |
| [`packages/client`](https://github.com/xtr-dev/rondevu/tree/main/packages/client) | The SDK, `@xtr-dev/rondevu-client`. |
| [`packages/cli`](https://github.com/xtr-dev/rondevu/tree/main/packages/cli) | The `rondevu` command line and MCP server, `@xtr-dev/rondevu-cli`. |
| [`packages/protocol`](https://github.com/xtr-dev/rondevu/tree/main/packages/protocol) | Wire messages and signing rules shared with the service. See [docs/protocol.md](https://github.com/xtr-dev/rondevu/tree/main/docs/protocol.md). |

## Development

```bash
npm install
npm test        # builds the packages and runs the protocol unit tests
```

The end-to-end tests need the signaling service and live with it.

## License

MIT
