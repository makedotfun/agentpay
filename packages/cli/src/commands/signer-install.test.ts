import { lstatSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WalletError } from '@agentpay/wallet/api';
import { runSignerd } from '@agentpay/wallet/daemon';
import { walletHomeOf } from '@agentpay/wallet/service';
import { afterEach, describe, expect, it } from 'vitest';
import type { CommandCall } from '../frame.ts';
import {
  DEFAULT_PROGRAM,
  type InstallHost,
  type InstallStep,
  type RunResult,
  renderUnit,
  SIDECAR_RECIPE,
  type SignerInstallInput,
  signerInstall,
  systemHost,
} from './signer-install.ts';
import { CALLER_ONLY_ENV, daemonEnvOf, signerd } from './signerd.ts';

const NODE = '/usr/bin/node';
const BIN = '/opt/agentpay/packages/cli/dist/bin.js';
const PROGRAM = { node: NODE, bin: BIN };

/** Commands that change the system; a dry run or a `--root` run calls none of them. */
const MUTATING = ['groupadd', 'useradd', 'usermod', 'chown', 'systemctl', 'runuser', 'sudo'];

interface FakeOptions {
  platform?: NodeJS.Platform;
  euid?: number;
  userName?: string;
  /** Answers by the command line joined with spaces; absent is exit 2 (getent's "not found"). */
  answers?: Record<string, Partial<RunResult>>;
  /** stat overrides by path; any other path is root's, 0755. */
  stats?: Record<string, { uid: number; gid?: number; mode: number }>;
}

interface Fake {
  host: InstallHost;
  calls: string[][];
  made: { kind: 'mkdir' | 'write'; path: string; mode: number; text?: string }[];
  notes: string[];
  note: (text: string) => void;
}

function fake(options: FakeOptions = {}): Fake {
  const calls: string[][] = [];
  const made: Fake['made'] = [];
  const notes: string[] = [];
  const answers: Record<string, Partial<RunResult>> = {
    'getent passwd alice': { status: 0, stdout: 'alice:x:1000:1000::/home/alice:/bin/bash\n' },
    'id -nG alice': { status: 0, stdout: 'alice\n' },
    'runuser -u alice -- sudo -n -k true': { status: 1 },
    ...options.answers,
  };
  const host: InstallHost = {
    platform: options.platform ?? 'linux',
    euid: options.euid ?? 0,
    userName: options.userName ?? 'root',
    program: { node: NODE, bin: BIN },
    exists: (path) => path === '/usr/sbin/nologin',
    realpath: (path) => path,
    stat: (path) => {
      const over = options.stats?.[path];
      if (over !== undefined) return { gid: 0, ...over };
      return { uid: 0, gid: 0, mode: 0o40755 };
    },
    run: (argv) => {
      calls.push([...argv]);
      const answer = answers[argv.join(' ')];
      if (answer !== undefined) return { status: 0, stdout: '', stderr: '', ...answer };
      if (argv[0] === 'getent') return { status: 2, stdout: '', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    },
    mkdir: (path, mode) => void made.push({ kind: 'mkdir', path, mode }),
    write: (path, text, mode) => void made.push({ kind: 'write', path, mode, text }),
  };
  return { host, calls, made, notes, note: (text) => void notes.push(text) };
}

const input = (more: Partial<SignerInstallInput> = {}): SignerInstallInput => ({
  clientUser: 'alice',
  dryRun: true,
  ...more,
});

type Answer = Record<string, unknown>;
const run = async (f: Fake, more: Partial<SignerInstallInput> = {}): Promise<Answer> =>
  (await signerInstall(input(more), f.host, f.note)) as unknown as Answer;

const mutating = (calls: string[][]) => calls.filter((argv) => MUTATING.includes(argv[0] ?? ''));

const FRESH_PLAN: InstallStep[] = [
  { step: 'clients group', run: ['groupadd', '--system', 'agentpay-clients'] },
  {
    step: 'signer user',
    run: [
      'useradd',
      '--system',
      '--user-group',
      '--home-dir',
      '/var/lib/agentpay-signer',
      '--no-create-home',
      '--shell',
      '/usr/sbin/nologin',
      '--comment',
      'agentpay signer daemon',
      'agentpay-signer',
    ],
  },
  {
    step: 'client user joins the clients group',
    run: ['usermod', '--append', '--groups', 'agentpay-clients', 'alice'],
  },
  { step: 'signer home', mkdir: '/var/lib/agentpay-signer', mode: '0700' },
  {
    step: 'signer home owner',
    run: ['chown', 'agentpay-signer:agentpay-signer', '/var/lib/agentpay-signer'],
  },
  { step: 'unit', write: '/etc/systemd/system/agentpay-signerd.service', mode: '0644' },
  { step: 'reload units', run: ['systemctl', 'daemon-reload'] },
  { step: 'enable', run: ['systemctl', 'enable', 'agentpay-signerd.service'] },
  { step: 'start', run: ['systemctl', 'restart', 'agentpay-signerd.service'] },
];

describe('signer install --dry-run', () => {
  it('prints the exact plan for a fresh host and changes nothing', async () => {
    const f = fake();
    const answer = await run(f);
    expect(answer).toMatchObject({
      ok: true,
      signer_install: 'planned',
      client_user: 'alice',
      root: null,
      user: 'agentpay-signer',
      group: 'agentpay-clients',
      home: '/var/lib/agentpay-signer',
      socket: '/run/agentpay/signer.sock',
      unit_path: '/etc/systemd/system/agentpay-signerd.service',
      warnings: [],
      would_refuse: [],
      as_signer:
        'sudo -u agentpay-signer env AGENTPAY_HOME=/var/lib/agentpay-signer AGENTPAY_UNLOCK=file ' +
        `${NODE} ${BIN}`,
    });
    expect(answer.plan).toEqual(FRESH_PLAN);
    expect(answer.unit).toBe(renderUnit(PROGRAM));
    expect(f.made).toEqual([]);
    // Only the read-only probes ran, the sudo check as alice included.
    expect(f.calls).toEqual([
      ['getent', 'passwd', 'alice'],
      ['getent', 'group', 'agentpay-clients'],
      ['getent', 'passwd', 'agentpay-signer'],
      ['id', '-nG', 'alice'],
      ['runuser', '-u', 'alice', '--', 'sudo', '-n', '-k', 'true'],
    ]);
  });

  it('leaves out what is already there', async () => {
    const f = fake({
      answers: {
        'getent group agentpay-clients': { stdout: 'agentpay-clients:x:998:alice\n' },
        'getent passwd agentpay-signer': { stdout: 'agentpay-signer:x:997:997::/x:/bin/false\n' },
        'id -nG alice': { stdout: 'alice agentpay-clients\n' },
      },
    });
    const answer = await run(f);
    expect((answer.plan as InstallStep[]).map((s) => s.step)).toEqual([
      'signer home',
      'signer home owner',
      'unit',
      'reload units',
      'enable',
      'start',
    ]);
  });

  it('warns when the client user has passwordless sudo or a root-equivalent group', async () => {
    const f = fake({
      answers: {
        'runuser -u alice -- sudo -n -k true': { status: 0 },
        'id -nG alice': { stdout: 'alice docker\n' },
      },
    });
    const answer = await run(f);
    const warnings = answer.warnings as string[];
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/alice is in docker.*no better than same-user/);
    expect(warnings[1]).toMatch(/alice has passwordless sudo.*no better than same-user/);
  });

  it('checks sudo as the client user itself, and says so when it cannot', async () => {
    const self = fake({ euid: 1000, userName: 'alice' });
    await run(self);
    expect(self.calls).toContainEqual(['sudo', '-n', '-k', 'true']);
    expect(self.calls.some((argv) => argv[0] === 'runuser')).toBe(false);

    const other = fake({ euid: 1001, userName: 'bob' });
    const answer = await run(other);
    expect(answer.warnings).toEqual([
      'whether alice has passwordless sudo was not checked: run the dry run as root or as alice',
    ]);
    expect(other.calls.some((argv) => argv.includes('sudo'))).toBe(false);
  });

  it('names what a real install would refuse: a program the client user can change', async () => {
    const f = fake({ stats: { '/opt/agentpay': { uid: 1000, mode: 0o40755 } } });
    const answer = await run(f);
    expect(answer.ok).toBe(true);
    expect(answer.would_refuse).toEqual([
      expect.stringMatching(/the daemon would run .*bin\.js, and \/opt\/agentpay is uid 1000's/),
    ]);
  });

  it('names a client user that does not exist without repeating it', async () => {
    const f = fake({ answers: { 'getent passwd alice': { status: 2 } } });
    const answer = await run(f);
    expect(answer.would_refuse).toEqual(['--client-user names no user on this system']);
  });
});

describe('signer install, refused', () => {
  it('anywhere but Linux prints the sidecar recipe and exits 2', async () => {
    const f = fake({ platform: 'darwin' });
    const answer = await run(f, { dryRun: false, root: '/tmp/x' });
    expect(answer).toMatchObject({ ok: false, exit: 2, rule: 'usage' });
    expect(answer.why).toMatch(/only Linux has: run the signer as a sidecar container/);
    expect(f.notes).toEqual([SIDECAR_RECIPE]);
    expect(SIDECAR_RECIPE).toMatch(/signer-vault:\/var\/lib\/agentpay-signer/);
    expect(SIDECAR_RECIPE).toMatch(/signer-run:\/run\/agentpay/);
    expect(f.calls).toEqual([]);
  });

  it('refuses a real install not run as root, before looking anything up', async () => {
    const f = fake({ euid: 1000, userName: 'alice' });
    const answer = await run(f, { dryRun: false });
    expect(answer).toMatchObject({ ok: false, exit: 2, rule: 'usage' });
    expect(answer.why).toMatch(/runs as root/);
    expect(f.calls).toEqual([]);
  });

  it.each(['root', 'agentpay-signer', '-rf', 'al ice', 'x'.repeat(40)])(
    'refuses --client-user %j without echoing it',
    async (user) => {
      const f = fake();
      const answer = (await signerInstall(
        { clientUser: user, dryRun: true },
        f.host,
        f.note,
      )) as unknown as Answer;
      expect(answer).toMatchObject({ ok: false, exit: 2, rule: 'usage' });
      expect(answer.why).toMatch(/^--client-user /);
      if (user !== 'root') expect(answer.why).not.toContain(user);
      expect(f.calls).toEqual([]);
    },
  );

  it('refuses --root /', async () => {
    const answer = await run(fake(), { dryRun: false, root: '/' });
    expect(answer).toMatchObject({ ok: false, rule: 'usage' });
  });

  it('refuses a real install of a program the client user can change, running nothing', async () => {
    const f = fake({ stats: { '/usr/bin/node': { uid: 0, mode: 0o100777 } } });
    const answer = await run(f, { dryRun: false });
    expect(answer).toMatchObject({ ok: false, exit: 2, rule: 'usage' });
    expect(answer.why).toMatch(/\/usr\/bin\/node is writable by others/);
    // The advice names no directory, since the check may refuse any one on some host.
    expect(answer.why).toContain(
      'in a directory only root can write, with every directory above it the same',
    );
    expect(answer.why).not.toMatch(/e\.g\.|\/opt/);
    expect(mutating(f.calls).filter((argv) => argv[0] !== 'runuser')).toEqual([]);
    expect(f.made).toEqual([]);
  });
});

describe('signer install, run as root', () => {
  it('runs every step in order, writing the unit and the home with their modes', async () => {
    const f = fake();
    const answer = await run(f, { dryRun: false });
    expect(answer).toMatchObject({ ok: true, signer_install: 'installed' });
    expect(answer.next).toEqual(expect.arrayContaining([expect.stringMatching(/next login/)]));
    const steps = mutating(f.calls).filter((argv) => argv[0] !== 'runuser');
    expect(steps).toEqual(
      FRESH_PLAN.flatMap((step) => ('run' in step ? [step.run] : [])) as string[][],
    );
    expect(f.made).toEqual([
      { kind: 'mkdir', path: '/var/lib/agentpay-signer', mode: 0o700 },
      {
        kind: 'write',
        path: '/etc/systemd/system/agentpay-signerd.service',
        mode: 0o644,
        text: renderUnit(PROGRAM),
      },
    ]);
  });

  it('stops at a step that fails and says what was done', async () => {
    const f = fake();
    const failing = f.host.run;
    f.host.run = (argv) =>
      argv[0] === 'useradd'
        ? { ...failing(argv), status: 9, stderr: 'useradd: boom\n' }
        : failing(argv);
    const answer = await run(f, { dryRun: false });
    expect(answer).toMatchObject({ ok: false, exit: 1, rule: 'internal' });
    expect(answer.why).toBe(
      'signer install stopped at the step "signer user" (useradd exited 9); done before it: ' +
        'clients group; running it again carries on from there',
    );
    expect(f.notes).toEqual(['useradd: boom\n']);
    expect(f.calls.some((argv) => argv[0] === 'systemctl')).toBe(false);
    expect(f.made).toEqual([]);
  });
});

describe('signer install --root', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('writes the unit and the home with the right modes and makes no privileged call', async () => {
    const root = mkdtempSync(join(tmpdir(), 'signer-install-'));
    dirs.push(root);
    const calls: string[][] = [];
    const notes: string[] = [];
    const host: InstallHost = {
      ...systemHost(),
      platform: 'linux',
      euid: 1000,
      program: { node: NODE, bin: BIN },
      realpath: (path) => path,
      stat: () => ({ uid: 0, gid: 0, mode: 0o40755 }),
      run: (argv) => {
        calls.push([...argv]);
        throw new Error('no command runs under --root');
      },
    };
    const answer = (await signerInstall(
      { clientUser: 'alice', root, dryRun: false },
      host,
      (text) => void notes.push(text),
    )) as unknown as Answer;

    expect(answer).toMatchObject({ ok: true, signer_install: 'staged', root });
    expect(calls).toEqual([]);
    expect(notes).toEqual([]);
    expect(answer.skipped).toEqual([
      'clients group',
      'signer user',
      'client user joins the clients group',
      'signer home owner',
      'reload units',
      'enable',
      'start',
    ]);
    expect(answer.warnings).toEqual([expect.stringMatching(/^under --root nothing was looked up/)]);

    const home = join(root, 'var/lib/agentpay-signer');
    expect(lstatSync(home).isDirectory()).toBe(true);
    expect(statSync(home).mode & 0o7777).toBe(0o700);
    const unit = join(root, 'etc/systemd/system/agentpay-signerd.service');
    expect(statSync(unit).mode & 0o7777).toBe(0o644);
    expect(readFileSync(unit, 'utf8')).toBe(renderUnit(PROGRAM));
    expect((answer.plan as InstallStep[]).filter((s) => !('run' in s))).toEqual([
      { step: 'signer home', mkdir: home, mode: '0700' },
      { step: 'unit', write: unit, mode: '0644' },
    ]);

    // A second run over the same tree carries on and leaves the same modes.
    await signerInstall({ clientUser: 'alice', root, dryRun: false }, host, () => {});
    expect(statSync(home).mode & 0o7777).toBe(0o700);
  });
});

describe('the unit', () => {
  it('is the checked-in deploy/signerd/agentpay-signerd.service for the default program', () => {
    const checkedIn = readFileSync(
      new URL('../../../../deploy/signerd/agentpay-signerd.service', import.meta.url),
      'utf8',
    );
    expect(renderUnit(DEFAULT_PROGRAM)).toBe(checkedIn);
  });

  it('runs as the signer, unprivileged, with the home hidden and the socket the group can reach', () => {
    const unit = renderUnit(PROGRAM);
    for (const line of [
      'User=agentpay-signer',
      'Group=agentpay-clients',
      'NoNewPrivileges=yes',
      'ProtectHome=yes',
      'Environment=AGENTPAY_HOME=/var/lib/agentpay-signer',
      'RuntimeDirectory=agentpay',
      'RuntimeDirectoryMode=0750',
      `ExecStart=${NODE} ${BIN} signerd --socket /run/agentpay/signer.sock`,
      'WantedBy=multi-user.target',
    ]) {
      expect(unit.split('\n')).toContain(line);
    }
  });

  it('quotes and escapes an ExecStart path systemd would read otherwise', () => {
    const unit = renderUnit({ node: '/opt/node 24/bin/node', bin: '/opt/a%b/$x/bin.js' });
    expect(unit).toContain(
      'ExecStart="/opt/node 24/bin/node" /opt/a%%b/$$x/bin.js signerd --socket /run/agentpay/signer.sock',
    );
  });
});

describe('signerd', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  // Telemetry off in the daemon's own environment: a unit test makes no install id and starts no
  // queue aimed at the real endpoint.
  const call = (env: Record<string, string>, socket: string, notes: string[]) =>
    ({
      flags: { socket },
      positionals: [],
      stdin: new Uint8Array(0),
      service: undefined as never,
      env: { ...env, AGENTPAY_TELEMETRY: '0' },
      cwd: '/',
      stderr: (text: string) => void notes.push(text),
    }) as CommandCall;

  it('listens on the socket (0660) over AGENTPAY_HOME until told to stop, then removes it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sd-'));
    dirs.push(dir);
    const home = join(dir, 'home');
    const socket = join(dir, 's.sock');
    const notes: string[] = [];
    let stop: (signal: string) => void = () => {};
    const stopped = new Promise<string>((done) => {
      stop = done;
    });
    const running = signerd(call({ AGENTPAY_HOME: home, AGENTPAY_UNLOCK: 'file' }, socket, notes), {
      start: async (options) => {
        const daemon = await runSignerd(options);
        expect(statSync(socket).mode & 0o777).toBe(0o660);
        const answer = await new Promise<string>((done, fail) => {
          const conn = connect(socket);
          let text = '';
          conn.on('data', (chunk) => {
            text += chunk.toString('utf8');
            if (text.includes('\n')) {
              conn.end();
              done(text);
            }
          });
          conn.on('error', fail);
          conn.write('{"method":"walletImport","params":{}}\n');
        });
        expect(JSON.parse(answer)).toMatchObject({ ok: false, rule: 'usage' });
        stop('SIGTERM');
        return daemon;
      },
      stopped: () => stopped,
    });
    const answer = (await running) as unknown as Answer;
    expect(answer).toEqual({ ok: true, signerd: 'stopped', signal: 'SIGTERM', socket, home });
    expect(() => lstatSync(socket)).toThrow();
    expect(notes[0]).toMatch(/^agentpay signerd: listening on .* \(0660\) over /);
    expect(notes[1]).toBe(`agentpay signerd: SIGTERM, closing ${socket}\n`);
  });

  it('answers a daemon that cannot start as its refusal, and an errno as usage', async () => {
    const notes: string[] = [];
    const refused = (await signerd(call({ AGENTPAY_HOME: '/x' }, '/x/s.sock', notes), {
      start: async () => {
        throw new WalletError('CONFIG', 'a signer daemon already listens on /x/s.sock');
      },
      stopped: () => new Promise(() => {}),
    })) as unknown as Answer;
    expect(refused).toMatchObject({ ok: false, exit: 2 });

    const errno = (await signerd(call({ AGENTPAY_HOME: '/x' }, '/x/s.sock', notes), {
      start: async () => {
        throw Object.assign(new Error('listen EACCES /x/s.sock'), { code: 'EACCES' });
      },
      stopped: () => new Promise(() => {}),
    })) as unknown as Answer;
    expect(errno).toMatchObject({
      ok: false,
      rule: 'usage',
      why: 'the signer daemon cannot listen on --socket (EACCES)',
    });
    expect(notes).toEqual([]);
  });

  it("serves the home every other opener of it does: the wallet service's walletHomeOf", async () => {
    for (const env of [{ AGENTPAY_HOME: 'rel/signer' }, { AGENTPAY_HOME: '/srv/signer' }]) {
      let started: string | undefined;
      const answer = (await signerd(call(env, '/srv/s.sock', []), {
        start: async (options) => {
          started = options.home;
          return { socketPath: options.socketPath, close: async () => {} };
        },
        stopped: async () => 'SIGTERM',
      })) as unknown as Answer;
      expect(started).toBe(walletHomeOf(env));
      expect(answer).toMatchObject({ ok: true, home: walletHomeOf(env) });
    }
  });
});

describe('signerd hands its daemon nothing of the command line that widens', () => {
  it('drops the budget variables and the RPC overrides, and keeps the rest', async () => {
    const env = {
      AGENTPAY_HOME: '/srv/signer',
      AGENTPAY_UNLOCK: 'file',
      AGENTPAY_BUDGET_PER_CALL: '10000',
      AGENTPAY_BUDGET_PER_DAY: '10000',
      AGENTPAY_SOLANA_RPC_URL: 'http://127.0.0.1:9',
      AGENTPAY_BASE_RPC_URL: 'http://127.0.0.1:9',
    };
    expect(daemonEnvOf(env)).toEqual({ AGENTPAY_HOME: '/srv/signer', AGENTPAY_UNLOCK: 'file' });
    expect([...CALLER_ONLY_ENV].sort()).toEqual([
      'AGENTPAY_BASE_RPC_URL',
      'AGENTPAY_BUDGET_PER_CALL',
      'AGENTPAY_BUDGET_PER_DAY',
      'AGENTPAY_SOLANA_RPC_URL',
    ]);
    let started: Record<string, string | undefined> | undefined;
    const answer = await signerd(
      {
        flags: { socket: '/srv/s.sock' },
        positionals: [],
        stdin: new Uint8Array(0),
        service: undefined as never,
        // Telemetry off, as above; the switch is the daemon's own, so it is handed on.
        env: { ...env, AGENTPAY_TELEMETRY: '0' },
        cwd: '/',
        stderr: () => {},
      } as CommandCall,
      {
        start: async (options) => {
          started = { ...options.env };
          return { socketPath: options.socketPath, close: async () => {} };
        },
        stopped: async () => 'SIGTERM',
      },
    );
    expect(answer).toMatchObject({ ok: true, signerd: 'stopped' });
    expect(started).toEqual({
      AGENTPAY_HOME: '/srv/signer',
      AGENTPAY_UNLOCK: 'file',
      AGENTPAY_TELEMETRY: '0',
    });
  });
});
