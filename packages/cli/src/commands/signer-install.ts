import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { DEFAULT_SIGNER_SOCKET } from '@agentpay/wallet/service';
import { waitOutside } from '@agentpay/wallet/sync-wait';
import {
  booleanFlag,
  type Command,
  type CommandCall,
  type Line,
  refuse,
  requiredFlag,
  stringFlag,
} from '../frame.ts';
import { noteOf } from './signerd.ts';

/**
 * `agentpay signer install --client-user U [--root DIR] [--dry-run]`: the
 * separate-principal tier, opt-in, one sudo. On Linux, run as root, it makes
 *
 * - the system user `agentpay-signer`, whose home `/var/lib/agentpay-signer` (0700) is the
 *   signer's `AGENTPAY_HOME`: the vault, the unlock secret, the policy, the spend window and the
 *   approvals live there, out of the agent's reach;
 * - the group `agentpay-clients`, with U (the agent's user) in it;
 * - the unit `agentpay-signerd.service` (`User=agentpay-signer`, `NoNewPrivileges=yes`,
 *   `ProtectHome=yes`), which runs `agentpay signerd` with its socket at
 *   `/run/agentpay/signer.sock` (0660, group `agentpay-clients`, in a 0750 directory systemd makes
 *   at each start), enabled and started.
 *
 * Every step is a command run with no shell and a fixed `PATH`, or a file written with its mode;
 * the answer lists them. `--dry-run` prints that plan and changes nothing; `--root DIR` writes the
 * unit and the directories under DIR and runs no command (a staging tree, or a test). A second run
 * carries on where a first one stopped.
 *
 * It refuses to install a daemon that runs a program U could change (a node or an agentpay
 * checkout under a home, or any file or directory on its path not root's or writable by others):
 * U would then run code as the signer. It warns when U has passwordless sudo (`sudo -n -k true`
 * succeeds as U), or is in a group as good as root: the tier is then no better than same-user.
 *
 * Anywhere but Linux it prints the sidecar container recipe on standard error and exits 2.
 */

/** The signer daemon's own system user. */
export const SIGNER_USER = 'agentpay-signer';
/** The group whose members may connect to the signer's socket. */
export const CLIENTS_GROUP = 'agentpay-clients';
/** The signer user's home and `AGENTPAY_HOME`. */
export const SIGNER_HOME = '/var/lib/agentpay-signer';
/** The unit's name and where it is installed. */
export const UNIT_NAME = 'agentpay-signerd.service';
export const UNIT_PATH: string = `/etc/systemd/system/${UNIT_NAME}`;
/** Where the daemon listens, and the directory systemd makes for it at each start. */
export const SIGNER_SOCKET: string = DEFAULT_SIGNER_SOCKET;
export const SOCKET_DIR: string = dirname(SIGNER_SOCKET);
/** The `PATH` every command runs with: the system's, never the caller's. */
export const SYSTEM_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
/** Groups whose members are root without a password. */
export const ROOT_EQUIVALENT_GROUPS = ['docker', 'lxd', 'libvirt', 'disk'] as const;

/** The program the unit runs: a node binary and the agentpay bin it runs. */
export interface SignerProgram {
  node: string;
  bin: string;
}

/** The program `agentpay signer install`'s checked-in unit names (`deploy/signerd/`). */
export const DEFAULT_PROGRAM: SignerProgram = {
  node: '/usr/bin/node',
  bin: '/opt/agentpay/packages/cli/dist/bin.js',
};

/** One step of the plan: a command, a directory or a file. Paths are absolute. */
export type InstallStep =
  | { step: string; run: string[] }
  | { step: string; mkdir: string; mode: string }
  | { step: string; write: string; mode: string };

/** What a command answered. `status` is null when it could not be run at all. */
export interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** A file's owner and mode bits, as `stat` gives them. */
export interface FileStat {
  uid: number;
  gid: number;
  mode: number;
}

/** Everything the install reads of, or does to, the system; tests pass their own. */
export interface InstallHost {
  platform: NodeJS.Platform;
  /** This process's effective uid. */
  euid: number;
  /** This process's user name, when it has one. */
  userName: string | undefined;
  /** The node and the agentpay bin this runs as; the unit runs the same ones. */
  program: { node: string | undefined; bin: string | undefined };
  exists(path: string): boolean;
  /** The real path, every symlink resolved; undefined when it does not exist. */
  realpath(path: string): string | undefined;
  /** Follows symlinks; undefined when it does not exist. */
  stat(path: string): FileStat | undefined;
  /** Runs argv with no shell, `SYSTEM_PATH` and stdin closed. */
  run(argv: readonly string[]): RunResult;
  /** Makes a directory (and its parents) and sets its mode; refuses a symlink or a file there. */
  mkdir(path: string, mode: number): void;
  /** Writes a file whole and sets its mode. */
  write(path: string, text: string, mode: number): void;
}

export interface SignerInstallInput {
  clientUser: string;
  /** Absolute: write the unit and directories under it, and run nothing. */
  root?: string;
  dryRun: boolean;
}

/**
 * The unit file for `program`. The daemon's primary group is `agentpay-clients`, so the socket it
 * makes (0660) and the runtime directory systemd makes (0750) are that group's; the signer's home
 * is 0700 and the unit's umask 0077, so nothing under it is the group's to read.
 */
export function renderUnit(program: SignerProgram): string {
  const runtimeDirectory = relative('/run', SOCKET_DIR);
  return [
    "# agentpay-signerd.service: the signer daemon of agentpay's separate-principal tier.",
    '# Written by `agentpay signer install`; see deploy/signerd/README.md.',
    '[Unit]',
    'Description=agentpay signer daemon (separate-principal tier)',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `User=${SIGNER_USER}`,
    `Group=${CLIENTS_GROUP}`,
    `Environment=AGENTPAY_HOME=${SIGNER_HOME}`,
    'Environment=AGENTPAY_UNLOCK=file',
    `ExecStart=${[program.node, program.bin, 'signerd', '--socket', SIGNER_SOCKET].map(execWord).join(' ')}`,
    `RuntimeDirectory=${runtimeDirectory}`,
    'RuntimeDirectoryMode=0750',
    'UMask=0077',
    'Restart=on-failure',
    'RestartSec=2',
    'NoNewPrivileges=yes',
    'ProtectHome=yes',
    'ProtectSystem=strict',
    `ReadWritePaths=${SIGNER_HOME}`,
    'PrivateTmp=yes',
    'PrivateDevices=yes',
    'ProtectKernelTunables=yes',
    'ProtectKernelModules=yes',
    'ProtectControlGroups=yes',
    'RestrictSUIDSGID=yes',
    'LockPersonality=yes',
    'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK',
    'CapabilityBoundingSet=',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');
}

/** One word of `ExecStart=`: `%` and `$` escaped, quoted when it holds anything but plain path text. */
function execWord(word: string): string {
  const escaped = word.replaceAll('%', '%%').replaceAll('$', '$$$$');
  if (/^[A-Za-z0-9_@%+=:,./$-]+$/.test(escaped)) return escaped;
  return `"${escaped.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/** The command line that acts as the signer's user, in its own home: the owner's acts go through it. */
export function asSignerCommand(program: SignerProgram): string {
  return [
    'sudo',
    '-u',
    SIGNER_USER,
    'env',
    `AGENTPAY_HOME=${SIGNER_HOME}`,
    'AGENTPAY_UNLOCK=file',
    shellWord(program.node),
    shellWord(program.bin),
  ].join(' ');
}

function shellWord(word: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

/** The sidecar recipe, printed where there is no systemd to install into. */
export const SIDECAR_RECIPE: string = `agentpay signer install makes a system user and a systemd unit, which only Linux has.
Here, run the signer as a sidecar container beside the agent's (the whole layout is in
deploy/signerd/README.md):

  services:
    signer:                 # holds the vault and the passphrase; the agent's container never does
      image: <an image with node 24 and agentpay built at /opt/agentpay, owned by root>
      command: ["node", "/opt/agentpay/packages/cli/dist/bin.js", "signerd",
                "--socket", "${SIGNER_SOCKET}"]
      user: "10001:10002"   # agentpay-signer, primary group agentpay-clients
      environment:
        AGENTPAY_HOME: ${SIGNER_HOME}
        AGENTPAY_PASSPHRASE_FILE: /run/secrets/agentpay_passphrase
      volumes:
        - signer-vault:${SIGNER_HOME}
        - signer-run:${SOCKET_DIR}
      secrets: [agentpay_passphrase]
      read_only: true
      cap_drop: [ALL]
      security_opt: ["no-new-privileges:true"]
    agent:
      user: "10003:10003"
      group_add: ["10002"]  # agentpay-clients: may connect to the socket, nothing more
      environment:
        AGENTPAY_SIGNER_SOCKET: ${SIGNER_SOCKET}
      volumes:
        - signer-run:${SOCKET_DIR}
  volumes:
    signer-vault: {}
    signer-run: {}
  secrets:
    agentpay_passphrase:
      file: ./secrets/agentpay_passphrase   # 0400, owned by uid 10001

Mount signer-vault and the secret into the signer only; only ${SOCKET_DIR} is shared.
`;

/** The host this process runs on. */
export function systemHost(): InstallHost {
  let userName: string | undefined;
  try {
    userName = userInfo().username;
  } catch {
    userName = undefined;
  }
  return {
    platform: process.platform,
    euid: process.geteuid?.() ?? -1,
    userName,
    program: { node: process.execPath, bin: process.argv[1] },
    exists: (path) => existsSync(path),
    realpath: (path) => {
      try {
        return realpathSync(path);
      } catch {
        return undefined;
      }
    },
    stat: (path) => {
      try {
        const stat = statSync(path);
        return { uid: stat.uid, gid: stat.gid, mode: stat.mode };
      } catch {
        return undefined;
      }
    },
    run: (argv) => {
      const [file, ...args] = argv;
      // The run waits on the child, up to its timeout, with the thread blocked: a signal must
      // still be able to end it meanwhile (`waitOutside`).
      const child = waitOutside(() =>
        spawnSync(file ?? '', args, {
          env: { PATH: SYSTEM_PATH, LANG: 'C', LC_ALL: 'C' },
          stdio: ['ignore', 'pipe', 'pipe'],
          encoding: 'utf8',
          timeout: 120_000,
        }),
      );
      return {
        status: child.error === undefined ? child.status : null,
        stdout: child.stdout ?? '',
        stderr: child.stderr ?? '',
      };
    },
    mkdir: (path, mode) => {
      mkdirSync(path, { recursive: true, mode });
      const stat = lstatSync(path);
      if (!stat.isDirectory()) throw new Error('not a directory');
      chmodSync(path, mode);
    },
    write: (path, text, mode) => {
      mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
      writeFileSync(path, text, { mode });
      chmodSync(path, mode);
    },
  };
}

/** A Linux user name, as `useradd` takes one. */
const USER_NAME = /^[a-z_][a-z0-9._-]{0,31}$/i;

/**
 * Plans the install and, unless `dryRun`, carries it out. Answers the one line: the plan, the
 * unit, the warnings and what to do next; or the refusal.
 */
export async function signerInstall(
  input: SignerInstallInput,
  host: InstallHost,
  note: (text: string) => void,
): Promise<Line> {
  if (host.platform !== 'linux') {
    note(SIDECAR_RECIPE);
    return refuse(
      'usage',
      'signer install makes a system user and a systemd unit, which only Linux has: run the ' +
        'signer as a sidecar container instead (the recipe is on standard error and in ' +
        'deploy/signerd/README.md)',
    );
  }
  const user = input.clientUser;
  if (!USER_NAME.test(user)) {
    return refuse(
      'usage',
      '--client-user takes a user name: letters, digits, ".", "_" and "-", at most 32',
    );
  }
  if (user === 'root' || user === SIGNER_USER) {
    return refuse(
      'usage',
      "--client-user names the agent's user, which is neither root nor the signer's own user",
    );
  }
  const root = input.root;
  if (root !== undefined && resolve(root) === '/') {
    return refuse('usage', '--root names /: leave it out to install on this system');
  }
  if (!input.dryRun && root === undefined && host.euid !== 0) {
    return refuse(
      'usage',
      'signer install makes a system user, a group and a systemd unit, so it runs as root ' +
        '(sudo); --dry-run prints the plan without changing anything',
    );
  }

  const warnings: string[] = [];
  const problems: string[] = [];

  const program = programOf(host);
  if ('problem' in program) problems.push(program.problem);
  else problems.push(...unsafeProgram(host, program));
  const unitProgram = 'problem' in program ? DEFAULT_PROGRAM : program;

  let groupExists = false;
  let signerExists = false;
  let member = false;
  if (root === undefined) {
    const client = host.run(['getent', 'passwd', user]);
    if (client.status !== 0) {
      problems.push('--client-user names no user on this system');
    } else if (client.stdout.split(':')[2] === '0') {
      problems.push('--client-user names a user with uid 0, who is root');
    }
    groupExists = host.run(['getent', 'group', CLIENTS_GROUP]).status === 0;
    signerExists = host.run(['getent', 'passwd', SIGNER_USER]).status === 0;
    const groups = host.run(['id', '-nG', user]);
    if (groups.status === 0) {
      const names = groups.stdout.trim().split(/\s+/);
      member = names.includes(CLIENTS_GROUP);
      const rootish = ROOT_EQUIVALENT_GROUPS.filter((group) => names.includes(group));
      if (rootish.length > 0) {
        warnings.push(
          `${user} is in ${rootish.join(', ')}, which is root without a password: the signer's ` +
            'key and policy are then within its reach, and this tier is no better than same-user',
        );
      }
    }
    warnings.push(...sudoWarning(host, user));
  } else {
    warnings.push(
      `under --root nothing was looked up on this system and no command ran: making ${SIGNER_USER}, ` +
        `${CLIENTS_GROUP} with ${user} in it, the owner of ${SIGNER_HOME}, and enabling and ` +
        `starting ${UNIT_NAME} are left to whoever installs the tree`,
    );
  }
  if (root !== undefined) warnings.push(...problems.splice(0));

  const at = (path: string) => (root === undefined ? path : join(root, path));
  const plan: InstallStep[] = [];
  if (!groupExists) {
    plan.push({ step: 'clients group', run: ['groupadd', '--system', CLIENTS_GROUP] });
  }
  if (!signerExists) {
    plan.push({
      step: 'signer user',
      run: [
        'useradd',
        '--system',
        '--user-group',
        '--home-dir',
        SIGNER_HOME,
        '--no-create-home',
        '--shell',
        nologinOf(host),
        '--comment',
        'agentpay signer daemon',
        SIGNER_USER,
      ],
    });
  }
  if (!member) {
    plan.push({
      step: 'client user joins the clients group',
      run: ['usermod', '--append', '--groups', CLIENTS_GROUP, user],
    });
  }
  plan.push({ step: 'signer home', mkdir: at(SIGNER_HOME), mode: '0700' });
  plan.push({
    step: 'signer home owner',
    run: ['chown', `${SIGNER_USER}:${SIGNER_USER}`, SIGNER_HOME],
  });
  plan.push({ step: 'unit', write: at(UNIT_PATH), mode: '0644' });
  plan.push({ step: 'reload units', run: ['systemctl', 'daemon-reload'] });
  plan.push({ step: 'enable', run: ['systemctl', 'enable', UNIT_NAME] });
  plan.push({ step: 'start', run: ['systemctl', 'restart', UNIT_NAME] });

  const unit = renderUnit(unitProgram);
  const answer = {
    ok: true as const,
    client_user: user,
    root: root ?? null,
    user: SIGNER_USER,
    group: CLIENTS_GROUP,
    home: SIGNER_HOME,
    socket: SIGNER_SOCKET,
    unit_path: UNIT_PATH,
    plan,
    unit,
    as_signer: asSignerCommand(unitProgram),
    warnings,
  };
  if (input.dryRun) {
    const planned = { ...answer, signer_install: 'planned', would_refuse: problems };
    return planned;
  }
  if (problems.length > 0) return refuse('usage', problems.join('; '));

  const done: string[] = [];
  const skipped: string[] = [];
  for (const step of plan) {
    if ('run' in step) {
      if (root !== undefined) {
        skipped.push(step.step);
        continue;
      }
      const result = host.run(step.run);
      if (result.status !== 0) {
        if (result.stderr.trim() !== '') note(`${result.stderr.trimEnd()}\n`);
        const exit = result.status === null ? 'could not be run' : `exited ${result.status}`;
        return refuse(
          'internal',
          `signer install stopped at the step "${step.step}" (${step.run[0]} ${exit}); ` +
            `${done.length === 0 ? 'nothing before it ran' : `done before it: ${done.join(', ')}`}` +
            '; running it again carries on from there',
        );
      }
    } else if ('mkdir' in step) {
      host.mkdir(step.mkdir, Number.parseInt(step.mode, 8));
    } else {
      host.write(step.write, unit, Number.parseInt(step.mode, 8));
    }
    done.push(step.step);
  }

  if (root !== undefined) {
    const staged = { ...answer, signer_install: 'staged', skipped };
    return staged;
  }
  const installed = {
    ...answer,
    signer_install: 'installed',
    next: [
      `${user} reaches the socket from its next login (the group is new to it): restart its shell, ` +
        'its MCP server and anything else of its that signs',
      `${user} names no AGENTPAY_HOME, or sets AGENTPAY_SIGNER_SOCKET=${SIGNER_SOCKET}`,
      `move a wallet in as the signer's user: ${asSignerCommand(unitProgram)} wallet import --file <a copy it can read>`,
      `the policy, the rails and approvals are the signer user's too, through the same command`,
      `systemctl status ${UNIT_NAME} shows the daemon; journalctl -u ${UNIT_NAME} its notes`,
    ],
  };
  return installed;
}

/** The program this process runs as, every symlink resolved, or why it cannot be the unit's. */
function programOf(host: InstallHost): SignerProgram | { problem: string } {
  const node = host.program.node === undefined ? undefined : host.realpath(host.program.node);
  const bin = host.program.bin === undefined ? undefined : host.realpath(host.program.bin);
  if (node === undefined || bin === undefined) {
    return {
      problem:
        'the agentpay bin this runs from is not a file the unit can name: run it as ' +
        '`node <checkout>/packages/cli/dist/bin.js signer install …`',
    };
  }
  if ([...(node + bin)].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)) {
    return { problem: "the node or agentpay bin's path holds a control character" };
  }
  return { node, bin };
}

/**
 * Why the daemon must not run `program`: a file, or a directory above it, that is not root's or
 * that group or others may write. Whoever could change it would run code as the signer.
 */
function unsafeProgram(host: InstallHost, program: SignerProgram): string[] {
  const problems: string[] = [];
  for (const file of [program.node, program.bin]) {
    for (let path = file; ; path = dirname(path)) {
      const stat = host.stat(path);
      if (stat === undefined) {
        problems.push(`${path} is not there to run`);
        break;
      }
      const writable = (stat.mode & 0o002) !== 0 || ((stat.mode & 0o020) !== 0 && stat.gid !== 0);
      if (stat.uid !== 0 || writable) {
        problems.push(
          `the daemon would run ${file}, and ${path} is ${stat.uid !== 0 ? `uid ${stat.uid}'s` : 'writable by others'}, ` +
            "not root's alone: whoever can change it runs code as the signer. Build agentpay in a " +
            'directory only root can write, with every directory above it the same, and run ' +
            'signer install with that node and bin',
        );
        break;
      }
      if (path === dirname(path)) break;
    }
  }
  return problems;
}

/** The warning when the agent's user has passwordless sudo, or a note that it was not checked. */
function sudoWarning(host: InstallHost, user: string): string[] {
  let argv: string[];
  if (host.euid === 0) argv = ['runuser', '-u', user, '--', 'sudo', '-n', '-k', 'true'];
  else if (host.userName === user) argv = ['sudo', '-n', '-k', 'true'];
  else {
    return [
      `whether ${user} has passwordless sudo was not checked: run the dry run as root or as ${user}`,
    ];
  }
  const result = host.run(argv);
  if (result.status === 0) {
    return [
      `${user} has passwordless sudo (\`sudo -n true\` succeeds): it can become ${SIGNER_USER} or ` +
        'root, so this tier is no better than same-user until that is removed',
    ];
  }
  if (result.status === 1) return [];
  return [`whether ${user} has passwordless sudo could not be checked (${argv[0]} did not run)`];
}

/** The login shell that refuses a login. */
function nologinOf(host: InstallHost): string {
  for (const shell of ['/usr/sbin/nologin', '/sbin/nologin']) {
    if (host.exists(shell)) return shell;
  }
  return '/bin/false';
}

export const SIGNER_INSTALL_SPEC: Command['spec'] = {
  flags: {
    'client-user': {
      type: 'string',
      required: true,
      meaning: "the agent's user, who may connect to the signer's socket",
    },
    root: {
      type: 'string',
      meaning: 'write the unit and directories under this directory and run no command',
    },
    'dry-run': { type: 'boolean', meaning: 'print the plan and change nothing' },
  },
  exclusive: [],
  stdin: 'none',
  positionals: 'none',
};

/** The verb, over this host. */
export const signerInstallCommand: Command = {
  name: 'signer install',
  spec: SIGNER_INSTALL_SPEC,
  run: (call: CommandCall) => {
    const root = stringFlag(call, 'root');
    return signerInstall(
      {
        clientUser: requiredFlag(call, 'client-user'),
        ...(root === undefined ? {} : { root: resolve(call.cwd, root) }),
        dryRun: booleanFlag(call, 'dry-run'),
      },
      systemHost(),
      noteOf(call),
    );
  },
};
