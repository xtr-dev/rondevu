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
  };
}
