// The manifest is data the orchestrator trusts: pin its order and its skip gates here.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  artifactsIn,
  CI_CONTEXT,
  ciSurfaces,
  SIGNERD_OPT_IN,
  type SignerdHost,
  SURFACES,
  type SurfaceContext,
  signerdHost,
  signerdOptIn,
} from '../manifest.ts';
import { childEnv, REPO_ROOT } from './env.ts';

const ctx = (env: NodeJS.ProcessEnv, confirmMainnet = false): SurfaceContext => ({
  env,
  hidden: true,
  confirmMainnet,
});

describe('manifest', () => {
  it('lists the 17 surfaces in run order', () => {
    expect(SURFACES.map((s) => s.name)).toEqual([
      'unit',
      'fork-ready',
      'signer',
      'sdk-pay',
      'serve-http',
      'channel',
      'metric',
      'negative-pay',
      'negative-channel',
      'relay',
      'mcp',
      'consumer',
      'cdp',
      'solana-ready',
      'solana-pay',
      'signerd-principal',
      'live-smoke',
    ]);
  });

  it('runs each surface as one node:test file from the repo root', () => {
    for (const s of SURFACES) {
      expect(s.file).toBe(`packages/e2e/src/surfaces/${s.name}.test.ts`);
      expect(s.commands).toEqual([
        { cmd: process.execPath, args: ['--test', '--test-reporter=tap', s.file], cwd: REPO_ROOT },
      ]);
      expect(s.tapZeroSkip).toBe(`${s.file} ran 0 tests`);
    }
  });

  it('gates fork surfaces on anvil, validator surfaces on solana-test-validator, cdp on its keys, live-smoke on two opt-ins and never in CI', () => {
    const byName = new Map(SURFACES.map((s) => [s.name, s]));
    const noAnvil = { PATH: '/nonexistent' };
    const needs = (name: string, c: SurfaceContext): string | null | undefined =>
      byName.get(name)?.needs(c);
    expect(needs('fork-ready', ctx(noAnvil))).toBe('anvil 1.7.1 not on PATH');
    expect(needs('solana-ready', ctx(noAnvil))).toBe('solana-test-validator 3.1.10 not on PATH');
    expect(needs('solana-pay', ctx(noAnvil))).toBe('solana-test-validator 3.1.10 not on PATH');
    expect(needs('unit', ctx(noAnvil))).toBeNull();
    expect(needs('signer', ctx(noAnvil))).toBeNull();
    expect(needs('consumer', ctx(noAnvil))).toBeNull();
    expect(needs('cdp', ctx({ ...noAnvil, CDP_API_KEY_ID: 'k' }))).toBe(
      'needs CDP_API_KEY_SECRET, CDP_WALLET_SECRET',
    );
    expect(
      needs(
        'cdp',
        ctx({ ...noAnvil, CDP_API_KEY_ID: 'k', CDP_API_KEY_SECRET: 's', CDP_WALLET_SECRET: 'w' }),
      ),
    ).toBe('anvil 1.7.1 not on PATH');
    expect(needs('live-smoke', ctx({ CI: 'true', AGENTPAY_LIVE_SMOKE: '1' }, true))).toBe(
      'live-smoke never runs in CI',
    );
    expect(needs('live-smoke', ctx({ AGENTPAY_LIVE_SMOKE: '1' }))).toMatch(/--confirm-mainnet/);
    expect(needs('live-smoke', ctx({ AGENTPAY_LIVE_SMOKE: '1' }, true))).toBeNull();
    expect(SURFACES.filter((s) => s.needsOrigin === 'fork').map((s) => s.name)).toEqual([
      'fork-ready',
      'sdk-pay',
      'serve-http',
      'channel',
      'metric',
      'negative-pay',
      'negative-channel',
      'relay',
      'mcp',
      'cdp',
    ]);
    expect(SURFACES.filter((s) => s.needsOrigin === 'validator').map((s) => s.name)).toEqual([
      'solana-ready',
      'solana-pay',
    ]);
  });

  it('skips a surface whose file is not there yet, naming the file, before its needs', () => {
    const c = ctx({ PATH: '/nonexistent' });
    for (const s of SURFACES) {
      const built = existsSync(join(REPO_ROOT, s.file));
      expect(s.check(c)).toBe(built ? s.needs(c) : `surface not built yet: ${s.file}`);
    }
  });

  it('hands every child the e2e markers', () => {
    const env = childEnv(
      { run: '/r', surface: 'unit', hidden: true },
      { KEEP: 'x', AGENTPAY_E2E_CONFIRM_MAINNET: '1' },
    );
    expect(env).toMatchObject({
      KEEP: 'x',
      AGENTPAY_E2E: '1',
      AGENTPAY_E2E_RUN: '/r',
      AGENTPAY_E2E_HIDDEN: '1',
      AGENTPAY_E2E_SURFACE: 'unit',
    });
    expect(env).not.toHaveProperty('AGENTPAY_E2E_CONFIRM_MAINNET');
    expect(childEnv({ run: '/r', hidden: false }, {})).not.toHaveProperty('AGENTPAY_E2E_HIDDEN');
  });

  it('lists what consumer leaves in the run dir: its record, every phase log, the tarballs', () => {
    const consumer = SURFACES.find((s) => s.name === 'consumer');
    expect(consumer?.artifacts).toEqual(['consumer.json', 'consumer-*.log', 'consumer-tarballs']);
  });

  it('lists the record each fork surface writes to the run dir', () => {
    const artifacts = Object.fromEntries(SURFACES.map((s) => [s.name, s.artifacts]));
    expect(artifacts).toMatchObject({
      'sdk-pay': ['sdk-pay.json'],
      'serve-http': ['api.json'],
      channel: ['channel.json'],
      metric: ['metric.json'],
      'negative-pay': ['negative-pay.json'],
      'negative-channel': ['negative-channel.json'],
      relay: ['relay.json'],
      cdp: ['cdp.json'],
    });
  });

  it('gives unit 20 minutes: the whole suite on a slow hosted runner runs past the 10-minute default', () => {
    const unit = SURFACES.find((s) => s.name === 'unit');
    expect(unit?.artifacts).toEqual(['unit-vitest.log', 'unit-vitest.json']);
    expect(unit?.needsOrigin).toBeNull();
    expect(unit?.timeoutMs).toBe(20 * 60_000);
  });

  it('lists what signer leaves: its record, the bin transcript, the MCP server log, the daemon log; it boots no chain', () => {
    const signer = SURFACES.find((s) => s.name === 'signer');
    expect(signer?.artifacts).toEqual([
      'signer.json',
      'signer-bin.log',
      'signer-mcp-server.log',
      'signer-signerd.log',
    ]);
    expect(signer?.needsOrigin).toBeNull();
    expect(signer?.timeoutMs).toBe(10 * 60_000);
  });

  it('lists what solana-ready leaves: the validator log, its record, the funds check, the genesis', () => {
    const ready = SURFACES.find((s) => s.name === 'solana-ready');
    expect(ready?.artifacts).toEqual([
      'solana.log',
      'origin.json',
      'solana-ready.json',
      'solana-funds.json',
      'solana-genesis',
    ]);
  });

  it('lists what solana-pay leaves: its record, the bin and MCP transcripts, each actor log, the validator log, the funds check', () => {
    const pay = SURFACES.find((s) => s.name === 'solana-pay');
    expect(pay?.needsOrigin).toBe('validator');
    expect(pay?.artifacts).toEqual([
      'solana-pay.json',
      'solana-pay-bin.log',
      'solana-pay-mcp-server.log',
      'solana-payee.log',
      'solana-relay.log',
      'solana-house.log',
      'solana.log',
      'origin.json',
      'solana-funds.json',
    ]);
    expect(pay?.timeoutMs).toBe(10 * 60_000);
    expect(
      pay?.hints.some((h) => h.text.startsWith('solana-test-validator never passed slot 0')),
    ).toBe(true);
  });

  it('gates signerd-principal on CI or its opt-in, then Linux with systemd and passwordless sudo', () => {
    const principal = SURFACES.find((s) => s.name === 'signerd-principal');
    expect(principal?.needsOrigin).toBeNull();
    expect(principal?.artifacts).toEqual(['signerd-principal.json', 'signerd-principal-bin.log']);
    expect(principal?.timeoutMs).toBe(15 * 60_000);
    // Neither CI nor the opt-in: the opt-in's reason, on any machine, before sudo is asked.
    const unasked = principal?.needs(ctx({ PATH: '/nonexistent' }));
    expect(unasked).toMatch(new RegExp(`^needs CI or ${SIGNERD_OPT_IN}=1 on Linux`));
    expect(signerdOptIn({})).toBe(unasked);
    expect(signerdOptIn({ CI: 'true' })).toBeNull();
    expect(signerdOptIn({ [SIGNERD_OPT_IN]: '1' })).toBeNull();
    expect(signerdOptIn({ [SIGNERD_OPT_IN]: '0' })).toBe(unasked);
    expect(signerdOptIn({ [SIGNERD_OPT_IN]: 'maybe' })).toMatch(
      new RegExp(`^${SIGNERD_OPT_IN} must be one of`),
    );

    let asked = 0;
    const host = (over: Partial<SignerdHost>, sudo = true): SignerdHost => ({
      platform: 'linux',
      systemd: true,
      sudo: () => {
        asked += 1;
        return sudo;
      },
      ...over,
    });
    expect(signerdHost({}, host({ platform: 'darwin' }))).toBe(
      'needs Linux: signer install makes a system user and a systemd unit',
    );
    expect(signerdHost({}, host({ systemd: false }))).toBe(
      'needs systemd as init: signer install enables a systemd unit',
    );
    expect(asked).toBe(0);
    expect(signerdHost({}, host({}, false))).toBe(
      'needs passwordless sudo (sudo -n -k true failed)',
    );
    expect(signerdHost({}, host({}))).toBeNull();
    expect(asked).toBe(2);
  });

  it('requires in CI every surface whose only unmet need is what a CI host has: signerd-principal too', () => {
    const required = ciSurfaces();
    expect(required).toContain('signerd-principal');
    expect(required).toContain('signer');
    expect(required).toContain('solana-ready');
    expect(required).toContain('solana-pay');
    expect(required).toContain('fork-ready');
    expect(required).not.toContain('cdp');
    expect(required).not.toContain('live-smoke');
    for (const s of SURFACES) {
      const reason = s.needs(CI_CONTEXT);
      expect(required.includes(s.name), s.name).toBe(
        reason === null || reason === s.hostNeeds(CI_CONTEXT.env),
      );
    }
  });

  it('quotes the validator hints on a validator surface, the fork hints on a fork surface', () => {
    const texts = (name: string): string[] =>
      SURFACES.find((s) => s.name === name)?.hints.map((h) => h.text) ?? [];
    const ready = texts('solana-ready');
    expect(ready.some((t) => t.startsWith('solana-test-validator never passed slot 0'))).toBe(true);
    expect(ready.some((t) => t.startsWith('anvil never answered'))).toBe(false);
    expect(texts('fork-ready').some((t) => t.startsWith('solana-test-validator'))).toBe(false);
    const hint = SURFACES.find((s) => s.name === 'solana-ready')?.hints.find((h) =>
      h.match.test(
        'timeout after 90000ms waiting for solana-test-validator on 127.0.0.1:21000 to pass slot 0',
      ),
    );
    expect(hint?.text).toMatch(/^solana-test-validator never passed slot 0/);
  });

  it('reports the artifacts a surface left, expanding a * entry over the run dir', () => {
    const run = mkdtempSync(join(tmpdir(), 'e2e-manifest-'));
    try {
      for (const f of [
        'consumer.log',
        'consumer.json',
        'consumer-pack.log',
        'consumer-install-pay-anyone.log',
        'consumer-tsc-paid-api.log',
        'consumer-notes.txt',
        'consumerX.log',
        'fork.log',
      ]) {
        writeFileSync(join(run, f), '');
      }
      mkdirSync(join(run, 'consumer-tarballs'));
      const consumer = SURFACES.find((s) => s.name === 'consumer');
      expect(consumer && artifactsIn(run, consumer)).toEqual([
        'consumer.log',
        'consumer.json',
        'consumer-install-pay-anyone.log',
        'consumer-pack.log',
        'consumer-tsc-paid-api.log',
        'consumer-tarballs',
      ]);
      expect(
        artifactsIn(run, { name: 'fork-ready', artifacts: ['fork.log', 'fork.json'] }),
      ).toEqual(['fork.log']);
      expect(artifactsIn(join(run, 'gone'), { name: 'x', artifacts: ['x-*.log'] })).toEqual([]);
    } finally {
      rmSync(run, { recursive: true, force: true });
    }
  });
});
