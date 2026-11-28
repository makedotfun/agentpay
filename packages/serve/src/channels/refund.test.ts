import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChannelManager } from './manager.ts';
import { REFUND_PATH, type RefundOptions, refundRoutes } from './refund.ts';

// What express.json refuses ahead of the refund handler: the same JSON INVALID_PAYMENT every body
// route answers (jsonBody, packages/serve/src/server/json-body.ts), never express's default HTML
// page.

const PATH = REFUND_PATH.replace(':channelId', `0x${'ab'.repeat(32)}`);

describe('POST /agentpay/v1/channels/:channelId/refund, a body express.json refuses', () => {
  let server: Server | undefined;
  afterEach(() => {
    server?.close();
    server = undefined;
  });

  // None of these bodies reaches refundChannel: a manager or signer that is touched fails the test.
  const signer = {
    getCode: vi.fn(async () => {
      throw new Error('the refund handler ran');
    }),
    readContract: vi.fn(async () => {
      throw new Error('the refund handler ran');
    }),
  } as unknown as RefundOptions['signer'];
  const manager = new Proxy({} as ChannelManager, {
    get(_target, key) {
      throw new Error(`the refund handler read manager.${String(key)}`);
    },
  });
  const onError = vi.fn();

  async function listen(): Promise<string> {
    const app = express();
    app.use(refundRoutes({ manager, signer, receiverAuthorizer: `0x${'11'.repeat(20)}`, onError }));
    const listening = app.listen(0);
    server = listening;
    await new Promise<void>((r) => listening.once('listening', () => r()));
    return `http://127.0.0.1:${(listening.address() as AddressInfo).port}${PATH}`;
  }

  const post = (url: string, body: string): Promise<Response> =>
    fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });

  it('answers a body over 64kb 413 INVALID_PAYMENT, as JSON', async () => {
    const res = await post(await listen(), JSON.stringify({ pad: 'x'.repeat(64 * 1024) }));
    expect(res.status).toBe(413);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    expect(await res.json()).toEqual({
      code: 'INVALID_PAYMENT',
      detail: 'request entity too large',
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it('answers a body that is not JSON 400 INVALID_PAYMENT, as JSON', async () => {
    const res = await post(await listen(), '{"type": "refund",');
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    expect(await res.json()).toEqual({ code: 'INVALID_PAYMENT', detail: expect.any(String) });
    expect(onError).not.toHaveBeenCalled();
  });

  it('still parses a body under the limit and hands it to the refund handler', async () => {
    const res = await post(await listen(), JSON.stringify({ pad: 'x'.repeat(60 * 1024) }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      code: 'INVALID_PAYMENT',
      detail: expect.stringMatching(/^refund request: type: /),
    });
    expect(signer.getCode).not.toHaveBeenCalled();
  });
});
