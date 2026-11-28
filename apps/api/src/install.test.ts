import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { type Client, createClient, custom, numberToHex } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { base } from 'viem/chains';
import { afterEach, describe, expect, it } from 'vitest';
import { type Env, readApiConfig } from './config.ts';
import {
  DEFAULT_INSTALL_DIR,
  INSTALL_FILE_PATH,
  INSTALL_SHA256_PATH,
  INSTALLER_PATH,
  type InstallFile,
  installRouter,
  NAMED_CACHE_CONTROL,
  PINNED_CACHE_CONTROL,
  readInstallFile,
  sha256Line,
} from './install.ts';
import { type RunningApi, startApi } from './routes.ts';

// A stand-in for the built file: the api serves whatever bytes are there.
const BYTES = Buffer.from('#!/usr/bin/env node\nconsole.log("agentpay");\n');
const SHA256 = createHash('sha256').update(BYTES).digest('hex');

const dirs: string[] = [];
let server: Server | undefined;
let running: RunningApi | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
  await new Promise<void>((resolve) =>
    server === undefined ? resolve() : server.close(() => resolve()),
  );
  server = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'api-install-'));
  dirs.push(dir);
  return dir;
}

/** A directory holding the build's two files, the checksum as given. */
function builtDir(sidecar: string | undefined = sha256Line(SHA256)): string {
  const dir = tempDir();
  writeFileSync(join(dir, 'agentpay.mjs'), BYTES);
  if (sidecar !== undefined) writeFileSync(join(dir, 'agentpay.mjs.sha256'), sidecar);
  return dir;
}

async function serveInstall(file: InstallFile): Promise<string> {
  const app = express();
  app.use(installRouter(file));
  server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('readInstallFile: AGENTPAY_INSTALL_SERVE, default off', () => {
  it('serves nothing when the switch is unset, empty or off, though the file is there', () => {
    const dir = builtDir();
    for (const off of [undefined, '', 'off', '0', 'false', 'no']) {
      expect(readInstallFile({ AGENTPAY_INSTALL_SERVE: off }, dir), String(off)).toBeUndefined();
    }
  });

  it('serves nothing when the switch is on and the file was never built', () => {
    expect(readInstallFile({ AGENTPAY_INSTALL_SERVE: 'on' }, tempDir())).toBeUndefined();
  });

  it('reads the file and its hash when the switch is on', () => {
    expect(readInstallFile({ AGENTPAY_INSTALL_SERVE: 'on' }, builtDir())).toEqual({
      bytes: BYTES,
      sha256: SHA256,
    });
    // The build always writes the checksum, but the file alone is enough.
    expect(readInstallFile({ AGENTPAY_INSTALL_SERVE: 'yes' }, builtDir(undefined))?.sha256).toBe(
      SHA256,
    );
  });

  it('reads AGENTPAY_INSTALL_DIR, else the repo build output', () => {
    const dir = builtDir();
    const env = { AGENTPAY_INSTALL_SERVE: 'on', AGENTPAY_INSTALL_DIR: dir };
    expect(readInstallFile(env)?.sha256).toBe(SHA256);
    // The directory scripts/build-cli-single.mjs writes, in this repo.
    expect(DEFAULT_INSTALL_DIR.endsWith('/packages/cli/dist-single/')).toBe(true);
    expect(existsSync(join(DEFAULT_INSTALL_DIR, '../../../scripts/build-cli-single.mjs'))).toBe(
      true,
    );
  });

  it('throws on a switch word that is neither on nor off', () => {
    expect(() => readInstallFile({ AGENTPAY_INSTALL_SERVE: 'enabled' }, builtDir())).toThrow(
      /AGENTPAY_INSTALL_SERVE must be one of .* got 'enabled'/,
    );
  });

  it('refuses a file that no longer matches the checksum the build wrote beside it', () => {
    const stale = 'a'.repeat(64);
    expect(() =>
      readInstallFile({ AGENTPAY_INSTALL_SERVE: 'on' }, builtDir(sha256Line(stale))),
    ).toThrow(`names ${stale}, but`);
    expect(() =>
      readInstallFile({ AGENTPAY_INSTALL_SERVE: 'on' }, builtDir('not a checksum\n')),
    ).toThrow(/names no sha256, but .* hashes to [0-9a-f]{64}: rebuild it/);
  });
});

describe('installRouter', () => {
  it('serves the file as JavaScript, its ETag the hash, revalidated on every use', async () => {
    const url = await serveInstall({ bytes: BYTES, sha256: SHA256 });
    const res = await fetch(`${url}${INSTALL_FILE_PATH}`);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(BYTES);
    expect(res.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(res.headers.get('etag')).toBe(`"${SHA256}"`);
    expect(res.headers.get('cache-control')).toBe(NAMED_CACHE_CONTROL);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');

    const again = await fetch(`${url}${INSTALL_FILE_PATH}`, {
      // max-age=0, not fetch's own no-cache, which asks the server to skip its 304.
      headers: { 'if-none-match': `"${SHA256}"`, 'cache-control': 'max-age=0' },
    });
    expect(again.status).toBe(304);
    await again.body?.cancel();
  });

  it('serves the checksum as one sha256sum line for the same bytes', async () => {
    const url = await serveInstall({ bytes: BYTES, sha256: SHA256 });
    const res = await fetch(`${url}${INSTALL_SHA256_PATH}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(`${SHA256}  agentpay.mjs\n`);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(res.headers.get('etag')).toBe(`"${SHA256}"`);
    expect(res.headers.get('cache-control')).toBe(NAMED_CACHE_CONTROL);
  });

  it('caches the path keyed by the hash for a year, and has no other hash', async () => {
    const url = await serveInstall({ bytes: BYTES, sha256: SHA256 });
    const res = await fetch(`${url}/install/${SHA256}/agentpay.mjs`);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(BYTES);
    expect(res.headers.get('cache-control')).toBe(PINNED_CACHE_CONTROL);
    expect(res.headers.get('etag')).toBe(`"${SHA256}"`);

    const other = await fetch(`${url}/install/${'0'.repeat(64)}/agentpay.mjs`);
    expect(other.status).toBe(404);
    expect(await other.json()).toEqual({
      code: 'NOT_FOUND',
      detail: `this server holds agentpay.mjs ${SHA256} only`,
    });
  });

  it('answers HEAD with the headers and no body', async () => {
    const url = await serveInstall({ bytes: BYTES, sha256: SHA256 });
    const res = await fetch(`${url}${INSTALL_FILE_PATH}`, { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe(String(BYTES.length));
    expect(await res.text()).toBe('');
  });
});

// What serve reads at boot; anything else fails like a dead RPC. Nothing here reaches a chain.
function fakeChain(): Client {
  return createClient({
    chain: base,
    transport: custom({
      async request({ method }: { method: string }) {
        switch (method) {
          case 'eth_chainId':
            return numberToHex(base.id);
          case 'eth_blockNumber':
            return numberToHex(1_000n);
          case 'eth_getBlockByNumber':
            return { number: numberToHex(1_000n), timestamp: numberToHex(1_800_000_000) };
          default:
            throw new Error(`fake chain: unexpected RPC ${method}`);
        }
      },
    }),
  });
}

function apiEnv(extra: Env = {}): Env {
  return {
    AGENTPAY_NETWORK: 'base-fork',
    AGENTPAY_BASE_RPC_URL: 'http://127.0.0.1:1',
    AGENTPAY_AUTH_KEY: generatePrivateKey(),
    AGENTPAY_TREASURY: '0x00000000000000000000000000000000000e2e01',
    AGENTPAY_DATA_DIR: tempDir(),
    AGENTPAY_L1_FEE_WEI: '1000000000',
    AGENTPAY_DOCS_DIR: tempDir(),
    PORT: '0',
    ...extra,
  };
}

async function bootApi(env: Env): Promise<string> {
  running = await startApi(readApiConfig(env), {
    client: fakeChain(),
    onError: () => {},
    onChannelEvent: () => {},
  });
  return running.url;
}

const PINNED_PATH = `/install/${SHA256}/agentpay.mjs`;
const INSTALL_PATHS = [INSTALL_FILE_PATH, INSTALL_SHA256_PATH, PINNED_PATH];
/** A path the api never serves, beside the install paths. */
const UNKNOWN_PATH = '/install/not-a-file';

/** A response as the client sees it, minus the date and the length (the path is in the body). */
async function seen(url: string, path: string) {
  const res = await fetch(`${url}${path}`);
  const headers = [...res.headers].filter(([name]) => !['date', 'content-length'].includes(name));
  return { status: res.status, headers, body: (await res.text()).replaceAll(path, '<path>') };
}

describe('the api with AGENTPAY_INSTALL_SERVE', () => {
  it('reads nothing into its config by default, and the file and hash when on', () => {
    const dir = builtDir();
    expect(readApiConfig(apiEnv({ AGENTPAY_INSTALL_DIR: dir })).install).toBeUndefined();
    const on = apiEnv({ AGENTPAY_INSTALL_SERVE: 'on', AGENTPAY_INSTALL_DIR: dir });
    expect(readApiConfig(on).install).toEqual({ bytes: BYTES, sha256: SHA256 });
  });

  it('refuses to boot on a switch it cannot read or a file its checksum does not match', () => {
    const dir = builtDir();
    expect(() =>
      readApiConfig(apiEnv({ AGENTPAY_INSTALL_SERVE: 'enabled', AGENTPAY_INSTALL_DIR: dir })),
    ).toThrow(
      "AGENTPAY_INSTALL_SERVE must be one of 1, true, yes, on, 0, false, no, off or empty, got 'enabled'",
    );
    const stale = builtDir(sha256Line('b'.repeat(64)));
    expect(() =>
      readApiConfig(apiEnv({ AGENTPAY_INSTALL_SERVE: 'on', AGENTPAY_INSTALL_DIR: stale })),
    ).toThrow(`names ${'b'.repeat(64)}, but`);
  });

  it('serves the file, its checksum and the hash-keyed path, free, when on and built', async () => {
    const url = await bootApi(
      apiEnv({ AGENTPAY_INSTALL_SERVE: 'on', AGENTPAY_INSTALL_DIR: builtDir() }),
    );
    const file = await fetch(`${url}${INSTALL_FILE_PATH}`);
    expect(file.status).toBe(200);
    expect(Buffer.from(await file.arrayBuffer())).toEqual(BYTES);
    expect(file.headers.get('cache-control')).toBe(NAMED_CACHE_CONTROL);
    const sum = await fetch(`${url}${INSTALL_SHA256_PATH}`);
    expect(sum.status).toBe(200);
    expect(await sum.text()).toBe(`${SHA256}  agentpay.mjs\n`);
    const pinned = await fetch(`${url}${PINNED_PATH}`);
    expect(pinned.status).toBe(200);
    expect(Buffer.from(await pinned.arrayBuffer())).toEqual(BYTES);
    expect(pinned.headers.get('cache-control')).toBe(PINNED_CACHE_CONTROL);
  });

  it.each([
    ['off, the file built', (dir: string) => ({ AGENTPAY_INSTALL_DIR: dir })],
    [
      'on, nothing built',
      () => ({ AGENTPAY_INSTALL_SERVE: 'on', AGENTPAY_INSTALL_DIR: tempDir() }),
    ],
  ])('answers the install paths as any unknown path, byte for byte, when %s', async (_, extra) => {
    const url = await bootApi(apiEnv(extra(builtDir())));
    const unknown = await seen(url, UNKNOWN_PATH);
    expect(unknown.status).toBe(404);
    for (const path of INSTALL_PATHS) {
      expect(await seen(url, path), path).toEqual(unknown);
    }
  });
});

describe("the api's image holds the file where the api reads it", () => {
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  const ignore = readFileSync(new URL('../Dockerfile.dockerignore', import.meta.url), 'utf8');
  const lines = (text: string): string[] => text.split('\n').map((line) => line.trim());

  it('builds the one file and its checksum into the output the runtime stage copies to /app', () => {
    const build = dockerfile.slice(0, dockerfile.lastIndexOf('\nFROM '));
    const runtime = dockerfile.slice(dockerfile.lastIndexOf('\nFROM '));
    expect(lines(build)).toContain('RUN node scripts/build-cli-single.mjs --out-dir /out/install');
    expect(build.indexOf('build-cli-single.mjs')).toBeGreaterThan(
      build.indexOf('deploy --prod /out'),
    );
    expect(lines(runtime)).toContain('COPY --from=build /out /app');
  });

  it('sets AGENTPAY_INSTALL_DIR to /app/install in the runtime stage', () => {
    const runtime = dockerfile.slice(dockerfile.lastIndexOf('\nFROM '));
    expect(runtime).toMatch(/^\s*AGENTPAY_INSTALL_DIR=\/app\/install\s*$/m);
  });

  it('lets the build script into the context, after everything else is left out', () => {
    const rules = lines(ignore);
    expect(rules.indexOf('!scripts/build-cli-single.mjs')).toBeGreaterThan(rules.indexOf('*'));
    expect(rules).not.toContain('!scripts');
  });
});

describe('the installer beside the file', () => {
  const INSTALLER = Buffer.from('export async function main() {}\n');
  const INSTALLER_SHA256 = createHash('sha256').update(INSTALLER).digest('hex');

  /** A build output holding both files and both checksums. */
  function withInstaller(sidecar: string = sha256Line(INSTALLER_SHA256, 'install.mjs')): string {
    const dir = builtDir();
    writeFileSync(join(dir, 'install.mjs'), INSTALLER);
    writeFileSync(join(dir, 'install.mjs.sha256'), sidecar);
    return dir;
  }

  it('is read with the file when the build put it there, and refused when its checksum is stale', () => {
    expect(readInstallFile({ AGENTPAY_INSTALL_SERVE: 'on' }, withInstaller())).toEqual({
      bytes: BYTES,
      sha256: SHA256,
      installer: { bytes: INSTALLER, sha256: INSTALLER_SHA256 },
    });
    expect(() =>
      readInstallFile({ AGENTPAY_INSTALL_SERVE: 'on' }, withInstaller(sha256Line('b'.repeat(64)))),
    ).toThrow(/install\.mjs\.sha256 names b{64}, but .*install\.mjs hashes to/);
    // Off, neither is read.
    expect(readInstallFile({ AGENTPAY_INSTALL_SERVE: 'off' }, withInstaller())).toBeUndefined();
  });

  it('is served as the file is: JavaScript, its checksum, and its pinned path', async () => {
    const url = await serveInstall({
      bytes: BYTES,
      sha256: SHA256,
      installer: { bytes: INSTALLER, sha256: INSTALLER_SHA256 },
    });
    const named = await fetch(`${url}${INSTALLER_PATH}`);
    expect(named.status).toBe(200);
    expect(Buffer.from(await named.arrayBuffer())).toEqual(INSTALLER);
    expect(named.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(named.headers.get('etag')).toBe(`"${INSTALLER_SHA256}"`);
    expect(named.headers.get('cache-control')).toBe(NAMED_CACHE_CONTROL);
    const sum = await fetch(`${url}/install/install.mjs.sha256`);
    expect(await sum.text()).toBe(`${INSTALLER_SHA256}  install.mjs\n`);
    const pinned = await fetch(`${url}/install/${INSTALLER_SHA256}/install.mjs`);
    expect(pinned.status).toBe(200);
    expect(pinned.headers.get('cache-control')).toBe(PINNED_CACHE_CONTROL);
    expect((await fetch(`${url}/install/${SHA256}/install.mjs`)).status).toBe(404);
    // The CLI's own paths are unchanged beside it.
    expect(await (await fetch(`${url}${INSTALL_SHA256_PATH}`)).text()).toBe(sha256Line(SHA256));
  });

  it('is a 404 when the build put none there', async () => {
    const url = await serveInstall({ bytes: BYTES, sha256: SHA256 });
    expect((await fetch(`${url}${INSTALLER_PATH}`)).status).toBe(404);
  });

  it('is served by the api with the switch on, and is any unknown path with it off', async () => {
    const dir = withInstaller();
    const on = await bootApi(apiEnv({ AGENTPAY_INSTALL_SERVE: 'on', AGENTPAY_INSTALL_DIR: dir }));
    const answer = await fetch(`${on}${INSTALLER_PATH}`);
    expect(answer.status).toBe(200);
    expect(Buffer.from(await answer.arrayBuffer())).toEqual(INSTALLER);
    await running?.close();
    running = undefined;
    const off = await bootApi(apiEnv({ AGENTPAY_INSTALL_DIR: dir }));
    const unknown = await seen(off, UNKNOWN_PATH);
    expect(await seen(off, INSTALLER_PATH)).toEqual(unknown);
  });
});
