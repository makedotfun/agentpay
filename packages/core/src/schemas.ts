import { type Address, getAddress, type Hex, isAddress, size } from 'viem';
import { z } from 'zod';
import { ADDR, BASE } from './chain.ts';
import { type AgentpayErrorBody, ErrorCode } from './errors.ts';
import {
  type AgentpayQuote,
  type AgentpayWellKnown,
  type Authorization7702,
  type CaliburCall,
  type ChannelConfig,
  type Fee,
  type FeeSchedule,
  type HealthDoc,
  type PayIntent,
  type RelayReceipt,
  type Route,
  type SignedBatchedCall,
  type SignedPayment,
  type Wire,
  ZERO_ADDRESS,
} from './types.ts';

// Every schema decodes the JSON form (Wire<T>) into T and encodes T back: `fromWire` / `toWire`.

const DECIMAL = /^(0|[1-9]\d*)$/;
const UINT48_MAX = 2 ** 48 - 1;
const UINT24_MAX = 2 ** 24 - 1;
// @x402/extensions 2.32.0 payment-identifier: PAYMENT_ID_PATTERN, 16..128 chars.
const PAYMENT_ID = /^[a-zA-Z0-9_-]{16,128}$/;

/** An unsigned `bits`-bit integer: a canonical decimal string on the wire, a bigint in code. */
function uint(bits: number) {
  const max = (1n << BigInt(bits)) - 1n;
  return z.codec(
    z.string().max(78).regex(DECIMAL, 'expected an unsigned decimal integer string'),
    z.bigint().min(0n).max(max, `exceeds uint${bits}`),
    { decode: (s) => BigInt(s), encode: (n) => n.toString() },
  );
}

const uint64 = uint(64);
const uint192 = uint(192);
const uint256 = uint(256);

function hexOf(test: (s: string) => boolean, message: string) {
  return z.custom<Hex>((v) => typeof v === 'string' && test(v), message);
}

const hex = hexOf((s) => /^0x([0-9a-fA-F]{2})*$/.test(s), 'expected 0x-prefixed hex bytes');
const bytes32 = hexOf((s) => /^0x[0-9a-fA-F]{64}$/.test(s), 'expected 32 hex bytes');

const isAddressString = (v: unknown): v is Address => typeof v === 'string' && isAddress(v);

/** Any-case address in (a mixed-case one must carry a valid EIP-55 checksum), checksummed out. */
const address = z.codec(
  z.custom<Address>(isAddressString, 'expected a 20-byte address with a valid checksum'),
  z.custom<Address>(isAddressString, 'expected a 20-byte address with a valid checksum'),
  { decode: (a) => getAddress(a), encode: (a) => getAddress(a) },
);

const isExecutorString = (v: unknown): v is Address =>
  isAddressString(v) && getAddress(v) !== ZERO_ADDRESS;

/**
 * The executor a payee names, as `address` but never address(0): a batch for address(0) is anyone's
 * to submit (safety rule 5). A payer with this one source for it checks nothing more.
 */
const executor = z.codec(
  z.custom<Address>(isExecutorString, 'expected a non-zero address with a valid checksum'),
  z.custom<Address>(isExecutorString, 'expected a non-zero address with a valid checksum'),
  { decode: (a) => getAddress(a), encode: (a) => getAddress(a) },
);

const amountTo = z.object({ to: address, amount: uint256 });

export const FeeSchema: z.ZodType<Fee, Wire<Fee>> = amountTo;

/** bps is an integer 0..10_000 (100%), minAmount a uint256, `to` a checksummed address. */
export const FeeScheduleSchema: z.ZodType<FeeSchedule, Wire<FeeSchedule>> = z.object({
  bps: z.int().min(0).max(10_000),
  minAmount: uint256,
  to: address,
});

/** The payee's `validTo` window (serve's verify step 7): this many seconds of headroom at verify time… */
export const MIN_HEADROOM_SECS = 20;

/** …and no further out than this, unless the payee's 402 `extra.maxValidToSeconds` narrows it. */
export const MAX_VALID_TO_SECONDS = 300;

export const PayIntentSchema: z.ZodType<PayIntent, Wire<PayIntent>> = z.object({
  v: z.literal(2),
  chainId: z.literal(BASE.id),
  payer: address,
  receiver: address,
  buyToken: address,
  buyAmount: uint256,
  sellToken: address,
  sellAmountMax: uint256,
  validTo: z.int().nonnegative().max(UINT48_MAX),
  lane: uint192,
  seq: uint64,
  // A fee parses whatever its amount: checking it against the payee's schedule is serve's job.
  fee: FeeSchema.optional(),
  gasLeg: amountTo.optional(),
  appData: bytes32,
});

export const RouteSchema: z.ZodType<Route, Wire<Route>> = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('direct') }),
  z
    .object({
      kind: z.literal('v3'),
      path: hex,
      fees: z.array(z.int().nonnegative().max(UINT24_MAX)).min(1),
      quotedIn: uint256,
    })
    // token (20 bytes) followed by one (fee 3 bytes, token 20 bytes) per hop
    .refine(
      (r) => size(r.path) === 20 + 23 * r.fees.length,
      'path length does not match one 23-byte hop per fee',
    ),
]);

export const CaliburCallSchema: z.ZodType<CaliburCall, Wire<CaliburCall>> = z.object({
  to: address,
  value: uint256,
  data: hex,
});

export const SignedBatchedCallSchema: z.ZodType<
  SignedBatchedCall,
  Wire<SignedBatchedCall>
> = z.object({
  batchedCall: z.object({
    calls: z.array(CaliburCallSchema).min(1),
    revertOnFailure: z.literal(true),
  }),
  nonce: uint256,
  keyHash: bytes32,
  executor: address,
  deadline: uint256,
});

export const Authorization7702Schema: z.ZodType<
  Authorization7702,
  Wire<Authorization7702>
> = z.object({
  chainId: z.literal(BASE.id),
  address,
  nonce: z.int().nonnegative(),
  yParity: z.union([z.literal(0), z.literal(1)]),
  r: bytes32,
  s: bytes32,
});

const paymentId = z.string().regex(PAYMENT_ID, 'expected a 16..128 char [a-zA-Z0-9_-] paymentId');

export const SignedPaymentSchema: z.ZodType<SignedPayment, Wire<SignedPayment>> = z.object({
  paymentId,
  intent: PayIntentSchema,
  route: RouteSchema,
  batch: SignedBatchedCallSchema,
  signature: hex,
  authorization: Authorization7702Schema.optional(),
});

export const RelayReceiptSchema: z.ZodType<RelayReceipt, Wire<RelayReceipt>> = z.object({
  paymentId,
  status: z.literal('settled'),
  txHash: bytes32,
  blockNumber: uint64,
  received: uint256,
  gasUsed: uint64,
});

export const ChannelConfigSchema: z.ZodType<ChannelConfig, Wire<ChannelConfig>> = z.object({
  payer: address,
  // Safety rule 6: a non-zero payerAuthorizer could sign vouchers without the payer.
  payerAuthorizer: z.literal(ZERO_ADDRESS),
  receiver: address,
  receiverAuthorizer: address,
  token: address,
  withdrawDelay: z.int().min(900).max(2_592_000),
  salt: bytes32,
});

export const AgentpayWellKnownSchema: z.ZodType<AgentpayWellKnown, Wire<AgentpayWellKnown>> = z
  .object({
    v: z.literal(1),
    chainId: z.literal(BASE.id),
    receiver: address,
    executor,
    schemes: z.array(z.enum(['exact', 'batch-settlement', 'agentpay-swap'])).min(1),
    payEndpoint: z.literal('/agentpay/v1/pay'),
    delegate: z.literal(ADDR.CALIBUR),
    relayThirdParty: z.boolean(),
    fee: FeeScheduleSchema.optional(),
    quoteEndpoint: z.string().startsWith('/').optional(),
  })
  // A third-party relay is paid by its fee: the schedule is advertised iff relayThirdParty.
  .refine((w) => w.relayThirdParty === (w.fee !== undefined), {
    message: 'fee is present iff relayThirdParty',
  })
  // The fee's gas part is live (verify recomputes it): a relay names the route that quotes it.
  .refine((w) => !w.relayThirdParty || w.quoteEndpoint !== undefined, {
    message: 'quoteEndpoint is present when relayThirdParty',
    path: ['quoteEndpoint'],
  });

export const AgentpayQuoteSchema: z.ZodType<AgentpayQuote, Wire<AgentpayQuote>> = z.object({
  route: RouteSchema,
  sellAmountMax: uint256,
  fee: z.object({ to: address, amount: uint256, gasUsdc: uint256 }).optional(),
  executor,
  delegate: z.literal(ADDR.CALIBUR),
  lane: uint192,
  validToWindow: z.object({
    minHeadroomSeconds: z.int().nonnegative(),
    maxSeconds: z.int().positive(),
  }),
});

/** Strict: exactly the 6 keys of the readiness contract (a 7th is an error), on Base only. */
export const HealthDocSchema: z.ZodType<HealthDoc, Wire<HealthDoc>> = z.strictObject({
  chainId: z.literal(BASE.id),
  block: z.string().regex(DECIMAL, 'expected a decimal block number'),
  receiver: address,
  executor: address,
  schemes: z.array(z.string()),
  version: z.string().min(1),
});

export const AgentpayErrorSchema: z.ZodType<AgentpayErrorBody, AgentpayErrorBody> = z.object({
  code: z.enum(ErrorCode),
  detail: z.string(),
});

/** T's JSON form: bigints as decimal strings, addresses checksummed. Throws a ZodError on an invalid T. */
export function toWire<T, W>(schema: z.ZodType<T, W>, value: T): W {
  return schema.encode(value);
}

/** Parses a JSON value (what JSON.parse returns) into T. Throws a ZodError on an invalid one. */
export function fromWire<T, W>(schema: z.ZodType<T, W>, wire: unknown): T {
  return schema.parse(wire);
}
