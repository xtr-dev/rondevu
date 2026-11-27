import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { generateIdentity, isPublicKey } from '@xtr-dev/rondevu-protocol';
import type { Identity } from '@xtr-dev/rondevu-protocol';

/**
 * Loads the identity stored at `path`, creating it on first use. A host should
 * use this so its public key, which clients pin, survives restarts.
 *
 * The file holds a secret key. It is written readable by the owner only, and a
 * file that other users on the machine can read is refused rather than trusted.
 */
export async function loadOrCreateIdentity(path: string): Promise<Identity> {
  let raw: string | undefined;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  if (raw !== undefined) {
    // Windows does not report POSIX permission bits, so the check only applies elsewhere.
    if (process.platform !== 'win32' && ((await stat(path)).mode & 0o077) !== 0) {
      throw new Error(`Identity file ${path} is readable by other users. Run: chmod 600 ${path}`);
    }
    const identity = JSON.parse(raw) as Partial<Identity>;
    if (!isPublicKey(identity.publicKey) || typeof identity.secretKey !== 'string') {
      throw new Error(`Identity file ${path} is not a valid Rondevu identity`);
    }
    return { publicKey: identity.publicKey, secretKey: identity.secretKey };
  }

  const identity = await generateIdentity();
  await mkdir(dirname(path), { recursive: true });
  // `wx` fails if another process created the file in the meantime, instead of overwriting its key.
  await writeFile(path, JSON.stringify(identity), { mode: 0o600, flag: 'wx' });
  await chmod(path, 0o600);
  return identity;
}

/** Everything `serve()` needs except the app name, as set up by `rondevu init`. */
export interface ProjectConfig {
  project: string;
  apiKey: string;
  identity: Identity;
  /** Present only when the project uses a signaling server other than the hosted one. */
  server?: string;
}

/** Directory, relative to the project root, where `rondevu init` keeps its files. */
export const CONFIG_DIR = '.rondevu';

async function readJsonFile<T>(path: string): Promise<Partial<T>> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as Partial<T>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}

/**
 * Loads the project set up by `rondevu init` in `dir`: the project id from
 * `.rondevu/project.json`, the secret key from `.rondevu/credentials.json`, and
 * the host identity from `.rondevu/identity.json` (created on first use).
 *
 * The environment variables RONDEVU_PROJECT, RONDEVU_API_KEY and RONDEVU_SERVER
 * take precedence, so a deployed app can be configured without the files.
 *
 * Use it as `serve({ ...(await loadConfig()), app: 'my-app' })`.
 */
export async function loadConfig(dir: string = process.cwd()): Promise<ProjectConfig> {
  const base = `${dir}/${CONFIG_DIR}`;
  const file = await readJsonFile<{ project: string; server: string }>(`${base}/project.json`);
  const credentials = await readJsonFile<{ apiKey: string }>(`${base}/credentials.json`);

  const project = process.env.RONDEVU_PROJECT ?? file.project;
  const apiKey = process.env.RONDEVU_API_KEY ?? credentials.apiKey;
  if (!project || !apiKey) {
    throw new Error(
      `No Rondevu project is set up in ${dir}. Run \`npx @xtr-dev/rondevu-cli init\` there, ` +
        'or set RONDEVU_PROJECT and RONDEVU_API_KEY.',
    );
  }
  const server = process.env.RONDEVU_SERVER ?? file.server;
  return { project, apiKey, identity: await loadOrCreateIdentity(`${base}/identity.json`), ...(server ? { server } : {}) };
}
