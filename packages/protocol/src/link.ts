import { isPublicKey } from './identity.js';
import { isAppName, isProjectId } from './messages.js';

/** Everything a client needs to reach one specific host of an app. */
export interface Invite {
  project: string;
  app: string;
  /** Host public key the client must pin. */
  hostKey: string;
  /** Connect token, absent for public apps. */
  token?: string;
  /** Signaling server origin, absent when the default server is used. */
  server?: string;
  /**
   * True when the host serves a web app over its connections. Opening such a link in a
   * browser shows the app; without it the link is only meaningful to a program.
   */
  web?: boolean;
}

export const DEFAULT_SERVER = 'https://api.ronde.vu';
const LINK_ORIGIN = 'https://ronde.vu';

/**
 * Formats an invite as a shareable link. The host key and token live in the URL
 * fragment, which browsers never send to a web server, so opening the link in a
 * browser does not leak the token to whoever serves the page.
 */
export function formatInviteLink(invite: Invite): string {
  const fragment = new URLSearchParams({ k: invite.hostKey });
  if (invite.token) fragment.set('t', invite.token);
  if (invite.server) fragment.set('s', invite.server);
  if (invite.web) fragment.set('w', '1');
  return `${LINK_ORIGIN}/c/${invite.project}/${invite.app}#${fragment.toString()}`;
}

/** Parses a link produced by `formatInviteLink`. Throws with a specific reason when it is not a valid invite. */
export function parseInviteLink(link: string): Invite {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    throw new Error('Invite link is not a URL');
  }
  const [marker, project, app, ...rest] = url.pathname.split('/').filter(Boolean);
  if (marker !== 'c' || rest.length > 0 || !isProjectId(project) || !isAppName(app)) {
    throw new Error('Invite link has an invalid path');
  }
  const fragment = new URLSearchParams(url.hash.slice(1));
  const hostKey = fragment.get('k');
  if (!isPublicKey(hostKey)) throw new Error('Invite link has no valid host key');
  return {
    project,
    app,
    hostKey,
    token: fragment.get('t') ?? undefined,
    server: fragment.get('s') ?? undefined,
    ...(fragment.get('w') === '1' ? { web: true } : {}),
  };
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const APP_ORIGIN_LABEL = /^[a-z2-7]{52}$/;

/**
 * The DNS label under which a host's web app is shown in browsers, as in
 * `https://<label>.ronde.vu`. Giving every app an address of its own is what keeps
 * browsers from letting one app read another app's stored data.
 *
 * The label is a hash of the project, the app name and the host's public key, so
 * nobody else can put content on that address: the page that loads there checks that
 * the invite it was given hashes to the address it is running on.
 */
export async function appOriginLabel(invite: Pick<Invite, 'project' | 'app' | 'hostKey'>): Promise<string> {
  const input = new TextEncoder().encode(`rondevu-app-origin-v1\n${invite.project}\n${invite.app}\n${invite.hostKey}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
  // Base32 because host names are case-insensitive, which rules out the base64url used elsewhere.
  let bits = 0;
  let value = 0;
  let label = '';
  for (const byte of digest) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      label += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    // Drop the bits already written, so the accumulator never outgrows a 32-bit integer.
    value &= (1 << bits) - 1;
  }
  if (bits > 0) label += BASE32[(value << (5 - bits)) & 31];
  return label;
}

export function isAppOriginLabel(value: unknown): value is string {
  return typeof value === 'string' && APP_ORIGIN_LABEL.test(value);
}
