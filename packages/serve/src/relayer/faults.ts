// E2E-only fault hooks: they make the payee misbehave on purpose for the negative rows (N2
// withheld past deadline, N6a dropped response, a payee that refuses a channel's cooperative
// refund so the payer must exit by withdrawal). They are read only under AGENTPAY_E2E=1, and a
// boot that sets any of them without the flag is refused, so none can ship on.

export const FAULTS = [
  'hold-until-expiry',
  'drop-response-after-broadcast',
  'refuse-refund',
] as const;

export type Fault = (typeof FAULTS)[number];

/** The env var the e2e harness passes faults through: a comma-separated list. */
export const FAULTS_ENV = 'AGENTPAY_FAULTS';

function isFault(name: string): name is Fault {
  return (FAULTS as readonly string[]).includes(name);
}

/**
 * The boot-time fault set: `configured` plus `AGENTPAY_FAULTS`. Throws if any fault is set
 * without `AGENTPAY_E2E=1`, or names an unknown fault.
 */
export function resolveFaults(
  configured: readonly string[] = [],
  env: Record<string, string | undefined> = process.env,
): ReadonlySet<Fault> {
  const fromEnv = (env[FAULTS_ENV] ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
  const names = [...configured, ...fromEnv];
  if (names.length === 0) return new Set();
  if (env.AGENTPAY_E2E !== '1') {
    throw new Error(
      `fault hooks [${names.join(', ')}] are e2e-only: they are read only with AGENTPAY_E2E=1`,
    );
  }
  const unknown = names.filter((name) => !isFault(name));
  if (unknown.length > 0) {
    throw new Error(`unknown fault hooks [${unknown.join(', ')}]; known: ${FAULTS.join(', ')}`);
  }
  return new Set(names as Fault[]);
}
