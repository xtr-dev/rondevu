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
