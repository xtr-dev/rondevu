import * as ed from '@noble/ed25519';
import { fromBase64Url, toBase64Url } from './encoding.js';

/**
 * A peer's long-lived Ed25519 identity. The public key is the peer's address:
 * other peers pin it to be sure who they are talking to.
 * Both keys are base64url strings so an identity can be stored as JSON.
 */
export interface Identity {
  publicKey: string;
  secretKey: string;
}

const PUBLIC_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{86}$/;

/** True when the string has the shape of a base64url Ed25519 public key (32 bytes). */
export function isPublicKey(value: unknown): value is string {
  return typeof value === 'string' && PUBLIC_KEY_PATTERN.test(value);
}

/** True when the string has the shape of a base64url Ed25519 signature (64 bytes). */
export function isSignature(value: unknown): value is string {
  return typeof value === 'string' && SIGNATURE_PATTERN.test(value);
}

export async function generateIdentity(): Promise<Identity> {
  const secret = ed.utils.randomSecretKey();
  const publicKey = await ed.getPublicKeyAsync(secret);
  return { publicKey: toBase64Url(publicKey), secretKey: toBase64Url(secret) };
}

export async function sign(identity: Identity, message: Uint8Array): Promise<string> {
  return toBase64Url(await ed.signAsync(message, fromBase64Url(identity.secretKey)));
}

/**
 * Verifies an Ed25519 signature. Returns false for malformed keys or signatures
 * instead of throwing, because both come from untrusted peers.
 */
export async function verify(publicKey: string, message: Uint8Array, signature: string): Promise<boolean> {
  if (!isPublicKey(publicKey) || !isSignature(signature)) return false;
  try {
    return await ed.verifyAsync(fromBase64Url(signature), message, fromBase64Url(publicKey));
  } catch {
    return false;
  }
}
