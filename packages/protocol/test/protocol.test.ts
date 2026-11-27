import { describe, expect, it } from 'vitest';
import {
  appOriginLabel,
  extractFingerprints,
  formatInviteLink,
  fromBase64Url,
  generateIdentity,
  helloSigningInput,
  isAppName,
  isAppOriginLabel,
  isProjectId,
  parseInviteLink,
  parsePeerMessage,
  sdpSigningInput,
  sign,
  toBase64Url,
  utf8,
  verify,
} from '../src/index.js';

const SDP = [
  'v=0',
  'a=fingerprint:sha-256 ab:cd:ef:01',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'a=fingerprint:sha-256 AB:CD:EF:01',
  '',
].join('\r\n');

describe('encoding', () => {
  it('round-trips arbitrary bytes through base64url', () => {
    const bytes = new Uint8Array([0, 251, 255, 62, 63, 1]);
    expect(fromBase64Url(toBase64Url(bytes))).toEqual(bytes);
    expect(toBase64Url(bytes)).not.toMatch(/[+/=]/);
  });

  it('rejects text outside the base64url alphabet', () => {
    expect(() => fromBase64Url('ab+/')).toThrow();
  });
});

describe('identity', () => {
  it('verifies its own signatures and rejects others', async () => {
    const alice = await generateIdentity();
    const bob = await generateIdentity();
    const signature = await sign(alice, utf8('hello'));
    expect(await verify(alice.publicKey, utf8('hello'), signature)).toBe(true);
    expect(await verify(alice.publicKey, utf8('hellp'), signature)).toBe(false);
    expect(await verify(bob.publicKey, utf8('hello'), signature)).toBe(false);
  });

  it('returns false instead of throwing on malformed input', async () => {
    const alice = await generateIdentity();
    expect(await verify('not-a-key', utf8('x'), 'not-a-signature')).toBe(false);
    expect(await verify(alice.publicKey, utf8('x'), 'A'.repeat(86))).toBe(false);
  });
});

describe('signing inputs', () => {
  it('normalises and de-duplicates fingerprints', () => {
    expect(extractFingerprints(SDP)).toEqual(['sha-256 AB:CD:EF:01']);
  });

  it('changes when the fingerprint, session, direction or parties change', () => {
    const base = { session: 's1', kind: 'offer' as const, from: 'a', to: 'b', sdp: SDP };
    const reference = toBase64Url(sdpSigningInput(base));
    const variants = [
      { ...base, sdp: SDP.replaceAll('01', '02') },
      { ...base, session: 's2' },
      { ...base, kind: 'answer' as const },
      { ...base, from: 'b', to: 'a' },
    ];
    for (const variant of variants) expect(toBase64Url(sdpSigningInput(variant))).not.toBe(reference);
  });

  it('refuses to sign an SDP without a fingerprint', () => {
    expect(() => sdpSigningInput({ session: 's', kind: 'offer', from: 'a', to: 'b', sdp: 'v=0\r\n' })).toThrow();
  });

  it('binds the hello signature to the room and role', () => {
    const base = { project: 'p', app: 'a', role: 'host' as const, nonce: 'n' };
    expect(helloSigningInput(base)).not.toEqual(helloSigningInput({ ...base, role: 'client' }));
    expect(helloSigningInput(base)).not.toEqual(helloSigningInput({ ...base, app: 'b' }));
  });
});

describe('parsePeerMessage', () => {
  it('accepts well-formed messages and drops unknown fields', async () => {
    const identity = await generateIdentity();
    const signature = await sign(identity, utf8('x'));
    const hello = parsePeerMessage(JSON.stringify({ t: 'hello', publicKey: identity.publicKey, signature, extra: 1 }));
    expect(hello).toEqual({ t: 'hello', publicKey: identity.publicKey, signature });
    expect(parsePeerMessage('{"t":"connect","ref":"r1"}')).toEqual({ t: 'connect', ref: 'r1' });
    expect(parsePeerMessage('{"t":"signal","session":"s","data":{"kind":"candidate","candidate":null}}')).toBeTruthy();
  });

  it('rejects malformed messages', () => {
    const bad = [
      'not json',
      '[]',
      '{"t":"unknown"}',
      '{"t":"hello","publicKey":"short","signature":"short"}',
      '{"t":"connect","ref":""}',
      '{"t":"connect","ref":"r","host":"nope"}',
      '{"t":"signal","session":"s","data":{"kind":"offer","sdp":1,"signature":"x"}}',
      '{"t":"mint","ref":"r","ttlSeconds":-5}',
      '{"t":"mint","ref":"r","ttlSeconds":"60"}',
    ];
    for (const raw of bad) expect(parsePeerMessage(raw), raw).toBeNull();
  });
});

describe('identifiers', () => {
  it('validates project ids and app names', () => {
    expect(isProjectId('prj_0123456789abcdef')).toBe(true);
    expect(isProjectId('prj_short')).toBe(false);
    expect(isAppName('my-app-2')).toBe(true);
    for (const name of ['', '-app', 'app-', 'My-App', 'a/b', 'a'.repeat(65)]) expect(isAppName(name), name).toBe(false);
  });
});

describe('invite links', () => {
  it('round-trips and keeps secrets in the fragment', async () => {
    const { publicKey } = await generateIdentity();
    const invite = { project: 'prj_0123456789abcdef', app: 'chat', hostKey: publicKey, token: 'abc.def', server: 'http://localhost:8787' };
    const link = formatInviteLink(invite);
    expect(parseInviteLink(link)).toEqual(invite);
    expect(link.split('#')[0]).not.toContain('abc.def');
    expect(link.split('#')[0]).not.toContain(publicKey);
  });

  it('marks links of hosts that serve a web app, and leaves other links as they were', async () => {
    const { publicKey } = await generateIdentity();
    const invite = { project: 'prj_0123456789abcdef', app: 'chat', hostKey: publicKey };
    expect(formatInviteLink(invite)).not.toContain('w=');
    expect(parseInviteLink(formatInviteLink(invite)).web).toBeUndefined();
    expect(parseInviteLink(formatInviteLink({ ...invite, web: true })).web).toBe(true);
  });

  it('derives a stable address label that differs per project, app and host', async () => {
    const [first, second] = await Promise.all([generateIdentity(), generateIdentity()]);
    const invite = { project: 'prj_0123456789abcdef', app: 'chat', hostKey: first.publicKey };
    const label = await appOriginLabel(invite);
    expect(isAppOriginLabel(label)).toBe(true);
    expect(await appOriginLabel({ ...invite })).toBe(label);
    const others = await Promise.all([
      appOriginLabel({ ...invite, app: 'notes' }),
      appOriginLabel({ ...invite, project: 'prj_fedcba9876543210' }),
      appOriginLabel({ ...invite, hostKey: second.publicKey }),
    ]);
    expect(new Set([label, ...others]).size).toBe(4);
    expect(isAppOriginLabel('api')).toBe(false);
    expect(isAppOriginLabel(label.toUpperCase())).toBe(false);
  });

  it('rejects links without a valid host key or path', () => {
    expect(() => parseInviteLink('https://ronde.vu/c/prj_0123456789abcdef/chat#k=bad')).toThrow();
    expect(() => parseInviteLink('https://ronde.vu/x/prj_0123456789abcdef/chat')).toThrow();
    expect(() => parseInviteLink('nonsense')).toThrow();
  });
});
