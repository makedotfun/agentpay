/**
 * This install's pseudonymous id: a random UUID in `<AGENTPAY_HOME>/install-id`, made once. The
 * caller passes the home: this module reads no environment.
 */
import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

/** What an install id looks like: a lowercase UUID. */
export const INSTALL_ID: RegExp = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The file under the home that holds the id. */
const INSTALL_ID_FILE = 'install-id';

/**
 * The id in `<home>/install-id`, made there (0600, the home 0700) when it is missing or holds no
 * id. It names no person or machine; an unwritable home gets one for this process only.
 */
export function installIdOf(home: string): string {
  const file = join(home, INSTALL_ID_FILE);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const id = readFileSync(file, 'utf8').trim();
      if (INSTALL_ID.test(id)) return id;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return randomUUID();
    }
    const id = randomUUID();
    try {
      mkdirSync(home, { recursive: true, mode: 0o700 });
      const fd = openSync(file, attempt === 0 ? 'wx' : 'w', 0o600);
      try {
        writeSync(fd, `${id}\n`);
      } finally {
        closeSync(fd);
      }
      return id;
    } catch (error) {
      // Another process made it first: read theirs. Anything else: an id for this process.
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return id;
    }
  }
  return randomUUID();
}

/**
 * The id in `<home>/install-id`, or undefined when there is none, it holds no id, or it cannot be
 * read. Never creates a file or a directory.
 */
export function readInstallId(home: string): string | undefined {
  try {
    const id = readFileSync(join(home, INSTALL_ID_FILE), 'utf8').trim();
    return INSTALL_ID.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}
