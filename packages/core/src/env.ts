// A switch's words, in any case: anything else is a typo, and a typo must decide neither way.
const ON = ['1', 'true', 'yes', 'on'];
const OFF = ['0', 'false', 'no', 'off'];

/**
 * The on/off switch `name` in `env`, the one parser for every switch a user types: 1, true, yes
 * or on turn it on; 0, false, no, off, empty or unset leave it off; in any case, trimmed. Any
 * other value throws an Error naming the variable and the value, so `true` never reads as off and
 * a typo never falls into either state.
 */
export function envSwitch(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): boolean {
  const raw = env[name]?.trim() ?? '';
  const word = raw.toLowerCase();
  if (word === '' || OFF.includes(word)) return false;
  if (ON.includes(word)) return true;
  throw new Error(`${name} must be one of ${[...ON, ...OFF].join(', ')} or empty, got '${raw}'`);
}
