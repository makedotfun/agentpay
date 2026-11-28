import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WalletError } from './api.ts';
import { readSourceFile } from './import.ts';

/**
 * A FIFO named as the key file to import: refused at once as not a regular file. A blocking open
 * of one would wait, with the thread blocked, until a writer opened it, which may be never; no
 * signal listener could run meanwhile.
 */

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentpay-import-fifo-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('readSourceFile on a FIFO', () => {
  it.each([false, true])(
    'refuses it as not a regular file, with no writer ever opening it (follow %s)',
    (follow) => {
      const fifo = join(dir, 'key.json');
      expect(spawnSync('mkfifo', ['-m', '600', fifo]).status).toBe(0);
      let thrown: unknown;
      try {
        readSourceFile(fifo, follow);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(WalletError);
      expect((thrown as WalletError).code).toBe('USAGE');
      expect((thrown as WalletError).message).toBe(`${fifo} is not a regular file`);
    },
  );
});
