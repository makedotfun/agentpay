import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  configDefaults,
  defineConfig,
  type TestProjectInlineConfiguration,
  type ViteUserConfig,
} from 'vitest/config';

const ROOT = fileURLToPath(new URL('.', import.meta.url));

// Before every test file of every project: a real fetch to a host that is not loopback is refused
// and fails the test it ran in. Absolute, since a project resolves a relative path from its root.
const NET_GUARD = join(ROOT, 'packages', 'e2e', 'src', 'lib', 'unit-net-guard.ts');

/**
 * Every workspace package under `dir`, as a project named for its package.json. Listed inline with
 * `extends: true` rather than as a `packages/*` glob: a glob's project inherits nothing of this
 * config, so it would run without the net guard.
 */
function workspaceProjects(dir: string): TestProjectInlineConfiguration[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true })
    .filter(
      (entry) => entry.isDirectory() && existsSync(join(ROOT, dir, entry.name, 'package.json')),
    )
    .map((entry) => join(dir, entry.name))
    .filter((root) => root !== join('packages', 'e2e'))
    .map((root) => ({
      extends: true,
      test: {
        name: (
          JSON.parse(readFileSync(join(ROOT, root, 'package.json'), 'utf8')) as { name: string }
        ).name,
        root,
      },
    }));
}

const config: ViteUserConfig = defineConfig({
  test: {
    setupFiles: [NET_GUARD],
    projects: [
      ...workspaceProjects('packages'),
      ...workspaceProjects('apps'),
      {
        extends: true,
        test: {
          name: '@agentpay/e2e',
          root: 'packages/e2e',
          // src/surfaces/** are node:test files that only the e2e orchestrator runs.
          exclude: [...configDefaults.exclude, 'src/surfaces/**'],
        },
      },
    ],
  },
});

export default config;
