/**
 * The guide an agent reads before using Rondevu, available as `rondevu docs` and
 * as the `docs` MCP tool. It is kept here, next to the code it describes, so the
 * copy an agent sees always matches the installed version.
 */
export const GUIDE = `# Using Rondevu from an app

Rondevu lets an app running on this machine accept connections from other people or programs,
peer-to-peer, without deploying it or opening ports. One side calls serve(), the other connect().
Data flows directly between the two over WebRTC and is encrypted end to end.

## One-time setup

1. Sign in. Run \`rondevu login\`, or with MCP call \`login_start\`, show the person the URL and the
   code, then call \`login_complete\`. The person approves in their browser; you never see a password.
2. In the app's directory run \`rondevu init\` (MCP: \`init_project\`). This creates a project and writes:
   - .rondevu/project.json      the project id (safe to commit)
   - .rondevu/credentials.json  the secret key (git-ignored; never print it or put it in code)
   - .rondevu/identity.json     the host's identity, created on first run (git-ignored)

## Hosting (Node 22 or newer)

    npm install @xtr-dev/rondevu-client @roamhq/wrtc

    import { serve } from '@xtr-dev/rondevu-client';
    import { loadConfig } from '@xtr-dev/rondevu-client/node';

    const host = await serve({ ...(await loadConfig()), app: 'my-app' });

    host.on('connection', (connection) => {
      // connection.peer is the other side's verified public key
      connection.on('message', (data) => connection.send(data));
      connection.on('close', () => {});
    });

    const { link } = await host.invite({ ttlSeconds: 3600 });
    console.log(link);   // give this link to whoever should connect

- \`app\` is any lowercase name (letters, digits, hyphens). Clients connect to it by name.
- By default only holders of an invite link can connect. Pass \`access: 'public'\` to let anyone with
  \`host.link\` connect.
- Pass \`authorize: (peer) => boolean\` to accept or refuse each client by its public key.
- \`rondevu link --app my-app\` (MCP: \`create_invite_link\`) makes an invite link without touching the app.
- The host process must keep running; it reconnects to the service by itself.

## Connecting (Node or a browser)

    import { connect } from '@xtr-dev/rondevu-client';

    const connection = await connect(link);
    connection.on('message', (data) => console.log(data));
    connection.send('hello');

In Node also install @roamhq/wrtc. Browsers need nothing extra; bundle the package as usual.

## Sending data

- send() takes a string, an ArrayBuffer or a typed array. Messages arrive whole and in order.
- Keep each message at or under 16 KB. Split larger payloads into chunks.
- When sending a lot, \`await connection.drained()\` between sends so memory stays bounded.
- A dropped connection emits 'close' and is not re-established. Call connect() again.

## Errors

Failed calls reject with a RondevuError whose \`code\` says why:
- unauthorized     the secret key or invite token is wrong, revoked or expired
- no_host          no host of that app is running, or the client has no valid invite
- rejected         the host's authorize callback refused the client
- untrusted_peer   the other side could not prove its identity; do not retry blindly
- timeout, failed  the peers could not reach each other in time

## Relay and limits

Peers connect directly when their networks allow it. Otherwise traffic goes through the Rondevu relay,
which counts against the organisation's monthly allowance; \`rondevu usage\` (MCP: \`usage\`) shows it.
When the allowance is used up, only direct connections succeed.
`;
