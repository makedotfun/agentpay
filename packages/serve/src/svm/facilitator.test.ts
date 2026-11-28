import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SOLANA_DEVNET, USDC_MINT_DEVNET } from '@agentpay/solana/contract';
import {
  compileWire,
  type FixtureKeys,
  fixtureKeys,
  legsTo,
  memoInstruction,
  randomMemoHex,
  transferCheckedInstruction,
  x402Payment,
} from '@agentpay/solana/fixtures';
import { base58Encode, verify } from '@agentpay/solana/keys';
import {
  type Address,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getTransactionDecoder,
  type Instruction,
  partiallySignTransaction,
} from '@solana/kit';
import { x402Facilitator } from '@x402/core/facilitator';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseServeConfig,
  RELAY_MAX_COMPUTE_UNITS,
  RELAY_MAX_PRIORITY_FEE_MICROLAMPORTS,
  type SolanaServeConfig,
} from '../config.ts';
import { solanaExactAccept, solanaFacilitator } from './facilitator.ts';

let dir: string | undefined;
let rpc: Server | undefined;

afterEach(async () => {
  const listening = rpc;
  if (listening) await new Promise<void>((r) => listening.close(() => r()));
  rpc = undefined;
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function tempDir(): string {
  dir ??= mkdtempSync(join(tmpdir(), 'agentpay-svm-facilitator-'));
  return dir;
}

/** A fresh Ed25519 key's seed and public half, as solana-keygen writes them. */
function freshKeygen(): { seed: Buffer; publicKey: Buffer; address: Address } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = Buffer.from(privateKey.export({ format: 'jwk' }).d ?? '', 'base64url');
  const pub = Buffer.from(publicKey.export({ format: 'jwk' }).x ?? '', 'base64url');
  return { seed, publicKey: pub, address: base58Encode(pub) as Address };
}

/** Writes `content` as the key file, at `mode`. */
function keyFile(content: string, mode = 0o600): string {
  const path = join(tempDir(), `fee-payer-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(path, content, { mode });
  chmodSync(path, mode);
  return path;
}

/** A fresh solana-keygen file; its address is the fee payer's. */
function keygenFile(mode = 0o600): { path: string; address: Address; content: string } {
  const { seed, publicKey, address } = freshKeygen();
  const content = JSON.stringify([...seed, ...publicKey]);
  return { path: keyFile(content, mode), address, content };
}

function configFor(
  feePayerKeyFile: string,
  extra: Partial<SolanaServeConfig> = {},
): SolanaServeConfig {
  const parsed = parseServeConfig({
    network: 'base',
    rpcUrl: 'http://127.0.0.1:8545',
    receiver: '0x00000000000000000000000000000000000000bb',
    executorKey: `0x${'01'.repeat(32)}`,
    routes: { 'GET /v1/echo': { price: 1000, description: 'echo' } },
    dataDir: tempDir(),
    solana: {
      network: SOLANA_DEVNET,
      rpcUrl: 'http://127.0.0.1:1',
      payTo: freshKeygen().address,
      feePayerKeyFile,
    },
  }).solana;
  if (parsed === undefined) throw new Error('no solana config');
  return { ...parsed, ...extra };
}

/** A JSON-RPC endpoint answering sendTransaction with a fixed signature; records each method. */
async function fakeRpc(): Promise<{ url: string; methods: string[] }> {
  const methods: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const request = JSON.parse(body) as { id: unknown; method: string };
      methods.push(request.method);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: 'sent-signature' }));
    });
  });
  rpc = server;
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, methods };
}

/** An unsigned x402 exact payment whose fee payer is `feePayer`. */
async function paymentFor(feePayer: Address): Promise<string> {
  const keys = await fixtureKeys({ chain: SOLANA_DEVNET, mint: USDC_MINT_DEVNET as Address });
  return (await x402Payment({ ...keys, sponsor: feePayer }, { amount: 1000n })).wire;
}

describe('solanaFacilitator', () => {
  it('loads the fee payer from a 0600 keygen file and advertises it with the extended extra', async () => {
    const key = keygenFile();
    const solana = solanaFacilitator(configFor(key.path));
    await solana.ready;
    expect(solana.feePayer).toBe(key.address);
    expect(solana.signer.getAddresses()).toEqual([key.address]);

    const supported = new x402Facilitator()
      .register(solana.network, solana.facilitatorScheme)
      .getSupported();
    expect(supported.kinds).toEqual([
      {
        x402Version: 2,
        scheme: 'exact',
        network: SOLANA_DEVNET,
        extra: {
          feePayer: key.address,
          transactionVersions: [0],
          maxSplits: 0,
          ataCreationSponsored: false,
        },
      },
    ]);
    expect(Object.values(supported.signers).flat()).toEqual([key.address]);
  });

  it('advertises the configured message versions and account-creation sponsorship', async () => {
    const solana = solanaFacilitator(
      configFor(keygenFile().path, { transactionVersions: [0, 1], ataCreationSponsored: true }),
    );
    await solana.ready;
    expect(solana.facilitatorScheme.getExtra(SOLANA_DEVNET)).toMatchObject({
      transactionVersions: [0, 1],
      ataCreationSponsored: true,
    });
  });

  it("signs a payment as the fee payer, leaving the payer's slot as it came", async () => {
    const key = keygenFile();
    const solana = solanaFacilitator(configFor(key.path));
    const wire = await paymentFor(key.address);
    const signed = getTransactionDecoder().decode(
      getBase64Encoder().encode(
        await solana.signer.signTransaction(wire, key.address, SOLANA_DEVNET),
      ),
    );
    const unsigned = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
    const signature = signed.signatures[key.address];
    if (!signature) throw new Error('the fee payer did not sign');
    expect(await verify(key.address, signature, new Uint8Array(signed.messageBytes))).toBe(true);
    expect(signed.messageBytes).toEqual(unsigned.messageBytes);
    for (const [slot, value] of Object.entries(unsigned.signatures)) {
      if (slot !== key.address) expect(signed.signatures[slot as Address]).toEqual(value);
    }
  });

  it('sends through the configured RPC', async () => {
    const key = keygenFile();
    const { url, methods } = await fakeRpc();
    const solana = solanaFacilitator(configFor(key.path, { rpcUrl: url }));
    const wire = await paymentFor(key.address);
    await expect(solana.signer.sendTransaction(wire, SOLANA_DEVNET)).resolves.toBe(
      'sent-signature',
    );
    expect(methods).toEqual(['sendTransaction']);
  });

  it('refuses a payTo that is the fee payer: the fee payer is never a token authority', () => {
    const key = keygenFile();
    expect(() => solanaFacilitator(configFor(key.path, { payTo: key.address }))).toThrow(
      /solana\.payTo .* is the fee payer/,
    );
  });

  it.each([0o644, 0o640, 0o604, 0o660])(
    'refuses a key file of mode %s, naming the mode and never the key',
    (mode) => {
      const key = keygenFile(mode);
      let message = '';
      try {
        solanaFacilitator(configFor(key.path));
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain(`mode 0${mode.toString(8)}`);
      expect(message).toContain('chmod 600');
      expect(message).not.toContain(key.content.slice(1, 12));
    },
  );

  it.each([
    ['a 32-integer seed', () => JSON.stringify([...freshKeygen().seed])],
    [
      'base58 text',
      () => base58Encode(Buffer.concat([freshKeygen().seed, freshKeygen().publicKey])),
    ],
    ['an array holding a value past 255', () => JSON.stringify([...Array(63).fill(1), 256])],
    ['text that is not JSON', () => `[${freshKeygen().seed.join(',')}, oops`],
  ])('refuses %s with fixed text that never quotes the file', (_, contentOf) => {
    const content = contentOf();
    const path = keyFile(content);
    let message = '';
    try {
      solanaFacilitator(configFor(path));
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(
      `solana.feePayerKeyFile ${path} is not a solana-keygen key file (a JSON array of 64 integers)`,
    );
  });

  it('refuses a key file that is missing or not a file', () => {
    const missing = join(tempDir(), 'absent.json');
    expect(() => solanaFacilitator(configFor(missing))).toThrow(
      `solana.feePayerKeyFile ${missing} cannot be opened (ENOENT)`,
    );
    const folder = join(tempDir(), 'a-directory');
    mkdirSync(folder, { mode: 0o700 });
    expect(() => solanaFacilitator(configFor(folder))).toThrow(
      `solana.feePayerKeyFile ${folder} is not a file`,
    );
  });

  it("rejects ready, and every signature, for a key whose public half is not its seed's", async () => {
    const path = keyFile(JSON.stringify([...freshKeygen().seed, ...freshKeygen().publicKey]));
    const solana = solanaFacilitator(configFor(path));
    await expect(solana.ready).rejects.toThrow(
      `solana.feePayerKeyFile ${path}: its public key is not the one its seed derives`,
    );
    const wire = await paymentFor(solana.feePayer);
    await expect(
      solana.signer.signTransaction(wire, solana.feePayer, SOLANA_DEVNET),
    ).rejects.toThrow(/its public key is not the one its seed derives/);
  });
});

const COMPUTE_BUDGET_PROGRAM = 'ComputeBudget111111111111111111111111111111' as Address;

/** SetComputeUnitLimit and SetComputeUnitPrice, as the Compute Budget program reads them. */
function budget(units: number, microLamports: bigint): Instruction[] {
  const limit = new Uint8Array(5);
  limit[0] = 2;
  new DataView(limit.buffer).setUint32(1, units, true);
  const price = new Uint8Array(9);
  price[0] = 3;
  new DataView(price.buffer).setBigUint64(1, microLamports, true);
  return [
    { programAddress: COMPUTE_BUDGET_PROGRAM, data: limit },
    { programAddress: COMPUTE_BUDGET_PROGRAM, data: price },
  ];
}

/**
 * A paid-route payment of 1000 base units to `keys.payee`, the facilitator's fee payer paying
 * its fee, with this compute budget; signed by the payer only.
 */
async function budgetedPayment(
  keys: FixtureKeys,
  units: number,
  microLamports: bigint,
): Promise<{ payload: PaymentPayload; requirements: PaymentRequirements }> {
  const legs = await legsTo(keys, [{ owner: keys.payee, amount: 1_000n }]);
  const { wire } = compileWire({
    version: 0,
    feePayer: keys.sponsor,
    instructions: [
      ...budget(units, microLamports),
      ...legs.map(transferCheckedInstruction),
      memoInstruction(randomMemoHex()),
    ],
  });
  const wallet = keys.signers.get(keys.wallet);
  if (wallet === undefined) throw new Error('no wallet signer');
  const signed = getBase64EncodedWireTransaction(
    await partiallySignTransaction(
      [wallet.keyPair],
      getTransactionDecoder().decode(getBase64Encoder().encode(wire)),
    ),
  );
  const requirements: PaymentRequirements = {
    scheme: 'exact',
    network: SOLANA_DEVNET,
    asset: keys.mint,
    amount: '1000',
    payTo: keys.payee,
    maxTimeoutSeconds: 60,
    extra: { feePayer: keys.sponsor },
  };
  return {
    requirements,
    payload: { x402Version: 2, accepted: requirements, payload: { transaction: signed } },
  };
}

describe("the paid route's compute caps", () => {
  // The spec's widest caps (400 000 units at 5 000 000 micro-lamports) would let one payment cost
  // the fee payer 2 000 000 lamports of priority fee; the paid route takes the relay's caps.
  it.each([
    [
      'a compute unit limit above the default cap',
      {},
      RELAY_MAX_COMPUTE_UNITS + 1,
      1n,
      'compute_limit_instruction_too_high',
    ],
    [
      'a compute unit price above the default cap',
      {},
      20_000,
      BigInt(RELAY_MAX_PRIORITY_FEE_MICROLAMPORTS + 1),
      'compute_price_instruction_too_high',
    ],
    [
      'a compute unit limit above the configured cap',
      { relayMaxComputeUnits: 19_999 },
      20_000,
      1n,
      'compute_limit_instruction_too_high',
    ],
    [
      'a compute unit price above the configured cap',
      { relayMaxPriorityFeeMicroLamports: 0 },
      20_000,
      1n,
      'compute_price_instruction_too_high',
    ],
  ] as const)('refuses %s before anything is simulated', async (_name, caps, units, price, why) => {
    const key = keygenFile();
    const { url, methods } = await fakeRpc();
    const solana = solanaFacilitator(configFor(key.path, { rpcUrl: url, ...caps }));
    await solana.ready;
    const keys = {
      ...(await fixtureKeys({ chain: SOLANA_DEVNET, mint: USDC_MINT_DEVNET as Address })),
      sponsor: key.address,
    };
    const { payload, requirements } = await budgetedPayment(keys, units, price);
    const answer = await solana.facilitatorScheme.verify(payload, requirements);
    expect(answer.isValid).toBe(false);
    expect(answer.invalidReason).toContain(why);
    expect(methods).toEqual([]);
  });
});

describe('solanaExactAccept', () => {
  it('asks the price in the mint on the network, settled upfront', () => {
    const config = configFor(keygenFile().path);
    expect(solanaExactAccept(config, '1000')).toEqual({
      scheme: 'exact',
      network: SOLANA_DEVNET,
      payTo: config.payTo,
      price: { asset: USDC_MINT_DEVNET, amount: '1000' },
      maxTimeoutSeconds: 60,
      extra: { paymentFlow: 'upfront' },
    });
  });

  it('marks payTo ataCreationRequired only when the fee payer sponsors account creation', () => {
    const config = configFor(keygenFile().path, { ataCreationSponsored: true });
    expect(solanaExactAccept(config, '1000').extra).toEqual({
      paymentFlow: 'upfront',
      ataCreationRequired: true,
    });
  });
});
