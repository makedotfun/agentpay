import { describe, expect, it } from 'vitest';
import { envSwitch } from './env.ts';

const NAME = 'AGENTPAY_SOME_SWITCH';

describe('envSwitch', () => {
  it('turns on for 1, true, yes or on, in any case, trimmed', () => {
    for (const on of ['1', 'true', 'TRUE', 'True', 'yes', 'Yes', 'on', 'ON', ' on ', '\ttrue\n']) {
      expect(envSwitch({ [NAME]: on }, NAME), JSON.stringify(on)).toBe(true);
    }
  });

  it('stays off for 0, false, no, off, empty or unset, in any case, trimmed', () => {
    for (const off of ['0', 'false', 'FALSE', 'no', 'No', 'off', ' OFF ', '', '   ', undefined]) {
      expect(envSwitch({ [NAME]: off }, NAME), JSON.stringify(off)).toBe(false);
    }
    expect(envSwitch({}, NAME)).toBe(false);
  });

  it.each(['enabled', 'disable', '2', '-1', 'y', 'n', 'of', 'tru', 'yes please', '1 '.repeat(2)])(
    'refuses %j, naming the variable and the value',
    (junk) => {
      expect(() => envSwitch({ [NAME]: junk }, NAME)).toThrow(
        `${NAME} must be one of 1, true, yes, on, 0, false, no, off or empty, got '${junk.trim()}'`,
      );
    },
  );

  it('reads only the variable it names', () => {
    expect(envSwitch({ OTHER: 'junk', [NAME]: 'on' }, NAME)).toBe(true);
    expect(envSwitch({ OTHER: 'on' }, NAME)).toBe(false);
  });

  it('is exported from the package index', async () => {
    const core = await import('./index.ts');
    expect(core.envSwitch).toBe(envSwitch);
  });
});
