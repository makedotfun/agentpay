import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  type Stats,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { ChainFamily } from '@agentpay/solana/contract';
import { base58Decode, encodingsOf, parseSolanaKey, zero } from '@agentpay/solana/keys';
import {
  type ExportConfirm,
  WalletError,
  type WalletExportAnswer,
  type WalletExportInput,
} from './api.ts';
import { addressOf, gitWorktreeOf, type Vault } from './vault.ts';

/**
 * `wallet export`: the one deliberate way a key leaves the vault, so a wallet
 * whose vault or unlock secret is lost is not lost with it. The CLI's admin verb only: no MCP tool
 * reaches it, and it needs a person at a terminal.
 *
 * It writes the key as `solana-keygen` writes one (a JSON array of the 64 keypair bytes) for a
 * Solana wallet, or `0x` and 64 hex characters for an EVM wallet: a new file (`wx`, never over
 * one), mode 0600, in an existing directory outside any git worktree (the user's own `~/.git`
 * included). Standard input must be an interactive terminal, and the wallet's address must be
 * typed back; without a terminal it is a usage refusal. The file is read back and must give the
 * wallet's address before it answers. The answer is the address and the path, nothing of the key,
 * and no refusal holds a key byte.
 */

export interface ExportWalletInput extends WalletExportInput {
  vault: Vault;
  /** What a relative `out` is resolved against. Default `process.cwd()`. */
  cwd?: string;
}

/** The file's text: the 64 keypair bytes as a JSON array (Solana), or `0x` hex (EVM). */
function keyText(family: ChainFamily, key: Uint8Array, address: string): string {
  if (family === 'evm') return `0x${Buffer.from(key).toString('hex')}\n`;
  const publicKey = base58Decode(address);
  const encodings = encodingsOf(key, publicKey);
  const text = encodings.find((e) => e.name === 'json-keypair')?.text;
  encodings.length = 0;
  if (text === undefined) throw new WalletError('VAULT_INVALID', 'the key could not be encoded');
  return `${text}\n`;
}

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Refuses an `out` that names a file already, has no directory, or is inside a git worktree. */
function checkOut(path: string): void {
  if (lstatOrUndefined(path) !== undefined) {
    throw new WalletError(
      'USAGE',
      `there is already a file at ${path}: wallet export never writes over one; name a new file`,
    );
  }
  const dir = dirname(path);
  if (lstatOrUndefined(dir)?.isDirectory() !== true) {
    throw new WalletError(
      'USAGE',
      '--out names a new file in a directory, and no directory is there',
    );
  }
  const worktree = gitWorktreeOf(dir);
  if (worktree !== undefined) {
    throw new WalletError(
      'USAGE',
      `${path} is inside the git worktree ${worktree}, where a key could be committed: write it ` +
        'outside any repository',
    );
  }
}

function sameAddress(family: ChainFamily, a: string, b: string): boolean {
  return family === 'evm' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** The address of the key in the file just written; throws when it holds none. */
async function addressInFile(family: ChainFamily, path: string): Promise<string> {
  const bytes = readFileSync(path);
  try {
    if (family === 'solana') {
      const parsed = await parseSolanaKey(bytes);
      zero(parsed.seed);
      return parsed.address;
    }
    const hex = /^0x([0-9a-f]{64})$/.exec(bytes.toString('utf8').trim())?.[1];
    if (hex === undefined) throw new Error('not hex');
    const raw = Buffer.from(hex, 'hex');
    const key = new Uint8Array(raw);
    raw.fill(0);
    try {
      return addressOf('evm', key);
    } finally {
      zero(key);
    }
  } finally {
    bytes.fill(0);
  }
}

/** Overwrites the file with zeros and unlinks it; a failure here is left for the refusal to name. */
function shredQuietly(path: string): void {
  try {
    const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW);
    try {
      const size = fstatSync(fd).size;
      if (size > 0) writeSync(fd, Buffer.alloc(size), 0, size, 0);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    unlinkSync(path);
  } catch {
    // The refusal says the file may still be there.
  }
}

/**
 * Writes wallet `name`'s key to `out` after the address is typed back at a terminal, and answers
 * the address and the file's path. Refused (`USAGE`): no terminal, the address not typed, a file
 * already at `out`, no directory for it, or a path inside a git worktree. A wallet it does not
 * hold is `NO_WALLET`; a secret that does not open it is `LOCKED`.
 */
export async function exportWallet(input: ExportWalletInput): Promise<WalletExportAnswer> {
  const { vault } = input;
  const envelope = vault.get(input.name);
  const path = resolve(input.cwd ?? process.cwd(), input.out);
  checkOut(path);
  if (!input.confirm.interactive) {
    throw new WalletError(
      'USAGE',
      'wallet export needs an interactive terminal on standard input, to have the address typed ' +
        'back: run agentpay wallet export yourself, in a terminal',
    );
  }
  const typed = (
    await input.confirm.ask(
      `This writes the private key of wallet ${envelope.name} to ${path}. Anyone with that file ` +
        `holds the wallet's money. Type its address (${envelope.address}) to go on: `,
    )
  ).trim();
  if (!sameAddress(envelope.family, typed, envelope.address)) {
    throw new WalletError(
      'USAGE',
      `what was typed is not wallet ${envelope.name}'s address ${envelope.address}: nothing was written`,
    );
  }
  // Time passed at the prompt: the path is checked again before the key is opened.
  checkOut(path);

  const opened = await vault.open(envelope.name);
  try {
    const text = Buffer.from(keyText(envelope.family, opened.key, envelope.address), 'utf8');
    let fd: number;
    try {
      fd = openSync(
        path,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
    } catch (error) {
      text.fill(0);
      const code = (error as NodeJS.ErrnoException).code ?? 'error';
      throw new WalletError(
        'USAGE',
        code === 'EEXIST'
          ? `there is already a file at ${path}: wallet export never writes over one; name a new file`
          : `${path} could not be made (${code})`,
      );
    }
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
      text.fill(0);
    }
  } finally {
    zero(opened.key);
  }

  let written: string | undefined;
  try {
    written = await addressInFile(envelope.family, path);
  } catch {
    written = undefined;
  }
  if (written === undefined || !sameAddress(envelope.family, written, envelope.address)) {
    shredQuietly(path);
    throw new WalletError(
      'VAULT_INVALID',
      `${path} did not read back as wallet ${envelope.name}'s key, so it was overwritten and ` +
        'removed (check it is gone); nothing was exported',
    );
  }
  vault.noteExport(envelope.name, path);
  return { ok: true, address: envelope.address, path };
}

/**
 * The confirmation over this process's terminal: `interactive` when standard input is a TTY, and
 * `ask` prompts on standard error and reads one line (an input closed first answers empty).
 */
export function terminalConfirm(
  input: NodeJS.ReadStream = process.stdin,
  output: NodeJS.WriteStream = process.stderr,
): ExportConfirm {
  return {
    interactive: input.isTTY === true,
    ask: (prompt) =>
      new Promise((done) => {
        const lines = createInterface({ input, output, terminal: true });
        let answered = false;
        lines.once('close', () => {
          if (!answered) done('');
        });
        lines.question(prompt, (answer) => {
          answered = true;
          lines.close();
          done(answer);
        });
      }),
  };
}
