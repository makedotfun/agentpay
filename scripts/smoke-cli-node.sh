#!/usr/bin/env bash
# The agentpay CLI's runtime floor, checked: runs the built CLI under one Node binary and exits
# non-zero on the first step that fails, naming it and its first error line.
#
#   bash scripts/smoke-cli-node.sh <node binary> <expected major> [<cli entry>...]
#
# The binary must report the major version expected (`22` in CI): a run handed another Node, by a
# resolver that fell back or a PATH that won, fails before any step instead of passing under it.
#
# Each entry defaults to both builds: the one file (packages/cli/dist-single/agentpay.mjs, from
# `node scripts/build-cli-single.mjs`) and the packaged bin (packages/cli/dist/bin.js, from
# `pnpm -r build`, run with its installed dependencies). Build them with the repository's own
# Node; this script only runs them, under the Node it is given.
#
# Per entry, in a fresh temp HOME and AGENTPAY_HOME with AGENTPAY_UNLOCK=file and nothing else
# from the caller's environment but PATH: `--version`, `wallet new --chain solana`, `address`,
# `wallet import --file` of a solana-keygen keypair file made here with node:crypto (its address
# checked), `wallet list`, `status`, `policy show`, `scan` of the folder holding that file (one
# hit expected), a second import with `--retire-source` (the sealed key signs a test, then the
# file is removed), and `sign-message` with no rails pinned (exit 6 expected: the gate loads and
# cannot explain the text). Those steps run with telemetry off (AGENTPAY_TELEMETRY=0). Then three
# with it on, as it is by default, its endpoint a closed loopback port: `address` (its event is
# spooled under the home and the flusher is started, detached); once that flusher has failed
# against the closed port and let go of its lock, `telemetry status` (the event counted, the
# failure too) and `telemetry flush` (exit 0, the event kept for a later try). So the recorder,
# the spool, the detached start and the flusher all run under this Node too. Every step must print
# exactly one JSON line on stdout. The policy's RPC and the telemetry endpoint are closed loopback ports, so no
# step reaches the network. Keys are fresh and the temp directory is removed on exit, after any
# flusher still running in it has ended.
set -euo pipefail

if (($# < 2)) || [[ ! $2 =~ ^[1-9][0-9]*$ ]]; then
  echo "usage: $0 <node binary> <expected major, e.g. 22> [<cli entry>...]" >&2
  exit 2
fi
NODE=$1
WANT_MAJOR=$2
shift 2
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
if (($# == 0)); then
  set -- "$ROOT/packages/cli/dist-single/agentpay.mjs" "$ROOT/packages/cli/dist/bin.js"
fi

NODE_VERSION=$("$NODE" --version) || {
  echo "FAIL: $NODE does not run" >&2
  exit 1
}
# `v22.12.0` -> 22. Anything else is not a Node this script was asked to check.
if [[ ! $NODE_VERSION =~ ^v([0-9]+)\. ]]; then
  echo "FAIL: $NODE --version printed '$NODE_VERSION', not a Node version" >&2
  exit 1
fi
if [[ ${BASH_REMATCH[1]} != "$WANT_MAJOR" ]]; then
  echo "FAIL: $NODE is Node $NODE_VERSION, expected major $WANT_MAJOR" >&2
  exit 1
fi

WORK=$(mktemp -d "${TMPDIR:-/tmp}/agentpay-smoke.XXXXXX")

# A flusher a run started detached may still hold its lock in a home when the script ends (a
# step failed before the wait for it): let it end before the homes go, so none outlives the
# script or writes into a removed directory. A flusher stops starting batches after 30 s.
cleanup() {
  local lock tries
  for lock in "$WORK"/home.*/.agentpay/telemetry/flush.lock; do
    tries=0
    while [[ -e $lock ]] && ((tries < 400)); do
      sleep 0.1
      tries=$((tries + 1))
    done
  done
  rm -rf "$WORK"
}
trap cleanup EXIT

# What each step's environment says of telemetry: off for the steps that check the verbs, on (as
# it is when the variable is unset) for the steps that check telemetry itself, posting only to a
# closed loopback port.
TELEMETRY_OFF=(AGENTPAY_TELEMETRY=0)
TELEMETRY_ON=(AGENTPAY_TELEMETRY_ENDPOINT=http://127.0.0.1:9)
TELEMETRY=("${TELEMETRY_OFF[@]}")

# One JSON line on stdout, its `ok` as expected; prints the line's `field` (or nothing).
# Usage: json_check <stdout file> <expected ok: true|false> [field]
json_check() {
  "$NODE" -e '
    const [file, wantOk, field] = process.argv.slice(1);
    const text = require("node:fs").readFileSync(file, "utf8");
    const lines = text.split("\n");
    if (lines.length !== 2 || lines[1] !== "") throw new Error(`stdout is not one line: ${JSON.stringify(text.slice(0, 200))}`);
    const answer = JSON.parse(lines[0]);
    if (String(answer.ok) !== wantOk) throw new Error(`ok is ${answer.ok}, expected ${wantOk}`);
    if (field) process.stdout.write(String(answer[field] ?? ""));
  ' "$@"
}

# True when the JavaScript expression holds of the JSON answer in the file (bound as `a`).
# Usage: answer_holds <stdout file> <expression>
answer_holds() {
  "$NODE" -e '
    const [file, expression] = process.argv.slice(1);
    const a = JSON.parse(require("node:fs").readFileSync(file, "utf8"));
    if (!new Function("a", `return (${expression});`)(a)) process.exit(1);
  ' "$@"
}

# Fails the entry, naming the step and what did not hold, unless the expression holds of the
# answer the step left in $WORK/out.
# Usage: expect_answer <entry label> <step name> <expression>
expect_answer() {
  if ! answer_holds "$WORK/out" "$3"; then
    echo "FAIL [$NODE_VERSION $1] $2: expected $3, got $(head -c 400 "$WORK/out")" >&2
    exit 1
  fi
}

# The number of event files telemetry holds under a home's telemetry directory: those waiting in
# spool/ and those a flusher has claimed.
# Usage: spool_files <telemetry dir>
spool_files() {
  "$NODE" -e '
    const { readdirSync } = require("node:fs");
    let files = 0;
    for (const dir of ["spool", "claim"]) {
      try {
        files += readdirSync(`${process.argv[1]}/${dir}`).filter((f) => f.endsWith(".ndjson")).length;
      } catch {
        // Not made (yet): nothing there.
      }
    }
    process.stdout.write(String(files));
  ' "$1"
}

# True once the flusher a run started has finished a try: its state counts a failure (the only
# outcome against a closed port) and it has let go of its lock.
# Usage: flusher_done <telemetry dir>
flusher_done() {
  "$NODE" -e '
    const { existsSync, readFileSync } = require("node:fs");
    const dir = process.argv[1];
    if (existsSync(`${dir}/flush.lock`)) process.exit(1);
    let failures = 0;
    try {
      failures = JSON.parse(readFileSync(`${dir}/state.json`, "utf8")).failures;
    } catch {
      // No state written yet.
    }
    process.exit(failures >= 1 ? 0 : 1);
  ' "$1"
}

# Usage: step <entry label> <name> <expected exit> <stdin file> -- <cli args...>
# Runs with the telemetry settings in $TELEMETRY. Leaves the answer's stdout in $WORK/out.
step() {
  local label=$1 name=$2 want=$3 input=$4
  shift 5
  local rc=0
  env -i PATH="$PATH" HOME="$SMOKE_HOME" AGENTPAY_HOME="$SMOKE_HOME/.agentpay" \
    AGENTPAY_UNLOCK=file TMPDIR="$WORK" "${TELEMETRY[@]}" \
    "$NODE" "$ENTRY" "$@" <"$input" >"$WORK/out" 2>"$WORK/err" || rc=$?
  local wantOk=true
  [[ $want == 0 ]] || wantOk=false
  local why=""
  if [[ $rc != "$want" ]]; then
    why="exit $rc, expected $want"
  elif ! json_check "$WORK/out" "$wantOk" >/dev/null 2>"$WORK/check"; then
    why=$(grep -m1 -E 'Error' "$WORK/check" || head -n1 "$WORK/check")
  fi
  if [[ -n $why ]]; then
    echo "FAIL [$NODE_VERSION $label] $name: $why" >&2
    local first
    first=$(grep -m1 -v '^[[:space:]]*$' "$WORK/err" || true)
    [[ -z $first ]] || echo "  first stderr line: $first" >&2
    exit 1
  fi
  echo "ok   [$NODE_VERSION $label] $name (exit $rc)"
  # A warning Node prints (an experimental API, a deprecation) is shown, never hidden.
  if grep -q -i -E 'warning' "$WORK/err"; then
    echo "     stderr: $(grep -m1 -i -E 'warning' "$WORK/err")"
  fi
}

for ENTRY in "$@"; do
  if [[ ! -f $ENTRY ]]; then
    echo "FAIL [$NODE_VERSION] $ENTRY is not built" >&2
    exit 1
  fi
  label=$(basename "$ENTRY")
  SMOKE_HOME=$(mktemp -d "$WORK/home.XXXXXX")
  keys="$SMOKE_HOME/keys"
  mkdir -p "$keys"
  : >"$WORK/empty"

  # A solana-keygen keypair file: a JSON array of the 32-byte seed then the 32-byte public key.
  # Prints the public key in base58, the address the import must answer.
  expected=$("$NODE" -e '
    const { generateKeyPairSync } = require("node:crypto");
    const { writeFileSync } = require("node:fs");
    const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
    const seed = Buffer.from(jwk.d, "base64url");
    const pub = Buffer.from(jwk.x, "base64url");
    writeFileSync(process.argv[1], `${JSON.stringify([...seed, ...pub])}\n`, { mode: 0o600 });
    const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    let n = BigInt(`0x${pub.toString("hex")}`);
    let out = "";
    while (n > 0n) { out = alphabet[Number(n % 58n)] + out; n /= 58n; }
    for (const byte of pub) { if (byte !== 0) break; out = `1${out}`; }
    process.stdout.write(out);
  ' "$keys/id.json")

  step "$label" "--version" 0 "$WORK/empty" -- --version
  step "$label" "wallet new --chain solana" 0 "$WORK/empty" -- \
    wallet new --chain solana --rpc http://127.0.0.1:9
  step "$label" "address" 0 "$WORK/empty" -- address
  step "$label" "wallet import --file" 0 "$WORK/empty" -- \
    wallet import --file "$keys/id.json" --name imported --keep-source
  got=$(json_check "$WORK/out" true address)
  if [[ $got != "$expected" ]]; then
    echo "FAIL [$NODE_VERSION $label] wallet import --file: address $got, expected $expected" >&2
    exit 1
  fi
  step "$label" "wallet list" 0 "$WORK/empty" -- wallet list
  step "$label" "status" 0 "$WORK/empty" -- status
  step "$label" "policy show" 0 "$WORK/empty" -- policy show
  step "$label" "scan" 0 "$WORK/empty" -- scan "$keys"
  hits=$("$NODE" -e '
    const a = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    process.stdout.write(String(a.clean === false && a.hits.length === 1));
  ' "$WORK/out")
  if [[ $hits != true ]]; then
    echo "FAIL [$NODE_VERSION $label] scan: expected the one key file found" >&2
    exit 1
  fi
  # A second key, imported with --retire-source: the sealed key signs a test before the source
  # is overwritten and removed, so the signing path runs under this Node too.
  mkdir -p "$keys/retire"
  "$NODE" -e '
    const { generateKeyPairSync } = require("node:crypto");
    const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
    const bytes = [...Buffer.from(jwk.d, "base64url"), ...Buffer.from(jwk.x, "base64url")];
    require("node:fs").writeFileSync(process.argv[1], `${JSON.stringify(bytes)}\n`, { mode: 0o600 });
  ' "$keys/retire/id.json"
  step "$label" "wallet import --file --retire-source (signs a test)" 0 "$WORK/empty" -- \
    wallet import --file "$keys/retire/id.json" --name retired --retire-source
  if [[ $(json_check "$WORK/out" true source) != retired || -e "$keys/retire/id.json" ]]; then
    echo "FAIL [$NODE_VERSION $label] wallet import --retire-source: the source was not retired" >&2
    exit 1
  fi
  printf 'hello from the smoke run' >"$WORK/text"
  step "$label" "sign-message (nothing pinned)" 6 "$WORK/text" -- sign-message --chain solana

  # Telemetry on. The steps above were off: they spooled nothing and started no flusher.
  tdir="$SMOKE_HOME/.agentpay/telemetry"
  if [[ $(spool_files "$tdir") != 0 || -e $tdir/state.json ]]; then
    echo "FAIL [$NODE_VERSION $label] telemetry off: something was spooled or flushed" >&2
    exit 1
  fi
  TELEMETRY=("${TELEMETRY_ON[@]}")
  step "$label" "address (telemetry on)" 0 "$WORK/empty" -- address
  # The run started the flusher, detached: it claims the event file, fails against the closed
  # port, puts the file back, counts the failure and lets go of its lock. Wait for that (bounded),
  # so the steps below see the spool at rest, the flush holds the lock itself, and no flusher is
  # left running in this home.
  tries=0
  until flusher_done "$tdir"; do
    if ((tries >= 200)); then
      echo "FAIL [$NODE_VERSION $label] address (telemetry on): the flusher it started did not finish a try in 40 s" >&2
      exit 1
    fi
    sleep 0.2
    tries=$((tries + 1))
  done
  echo "ok   [$NODE_VERSION $label] the detached flusher tried the closed port and stopped"
  if [[ $(spool_files "$tdir") == 0 ]]; then
    echo "FAIL [$NODE_VERSION $label] address (telemetry on): no event file under $tdir" >&2
    exit 1
  fi
  step "$label" "telemetry status" 0 "$WORK/empty" -- telemetry status
  expect_answer "$label" "telemetry status" \
    'a.mode === "on" && a.endpoint === "http://127.0.0.1:9" && typeof a.install === "string" && a.spool.events >= 1 && a.spool.other_release.events === 0 && a.failures >= 1 && a.next_attempt_at !== null'
  step "$label" "telemetry flush" 0 "$WORK/empty" -- telemetry flush
  expect_answer "$label" "telemetry flush" \
    'a.mode === "on" && a.posted === 0 && a.kept >= 1 && a.other_release === 0 && a.next_attempt_at !== null'
  TELEMETRY=("${TELEMETRY_OFF[@]}")
done
echo "PASS $NODE_VERSION: ${*}"
