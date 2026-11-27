import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { DEFAULT_SERVER, createConnectToken, formatInviteLink } from '@xtr-dev/rondevu-client';
import { CONFIG_DIR, loadConfig } from '@xtr-dev/rondevu-client/node';

/**
 * Everything the command line and the MCP server can do. Both are thin layers
 * over these functions, so a person typing commands and an agent calling tools
 * get the same behaviour.
 */

/** A failure with a message meant for the person or agent using the tool. */
export class CliError extends Error {}

// ---- Stored sign-in ----

interface PendingLogin {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  expiresAt: number;
}

interface AuthFile {
  server?: string;
  token?: string;
  email?: string;
  /** A sign-in that was started and is waiting for approval on the website. */
  pending?: PendingLogin;
}

/** Where the sign-in is kept: per user, outside any project, readable by the owner only. */
function authPath(): string {
  const base =
    process.env.RONDEVU_CONFIG_DIR ??
    (process.platform === 'win32'
      ? join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'rondevu')
      : join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'rondevu'));
  return join(base, 'auth.json');
}

async function readAuth(): Promise<AuthFile> {
  try {
    return JSON.parse(await readFile(authPath(), 'utf8')) as AuthFile;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}

async function writeSecretFile(path: string, value: unknown): Promise<void> {
  await mkdir(resolve(path, '..'), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  // The mode above only applies when the file is created; an existing file keeps its old permissions.
  await chmod(path, 0o600);
}

/** The signaling server in use: an explicit choice, the one signed in to, or the hosted service. */
function serverFor(auth: AuthFile, explicit?: string): string {
  return (explicit ?? process.env.RONDEVU_SERVER ?? auth.server ?? DEFAULT_SERVER).replace(/\/$/, '');
}

// ---- Platform API ----

async function request<T>(server: string, method: string, path: string, body?: unknown, token?: string): Promise<{ status: number; body: T }> {
  let response: Response;
  try {
    response = await fetch(`${server}/api${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new CliError(`Could not reach ${server}. Check your connection.`);
  }
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (response.status === 401) throw new CliError('Not signed in. Run `rondevu login`.');
  if (!response.ok) throw new CliError(data.error ?? `${server} answered ${response.status}`);
  return { status: response.status, body: data };
}

/** Calls the platform API as the signed-in user. */
async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const auth = await readAuth();
  const token = process.env.RONDEVU_TOKEN ?? auth.token;
  if (!token) throw new CliError('Not signed in. Run `rondevu login`.');
  return (await request<T>(serverFor(auth), method, path, body, token)).body;
}

// ---- Signing in ----

export interface LoginPrompt {
  /** Page the person opens to approve the sign-in. */
  url: string;
  /** Code shown on that page; the person checks it matches before approving. */
  code: string;
  expiresAt: number;
}

/**
 * Starts a sign-in and returns the URL and code to show the person. The sign-in
 * is finished with `completeLogin`, in the same or a later run, which is what
 * lets an agent show the URL first and wait afterwards.
 */
export async function startLogin(options: { server?: string } = {}): Promise<LoginPrompt> {
  const auth = await readAuth();
  const server = serverFor(auth, options.server);
  const { body } = await request<PendingLogin>(server, 'POST', '/cli/device', { label: hostname() });
  await writeSecretFile(authPath(), { server, pending: body } satisfies AuthFile);
  return { url: body.verificationUrl, code: body.userCode, expiresAt: body.expiresAt };
}

/**
 * Waits up to `waitSeconds` for the person to approve the sign-in started by
 * `startLogin`. Returns the signed-in email address, or null when it has not
 * been approved yet and can be waited for again.
 */
export async function completeLogin(options: { waitSeconds?: number } = {}): Promise<{ email: string } | null> {
  const auth = await readAuth();
  if (!auth.pending) throw new CliError('No sign-in is in progress. Start one with `rondevu login`.');
  const server = serverFor(auth);
  const deadline = Date.now() + (options.waitSeconds ?? 0) * 1000;

  for (;;) {
    if (Date.now() > auth.pending.expiresAt) {
      await writeSecretFile(authPath(), { server } satisfies AuthFile);
      throw new CliError('The sign-in expired before it was approved. Start again with `rondevu login`.');
    }
    const { body } = await request<{ status: string; token?: string; email?: string }>(server, 'POST', '/cli/token', {
      deviceCode: auth.pending.deviceCode,
    });
    if (body.status === 'approved') {
      await writeSecretFile(authPath(), { server, token: body.token, email: body.email } satisfies AuthFile);
      return { email: body.email! };
    }
    if (Date.now() + 2000 > deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

export async function logout(): Promise<void> {
  const auth = await readAuth();
  if (auth.token) {
    // The token is revoked on the server too. If that fails it is still removed here, and it can be
    // revoked from the website's account page.
    await request(serverFor(auth), 'POST', '/auth/logout', {}, auth.token).catch(() => undefined);
  }
  await rm(authPath(), { force: true });
}

// ---- Account and projects ----

interface Me {
  user: { id: string; email: string };
  orgs: { id: string; name: string; role: string }[];
}

interface Project {
  id: string;
  name: string;
}

export interface Status {
  signedIn: boolean;
  server: string;
  email?: string;
  organisations?: { id: string; name: string; role: string }[];
  /** A sign-in that was started and still needs approval. */
  pendingLogin?: LoginPrompt;
  /** The project set up in the directory, if any. */
  project?: { id: string; hasKey: boolean };
}

async function readProjectFiles(dir: string): Promise<{ project?: string; org?: string; apiKey?: string }> {
  const read = async (name: string) => {
    try {
      return JSON.parse(await readFile(join(dir, CONFIG_DIR, name), 'utf8')) as Record<string, string>;
    } catch {
      return {};
    }
  };
  const [project, credentials] = [await read('project.json'), await read('credentials.json')];
  return { project: project.project, org: project.org, apiKey: credentials.apiKey };
}

/** Reports who is signed in and whether the directory has a project set up. Never fails for being signed out. */
export async function status(dir: string = process.cwd()): Promise<Status> {
  const auth = await readAuth();
  const files = await readProjectFiles(dir);
  const result: Status = {
    signedIn: false,
    server: serverFor(auth),
    ...(files.project ? { project: { id: files.project, hasKey: Boolean(files.apiKey) } } : {}),
  };
  if (auth.pending && Date.now() < auth.pending.expiresAt) {
    result.pendingLogin = { url: auth.pending.verificationUrl, code: auth.pending.userCode, expiresAt: auth.pending.expiresAt };
  }
  if (auth.token || process.env.RONDEVU_TOKEN) {
    try {
      const me = await api<Me>('GET', '/me');
      Object.assign(result, { signedIn: true, email: me.user.email, organisations: me.orgs });
    } catch (error) {
      if (!(error instanceof CliError) || !error.message.startsWith('Not signed in')) throw error;
    }
  }
  return result;
}

export async function listProjects(): Promise<{ organisation: string; organisationId: string; id: string; name: string }[]> {
  const me = await api<Me>('GET', '/me');
  const lists = await Promise.all(
    me.orgs.map(async (org) =>
      (await api<Project[]>('GET', `/orgs/${org.id}/projects`)).map((project) => ({
        organisation: org.name,
        organisationId: org.id,
        id: project.id,
        name: project.name,
      })),
    ),
  );
  return lists.flat();
}

export interface InitOptions {
  dir?: string;
  /** Id or exact name of the organisation to use. Needed only when the user belongs to several. */
  org?: string;
  /** Creates an organisation with this name and uses it. */
  createOrg?: string;
  /** Project name. Defaults to the name of the directory. */
  project?: string;
}

export interface InitResult {
  project: string;
  projectName: string;
  organisation: string;
  /** True when an existing project of that name was reused instead of creating one. */
  reused: boolean;
  /** Files written, relative to the directory. */
  files: string[];
}

/**
 * Sets a directory up to host apps: finds or creates the project, creates a
 * secret key for this machine, and writes both under `.rondevu/`. The key is
 * written to a file that git ignores and is never returned, so it does not end
 * up in terminal scrollback or an agent's context.
 */
export async function initProject(options: InitOptions = {}): Promise<InitResult> {
  const dir = resolve(options.dir ?? process.cwd());
  const me = await api<Me>('GET', '/me');

  let org: { id: string; name: string };
  if (options.createOrg) {
    const created = await api<{ id: string }>('POST', '/orgs', { name: options.createOrg });
    org = { id: created.id, name: options.createOrg };
  } else if (options.org) {
    const found = me.orgs.find((entry) => entry.id === options.org || entry.name === options.org);
    if (!found) throw new CliError(`You are not a member of an organisation "${options.org}".`);
    org = found;
  } else if (me.orgs.length === 1) {
    org = me.orgs[0]!;
  } else if (me.orgs.length === 0) {
    throw new CliError('You have no organisation yet. Create one by passing a name: `rondevu init --create-org "My Company"`.');
  } else {
    const names = me.orgs.map((entry) => `"${entry.name}"`).join(', ');
    throw new CliError(`You belong to several organisations (${names}). Choose one with \`--org <name>\`.`);
  }

  const name = options.project ?? basename(dir);
  const existing = (await api<Project[]>('GET', `/orgs/${org.id}/projects`)).find((project) => project.name === name);
  const project = existing ?? (await api<Project>('POST', `/orgs/${org.id}/projects`, { name }));
  const key = await api<{ secret: string }>('POST', `/projects/${project.id}/keys`, { name: hostname() });

  const auth = await readAuth();
  const server = serverFor(auth);
  const base = join(dir, CONFIG_DIR);
  await mkdir(base, { recursive: true });
  await writeFile(
    join(base, 'project.json'),
    `${JSON.stringify({ project: project.id, org: org.id, ...(server !== DEFAULT_SERVER ? { server } : {}) }, null, 2)}\n`,
  );
  await writeSecretFile(join(base, 'credentials.json'), { apiKey: key.secret });
  // Keeps the secret key and the host's identity out of version control, whatever the project's own ignore rules say.
  await writeFile(join(base, '.gitignore'), 'credentials.json\nidentity.json\n');

  return {
    project: project.id,
    projectName: name,
    organisation: org.name,
    reused: Boolean(existing),
    files: ['project.json', 'credentials.json', '.gitignore'].map((file) => `${CONFIG_DIR}/${file}`),
  };
}

export interface UsageSummary {
  organisation: string;
  period: string;
  plan: string;
  relayUsedBytes: number;
  relayLimitBytes: number;
  relayExceeded: boolean;
}

/** Relay usage of the organisations the user belongs to, or of the one owning the directory's project. */
export async function usage(dir: string = process.cwd()): Promise<UsageSummary[]> {
  const me = await api<Me>('GET', '/me');
  const files = await readProjectFiles(dir);
  const orgs = files.org ? me.orgs.filter((org) => org.id === files.org) : me.orgs;
  return Promise.all(
    orgs.map(async (org) => {
      const data = await api<{ period: string; plan: string; usedBytes: number; limitBytes: number; exceeded: boolean }>(
        'GET',
        `/orgs/${org.id}/usage`,
      );
      return {
        organisation: org.name,
        period: data.period,
        plan: data.plan,
        relayUsedBytes: data.usedBytes,
        relayLimitBytes: data.limitBytes,
        relayExceeded: data.exceeded,
      };
    }),
  );
}

/**
 * Creates a link that lets someone connect to an app hosted from this directory.
 * The link pins the identity in `.rondevu/identity.json`, so it only works for a
 * host started with `loadConfig()` from the same directory. It does not need the
 * host to be running yet.
 */
export async function createInviteLink(options: {
  dir?: string;
  app: string;
  ttlSeconds?: number;
  /** Set for a host started with `http`, so the link opens the web app in a browser. */
  web?: boolean;
}): Promise<{ link: string; expiresAt: number }> {
  const config = await loadConfig(resolve(options.dir ?? process.cwd())).catch((error: Error) => {
    throw new CliError(error.message);
  });
  const { token, expiresAt } = await createConnectToken({
    apiKey: config.apiKey,
    app: options.app,
    ttlSeconds: options.ttlSeconds,
    server: config.server,
  }).catch((error: Error) => {
    throw new CliError(`Could not create an invite: ${error.message}`);
  });
  const link = formatInviteLink({
    project: config.project,
    app: options.app,
    hostKey: config.identity.publicKey,
    token,
    server: config.server,
    web: options.web || undefined,
  });
  return { link, expiresAt };
}
