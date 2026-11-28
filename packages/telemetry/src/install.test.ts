import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { INSTALL_ID, installIdOf, readInstallId } from './install.ts';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-install-id-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('installIdOf', () => {
  it('makes one random id per home, owner-only, and answers it again', () => {
    const home = join(root, 'home');

    const id = installIdOf(home);

    expect(id).toMatch(INSTALL_ID);
    expect(installIdOf(home)).toBe(id);
    expect(readFileSync(join(home, 'install-id'), 'utf8')).toBe(`${id}\n`);
    expect(statSync(join(home, 'install-id')).mode & 0o777).toBe(0o600);
    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(installIdOf(join(root, 'other'))).not.toBe(id);
  });

  it('reads an id another process wrote, around whitespace', () => {
    const id = '0f1e2d3c-0000-4968-8776-0000002d1e0f';
    writeFileSync(join(root, 'install-id'), `  ${id}\n\n`);

    expect(installIdOf(root)).toBe(id);
  });

  it('replaces an install-id file that holds no id', () => {
    writeFileSync(join(root, 'install-id'), 'garbage\n');

    const id = installIdOf(root);

    expect(id).toMatch(INSTALL_ID);
    expect(installIdOf(root)).toBe(id);
    expect(readFileSync(join(root, 'install-id'), 'utf8').trim()).toBe(id);
  });

  it('answers an id for this process only when the home cannot hold one', () => {
    // A file where the home should be: no directory can be made under it.
    const blocked = join(root, 'blocked');
    writeFileSync(blocked, '');
    const home = join(blocked, 'home');

    const first = installIdOf(home);
    const second = installIdOf(home);

    expect(first).toMatch(INSTALL_ID);
    expect(second).toMatch(INSTALL_ID);
    expect(second).not.toBe(first);
  });

  it('answers an id for this process only when install-id cannot be read', () => {
    mkdirSync(join(root, 'install-id'));

    const id = installIdOf(root);

    expect(id).toMatch(INSTALL_ID);
    expect(statSync(join(root, 'install-id')).isDirectory()).toBe(true);
  });
});

describe('readInstallId', () => {
  it('answers the id installIdOf made', () => {
    const id = installIdOf(root);

    expect(readInstallId(root)).toBe(id);
  });

  it('answers undefined and creates nothing when there is no id', () => {
    const home = join(root, 'home');

    expect(readInstallId(home)).toBeUndefined();
    expect(() => statSync(home)).toThrow();

    mkdirSync(home);
    expect(readInstallId(home)).toBeUndefined();
    expect(() => statSync(join(home, 'install-id'))).toThrow();
  });

  it('answers undefined for a file that holds no id, and leaves it as it is', () => {
    writeFileSync(join(root, 'install-id'), 'garbage\n');

    expect(readInstallId(root)).toBeUndefined();
    expect(readFileSync(join(root, 'install-id'), 'utf8')).toBe('garbage\n');
  });

  it('answers undefined when install-id cannot be read', () => {
    mkdirSync(join(root, 'install-id'));

    expect(readInstallId(root)).toBeUndefined();
  });
});
