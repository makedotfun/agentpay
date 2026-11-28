import {
  ADDR,
  AgentpayError,
  BASE,
  caliburTypedData,
  ErrorCode,
  ROOT_KEY_HASH,
  type SignedBatchedCall,
} from '@agentpay/core';
import {
  type Hex,
  hashTypedData,
  numberToHex,
  parseSignature,
  recoverTypedDataAddress,
  serializeSignature,
} from 'viem';
import { privateKeyToAccount, signAuthorization } from 'viem/accounts';
import { hashAuthorization, recoverAuthorizationAddress } from 'viem/utils';
import { describe, expect, it, vi } from 'vitest';
import { authorizationHash } from './authorization.ts';
import { fromRawHashSigner } from './rawHash.ts';
import { fromViemAccount } from './viem.ts';

const KEY: Hex = '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba';
const OTHER: Hex = '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a';
const account = privateKeyToAccount(KEY);
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/** The CDP signEvmHash shape: sign the 32-byte digest as-is. */
function rawSigner(key: Hex = KEY) {
  const signer = privateKeyToAccount(key);
  const signHash = vi.fn((hash: Hex) => signer.sign({ hash }));
  return { signHash, signer: fromRawHashSigner({ address: account.address, signHash }) };
}

const batch: SignedBatchedCall = {
  batchedCall: {
    calls: [{ to: ADDR.USDC, value: 0n, data: '0xa9059cbb' }],
    revertOnFailure: true,
  },
  nonce: (123n << 64n) | 4n,
  keyHash: ROOT_KEY_HASH,
  executor: '0x00000000000000000000000000000000000000e1',
  deadline: 1_900_000_000n,
};

describe('authorizationHash', () => {
  it.each([0, 1, 7, 255, 256, 1_000_000])(
    "equals viem's hashAuthorization at nonce %i",
    (nonce) => {
      const request = { chainId: BASE.id, address: ADDR.CALIBUR, nonce };
      expect(authorizationHash(request)).toBe(
        hashAuthorization({ chainId: BASE.id, contractAddress: ADDR.CALIBUR, nonce }),
      );
    },
  );
});

describe('fromRawHashSigner (rule 7)', () => {
  it.each([0, 1, 42])(
    "builds the 7702 tuple that viem's signAuthorization signs for the same key (nonce %i)",
    async (nonce) => {
      const { signer, signHash } = rawSigner();
      const tuple = await signer.signAuthorization({
        chainId: BASE.id,
        address: ADDR.CALIBUR,
        nonce,
      });
      expect(signHash).toHaveBeenCalledWith(
        hashAuthorization({ chainId: BASE.id, contractAddress: ADDR.CALIBUR, nonce }),
      );

      const viemTuple = await signAuthorization({
        privateKey: KEY,
        chainId: BASE.id,
        contractAddress: ADDR.CALIBUR,
        nonce,
      });
      expect(tuple).toEqual({
        chainId: 8453,
        address: ADDR.CALIBUR,
        nonce,
        yParity: viemTuple.yParity,
        r: viemTuple.r,
        s: viemTuple.s,
      });
      expect(
        await fromViemAccount(account).signAuthorization({
          chainId: BASE.id,
          address: ADDR.CALIBUR,
          nonce,
        }),
      ).toEqual(tuple);
      expect(await recoverAuthorizationAddress({ authorization: tuple })).toBe(account.address);
    },
  );

  it('signs Calibur typed data over the raw digest, equal to the account signature', async () => {
    const { signer, signHash } = rawSigner();
    const typedData = caliburTypedData(account.address, batch);
    const signature = await signer.signTypedData(typedData);
    expect(signHash).toHaveBeenCalledWith(hashTypedData(typedData));
    expect(signature).toBe(await account.signTypedData(typedData));
    expect(await recoverTypedDataAddress({ ...typedData, signature })).toBe(account.address);
  });

  it('folds a high-s signature into the low half and keeps it recoverable', async () => {
    const signHash = vi.fn(async (hash: Hex) => {
      const low = parseSignature(await account.sign({ hash }));
      return serializeSignature({
        r: low.r,
        s: numberToHex(N - BigInt(low.s), { size: 32 }),
        yParity: low.yParity === 0 ? 1 : 0,
      });
    });
    const signer = fromRawHashSigner({ address: account.address, signHash });
    const tuple = await signer.signAuthorization({
      chainId: BASE.id,
      address: ADDR.CALIBUR,
      nonce: 3,
    });
    expect(BigInt(tuple.s) <= N / 2n).toBe(true);
    expect(tuple).toEqual(
      await fromViemAccount(account).signAuthorization({
        chainId: BASE.id,
        address: ADDR.CALIBUR,
        nonce: 3,
      }),
    );
  });

  it('refuses a signature that recovers to another address', async () => {
    const { signer } = rawSigner(OTHER);
    await expect(
      signer.signAuthorization({ chainId: BASE.id, address: ADDR.CALIBUR, nonce: 0 }),
    ).rejects.toThrow(/returned a signature from/);
    await expect(signer.signTypedData(caliburTypedData(account.address, batch))).rejects.toThrow(
      /returned a signature from/,
    );
  });

  it('refuses a non-signature from signHash', async () => {
    const signer = fromRawHashSigner({ address: account.address, signHash: async () => '0x1234' });
    await expect(
      signer.signAuthorization({ chainId: BASE.id, address: ADDR.CALIBUR, nonce: 0 }),
    ).rejects.toThrow(TypeError);
  });
});

describe('authorization requests are checked before any signature', () => {
  const adapters = {
    raw: () => {
      const { signer, signHash } = rawSigner();
      return { signer, spy: signHash };
    },
    viem: () => {
      const spy = vi.fn(account.signAuthorization);
      return { signer: fromViemAccount({ ...account, signAuthorization: spy }), spy };
    },
  };

  for (const [name, make] of Object.entries(adapters)) {
    it(`${name}: refuses chainId 0 (CHAIN_ID_ZERO)`, async () => {
      const { signer, spy } = make();
      const error = await signer
        .signAuthorization({ chainId: 0, address: ADDR.CALIBUR, nonce: 0 })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AgentpayError);
      expect((error as AgentpayError).code).toBe(ErrorCode.CHAIN_ID_ZERO);
      expect(spy).not.toHaveBeenCalled();
    });

    it(`${name}: refuses another chain (CHAIN_ID_MISMATCH)`, async () => {
      const { signer, spy } = make();
      await expect(
        signer.signAuthorization({ chainId: 1, address: ADDR.CALIBUR, nonce: 0 }),
      ).rejects.toMatchObject({ code: ErrorCode.CHAIN_ID_MISMATCH });
      expect(spy).not.toHaveBeenCalled();
    });

    it(`${name}: refuses a delegate off the allow-list (DELEGATE_NOT_ALLOWED)`, async () => {
      const { signer, spy } = make();
      await expect(
        signer.signAuthorization({
          chainId: BASE.id,
          address: '0x000000000000000000000000000000000000dEaD',
          nonce: 0,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.DELEGATE_NOT_ALLOWED });
      expect(spy).not.toHaveBeenCalled();
    });
  }
});
