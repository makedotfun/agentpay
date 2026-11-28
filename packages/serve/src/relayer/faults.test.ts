import { describe, expect, it } from 'vitest';
import { FAULTS, FAULTS_ENV, resolveFaults } from './faults.ts';

describe('resolveFaults', () => {
  it('is empty when no fault is set, flag or not', () => {
    expect(resolveFaults([], {}).size).toBe(0);
    expect(resolveFaults(undefined, { AGENTPAY_E2E: '1' }).size).toBe(0);
  });

  it('throws at boot when a fault is set without AGENTPAY_E2E=1', () => {
    expect(() => resolveFaults(['hold-until-expiry'], {})).toThrow(/AGENTPAY_E2E=1/);
    expect(() =>
      resolveFaults([], { [FAULTS_ENV]: 'drop-response-after-broadcast', AGENTPAY_E2E: '0' }),
    ).toThrow(/e2e-only/);
  });

  it('reads config and env faults under AGENTPAY_E2E=1', () => {
    const faults = resolveFaults(['hold-until-expiry'], {
      AGENTPAY_E2E: '1',
      [FAULTS_ENV]: ' drop-response-after-broadcast ,',
    });
    expect([...faults].sort()).toEqual(['drop-response-after-broadcast', 'hold-until-expiry']);
  });

  it('knows refuse-refund, and refuses it without AGENTPAY_E2E=1 like any other', () => {
    expect(FAULTS).toContain('refuse-refund');
    expect([...resolveFaults(['refuse-refund'], { AGENTPAY_E2E: '1' })]).toEqual(['refuse-refund']);
    expect([...resolveFaults([], { AGENTPAY_E2E: '1', [FAULTS_ENV]: 'refuse-refund' })]).toEqual([
      'refuse-refund',
    ]);
    expect(() => resolveFaults(['refuse-refund'], {})).toThrow(/AGENTPAY_E2E=1/);
    expect(() => resolveFaults([], { [FAULTS_ENV]: 'refuse-refund' })).toThrow(/e2e-only/);
  });

  it('refuses an unknown fault name', () => {
    expect(() => resolveFaults(['refuse-everything'], { AGENTPAY_E2E: '1' })).toThrow(
      /unknown fault hooks \[refuse-everything\]/,
    );
  });
});
