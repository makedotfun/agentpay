import { afterEach, describe, expect, it, vi } from 'vitest';
import pkg from '../package.json' with { type: 'json' };
import { PACKAGE_NAME } from './index.ts';

describe('@agentpay/sdk', () => {
  it('exports the name its manifest declares', () => {
    expect(PACKAGE_NAME).toBe(pkg.name);
  });
});

describe('the CDP signer', () => {
  afterEach(() => {
    vi.doUnmock('@coinbase/cdp-sdk');
    vi.resetModules();
  });

  it('loads without the optional peer @coinbase/cdp-sdk and imports it only in createCdpClient', async () => {
    const imported = vi.fn();
    vi.doMock('@coinbase/cdp-sdk', () => {
      imported();
      throw new Error("Cannot find package '@coinbase/cdp-sdk'");
    });
    vi.resetModules();

    const sdk = await import('./index.ts');
    expect(sdk.fromCdpAccount).toBeTypeOf('function');
    expect(sdk.createCdpClient).toBeTypeOf('function');
    expect(imported).not.toHaveBeenCalled();

    await expect(sdk.createCdpClient()).rejects.toThrow(
      `fromCdpAccount needs the optional peer @coinbase/cdp-sdk (built against ${sdk.CDP_SDK_VERSION})`,
    );
    expect(imported).toHaveBeenCalledOnce();
  });

  it('createCdpClient builds a CdpClient from the peer once it is installed', async () => {
    class CdpClient {
      readonly options: unknown;
      constructor(options: unknown) {
        this.options = options;
      }
    }
    vi.doMock('@coinbase/cdp-sdk', () => ({ CdpClient }));
    vi.resetModules();

    const { createCdpClient } = await import('./index.ts');
    const options = { apiKeyId: 'id', apiKeySecret: 'secret', walletSecret: 'wallet' };
    const client = await createCdpClient(options);
    expect(client).toBeInstanceOf(CdpClient);
    expect((client as unknown as CdpClient).options).toBe(options);
  });
});
