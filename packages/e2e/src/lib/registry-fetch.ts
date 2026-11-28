// Does a shell line let a package manager fetch the wallet from a registry by its name?
//
// No package of this project is on the npm registry, and the names `agentpay` and `@agentpay/*`
// there belong to someone else: a documented command that lets npm, pnpm, yarn, bun or deno look
// one up would install a stranger's code. The consumer surface runs this over every shell line of
// every shipped page.
//
// A regex over the whole line cannot tell a runner's package from the program it then runs, an
// install's operand from a flag's value, or one command of a line from the next, so the line is
// cut into its commands and each into words. A package manager is found anywhere in a command
// (after `sudo`, an env assignment or a full path to it), then its subcommand past any flags, and
// the subcommand says how it fetches:
// - `install` fetches every package it names (npm install by each of its spellings, and
//   install-test, which installs first; pnpm, yarn and bun add and install; yarn global add);
// - `run` fetches the one package it runs (npx, pnpx, bunx, npm exec and x, pnpm and yarn dlx,
//   bun x, deno x and dx, and an initializer: npm init, create or innit, yarn, pnpm and bun create
//   run `create-<name>`, or `@scope/create` for a bare scope, so they fetch by the name given);
// - `spec` fetches every `npm:` specifier it is handed (every deno subcommand but x).
// For a run, a `--package` (`-p`) value is the package fetched, wherever the flag stands; after one
// the first operand is a binary of the packages named and is never fetched by its own name, so a
// runner handed our own tarball by path or URL (`npx -p ./agentpay.tgz agentpay address`) fetches
// nothing by the wallet's name. Without one, the first registry name is the package and what
// follows is the program's own arguments. A path, a URL, a `file:` spec, a curl or node line, a
// program run from node_modules/.bin and prose that only says the word fetch nothing by name; nor
// does the value of a flag that selects a project of this checkout's own workspace (pnpm's
// `--filter @agentpay/cli`, npm's `--workspace`), nor a shell comment.

/** How a command fetches: the one package it runs, every package it names, or every npm: spec. */
type RegistryFetch = 'run' | 'install' | 'spec';

/** Programs that are a fetch by themselves (pnpx: pnpm's old dlx; dx: deno x as its own binary). */
const RUNNERS = new Set(['npx', 'bunx', 'pnpx', 'dx']);

/** npm's spellings of install (npm help install), add, and install-test (it), which installs first. */
const NPM_INSTALLS = [
  'install',
  'i',
  'in',
  'ins',
  'inst',
  'insta',
  'instal',
  'isnt',
  'isnta',
  'isntal',
  'isntall',
  'add',
  'install-test',
  'it',
];

/** Each package manager's subcommands that fetch by name; yarn's `global add` is two words. */
const FETCHING_SUBCOMMANDS: Readonly<Record<string, Readonly<Record<string, RegistryFetch>>>> = {
  npm: {
    ...Object.fromEntries(NPM_INSTALLS.map((s) => [s, 'install' as const])),
    exec: 'run',
    x: 'run',
    init: 'run',
    create: 'run',
    innit: 'run',
  },
  pnpm: { add: 'install', install: 'install', i: 'install', dlx: 'run', create: 'run' },
  yarn: { add: 'install', 'global add': 'install', dlx: 'run', create: 'run' },
  bun: { add: 'install', a: 'install', install: 'install', i: 'install', x: 'run', create: 'run' },
  deno: { x: 'run' },
};

/** The workspace flags of a program that has none. */
const NONE: ReadonlySet<string> = new Set();

/** deno resolves an npm: specifier by fetching it from npm in every subcommand but x. */
const DENO = 'deno';

/**
 * The wallet's names on a registry (the bare name with any version or tag after `@`, anything
 * under the scope), as a package manager takes them: bare, after `npm:`, or as an alias's target
 * (`<alias>@npm:<name>`).
 */
const WALLET_ON_REGISTRY =
  /^(?:(?:@[^\s/@]+\/)?[^\s/@]+@npm:|npm:)?(?:agentpay(?:@\S*)?|@agentpay(?:\/\S*)?)$/i;

/**
 * The wallet as deno names it: an npm: specifier, with a version, a tag or a binary's subpath
 * after it (`npm:agentpay@1/agentpay`); for deno x and dx the bare name too.
 */
const WALLET_FOR_DENO = {
  spec: /^npm:(?:agentpay|@agentpay)(?:[@/]\S*)?$/i,
  run: /^(?:npm:)?(?:agentpay|@agentpay)(?:[@/]\S*)?$/i,
} as const;

/** A package named for a registry (`name`, `name@x`, `@scope/name@x`): no path, URL or file spec. */
const REGISTRY_NAME = /^(?:@[^\s/@]+\/)?[^\s/@:.~][^\s/@:]*(?:@\S*)?$/;

/**
 * Flags whose value selects a project of the checkout's own workspace, never a package to fetch
 * (`pnpm install --filter @agentpay/cli`), by the program that reads them so.
 */
const WORKSPACE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  npm: new Set(['--workspace', '-w']),
  pnpm: new Set(['--filter', '-F', '--filter-prod']),
  bun: new Set(['--filter', '-F']),
};

/** A registry specifier as deno writes one: where deno x's operands become the program's own. */
const DENO_REGISTRY_SPEC = /^(?:npm|jsr):/i;

/** A fetching command whose program is a word of its command: how, where its operands start. */
interface FoundFetch {
  fetch: RegistryFetch;
  /** The index of its first operand. */
  from: number;
  /** The words between the program and its subcommand (a flag there can name the package). */
  before: readonly string[];
  /** The flags of its program whose value names a workspace project (WORKSPACE_FLAGS). */
  workspace: ReadonlySet<string>;
  deno: boolean;
}

/**
 * The words of each command of `line`, quotes trimmed. A `#` that starts a word starts a shell
 * comment, which runs to the end of the line and is never run.
 */
function commands(line: string): string[][] {
  return line
    .replace(/(?:^|\s)#.*$/, '')
    .split(/&&|\|\||[;|&()]/)
    .map((command) =>
      command
        .split(/\s+/)
        .map((w) => w.replace(/^['"]+|['"]+$/g, ''))
        .filter((w) => w !== ''),
    );
}

/** The fetch of the command whose program is words[at], or null when it is no fetching command. */
function fetchAt(words: readonly string[], at: number): FoundFetch | null {
  const program = (words[at] ?? '')
    .replace(/^.*[/\\]/, '')
    .replace(/\.(?:cmd|exe)$/i, '')
    .toLowerCase();
  if (RUNNERS.has(program)) {
    return { fetch: 'run', from: at + 1, before: [], workspace: NONE, deno: program === 'dx' };
  }
  const subcommands = Object.hasOwn(FETCHING_SUBCOMMANDS, program)
    ? FETCHING_SUBCOMMANDS[program]
    : undefined;
  if (subcommands === undefined) return null;
  const fetchOf = (word: string | undefined): RegistryFetch | undefined =>
    word !== undefined && Object.hasOwn(subcommands, word) ? subcommands[word] : undefined;
  // The subcommand is the first word that is no flag, passing over a flag's value
  // (`npm --prefix ~/.local install`).
  let i = at + 1;
  while (i < words.length) {
    const word = words[i] ?? '';
    const prev = words[i - 1] ?? '';
    const flagValue =
      prev.startsWith('-') && !prev.includes('=') && fetchOf(word.toLowerCase()) === undefined;
    if (!word.startsWith('-') && !flagValue) break;
    i++;
  }
  const before = words.slice(at + 1, i);
  let sub = words[i]?.toLowerCase();
  if (program === 'yarn' && sub === 'global') {
    i++;
    while (i < words.length && (words[i] ?? '').startsWith('-')) i++;
    sub = `global ${words[i]?.toLowerCase()}`;
  }
  const fetch = fetchOf(sub);
  if (program === DENO) {
    return fetch === undefined
      ? { fetch: 'spec', from: at + 1, before: [], workspace: NONE, deno: true }
      : { fetch, from: i + 1, before, workspace: NONE, deno: true };
  }
  const workspace = WORKSPACE_FLAGS[program] ?? NONE;
  return fetch === undefined ? null : { fetch, from: i + 1, before, workspace, deno: false };
}

/** The value of a `--package` (`-p`) flag at words[i] and the index of its last word, or null. */
function packageFlag(
  words: readonly string[],
  i: number,
): { named: string | undefined; last: number } | null {
  const flag = /^(?:--package|-p)(?:=(.*))?$/.exec(words[i] ?? '');
  if (flag === null) return null;
  if (flag[1] !== undefined) return { named: flag[1], last: i };
  return { named: words[i + 1], last: Math.min(i + 1, words.length - 1) };
}

/** The wallet's name `found`'s command fetches from a registry, or null. */
function walletFetched(words: readonly string[], found: FoundFetch): string | null {
  if (found.fetch === 'spec') {
    // deno fetches every npm: specifier it is handed, as an operand or as a flag's value.
    for (const word of words.slice(found.from)) {
      for (const v of [word, word.replace(/^-[^=]*=/, '')]) {
        if (WALLET_FOR_DENO.spec.test(v)) return v;
      }
    }
    return null;
  }
  const wallet = found.deno ? WALLET_FOR_DENO.run : WALLET_ON_REGISTRY;
  let packaged = false;
  // A run's --package may stand before its subcommand (`pnpm --package=<pkg> dlx <binary>`).
  if (found.fetch === 'run') {
    for (let i = 0; i < found.before.length; i++) {
      const p = packageFlag(found.before, i);
      if (p === null) continue;
      i = p.last;
      if (p.named === undefined) continue;
      if (wallet.test(p.named)) return p.named;
      packaged = true;
    }
  }
  for (let i = found.from; i < words.length; i++) {
    const word = words[i] ?? '';
    if (word.startsWith('-')) {
      if (found.workspace.has(word)) {
        i++;
        continue;
      }
      const p = packageFlag(words, i);
      if (p === null) continue;
      i = p.last;
      if (p.named === undefined) continue;
      if (wallet.test(p.named)) return p.named;
      packaged = true;
      continue;
    }
    // After a --package the first operand is the binary to run, never fetched by its name.
    if (found.fetch === 'run' && packaged) break;
    if (wallet.test(word)) return word;
    // A run's first registry name is its package: what follows is the program's own arguments.
    const named = found.deno ? DENO_REGISTRY_SPEC.test(word) : REGISTRY_NAME.test(word);
    if (found.fetch === 'run' && named) break;
  }
  return null;
}

/**
 * The wallet's name as `line` fetches it from a registry by name (`agentpay@1`, `@agentpay/cli`,
 * `npm:agentpay`, `wallet@npm:agentpay`), or null when no command of the line does.
 */
export function registryFetchOfWallet(line: string): string | null {
  for (const words of commands(line)) {
    for (let at = 0; at < words.length; at++) {
      const found = fetchAt(words, at);
      if (found === null) continue;
      const named = walletFetched(words, found);
      if (named !== null) return named;
    }
  }
  return null;
}
