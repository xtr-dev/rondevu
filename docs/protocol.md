# Rondevu signaling protocol, version 1

Peers talk to the service over one WebSocket per app. Frames are JSON text. The authoritative
definitions are the types and `parsePeerMessage` in [`packages/protocol/src/messages.ts`](../packages/protocol/src/messages.ts).

## Opening a socket

```
GET /v1/signal/<project>/<app>?role=host|client     (WebSocket upgrade)
```

1. The server sends `{"t":"challenge","nonce":"..."}`.
2. The peer signs `rondevu-hello-v1\n<project>\n<app>\n<role>\n<nonce>` with its Ed25519 key and sends
   `{"t":"hello","publicKey","signature", ...}`:
   - hosts add `apiKey` (project secret key) and optionally `access` (`token` or `public`);
   - clients add `token` (connect token) unless they only want to reach public hosts.
3. The server answers `{"t":"ready"}`, or `{"t":"error",...}` and closes. A socket that does not finish
   within 10 seconds is closed.

The text frame `ping` is answered with `pong` at any time.

## Connecting

1. Client sends `{"t":"connect","ref":"<any id>","host":"<public key, optional>"}`.
2. The server picks a matching host and sends both peers
   `{"t":"session","session","peer":"<other side's public key>","iceServers":[...]}`. The client's copy
   echoes `ref`. The frame carries `"relay":"quota_exceeded"` when the service left its relay out of
   `iceServers` because the organisation's relay allowance is used up. If no host matches: `{"t":"error","code":"no_host","ref"}`.
3. Peers exchange `{"t":"signal","session","data"}` frames, which the server relays unchanged:
   - `{"kind":"offer","sdp","signature"}` from the client,
   - `{"kind":"answer","sdp","signature"}` from the host,
   - `{"kind":"candidate","candidate"}` from either.
4. Either peer ends a session with `{"t":"close","session","reason"}`; the other receives
   `{"t":"closed","session","reason"}`. A peer whose socket closes ends its sessions with reason
   `peer_disconnected`. Sessions are removed after 5 minutes regardless.

## Signed offers and answers

The `signature` on an offer or answer is an Ed25519 signature over

```
rondevu-sdp-v1\n<session>\n<offer|answer>\n<sender public key>\n<receiver public key>\n<fingerprints>
```

where `<fingerprints>` is every `a=fingerprint` line of the SDP, formatted `<algorithm lowercase> <hex uppercase>`,
de-duplicated, sorted and joined with commas. A receiver must verify the signature against the sender's
public key before applying the SDP, and must reject an SDP without a fingerprint. Because WebRTC only
completes a connection with a certificate matching the SDP fingerprint, this ties the peer's identity to
the encrypted connection.

A client that pins a host key must also check that `peer` in the `session` frame equals that key.

## Connect tokens

Hosts request one with `{"t":"mint","ref","ttlSeconds"}` and receive `{"t":"token","ref","token","expiresAt"}`.
Backends can use `POST /v1/tokens` with `Authorization: Bearer <project secret key>` and a JSON body
`{"app","ttlSeconds"}`. A token is valid for one project and app until it expires (at most 30 days).

## Invite links

```
https://ronde.vu/c/<project>/<app>#k=<host public key>&t=<token>&s=<server origin>&w=1
```

`t` is absent for public apps and `s` when the default server is used. `w=1` marks a host that serves a
web app (see below); it is absent otherwise. Everything after `#` stays in the client and is never sent
to a web server.

## HTTP over a connection

A host can answer HTTP requests on its connections. Such a connection carries nothing else.

Every request has a number chosen by the client, unique on the connection. Text messages are JSON:

| Message | Direction | Meaning |
| --- | --- | --- |
| `{"t":"req","id","method","url","headers","body"}` | client → host | Start of a request. `url` is a path with query; `headers` is a list of `[name, value]` pairs; `body` says whether body bytes follow. |
| `{"t":"res","id","status","statusText","headers"}` | host → client | Start of the response. |
| `{"t":"end","id"}` | both | The request body, or the response body, is complete. |
| `{"t":"err","id","message"}` | host → client | The request failed. Before `res` it stands for a 502 response; after it, the body is cut short. |
| `{"t":"cancel","id"}` | client → host | The client no longer wants the response. |

Binary messages carry body bytes: the request number as four bytes, big-endian, followed by at most
15 KB of data. A request without a body is complete with its `req` message; one with a body is complete
at `end`. Requests may overlap, and responses stream.

The host sets the `x-rondevu-peer` request header to the client's verified public key, replacing any
value the client sent.

## Addresses of web apps

A browser that opens an invite link with `w=1` is sent to

```
https://<label>.ronde.vu/__rondevu/open#p=<project>&a=<app>&k=<host key>&t=<token>&s=<server>
```

where `<label>` is the SHA-256 hash of `rondevu-app-origin-v1\n<project>\n<app>\n<host key>`, written
as 52 lowercase base32 characters. The page there checks that the invite it was given hashes to the
address it is running on before it connects, so only the host named by an address can supply the app
shown on it. It then connects as a client, and a service worker answers every request on the address,
other than those under `/__rondevu/`, by sending it to the host as described above.
