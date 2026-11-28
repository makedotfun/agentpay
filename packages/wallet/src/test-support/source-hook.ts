import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * For tests that start their own `node` processes: writes, into `dir`, a module hook that resolves
 * `@agentpay/<pkg>[/<area>]` to the workspace's sources (`packages/<pkg>/src/<area>.ts`), and
 * answers its path, to hand each process as `--import <path>`. The processes then run with no
 * build; node strips the types itself.
 */
export function sourceHook(dir: string): string {
  const path = join(dir, 'agentpay-sources.mjs');
  const packages = new URL('../../../', import.meta.url).href;
  writeFileSync(
    path,
    [
      "import { registerHooks } from 'node:module';",
      `const packages = ${JSON.stringify(packages)};`,
      'registerHooks({',
      '  resolve(specifier, context, next) {',
      '    const m = /^@agentpay\\/([a-z0-9-]+)(?:\\/(.+))?$/.exec(specifier);',
      '    if (m === null) return next(specifier, context);',
      "    return next(packages + m[1] + '/src/' + (m[2] ?? 'index') + '.ts', context);",
      '  },',
      '});',
    ].join('\n'),
  );
  return path;
}
