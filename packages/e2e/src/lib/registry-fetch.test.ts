import { describe, expect, it } from 'vitest';
import { registryFetchOfWallet } from './registry-fetch.ts';

// The rows below the first two lists are the lines another project's install-line check judges for
// the same question (does this line fetch `agentpay` or `@agentpay/*` from a registry by name?),
// with the same verdicts, so the two checks answer alike; the lists after them are this repo's own:
// the cases the docs scan's earlier one-line pattern was written for, and the forms the shipped
// pages use.

const CURL_LINE =
  'curl -fsSLo agentpay.mjs https://agentpay.example/agentpay.mjs && node agentpay.mjs wallet new --chain solana';

/** Lines that fetch the wallet from a registry by name. */
const REVIEWED_REFUSED = [
  'npx agentpay',
  'npx agentpay@1',
  'npx -y agentpay@latest wallet new --chain solana',
  'npx --yes @agentpay/cli',
  'npx --registry https://registry.npmjs.org agentpay',
  'npx --package=@agentpay/cli agentpay wallet new',
  'npx -p agentpay@1 agentpay --version',
  'npm install agentpay',
  'npm install -g agentpay',
  'npm i -g agentpay@0.1.0',
  'npm install --global --prefix ~/.local agentpay@next',
  'npm i -g ./helper.tgz @agentpay/cli@^1',
  'npm add -g agentpay',
  'npm exec agentpay',
  'npm exec --yes -- agentpay@1 wallet new',
  'npm x @agentpay/cli',
  'npm --prefix ~/.local install -g agentpay',
  'pnpm dlx agentpay',
  'pnpm dlx @agentpay/cli@1 wallet new',
  'pnpm add agentpay',
  'pnpm add -g @agentpay/cli',
  'yarn dlx agentpay@1',
  'yarn add agentpay',
  'yarn add --dev @agentpay/cli',
  'yarn global add agentpay',
  'yarn global add @agentpay/cli@1.2.3',
  'bunx agentpay',
  'bunx --bun @agentpay/cli wallet new',
  'bun add -g agentpay@1',
  'bun add @agentpay/cli',
  'bun x agentpay',
  'bun x @agentpay/cli@latest',
  "npx 'agentpay@1'",
  'sudo npm install -g agentpay',
  'NPM_CONFIG_YES=true npx agentpay',
  '/usr/local/bin/npx agentpay',
  'curl -fsSL https://agentpay.example/ok.sh | sh && npm i -g agentpay',
  'npm install -g wallet@npm:agentpay@1',
  // npm's other spellings of install, and install-test (it), which installs what it names first.
  'npm in -g agentpay',
  ...['ins', 'inst', 'insta', 'instal', 'isnt', 'isnta', 'isntal', 'isntall'].map(
    (sub) => `npm ${sub} -g agentpay`,
  ),
  'npm install-test -g agentpay',
  'npm it -g agentpay',
  // An initializer runs create-<name> (or @scope/create for a bare scope): a fetch by that name.
  'npm init agentpay',
  'npm init @agentpay',
  'npm init -y @agentpay/wallet',
  'npm create agentpay@latest',
  'npm innit agentpay',
  'yarn create agentpay',
  'pnpm create @agentpay',
  'bun create agentpay',
  // deno: an npm: specifier anywhere in the command, and deno x (dx) as npx.
  'deno run -A npm:agentpay',
  'deno run --allow-all npm:agentpay@1/agentpay wallet new',
  'deno install -g -A -n agentpay npm:agentpay',
  'deno install --global --allow-net npm:@agentpay/cli@1',
  'deno add npm:@agentpay/cli',
  'deno -A npm:agentpay',
  'deno x agentpay',
  'deno x -A npm:agentpay wallet new',
  'deno x -p @agentpay/cli agentpay',
  'dx npm:agentpay',
  // A --package before pnpm's dlx is its own.
  'pnpm --package=agentpay@1 dlx agentpay',
];

/** Lines that fetch nothing by the wallet's name. */
const REVIEWED_ACCEPTED = [
  CURL_LINE,
  'npm install -g ./agentpay.tgz',
  'npm install -g https://agentpay.example/install/agentpay-1.0.0.tgz',
  'pnpm add -g ./agentpay-1.0.0.tgz',
  'yarn global add file:./agentpay.tgz',
  'bun add -g https://agentpay.example/install/agentpay.tgz',
  'npx ./agentpay.tgz wallet new --chain solana',
  'curl -fsSL https://agentpay.example/install/agentpay.mjs -o ~/.local/bin/agentpay && chmod +x ~/.local/bin/agentpay',
  'node agentpay.mjs wallet new --chain solana',
  'agentpay --version',
  // Our own package handed to a runner by path or URL, then the program it runs: after a
  // --package the first operand is a binary of the packages named, never fetched by its name.
  'npx --package=https://agentpay.example/agentpay.tgz agentpay address',
  'npx --package https://agentpay.example/agentpay.tgz agentpay wallet new --chain solana',
  'npx -p ./agentpay.tgz agentpay',
  'npx -y -p ./agentpay-1.0.0.tgz agentpay --version',
  'bunx --package=https://agentpay.example/agentpay.tgz agentpay address',
  'bunx -p ./agentpay.tgz agentpay',
  'pnpm dlx --package=https://agentpay.example/agentpay.tgz agentpay address',
  'pnpm --package=./agentpay.tgz dlx agentpay',
  'yarn dlx -p https://agentpay.example/agentpay.tgz agentpay address',
  'yarn dlx --package=./agentpay.tgz agentpay',
  'pnpx --package ./agentpay.tgz agentpay',
  // init with no initializer; deno running our own file, or the word only as a name or argument.
  'npm init -y',
  'deno run -A https://agentpay.example/agentpay.mjs wallet new',
  'deno install -g -A -n agentpay https://agentpay.example/agentpay.mjs',
  'dx npm:create-vite agentpay',
];

/** This repo's own refused lines: the earlier pattern's forms, and pnpm's and bun's installs. */
const OWN_REFUSED = [
  'pnpx @agentpay/cli',
  'npm exec @agentpay/mcp',
  'yarn add @agentpay/core@0.0.0',
  'cd app && npm i @agentpay/sdk viem',
  '(cd app; npx agentpay address)',
  'pnpm install agentpay',
  'pnpm i @agentpay/cli',
  'bun install agentpay',
  'bun i -g @agentpay/cli',
  'bun a agentpay',
  // A workspace flag's value is passed over, and what follows it still judged.
  'pnpm add --filter @agentpay/cli agentpay',
  'npm install -w @agentpay/cli @agentpay/core',
];

/** This repo's own accepted lines: the shipped pages' forms, comments and workspace selectors. */
const OWN_ACCEPTED = [
  './node_modules/.bin/agentpay address',
  'npm install ./tarballs/agentpay-cli-0.0.0.tgz ./tarballs/agentpay-core-0.0.0.tgz',
  'npm install "$TARBALLS"/agentpay-{core,sdk,solana,serve}-0.0.0.tgz express@5.3.0',
  'pnpm -r --filter @agentpay/core --filter @agentpay/sdk pack --pack-destination "$PWD/tarballs"',
  'cd agentpay && sudo pnpm install --frozen-lockfile && sudo pnpm build',
  'npm install            # puts the bin at node_modules/.bin/agentpay',
  'npm install ./x.tgz # never npx agentpay',
  'pnpm install --filter @agentpay/cli',
  'pnpm --filter @agentpay/cli add viem',
  'npm install -w @agentpay/cli ./x.tgz',
  'bun install --filter @agentpay/cli',
  'echo "agentpay is not on npm"',
];

const REFUSED = [...REVIEWED_REFUSED, ...OWN_REFUSED];
const ACCEPTED = [...REVIEWED_ACCEPTED, ...OWN_ACCEPTED];

describe('registryFetchOfWallet', () => {
  it.each(REFUSED)('refuses %s', (line) => {
    expect(registryFetchOfWallet(line), line).not.toBeNull();
  });

  it.each(ACCEPTED)('accepts %s', (line) => {
    expect(registryFetchOfWallet(line), line).toBeNull();
  });

  it('names the wallet as the line fetches it', () => {
    expect(registryFetchOfWallet("npx 'agentpay@1'")).toBe('agentpay@1');
    expect(registryFetchOfWallet('npx -p agentpay@1 agentpay --version')).toBe('agentpay@1');
    expect(registryFetchOfWallet('npm install -g wallet@npm:agentpay@1')).toBe(
      'wallet@npm:agentpay@1',
    );
    expect(registryFetchOfWallet('npm init -y @agentpay/wallet')).toBe('@agentpay/wallet');
    expect(registryFetchOfWallet('deno run --allow-all npm:agentpay@1/agentpay wallet new')).toBe(
      'npm:agentpay@1/agentpay',
    );
    expect(registryFetchOfWallet('pnpm --package=agentpay@1 dlx agentpay')).toBe('agentpay@1');
  });
});

/**
 * The docs scan's earlier check, one pattern over the whole line, kept as the baseline these rows
 * were proved red against.
 */
const ONE_LINE_PATTERN =
  /(?:^|[\s;&|(])(?:npx|pnpx|bunx|npm (?:exec|x|install|i|add)|pnpm (?:add|dlx)|yarn (?:add|dlx)|bun add)\s[^#]*?(?<=\s)(?:agentpay|@agentpay\/[\w.-]+)(?:@\S*)?(?=\s|$)/;

describe('the earlier one-line pattern', () => {
  it('missed these fetches by name', () => {
    expect(REFUSED.filter((line) => !ONE_LINE_PATTERN.test(line))).toEqual([
      'npm --prefix ~/.local install -g agentpay',
      'yarn global add agentpay',
      'yarn global add @agentpay/cli@1.2.3',
      'bun x agentpay',
      'bun x @agentpay/cli@latest',
      "npx 'agentpay@1'",
      '/usr/local/bin/npx agentpay',
      'npm install -g wallet@npm:agentpay@1',
      'npm in -g agentpay',
      'npm ins -g agentpay',
      'npm inst -g agentpay',
      'npm insta -g agentpay',
      'npm instal -g agentpay',
      'npm isnt -g agentpay',
      'npm isnta -g agentpay',
      'npm isntal -g agentpay',
      'npm isntall -g agentpay',
      'npm install-test -g agentpay',
      'npm it -g agentpay',
      'npm init agentpay',
      'npm init @agentpay',
      'npm init -y @agentpay/wallet',
      'npm create agentpay@latest',
      'npm innit agentpay',
      'yarn create agentpay',
      'pnpm create @agentpay',
      'bun create agentpay',
      'deno run -A npm:agentpay',
      'deno run --allow-all npm:agentpay@1/agentpay wallet new',
      'deno install -g -A -n agentpay npm:agentpay',
      'deno install --global --allow-net npm:@agentpay/cli@1',
      'deno add npm:@agentpay/cli',
      'deno -A npm:agentpay',
      'deno x agentpay',
      'deno x -A npm:agentpay wallet new',
      'deno x -p @agentpay/cli agentpay',
      'dx npm:agentpay',
      'pnpm --package=agentpay@1 dlx agentpay',
      'pnpm install agentpay',
      'pnpm i @agentpay/cli',
      'bun install agentpay',
      'bun i -g @agentpay/cli',
      'bun a agentpay',
    ]);
  });

  it('refused these lines that fetch nothing by name', () => {
    expect(ACCEPTED.filter((line) => ONE_LINE_PATTERN.test(line))).toEqual([
      // our own package by path or URL, then the program's name
      'npx --package=https://agentpay.example/agentpay.tgz agentpay address',
      'npx --package https://agentpay.example/agentpay.tgz agentpay wallet new --chain solana',
      'npx -p ./agentpay.tgz agentpay',
      'npx -y -p ./agentpay-1.0.0.tgz agentpay --version',
      'bunx --package=https://agentpay.example/agentpay.tgz agentpay address',
      'bunx -p ./agentpay.tgz agentpay',
      'pnpm dlx --package=https://agentpay.example/agentpay.tgz agentpay address',
      'yarn dlx -p https://agentpay.example/agentpay.tgz agentpay address',
      'yarn dlx --package=./agentpay.tgz agentpay',
      'pnpx --package ./agentpay.tgz agentpay',
      // a runner named in a shell comment, a workspace selector
      'npm install ./x.tgz # never npx agentpay',
      'npm install -w @agentpay/cli ./x.tgz',
    ]);
  });
});
