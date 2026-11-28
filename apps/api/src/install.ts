// The one-file agentpay CLI (scripts/build-cli-single.mjs), served by an api that turns it on, so
// an agent can fetch it, check it and run it: `node agentpay.mjs <verb>`. Beside it, the installer
// the one install line fetches and runs (packages/cli/installer/install.mjs, copied by the same
// build as install.mjs). Off unless `AGENTPAY_INSTALL_SERVE` is on.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { envSwitch } from '@agentpay/core';
import express, { type Request, type Response, type Router } from 'express';

/** On: the routes below are mounted, when the built file is there. Default off. */
export const INSTALL_SWITCH = 'AGENTPAY_INSTALL_SERVE';
/** Where the built file is, unless the default (the repo's build output) is right. */
export const INSTALL_DIR_VAR = 'AGENTPAY_INSTALL_DIR';
/** scripts/build-cli-single.mjs's output directory: the repo's, from src/ and dist/ alike. */
export const DEFAULT_INSTALL_DIR: string = fileURLToPath(
  new URL('../../../packages/cli/dist-single/', import.meta.url),
);
export const INSTALL_FILE_NAME = 'agentpay.mjs';
export const INSTALL_SHA256_NAME: string = `${INSTALL_FILE_NAME}.sha256`;
export const INSTALL_FILE_PATH: string = `/install/${INSTALL_FILE_NAME}`;
export const INSTALL_SHA256_PATH: string = `/install/${INSTALL_SHA256_NAME}`;
/** The same bytes at a path keyed by their hash: `/install/<sha256>/agentpay.mjs`. */
export const INSTALL_PINNED_PATH: string = `/install/:sha256/${INSTALL_FILE_NAME}`;
export const INSTALLER_NAME = 'install.mjs';
export const INSTALLER_SHA256_NAME: string = `${INSTALLER_NAME}.sha256`;
export const INSTALLER_PATH: string = `/install/${INSTALLER_NAME}`;
export const INSTALLER_PINNED_PATH: string = `/install/:sha256/${INSTALLER_NAME}`;

/**
 * The two named paths change at a release, together: a cache stores them but asks again each
 * time (the ETag is the hash, so an unchanged file answers 304), so the file and its checksum
 * never disagree. The path keyed by the hash never changes, so it is cached for a year.
 */
export const NAMED_CACHE_CONTROL = 'public, no-cache';
export const PINNED_CACHE_CONTROL = 'public, max-age=31536000, immutable';

export interface ServedFile {
  /** The file, read once at boot. */
  bytes: Buffer;
  /** Its sha256, lowercase hex. */
  sha256: string;
}

export interface InstallFile extends ServedFile {
  /** The installer beside it, when the build put one there. */
  installer?: ServedFile;
}

const HEX_SHA256 = /^[0-9a-f]{64}$/;

/** `<hex>  agentpay.mjs\n`: the line `sha256sum -c` and `shasum -a 256 -c` read. */
export function sha256Line(sha256: string, name: string = INSTALL_FILE_NAME): string {
  return `${sha256}  ${name}\n`;
}

/**
 * `<dir>/<name>` and its sha256, or undefined when it is not there. Throws when the build's own
 * `<name>.sha256` beside it names another hash.
 */
function readServed(dir: string, name: string): ServedFile | undefined {
  const file = join(dir, name);
  if (!existsSync(file)) return undefined;
  const bytes = readFileSync(file);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const sidecar = join(dir, `${name}.sha256`);
  if (existsSync(sidecar)) {
    const recorded = readFileSync(sidecar, 'utf8').trim().split(/\s+/)[0]?.toLowerCase() ?? '';
    if (recorded !== sha256) {
      throw new Error(
        `${sidecar} names ${HEX_SHA256.test(recorded) ? recorded : 'no sha256'}, but ${file} hashes to ${sha256}: rebuild it with scripts/build-cli-single.mjs`,
      );
    }
  }
  return { bytes, sha256 };
}

/**
 * The file to serve, or undefined when AGENTPAY_INSTALL_SERVE is off (the default) or the switch
 * is on and `<dir>/agentpay.mjs` is not there (`dir`: AGENTPAY_INSTALL_DIR, else the repo's
 * packages/cli/dist-single/). With it, the installer `<dir>/install.mjs` when the build put it
 * there. Throws when the switch holds a word that is neither on nor off, and when the build's own
 * `.sha256` beside either file names another hash: the file was changed after it was built, and
 * the api will not hand out a checksum the file does not match.
 */
export function readInstallFile(
  env: Readonly<Record<string, string | undefined>>,
  dir: string = env[INSTALL_DIR_VAR]?.trim() || DEFAULT_INSTALL_DIR,
): InstallFile | undefined {
  if (!envSwitch(env, INSTALL_SWITCH)) return undefined;
  const file = readServed(dir, INSTALL_FILE_NAME);
  if (file === undefined) return undefined;
  const installer = readServed(dir, INSTALLER_NAME);
  return installer === undefined ? file : { ...file, installer };
}

/**
 * GET (and HEAD) `/install/agentpay.mjs`, `/install/agentpay.mjs.sha256` and
 * `/install/<sha256>/agentpay.mjs`, from the bytes read at boot; with an installer, also
 * `/install/install.mjs`, `/install/install.mjs.sha256` and `/install/<its sha256>/install.mjs`,
 * cached the same way. Any other hash in the last path is 404: it names a build this api does not
 * hold.
 */
export function installRouter(file: InstallFile): Router {
  const router = express.Router();
  serveFile(router, file, INSTALL_FILE_NAME);
  if (file.installer !== undefined) serveFile(router, file.installer, INSTALLER_NAME);
  return router;
}

function serveFile(router: Router, file: ServedFile, name: string): void {
  const etag = `"${file.sha256}"`;
  const headers = (res: Response, cacheControl: string): void => {
    res.set({ 'cache-control': cacheControl, etag, 'x-content-type-options': 'nosniff' });
  };
  const script = (res: Response, cacheControl: string): void => {
    headers(res, cacheControl);
    res.type('text/javascript; charset=utf-8').send(file.bytes);
  };
  router.get(`/install/${name}`, (_req: Request, res: Response) => {
    script(res, NAMED_CACHE_CONTROL);
  });
  router.get(`/install/${name}.sha256`, (_req: Request, res: Response) => {
    headers(res, NAMED_CACHE_CONTROL);
    res.type('text/plain; charset=utf-8').send(sha256Line(file.sha256, name));
  });
  router.get(`/install/:sha256/${name}`, (req: Request, res: Response) => {
    if (req.params.sha256 !== file.sha256) {
      res.status(404).json({
        code: 'NOT_FOUND',
        detail: `this server holds ${name} ${file.sha256} only`,
      });
      return;
    }
    script(res, PINNED_CACHE_CONTROL);
  });
}
