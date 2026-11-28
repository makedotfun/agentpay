import { concat, getAddress, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { ADDR } from './chain.ts';
import { ErrorCode, isAgentpayError } from './errors.ts';
import {
  ANVIL_OPTIMISM_FLAT_L1_FEE,
  assertChainId,
  assertDelegateAllowed,
  assertExecutorChosen,
  assertNot6492,
  assertNotForkL1,
  assertPayerAuthorizerZero,
  assertPayerUsable,
  caliburDelegateOf,
  classifyPayerCode,
  DELEGATION_PREFIX,
  ERC6492_MAGIC,
  feeFor,
} from './guards.ts';
import { ZERO_ADDRESS } from './types.ts';

function throwsCode(fn: () => unknown, code: ErrorCode): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(isAgentpayError(caught, code), `expected ${code}, got ${String(caught)}`).toBe(true);
}

const designator = (delegate: string): Hex => concat([DELEGATION_PREFIX, delegate as Hex]);
// The live-mainnet delegation anvil dev keys 0 and 1 carry on the fork: foreign code, refused.
const FOREIGN = '0x8a67b5020ee254ef48e3b6a04927f39baf7e408a';
const PAYEE = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const RELAYER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';

describe('rule 1: assertChainId', () => {
  it('accepts 8453 as a number or a bigint', () => {
    expect(() => assertChainId({ chainId: 8453 })).not.toThrow();
    expect(() => assertChainId({ chainId: 8453n })).not.toThrow();
  });
  it('refuses 0 as CHAIN_ID_ZERO', () => {
    throwsCode(() => assertChainId({ chainId: 0 }), ErrorCode.CHAIN_ID_ZERO);
    throwsCode(() => assertChainId({ chainId: 0n }), ErrorCode.CHAIN_ID_ZERO);
  });
  it('refuses any other chain as CHAIN_ID_MISMATCH', () => {
    throwsCode(() => assertChainId({ chainId: 1 }), ErrorCode.CHAIN_ID_MISMATCH);
    throwsCode(() => assertChainId({ chainId: 84532 }), ErrorCode.CHAIN_ID_MISMATCH);
  });
});

describe('rule 2: assertDelegateAllowed', () => {
  it('accepts both Calibur deployments and Simple7702Account in any case', () => {
    expect(() => assertDelegateAllowed(ADDR.CALIBUR)).not.toThrow();
    expect(() => assertDelegateAllowed(ADDR.CALIBUR_V1_1)).not.toThrow();
    expect(() => assertDelegateAllowed(ADDR.SIMPLE_7702)).not.toThrow();
    expect(() => assertDelegateAllowed(ADDR.CALIBUR.toLowerCase() as Hex)).not.toThrow();
    expect(() => assertDelegateAllowed(ADDR.CALIBUR_V1_1.toLowerCase() as Hex)).not.toThrow();
  });
  it('refuses anything else as DELEGATE_NOT_ALLOWED', () => {
    throwsCode(() => assertDelegateAllowed(FOREIGN), ErrorCode.DELEGATE_NOT_ALLOWED);
    throwsCode(() => assertDelegateAllowed(ZERO_ADDRESS), ErrorCode.DELEGATE_NOT_ALLOWED);
    throwsCode(() => assertDelegateAllowed('0x1234'), ErrorCode.DELEGATE_NOT_ALLOWED);
  });
});

describe('rule 3: classifyPayerCode / assertPayerUsable', () => {
  it('classifies empty code, each allowed delegate, a foreign delegate and a contract', () => {
    expect(classifyPayerCode(undefined)).toBe('none');
    expect(classifyPayerCode('0x')).toBe('none');
    expect(classifyPayerCode(designator(ADDR.CALIBUR))).toBe('calibur');
    expect(classifyPayerCode(designator(ADDR.CALIBUR.toLowerCase()))).toBe('calibur');
    expect(classifyPayerCode(designator(ADDR.CALIBUR_V1_1))).toBe('calibur');
    expect(classifyPayerCode(designator(ADDR.SIMPLE_7702))).toBe('simple7702');
    expect(classifyPayerCode(designator(FOREIGN))).toBe('foreign');
    expect(classifyPayerCode('0x6080604052')).toBe('contract');
    // 23 bytes that are not a designator are a contract, and so is a designator with a tail
    expect(classifyPayerCode(concat(['0xef0200', ADDR.CALIBUR]))).toBe('contract');
    expect(classifyPayerCode(concat([designator(ADDR.CALIBUR), '0x00']))).toBe('contract');
  });
  it('lets a fresh or Calibur-delegated payer through and names the Calibur its code designates', () => {
    expect(assertPayerUsable(undefined)).toEqual({ kind: 'none' });
    expect(assertPayerUsable('0x')).toEqual({ kind: 'none' });
    expect(assertPayerUsable(designator(ADDR.CALIBUR))).toEqual({
      kind: 'calibur',
      delegate: ADDR.CALIBUR,
    });
    // The 23 bytes a Base fork proof read off a payer it delegated to v1.1.0.
    expect(assertPayerUsable('0xef0100000000005c84f8fd50b21cac312528a64437030e')).toEqual({
      kind: 'calibur',
      delegate: ADDR.CALIBUR_V1_1,
    });
  });
  it('maps an address in any case to its Calibur deployment, and nothing else to one', () => {
    expect(caliburDelegateOf(ADDR.CALIBUR.toLowerCase() as Hex)).toBe(ADDR.CALIBUR);
    expect(caliburDelegateOf(ADDR.CALIBUR_V1_1.toLowerCase() as Hex)).toBe(ADDR.CALIBUR_V1_1);
    expect(caliburDelegateOf(ADDR.SIMPLE_7702)).toBeUndefined();
    expect(caliburDelegateOf(FOREIGN)).toBeUndefined();
    expect(caliburDelegateOf('0x1234')).toBeUndefined();
  });
  it('refuses a foreign delegation, a Simple7702 payer and a contract', () => {
    throwsCode(() => assertPayerUsable(designator(FOREIGN)), ErrorCode.FOREIGN_DELEGATION);
    expect(() => assertPayerUsable(designator(FOREIGN))).toThrow(getAddress(FOREIGN));
    throwsCode(
      () => assertPayerUsable(designator(ADDR.SIMPLE_7702)),
      ErrorCode.DELEGATE_NOT_SUPPORTED,
    );
    throwsCode(() => assertPayerUsable('0x6080604052'), ErrorCode.PAYER_IS_CONTRACT);
  });
});

describe('rule 5: assertExecutorChosen', () => {
  it('accepts the chosen relayer as executor, case-insensitively', () => {
    expect(() => assertExecutorChosen(PAYEE, PAYEE.toLowerCase() as Hex)).not.toThrow();
    // A third-party relay: the executor is the payee's advertised relayer, not the receiver.
    expect(() => assertExecutorChosen(RELAYER, RELAYER)).not.toThrow();
  });
  it('refuses another executor and the open (zero) executor', () => {
    throwsCode(() => assertExecutorChosen(FOREIGN, PAYEE), ErrorCode.EXECUTOR_NOT_PAYEE);
    throwsCode(() => assertExecutorChosen(PAYEE, RELAYER), ErrorCode.EXECUTOR_NOT_PAYEE);
    throwsCode(() => assertExecutorChosen(ZERO_ADDRESS, PAYEE), ErrorCode.EXECUTOR_NOT_PAYEE);
    throwsCode(
      () => assertExecutorChosen(ZERO_ADDRESS, ZERO_ADDRESS),
      ErrorCode.EXECUTOR_NOT_PAYEE,
    );
  });
});

describe('rule 6: assertPayerAuthorizerZero / assertNot6492', () => {
  it('accepts payerAuthorizer = address(0) and refuses anything else', () => {
    expect(() => assertPayerAuthorizerZero({ payerAuthorizer: ZERO_ADDRESS })).not.toThrow();
    throwsCode(
      () => assertPayerAuthorizerZero({ payerAuthorizer: PAYEE }),
      ErrorCode.PAYER_AUTHORIZER_NONZERO,
    );
  });
  it('accepts a plain 65-byte signature and refuses one ending in the 6492 magic', () => {
    const plain: Hex = `0x${'11'.repeat(65)}`;
    expect(() => assertNot6492(plain)).not.toThrow();
    throwsCode(() => assertNot6492(concat([plain, ERC6492_MAGIC])), ErrorCode.SIG_6492_WRAPPED);
    throwsCode(
      () => assertNot6492(concat([plain, ERC6492_MAGIC]).toUpperCase().replace('0X', '0x') as Hex),
      ErrorCode.SIG_6492_WRAPPED,
    );
  });
  it('does not mistake a partial magic for the suffix', () => {
    expect(() => assertNot6492(concat([`0x${'11'.repeat(65)}`, '0x6492']))).not.toThrow();
  });
});

describe('rule 8: assertNotForkL1', () => {
  it('refuses anvil, hardhat and ganache client versions', () => {
    throwsCode(() => assertNotForkL1({ clientVersion: 'anvil/v1.7.1' }), ErrorCode.FORK_L1_PRICING);
    throwsCode(
      () => assertNotForkL1({ clientVersion: 'HardhatNetwork/2.22.0' }),
      ErrorCode.FORK_L1_PRICING,
    );
  });
  it("refuses a receipt l1Fee of 0 or anvil's flat optimism fee", () => {
    throwsCode(
      () => assertNotForkL1({ clientVersion: 'reth/v1.5.0', l1Fee: 0n }),
      ErrorCode.FORK_L1_PRICING,
    );
    throwsCode(
      () => assertNotForkL1({ clientVersion: 'reth/v1.5.0', l1Fee: ANVIL_OPTIMISM_FLAT_L1_FEE }),
      ErrorCode.FORK_L1_PRICING,
    );
  });
  it('accepts a mainnet client with a real l1Fee', () => {
    expect(() =>
      assertNotForkL1({ clientVersion: 'reth/v1.5.0', l1Fee: 1_234_567n }),
    ).not.toThrow();
    expect(() => assertNotForkL1({ clientVersion: 'Geth/v1.101503.0' })).not.toThrow();
  });
});

describe('feeFor', () => {
  const schedule = { bps: 25, minAmount: 0n };

  it('is ceil(buyAmount * bps / 10_000) plus gas', () => {
    // 10 USDC at 25 bps = 25_000 exactly; plus 3_100 of gas.
    expect(feeFor(10_000_000n, schedule, 0n)).toBe(25_000n);
    expect(feeFor(10_000_000n, schedule, 3_100n)).toBe(28_100n);
  });

  it('rounds the percentage up, never down', () => {
    // 1_000_001 * 25 / 10_000 = 2_500.0025 -> 2_501
    expect(feeFor(1_000_001n, schedule, 0n)).toBe(2_501n);
    // 1 unit at 25 bps is a fraction, and a fraction rounds up to 1
    expect(feeFor(1n, schedule, 0n)).toBe(1n);
    expect(feeFor(400n, schedule, 0n)).toBe(1n);
    expect(feeFor(401n, schedule, 0n)).toBe(2n);
    expect(feeFor(0n, schedule, 0n)).toBe(0n);
  });

  it('floors the percentage at minAmount, then adds gas on top', () => {
    const floored = { bps: 25, minAmount: 10_000n };
    expect(feeFor(1_000_000n, floored, 0n)).toBe(10_000n);
    expect(feeFor(1_000_000n, floored, 500n)).toBe(10_500n);
    // above the floor the percentage wins
    expect(feeFor(10_000_000n, floored, 500n)).toBe(25_500n);
  });

  it('takes bps 0 (gas only) and 10_000 (100%)', () => {
    expect(feeFor(10_000_000n, { bps: 0, minAmount: 0n }, 7n)).toBe(7n);
    expect(feeFor(10_000_000n, { bps: 10_000, minAmount: 0n }, 0n)).toBe(10_000_000n);
  });

  it('refuses a bps outside 0..10_000 or a negative amount', () => {
    for (const bps of [-1, 10_001, 2.5]) {
      expect(() => feeFor(1n, { bps, minAmount: 0n }, 0n)).toThrow(RangeError);
    }
    expect(() => feeFor(-1n, schedule, 0n)).toThrow(RangeError);
    expect(() => feeFor(1n, schedule, -1n)).toThrow(RangeError);
  });
});
