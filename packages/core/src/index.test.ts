import { describe, expect, it } from 'vitest';
import pkg from '../package.json' with { type: 'json' };
import { PACKAGE_NAME } from './index.ts';

describe('@agentpay/core', () => {
  it('exports the name its manifest declares', () => {
    expect(PACKAGE_NAME).toBe(pkg.name);
  });
});
