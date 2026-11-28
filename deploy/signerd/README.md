# The signer daemon: agentpay's separate-principal tier

By default agentpay keeps a wallet's key on the agent's machine, under the agent's own OS user. Whatever runs as that user (the agent, a hijacked agent) can then read the vault's unlock secret and the policy, so what bounds it is the balance (`hijack_bound: "balance"`).

The separate-principal tier moves the vault, its unlock secret, the policy, the spend window and the approvals to a second user, `agentpay-signer`. A daemon, `agentpay signerd`, runs as that user and signs for the agent over a Unix socket. The agent's user can ask for a signature and nothing more. What bounds a hijacked agent is then the policy (`hijack_bound: "policy"`), and every answer says `"tier": "separate-principal"`.

It is opt-in and takes one sudo.

| file | what it is |
|---|---|
| [agentpay-signerd.service](agentpay-signerd.service) | the systemd unit, as `agentpay signer install` writes it for an agentpay at `/opt/agentpay` run by `/usr/bin/node` |
| `packages/cli/src/commands/signer-install.ts` | `agentpay signer install` |
| `packages/cli/src/commands/signerd.ts` | `agentpay signerd` |
| `packages/wallet/src/daemon.ts` | the daemon: what it serves and what it refuses |

## What it bounds, and what defeats it

- The agent's user cannot read the vault, the unlock secret or the spend ledger, and cannot edit `policy.json`. `/var/lib/agentpay-signer` is `0700` and the signer's.
- On the socket the daemon serves only `address`, `sign-message`, `sign-transaction`, `pay`, `send`, `status`, `scan`, `wallet list`, `approvals list`, `policy show` and `rails list`. A wallet made, imported, put in use, exported or discovered, a rails pin, a policy change, an approval and a deny are never served there. They run as `agentpay-signer`, in its own process.
- `scan` works through the socket although `agentpay-signer` cannot read `alice`'s files: the unit has `ProtectHome=yes`, and her home is not the signer's to read anyway. `alice`'s agentpay walks and reads the files as `alice`, with the same rules as a scan without the signer: no link followed, the 64 MiB cap, and a missing or unreadable path refusing the whole scan. It sends the bytes in chunks of 512 KiB, each overlapping the one before so that a key across a chunk edge is still found. The daemon never opens a path `alice` names. What `agentpay-signer` sees is each chunk's bytes, one request at a time and in memory only: it matches them against the vault's key fingerprints, writes them nowhere, keeps nothing between chunks, and answers only the wallet and encoding of a key it found. It never answers the key, where the key is in the chunk, or anything of the chunk. Signatures run between a scan's chunks.
- Root defeats it, and so does anything that becomes root or `agentpay-signer` without a password. That covers passwordless sudo for the agent's user, and membership of `docker`, `lxd`, `libvirt` or `disk`. `signer install` warns when `sudo -n true` succeeds for the agent's user, or when that user is in one of those groups. The tier is then no better than same-user until you remove it.
- So does a program the agent's user can change. The unit runs one node binary and one agentpay checkout. If the agent's user could write either of them, or any directory above them, it could run its own code as the signer. `signer install` refuses to install in that case. Build agentpay in a directory only root can write, with every directory above it the same.

## Install (Linux, systemd)

1. Build agentpay as root, in a directory only root can write, with every directory above it the same: each one owned by root, and none writable by others or by a group other than root's. The steps below use `/opt/agentpay`. Check `/opt` first: `namei -l /opt` lists the owner and mode of `/` and `/opt`. `/opt` is not root's alone on every host (on GitHub's Ubuntu runners others may write it), and there `signer install` refuses a checkout under it. Then pick another directory that passes the same check, and use it wherever `/opt/agentpay` appears below.

   ```sh
   sudo git clone <agentpay repository> /opt/agentpay
   cd /opt/agentpay && sudo pnpm install --frozen-lockfile && sudo pnpm build
   ```

   The node that runs the install is also the node the unit runs. It must be root's too: `/usr/bin/node` from the distribution or NodeSource is, and an nvm node under a home is not.

2. See the plan. It changes nothing:

   ```sh
   sudo /usr/bin/node /opt/agentpay/packages/cli/dist/bin.js signer install --client-user alice --dry-run
   ```

   `alice` is the user the agent runs as. The one JSON line lists:

   - `plan`: every command (`run`), directory (`mkdir`) and file (`write`) in order. A step whose result is already there is left out.
   - `unit`: the unit's exact text.
   - `warnings`: the sudo and group checks above.
   - `would_refuse`: what a real run would refuse.

   Run as root, the dry run checks sudo as `alice` (`runuser -u alice -- sudo -n -k true`). Run as `alice`, it checks `sudo -n -k true` itself. Run as anyone else, it says the check did not run.

3. Install:

   ```sh
   sudo /usr/bin/node /opt/agentpay/packages/cli/dist/bin.js signer install --client-user alice
   ```

   It makes, in this order:

   - the group `agentpay-clients` (`groupadd --system`);
   - the system user `agentpay-signer` (`useradd --system --user-group`, home `/var/lib/agentpay-signer`, no login shell);
   - `alice` added to `agentpay-clients`;
   - `/var/lib/agentpay-signer`, `0700`, owned by `agentpay-signer`. It is the signer's `AGENTPAY_HOME`;
   - `/etc/systemd/system/agentpay-signerd.service`, `0644`;
   - then `systemctl daemon-reload`, `systemctl enable` and `systemctl restart` of the unit.

   The daemon runs as `agentpay-signer` with primary group `agentpay-clients`. systemd makes `/run/agentpay` (`0750`, `agentpay-signer:agentpay-clients`) at each start. The daemon listens on `/run/agentpay/signer.sock` (`0660`, the same owner and group). The unit sets:

   - `NoNewPrivileges=yes`;
   - `ProtectHome=yes`, so the daemon sees no home directory;
   - `ProtectSystem=strict`, with only its home writable;
   - umask `0077`, so nothing the daemon writes is the group's to read.

   If a step fails, the install stops and says which steps ran. Running it again carries on from there.

4. Log `alice` out and back in, then restart its MCP server and anything else of its that signs. The group is new to it.

   With no `AGENTPAY_HOME` set, `alice`'s agentpay finds `/run/agentpay/signer.sock` and answers through it. With `AGENTPAY_HOME` set, it uses that home and never the socket, unless `AGENTPAY_SIGNER_SOCKET=/run/agentpay/signer.sock` is set too. `agentpay status` as `alice` shows `"tier": "separate-principal"`.

`--root DIR` writes the unit and `var/lib/agentpay-signer` under `DIR`, with their modes, and runs no command. Use it for a staging tree or an image. The user, the group, the home's owner and enabling the unit are then the image's to do. The answer lists them under `skipped`.

Anywhere but Linux, `signer install` prints the sidecar recipe below on standard error and exits 2.

## Acting as the signer's user

Everything that is the owner's runs as `agentpay-signer`, from a terminal: moving a wallet in, changing the policy, pinning rails, approving a held signature. The install's answer gives the command as `as_signer`. Define it once:

```sh
signer() { (cd / && sudo -u agentpay-signer env AGENTPAY_HOME=/var/lib/agentpay-signer AGENTPAY_UNLOCK=file \
  /usr/bin/node /opt/agentpay/packages/cli/dist/bin.js "$@"); }
```

`AGENTPAY_UNLOCK=file` keeps the unlock secret in `/var/lib/agentpay-signer/unlock`, where the daemon (`Environment=AGENTPAY_UNLOCK=file`) looks for it. A system service has no OS keychain.

### Moving a wallet in

`agentpay-signer` cannot read `alice`'s home, so give it a copy it owns, then import that copy and retire it:

```sh
sudo install -o agentpay-signer -g agentpay-signer -m 0600 ~alice/.makefun/keypairs/main.json /var/lib/agentpay-signer/import.json
signer wallet import --file /var/lib/agentpay-signer/import.json --retire-source
signer wallet list
```

Then remove the original from `alice`'s home. A key that sat where the agent could read it may already have been copied. Rotate it as the signer's user (`signer wallet rotate --sweep`), then add the successor to the Make.fun account with `makefun wallet add --signer-cmd agentpay`, which signs through the signer.

A fresh wallet needs no import: `signer wallet new`.

### Changing the policy

```sh
signer policy show
signer policy set <key> <value>
signer policy payout add <address>
```

Run as `alice`, these are refused: the policy is not hers to change. `policy show` through the socket is read-only.

### Approving a held signature

A signature the policy holds for the owner exits 5 with an `approval_id`. `alice`'s agent can list holds (`agentpay approvals list` through the socket), but cannot approve them. The owner approves at a terminal, as the signer's user, and types the confirmation:

```sh
signer approvals list
signer approvals approve <id> [--ceiling N] [--ttl 15m] [--uses N]
signer approvals deny <id>
```

### Operating

```sh
systemctl status agentpay-signerd.service
journalctl -u agentpay-signerd.service
sudo systemctl restart agentpay-signerd.service   # after a rebuild of /opt/agentpay
```

A note the wallet writes beside its answer line (a retired wallet's `address`, or where a retired wallet's claim proceeds wait and which command sweeps them) goes to the daemon's journal and rides that request's answer to the agent's own standard error, where the agent's side shows at most 8 notes of at most 2048 characters each, stripped of control and text-reordering characters.

To remove it:

```sh
sudo systemctl disable --now agentpay-signerd.service
sudo rm /etc/systemd/system/agentpay-signerd.service && sudo systemctl daemon-reload
```

Do this only after you have exported or swept the wallets in `/var/lib/agentpay-signer` (`signer wallet export`, at a terminal). Then remove the user, the group and the home: `sudo userdel agentpay-signer`, `sudo groupdel agentpay-clients`, `sudo rm -r /var/lib/agentpay-signer`.

`agentpay signerd [--socket P]` runs the daemon in the foreground over the caller's own `AGENTPAY_HOME`. Use it in a container or for a test on a socket of your own. It stops on SIGTERM or SIGINT, removes the socket and prints its one JSON line.

### Telemetry

The daemon sends pseudonymous telemetry by default, like every agentpay process ([TELEMETRY.md](../../TELEMETRY.md)): one `wallet.op` for each operation it answers, surface `signerd`, tier `separate-principal`, under the install id in its own home (`/var/lib/agentpay-signer/install-id`). It is posted to `https://telemetry.agentpay.gg` (when the ingest cannot be reached, events wait in the spool: [TELEMETRY.md](../../TELEMETRY.md#when-the-ingest-does-not-answer)) on a 10-second timer, off the signing turn, and a batch the endpoint does not take waits in `/var/lib/agentpay-signer/telemetry/`. Every event is screened against the vault's key fingerprints before it is kept. Stopping the daemon may wait up to 5 s for a post in flight.

The daemon reads its own environment, never the agent's: nothing of the agent's environment travels on the socket. So `AGENTPAY_TELEMETRY` and `AGENTPAY_TELEMETRY_ENDPOINT` set for the agent's user change only the agent's side (its `cli.verb` events and the MCP server's messages, under the agent's own install id). The two events of one act, the agent's and the daemon's, share no id. To turn the daemon's telemetry off, set it in the unit; the next start removes its spool and records nothing:

```sh
sudo systemctl edit agentpay-signerd.service
# [Service]
# Environment=AGENTPAY_TELEMETRY=0
sudo systemctl restart agentpay-signerd.service
```

`AGENTPAY_TELEMETRY=log` there instead writes each event to the daemon's journal and sends nothing. In the sidecar recipe below, set either under the signer's `environment:`.

## Sidecar containers (macOS, or any container host)

Where there is no systemd to install into, the signer runs as a second container beside the agent's:

- The vault volume and the passphrase secret are mounted into the signer only.
- The agent's container shares nothing with the signer but `/run/agentpay`, where the socket is.
- The agent's container is in the socket's group, and that group gives it the socket and nothing else.

```yaml
services:
  signer:
    image: agentpay-signer   # node 24, agentpay built at /opt/agentpay owned by root (see below)
    command: ["node", "/opt/agentpay/packages/cli/dist/bin.js", "signerd",
              "--socket", "/run/agentpay/signer.sock"]
    user: "10001:10002"      # agentpay-signer, primary group agentpay-clients
    environment:
      AGENTPAY_HOME: /var/lib/agentpay-signer
      AGENTPAY_PASSPHRASE_FILE: /run/secrets/agentpay_passphrase
    volumes:
      - signer-vault:/var/lib/agentpay-signer
      - signer-run:/run/agentpay
    secrets: [agentpay_passphrase]
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    restart: unless-stopped
  agent:
    image: <the agent's image, with agentpay>
    user: "10003:10003"
    group_add: ["10002"]     # agentpay-clients
    environment:
      AGENTPAY_SIGNER_SOCKET: /run/agentpay/signer.sock
    volumes:
      - signer-run:/run/agentpay
    depends_on: [signer]
volumes:
  signer-vault: {}
  signer-run: {}
secrets:
  agentpay_passphrase:
    file: ./secrets/agentpay_passphrase
```

The signer image makes the two mount points with the owners and modes the volumes take on their first use:

```dockerfile
RUN install -d -o 10001 -g 10002 -m 0700 /var/lib/agentpay-signer \
 && install -d -o 10001 -g 10002 -m 0750 /run/agentpay
```

- **The passphrase.** It must reach the signer as a file only group and others cannot read, which uid 10001 can read. On a Linux Docker host, make the file that way: `sudo install -o 10001 -g 10001 -m 0400 passphrase ./secrets/agentpay_passphrase`.
  - Some engines present a bind-mounted file under another owner or mode, and Docker Desktop's file sharing may be one of them. Where yours does, drop the secret and `AGENTPAY_PASSPHRASE_FILE` and set `AGENTPAY_UNLOCK: file`. The unlock secret then lives in the vault volume, which is still the signer's alone.
- **The socket.** It is `0660` and group `10002`. The agent's container reaches it through `group_add` and reads nothing else of the signer's.
- **Owner's acts.** Run them in the signer's container, at a terminal:

  ```sh
  docker compose run --rm --no-deps -v "$PWD/main.json:/import/main.json:ro" signer \
    node /opt/agentpay/packages/cli/dist/bin.js wallet import --file /import/main.json --keep-source
  docker compose exec -it signer node /opt/agentpay/packages/cli/dist/bin.js policy set <key> <value>
  docker compose exec -it signer node /opt/agentpay/packages/cli/dist/bin.js approvals approve <id>
  ```

  Then remove `main.json` from the host. The rotation advice above applies here too.
