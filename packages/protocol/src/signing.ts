import { utf8 } from './encoding.js';
import type { Role } from './messages.js';

/**
 * Bytes a peer signs to answer the server's challenge when opening a signaling socket.
 * Binding the nonce to the project, app and role stops a signature captured in one
 * room from being replayed in another, or a client signature being reused as a host.
 */
export function helloSigningInput(input: { project: string; app: string; role: Role; nonce: string }): Uint8Array {
  return utf8(['rondevu-hello-v1', input.project, input.app, input.role, input.nonce].join('\n'));
}

/**
 * Extracts the DTLS certificate fingerprints from an SDP, normalised and sorted.
 * These identify the certificate the peer will present in the DTLS handshake, so
 * signing them ties a peer's Ed25519 identity to the actual encrypted connection.
 */
export function extractFingerprints(sdp: string): string[] {
  const found = new Set<string>();
  for (const match of sdp.matchAll(/^a=fingerprint:(\S+)\s+([0-9A-Fa-f:]+)\s*$/gm)) {
    found.add(`${match[1]!.toLowerCase()} ${match[2]!.toUpperCase()}`);
  }
  return [...found].sort();
}

/**
 * Bytes a peer signs when sending an offer or answer. The signature covers the
 * session, both identities, the direction and the DTLS fingerprints. A signaling
 * server (or anyone else relaying the SDP) cannot swap in its own certificate
 * without invalidating the signature, which is what makes connections
 * end-to-end authenticated.
 *
 * Throws when the SDP carries no fingerprint: such an SDP cannot be bound to a
 * connection and must never be signed or accepted.
 */
export function sdpSigningInput(input: {
  session: string;
  kind: 'offer' | 'answer';
  from: string;
  to: string;
  sdp: string;
}): Uint8Array {
  const fingerprints = extractFingerprints(input.sdp);
  if (fingerprints.length === 0) throw new Error('SDP has no DTLS fingerprint');
  return utf8(['rondevu-sdp-v1', input.session, input.kind, input.from, input.to, fingerprints.join(',')].join('\n'));
}
