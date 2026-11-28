import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FailureAnswerSchema } from '@agentpay/solana/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { request, scanBytesOverSocket, socketWalletService } from './socket.ts';

/**
 * A newer signer daemon met by this side of the socket: a scan answer carrying members this side
 * does not know is still read, and a failure line naming a rule this side does not know keeps the
 * daemon's exit and words. The daemon is a stand-in on a temp socket answering each request with
 * the line a test gives.
 */

const WALLET = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';

let dir: string;
let servers: Server[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentpay-socket-'));
  servers = [];
});

afterEach(async () => {
  await Promise.all(
    servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  rmSync(dir, { recursive: true, force: true });
});

/** A daemon answering every request with `answer` (by its method), recording the methods asked. */
async function daemon(
  answer: (method: string) => unknown,
): Promise<{ path: string; asked: string[] }> {
  const path = join(dir, 's.sock');
  const asked: string[] = [];
  const server = createServer((conn) => {
    let text = '';
    conn.on('data', (chunk) => {
      text += chunk.toString('utf8');
      const end = text.indexOf('\n');
      if (end < 0) return;
      const { method } = JSON.parse(text.slice(0, end)) as { method: string };
      asked.push(method);
      conn.end(`${JSON.stringify(answer(method))}\n`);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(path, () => resolve()));
  return { path, asked };
}

describe("a newer daemon's scan answer", () => {
  const answer = {
    ok: true,
    wallets: 1,
    hits: [{ wallet: WALLET, encoding: 'base58', confidence: 'exact' }],
    scanned_ms: 3,
  };

  it('is read for its wallets and hits, the members this side does not know left unread', async () => {
    const signer = await daemon(() => answer);
    const hits = await scanBytesOverSocket(signer.path, Buffer.from('a text with a key in it'));
    expect(hits).toEqual([{ wallet: WALLET, encoding: 'base58' }]);
    expect(new Set(signer.asked)).toEqual(new Set(['scan']));
  });

  it("answers a file's scan as an older daemon's would", async () => {
    const signer = await daemon(() => answer);
    const file = join(dir, 'notes.txt');
    writeFileSync(file, 'nothing but words');
    const service = socketWalletService({ socketPath: signer.path, cwd: dir, stderr: () => {} });
    const scanned = await service.scan({ paths: [file] });
    expect(scanned).toMatchObject({ ok: true, clean: false });
    expect((scanned as { hits: unknown[] }).hits).toEqual([
      expect.objectContaining({ wallet: WALLET, encoding: 'base58' }),
    ]);
  });

  it('is still refused when what this side reads of it is out of its shape', async () => {
    const signer = await daemon(() => ({ ok: true, wallets: -1, hits: [] }));
    await expect(scanBytesOverSocket(signer.path, Buffer.from('text'))).rejects.toThrow(
      /answered a scan out of its shape/,
    );
  });
});

describe("pay's failure line and the `peer` a relay's refusal carries", () => {
  /** A refusal a payee's relay answered, as the daemon's `pay` writes it. */
  const relayed = {
    ok: false,
    code: 'refused',
    exit: 4,
    rule: 'no_payable_offer',
    why: 'https://pay.example.test offers nothing this wallet pays; Nothing was signed',
    peer: { status: 422, code: 'SIMULATION_REVERTED', detail: 'the swap reverted: pool too thin' },
  };

  it('keeps `peer` on a pay failure line, the line as the daemon sent it', async () => {
    const signer = await daemon(() => relayed);

    expect(await request(signer.path, 'pay', {})).toEqual(relayed);
  });

  it("keeps `peer` on a newer daemon's pay line, under the stand-in rule", async () => {
    const signer = await daemon(() => ({ ...relayed, rule: 'relay_refused_payment' }));

    const answer = (await request(signer.path, 'pay', {})) as Record<string, unknown>;

    expect(answer).toMatchObject({ ok: false, exit: 4, rule: 'not_a_signer', peer: relayed.peer });
    expect(answer.why).toContain('relay_refused_payment');
  });

  it.each([
    ['a control character in its words', { ...relayed.peer, detail: 'pool\u001b[2J thin' }],
    ['a status that is no HTTP status', { ...relayed.peer, status: 'x' }],
    ['a member it does not know', { ...relayed.peer, url: 'https://evil.test' }],
  ])('drops a `peer` with %s from a pay line, and keeps the line', async (_name, peer) => {
    const signer = await daemon(() => ({ ...relayed, peer }));

    const answer = await request(signer.path, 'pay', {});

    expect(FailureAnswerSchema.parse(answer)).toEqual({
      ok: false,
      code: 'refused',
      exit: 4,
      rule: 'no_payable_offer',
      why: relayed.why,
    });
  });

  it("drops a stray `peer` from a signer verb's line: the contract's line has none", async () => {
    const signer = await daemon(() => ({
      ...relayed,
      rule: 'not_a_signer',
      why: 'this text is not one the pinned rails sign',
    }));

    const answer = await request(signer.path, 'signMessage', {});

    expect(answer).not.toHaveProperty('peer');
    expect(FailureAnswerSchema.parse(answer)).toMatchObject({ exit: 4, rule: 'not_a_signer' });
  });
});

describe('a failure line naming a rule this side does not know', () => {
  it.each([
    ['exit 7', { code: 'over_budget', exit: 7 }, 'over_budget'],
    ['exit 4', { code: 'refused', exit: 4 }, 'not_a_signer'],
    ['exit 6', { code: 'unexplained', exit: 6 }, 'undecodable'],
    ['exit 1', { code: 'internal', exit: 1 }, 'internal'],
  ])(
    "keeps the daemon's %s, its code and its words, the rule named in them",
    async (_name, at, standIn) => {
      const signer = await daemon(() => ({
        ok: false,
        ...at,
        rule: 'weekly_cap_reached',
        why: 'this wallet has spent its weekly limit of $50',
      }));
      const answer = await request(signer.path, 'pay', {});
      const line = FailureAnswerSchema.parse(answer);
      expect(line).toMatchObject({ ok: false, ...at, rule: standIn });
      expect(line.why).toContain('weekly_cap_reached');
      expect(line.why).toContain('this wallet has spent its weekly limit of $50');
      expect(line.why).toContain('update this one');
      expect(line.why).not.toContain('no line of the contract');
    },
  );

  it("keeps an owner's approval id beside a held answer's words, and drops what it cannot read", async () => {
    const signer = await daemon(() => ({
      ok: false,
      code: 'held',
      exit: 5,
      rule: 'velocity_needs_owner',
      why: 'five payments in a minute wait for the wallet owner',
      approval_id: 'ap_7f3e',
      reviewer: { name: 'owner' },
    }));
    const line = FailureAnswerSchema.parse(await request(signer.path, 'pay', {}));
    expect(line).toMatchObject({ code: 'held', exit: 5, approval_id: 'ap_7f3e' });
    expect(line.why).toContain('velocity_needs_owner');
    expect(line).not.toHaveProperty('reviewer');
  });

  it('keeps a rule this side knows as it is when the line only adds a member', async () => {
    const signer = await daemon(() => ({
      ok: false,
      code: 'over_budget',
      exit: 7,
      rule: 'over_budget',
      why: 'above the $1 left of the daily limit $1',
      room_at: '2026-11-26T00:00:00.000Z',
    }));
    expect(await request(signer.path, 'pay', {})).toEqual({
      ok: false,
      code: 'over_budget',
      exit: 7,
      rule: 'over_budget',
      why: 'above the $1 left of the daily limit $1',
    });
  });

  it.each([
    ['an exit its code does not name', { code: 'refused', exit: 7 }],
    ['no words', { code: 'refused', exit: 4, why: '' }],
    ['a rule that is no rule name', { code: 'refused', exit: 4, rule: 'Weekly Cap!' }],
    ['an exit past the contract', { code: 'refused', exit: 9 }],
  ])('is still no line of the contract with %s', async (_name, line) => {
    const signer = await daemon(() => ({
      ok: false,
      rule: 'weekly_cap_reached',
      why: 'words',
      ...line,
    }));
    const answer = FailureAnswerSchema.parse(await request(signer.path, 'pay', {}));
    expect(answer).toMatchObject({ exit: 1, rule: 'internal' });
    expect(answer.why).toContain('answered no line of the contract');
  });
});
