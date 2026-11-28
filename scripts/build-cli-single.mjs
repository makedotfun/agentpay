#!/usr/bin/env node
// The agentpay CLI as one file an agent can fetch and run: `node agentpay.mjs <verb>`.
//
//   node scripts/build-cli-single.mjs [--out-dir DIR]
//
// Bundles packages/cli/src/bin.ts with every dependency inlined into one ESM file,
// packages/cli/dist-single/agentpay.mjs (first line `#!/usr/bin/env node`), and writes its
// sha256 beside it as agentpay.mjs.sha256 in `sha256sum` format, so `sha256sum -c` (or
// `shasum -a 256 -c`) checks it. Copies the installer an api serves beside it
// (packages/cli/installer/install.mjs, as install.mjs, with install.mjs.sha256). Prints the
// paths and the hashes. Needs no package build first: `@agentpay/*` imports resolve to the
// workspace sources, as the source test config does.
//
// Left out on purpose: `@napi-rs/keyring`, the optional native OS store. The wallet resolves it
// at run time from beside the file (unlock/keyring-child.ts), finds none and falls to the file
// tier. `@coinbase/cdp-sdk`, sdk's optional peer imported only by `createCdpClient`, stays an
// import the CLI never reaches. Nothing else may be imported: the build fails if the output
// imports any package that is not a node builtin or one of those two.
//
// tsdown's API with an inline config, so the single-file build needs no change to any
// package.json.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'tsdown';

export const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const ENTRY = join(ROOT, 'packages/cli/src/bin.ts');
export const DEFAULT_OUT_DIR = join(ROOT, 'packages/cli/dist-single');
export const FILE_NAME = 'agentpay.mjs';
export const SHA256_NAME = `${FILE_NAME}.sha256`;
export const SHEBANG = '#!/usr/bin/env node';
/** The installer the one install line fetches, copied as it is beside the file. */
export const INSTALLER_SOURCE = join(ROOT, 'packages/cli/installer/install.mjs');
export const INSTALLER_NAME = 'install.mjs';
export const INSTALLER_SHA256_NAME = `${INSTALLER_NAME}.sha256`;
/** Imports the file may keep: an optional native module and an optional peer, both never required. */
export const LEFT_OUT = ['@napi-rs/keyring', '@coinbase/cdp-sdk'];

const WORKSPACE = /^@agentpay\/([a-z0-9-]+)(?:\/(.+))?$/;

/**
 * `@agentpay/<pkg>` to packages/<pkg>/src/index.ts and `@agentpay/<pkg>/<area>` to
 * packages/<pkg>/src/<area>.ts: the sources, since every package exports from dist only.
 */
function workspaceSources() {
  return {
    name: 'agentpay-workspace-sources',
    resolveId(source) {
      const match = WORKSPACE.exec(source);
      if (match === null) return null;
      const [, pkg, area] = match;
      const file = join(ROOT, 'packages', pkg, 'src', `${area ?? 'index'}.ts`);
      if (!existsSync(file)) {
        throw new Error(`${source} has no source at ${file}`);
      }
      return file;
    },
  };
}

/** `<hex>  <name>\n`, the line `sha256sum` writes and `sha256sum -c` reads. */
export function sha256Line(hex, name = FILE_NAME) {
  return `${hex}  ${name}\n`;
}

/**
 * Builds the one file into `outDir` (emptied first) and writes its checksum beside it, then the
 * installer and its checksum. Resolves to `{ file, sha256File, sha256, bytes, installer:
 * { file, sha256File, sha256 } }`. Throws when the build's output is not exactly the one file,
 * lacks the shebang, or imports a package it should have inlined.
 */
export async function buildCliSingle({ outDir = DEFAULT_OUT_DIR, logLevel = 'warn' } = {}) {
  const dir = resolve(outDir);
  await build({
    config: false,
    cwd: join(ROOT, 'packages/cli'),
    entry: { agentpay: ENTRY },
    outDir: dir,
    clean: true,
    format: 'esm',
    platform: 'node',
    // The CLI's floor (`engines` in packages/cli/package.json), lower than the repository's own
    // Node 24: Make.fun's kit tells agents Node 22+. scripts/smoke-cli-node.sh checks it.
    target: 'node22',
    fixedExtension: true,
    hash: false,
    dts: false,
    sourcemap: false,
    report: false,
    publint: false,
    attw: false,
    unused: false,
    exports: false,
    shims: true,
    tsconfig: join(ROOT, 'packages/cli/tsconfig.json'),
    logLevel,
    plugins: [workspaceSources()],
    deps: {
      // Everything that is not left out is inlined, the package's own dependencies included.
      neverBundle: LEFT_OUT,
      alwaysBundle: [/^(?!node:)/],
      onlyBundle: false,
      onlyImport: LEFT_OUT,
    },
    // One file: a dynamic import is inlined rather than split into a chunk beside it.
    outputOptions: { codeSplitting: false },
  });

  const emitted = readdirSync(dir);
  if (emitted.length !== 1 || emitted[0] !== FILE_NAME) {
    throw new Error(`expected only ${FILE_NAME} in ${dir}, found: ${emitted.join(', ')}`);
  }
  const file = join(dir, FILE_NAME);
  let bytes = readFileSync(file);
  // bin.ts's own first line; rolldown keeps an entry's hashbang. Added only if it ever does not.
  if (!bytes.subarray(0, SHEBANG.length + 1).equals(Buffer.from(`${SHEBANG}\n`))) {
    bytes = Buffer.concat([Buffer.from(`${SHEBANG}\n`), bytes]);
    writeFileSync(file, bytes);
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const sha256File = join(dir, SHA256_NAME);
  writeFileSync(sha256File, sha256Line(sha256));
  const installerBytes = readFileSync(INSTALLER_SOURCE);
  const installer = {
    file: join(dir, INSTALLER_NAME),
    sha256File: join(dir, INSTALLER_SHA256_NAME),
    sha256: createHash('sha256').update(installerBytes).digest('hex'),
  };
  writeFileSync(installer.file, installerBytes);
  writeFileSync(installer.sha256File, sha256Line(installer.sha256, INSTALLER_NAME));
  return { file, sha256File, sha256, bytes: bytes.length, installer };
}

async function main() {
  const { values } = parseArgs({ options: { 'out-dir': { type: 'string' } } });
  const built = await buildCliSingle({ outDir: values['out-dir'] ?? DEFAULT_OUT_DIR });
  process.stdout.write(
    `${built.file} (${built.bytes} bytes)\n${sha256Line(built.sha256)}` +
      `${built.installer.file}\n${sha256Line(built.installer.sha256, INSTALLER_NAME)}`,
  );
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
