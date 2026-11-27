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
https://ronde.vu/c/<project>/<app>#k=<host public key>&t=<token>&s=<server origin>
```

`t` is absent for public apps and `s` when the default server is used. Everything after `#` stays in the
client and is never sent to a web server.
