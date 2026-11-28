import { createSocket } from 'node:dgram';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { type AddressInfo, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GENESIS_DIR } from '../fixtures/solana-genesis.ts';
import { readSolanaKeys, SOLANA_KEYS_FILE } from '../fixtures/solana-keys.ts';
import { readOrigin } from './origin.ts';
import { readPidRecords } from './spawn.ts';
import {
  blockPorts,
  classifySockets,
  DYNAMIC_PORT_WIDTH,
  LEDGER_DIR,
  lsofNames,
  PORT_CEIL,
  PORT_FLOOR,
  portBlock,
  portFree,
  SOLANA_VERSION,
  startValidator,
  TICKS_PER_SLOT,
  VALIDATOR_LOG,
  validatorArgs,
  validatorMissingReason,
  validatorPorts,
  validatorVersion,
} from './validator.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'e2e-validator-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/**
 * A `solana-test-validator` on a PATH directory of its own: a shell script that runs `body` with
 * this node. Returns the directory.
 */
function fakeBin(body: string): string {
  const script = join(dir, 'fake-validator.mjs');
  writeFileSync(script, body);
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const path = join(bin, 'solana-test-validator');
  writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(path, 0o755);
  return bin;
}

const VERSION_ONLY = (version: string): string =>
  `if (process.argv.includes('--version')) { console.log('solana-test-validator ${version} (src:00000000; feat:1, client:Agave)'); process.exit(0); }\nprocess.exit(3);\n`;

describe('validatorMissingReason', () => {
  it('names the pinned version when the binary is not on PATH', () => {
    expect(validatorVersion({ PATH: '/nonexistent' })).toBeNull();
    expect(validatorMissingReason({ PATH: '/nonexistent' })).toBe(
      'solana-test-validator 3.1.10 not on PATH',
    );
  });

  it('names the version found and the install command when it is another release', () => {
    const path = fakeBin(VERSION_ONLY('2.2.20'));
    expect(validatorVersion({ PATH: path })).toBe('2.2.20');
    expect(validatorMissingReason({ PATH: path })).toBe(
      'solana-test-validator 3.1.10 not on PATH (found 2.2.20: agave-install init 3.1.10)',
    );
  });

  it('is met by the pinned release', () => {
    const path = fakeBin(VERSION_ONLY(SOLANA_VERSION));
    expect(validatorMissingReason({ PATH: path })).toBeNull();
  });
});

describe('ports', () => {
  it('lays out one contiguous block: rpc, ws = rpc + 1, faucet, gossip, then the dynamic range', () => {
    const p = portBlock(21_000);
    expect(p).toEqual({
      rpc: 21_000,
      ws: 21_001,
      faucet: 21_002,
      gossip: 21_003,
      dynamic: [21_004, 21_003 + DYNAMIC_PORT_WIDTH],
    });
    const all = blockPorts(p);
    expect(all).toHaveLength(DYNAMIC_PORT_WIDTH + 4);
    expect(all).toEqual(all.map((_, i) => 21_000 + i));
  });

  it('draws a new random block when a port of the first is taken', async () => {
    const draws = [0, 0.5];
    const first = portBlock(PORT_FLOOR);
    const ports = await validatorPorts({
      random: () => draws.shift() ?? 0.9,
      isFree: async (port) => port !== first.dynamic[1],
    });
    expect(ports.rpc).not.toBe(first.rpc);
    expect(ports.rpc).toBeGreaterThanOrEqual(PORT_FLOOR);
    expect(ports.dynamic[1]).toBeLessThan(PORT_CEIL);
  });

  it('gives up after its attempts with the range it searched', async () => {
    await expect(validatorPorts({ isFree: async () => false, attempts: 3 })).rejects.toThrow(
      `no block of ${DYNAMIC_PORT_WIDTH + 4} free ports in ${PORT_FLOOR}-${PORT_CEIL} after 3 tries`,
    );
  });

  it('calls a port taken when a loopback TCP listener or a UDP socket holds it', async () => {
    const tcp = createServer();
    await new Promise<void>((r) => tcp.listen(0, '127.0.0.1', () => r()));
    const udp = createSocket('udp4');
    await new Promise<void>((r) => udp.bind(0, '127.0.0.1', () => r()));
    try {
      expect(await portFree((tcp.address() as AddressInfo).port)).toBe(false);
      expect(await portFree(udp.address().port)).toBe(false);
    } finally {
      tcp.close();
      udp.close();
    }
  });

  it('finds a block that is really free on this machine', async () => {
    const ports = await validatorPorts();
    expect(ports.ws).toBe(ports.rpc + 1);
    expect(await portFree(ports.rpc)).toBe(true);
    expect([8899, 8900, 9900, 8000]).not.toContain(ports.rpc);
  });
});

describe('validatorArgs', () => {
  it('runs niced, resets the ledger, binds loopback, and loads every genesis account', () => {
    const args = validatorArgs({
      ledger: '/run/solana-ledger',
      ports: portBlock(22_000),
      accounts: ['--account', 'Mint111', '/run/solana-genesis/mint.json'],
    });
    expect(args).toEqual([
      '-n',
      '15',
      'solana-test-validator',
      '--ledger',
      '/run/solana-ledger',
      '--reset',
      '--quiet',
      '--bind-address',
      '127.0.0.1',
      '--rpc-port',
      '22000',
      '--faucet-port',
      '22002',
      '--gossip-port',
      '22003',
      '--dynamic-port-range',
      `22004-${22_003 + DYNAMIC_PORT_WIDTH}`,
      '--ticks-per-slot',
      String(TICKS_PER_SLOT),
      '--account',
      'Mint111',
      '/run/solana-genesis/mint.json',
    ]);
    expect(TICKS_PER_SLOT).toBe(8);
  });
});

describe('sockets', () => {
  it("reads lsof's field output", () => {
    expect(
      lsofNames('p42\nf12\nn*:43492\nf18\nn127.0.0.1:43493\nf19\nn127.0.0.1:1->127.0.0.1:2\n'),
    ).toEqual(['*:43492', '127.0.0.1:43493', '127.0.0.1:1->127.0.0.1:2']);
  });

  it('allows wildcard and loopback binds and loopback peers, nothing else', () => {
    expect(
      classifySockets([
        '*:43490',
        '*:8000',
        '127.0.0.1:43493',
        '[::1]:43494',
        '127.0.0.1:50000->127.0.0.1:43490',
        '192.168.1.5:43493',
        '127.0.0.1:50001->192.0.2.8:53',
        '[fe80::1]:9->[2001:db8::1]:443',
      ]),
    ).toEqual([
      '192.168.1.5:43493',
      '127.0.0.1:50001->192.0.2.8:53',
      '[fe80::1]:9->[2001:db8::1]:443',
    ]);
  });
});

/**
 * A stand-in validator: answers getHealth at once but getSlot 0 until `SLOT_AFTER_MS` have
 * passed, as a new ledger does; writes its argv to `argv.json` in its cwd (the run dir).
 */
const FAKE_RPC = `
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
const argv = process.argv.slice(2);
writeFileSync('argv.json', JSON.stringify(argv));
if (process.env.FAKE_EXIT) { console.error(process.env.FAKE_EXIT); process.exit(1); }
const port = Number(argv[argv.indexOf('--rpc-port') + 1]);
const t0 = Date.now();
const after = Number(process.env.SLOT_AFTER_MS ?? 0);
let zeroSlots = 0;
createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const { id, method } = JSON.parse(body);
    let result;
    if (method === 'getHealth') result = 'ok';
    else if (method === 'getSlot') {
      result = Date.now() - t0 >= after ? 1 : 0;
      if (result === 0) writeFileSync('zero-slots', String(++zeroSlots));
    } else if (method === 'getVersion') result = { 'solana-core': '3.1.10', 'feature-set': 1 };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
}).listen(port, '127.0.0.1');
`;

describe('startValidator', () => {
  it('waits past slot 0, records itself under solana in origin.json, and stops on SIGINT', async () => {
    const path = fakeBin(FAKE_RPC);
    const run = join(dir, 'run');
    mkdirSync(run);
    const v = await startValidator({
      run,
      env: { ...process.env, PATH: `${path}:${process.env.PATH}`, SLOT_AFTER_MS: '800' },
      timeoutMs: 20_000,
    });
    try {
      expect(v.readyMs).toBeGreaterThanOrEqual(800);
      expect(Number(readFileSync(join(run, 'zero-slots'), 'utf8'))).toBeGreaterThan(0);
      expect(v.version).toBe('3.1.10');
      expect(v.rpcUrl).toBe(`http://127.0.0.1:${v.ports.rpc}`);
      expect(v.wsUrl).toBe(`ws://127.0.0.1:${v.ports.rpc + 1}`);

      const argv = JSON.parse(readFileSync(join(run, 'argv.json'), 'utf8')) as string[];
      expect(argv.slice(0, 3)).toEqual(['--ledger', join(run, LEDGER_DIR), '--reset']);
      expect(argv).toContain('--ticks-per-slot');
      const accounts = argv.filter((a) => a === '--account').length;
      expect(accounts).toBe(v.genesis.accounts.length);
      expect(argv).toContain(join(run, GENESIS_DIR, 'mint.json'));

      const origin = readOrigin(run);
      expect(origin?.origin).toBeNull(); // the top level stays the fork's
      expect(origin?.processes.solana).toMatchObject({
        origin: v.rpcUrl,
        port: v.ports.rpc,
        ws: v.wsUrl,
        pid: v.pid,
        log: VALIDATOR_LOG,
        ledger: LEDGER_DIR,
        ticksPerSlot: 8,
        version: '3.1.10',
        mint: v.genesis.mint,
      });
      expect(statSync(join(run, SOLANA_KEYS_FILE)).mode & 0o777).toBe(0o600);
      expect(readSolanaKeys(run)?.sets[0]?.roles.PAYER.address).toBe(v.roles.PAYER.address);
      expect(readPidRecords(run).map((r) => r.label)).toEqual(['solana-test-validator']);
    } finally {
      await v.stop();
    }
    expect(v.process.exitInfo()?.signal).toBe('SIGINT');
  });

  it('fails at once, quoting solana.log, when the validator exits during boot', async () => {
    const path = fakeBin(FAKE_RPC);
    const run = join(dir, 'run');
    mkdirSync(run);
    await expect(
      startValidator({
        run,
        env: { ...process.env, PATH: `${path}:${process.env.PATH}`, FAKE_EXIT: 'genesis is bad' },
        timeoutMs: 20_000,
      }),
    ).rejects.toThrow(
      /solana-test-validator exited \(code 1, signal null\): genesis is bad .*see solana\.log/,
    );
    expect(readPidRecords(run)).toHaveLength(1);
  });

  it('retries on a new port block when a port was taken under it, twice', async () => {
    const path = fakeBin(FAKE_RPC);
    const run = join(dir, 'run');
    mkdirSync(run);
    await expect(
      startValidator({
        run,
        env: {
          ...process.env,
          PATH: `${path}:${process.env.PATH}`,
          FAKE_EXIT: 'Error: Address already in use (os error 48)',
        },
        timeoutMs: 20_000,
      }),
    ).rejects.toThrow(/Address already in use/);
    const records = readPidRecords(run);
    expect(records).toHaveLength(3);
    expect(new Set(records.map((r) => r.command)).size).toBe(3);
  });
});
