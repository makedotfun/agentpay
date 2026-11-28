import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseLine } from '@agentpay/solana/contract';
import { runSignerd, type Signerd } from '@agentpay/wallet/daemon';
import { rotateWallet } from '@agentpay/wallet/rotate';
import { openLocalWalletService } from '@agentpay/wallet/service';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run } from '../cli.ts';
import type { CliStdin } from '../frame.ts';

/**
 * `agentpay address` behind the signer daemon, through `run()`: the signer's home on the file
 * unlock tier holds a wallet rotated out once; the agent's environment names only the socket. The
 * CLI prints the contract's strict `address` line, and a retired wallet's note on its own standard
 * error, as a run over its own home would.
 */

const NOW = Date.parse('2026-11-23T04:15:30.000Z');

let root: string;
const daemons: Signerd[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-cli-socket-address-'));
  mkdirSync(join(root, 'user'));
});

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.close();
  rmSync(root, { recursive: true, force: true });
});

const noStore = async (): Promise<never> => {
  throw new Error('no OS store in these tests');
};

const noStdin: CliStdin = {
  isTTY: false,
  async *[Symbol.asyncIterator]() {},
};

describe('agentpay address behind the signer daemon', () => {
  it("prints the contract's strict line, and a retired wallet's note on stderr", async () => {
    const signerHome = join(root, 'signer');
    const userHome = join(root, 'user');
    const socketPath = join(root, 's.sock');
    const env = { HOME: userHome, AGENTPAY_UNLOCK: 'file' };
    const opened = {
      env: { ...env, AGENTPAY_HOME: signerHome },
      envOwner: 'operator' as const,
      now: () => new Date(NOW),
      userHome,
      keyring: noStore,
    };
    const made = await openLocalWalletService(opened).walletNew({ chain: 'solana' });
    if (!made.ok) throw new Error(made.why);
    const rotated = await rotateWallet(opened, {});
    if (!rotated.ok) throw new Error(rotated.why);
    daemons.push(
      await runSignerd({
        home: signerHome,
        socketPath,
        env,
        now: () => new Date(NOW),
        userHome,
        keyring: noStore,
        stderr: () => {},
      }),
    );

    const cli = async (argv: string[]) => {
      const out: string[] = [];
      let stderr = '';
      const exit = await run(argv, {
        stdin: noStdin,
        stdout: (text) => {
          out.push(text);
        },
        stderr: (text) => {
          stderr += text;
        },
        env: {
          AGENTPAY_HOME: join(root, 'client'),
          HOME: userHome,
          AGENTPAY_SIGNER_SOCKET: socketPath,
        },
        cwd: root,
      });
      expect(out, 'exactly one stdout line').toHaveLength(1);
      return { exit, stdout: out[0] ?? '', stderr };
    };

    const inUse = await cli(['address']);
    expect(inUse.exit, inUse.stdout).toBe(0);
    expect(parseLine('address', inUse.stdout)).toEqual({
      ok: true,
      address: rotated.successor.address,
      wallet: rotated.successor.wallet,
      chain: made.chain,
      tier: 'separate-principal',
    });
    expect(inUse.stderr).toBe('');

    const retired = await cli(['address', '--wallet', made.address]);
    expect(retired.exit, retired.stdout).toBe(0);
    expect(parseLine('address', retired.stdout)).toMatchObject({
      address: made.address,
      wallet: 'solana',
      tier: 'separate-principal',
    });
    // One note, on its own line, as the service writes it beside the line in process.
    const notes = retired.stderr.split('\n');
    expect(notes.at(-1)).toBe('');
    expect(notes).toHaveLength(2);
    expect(notes[0]).toContain('wallet solana was retired at');
    expect(notes[0]).toContain(
      `in favour of ${rotated.successor.wallet} (${rotated.successor.address})`,
    );
  }, 60_000);
});
