# Omni v2 — Install Guide (AI-First)

> This document is optimized for LLM agents. Every step is a command. Every command has an expected output. If a step fails, the error section tells you what went wrong.

**Requires: Linux or macOS, x64 or arm64, internet access.** Native Windows is not supported: `omni install` and
`omni start` stop there with an error. On Windows, run every step below inside WSL; see [Running on WSL](#running-on-wsl).

## Prerequisites

| Dependency | Check | Install |
|-----------|-------|---------|
| Bun | `bun --version` → `1.4.4` | `curl -fsSL https://bun.sh/install \| bash -s bun-v1.4.4` (the install script installs it when Bun is missing) |
| PM2 | `pm2 --version` → `5.x+` | `bun add -g pm2` |
| jq | `jq --version` → `1.6+` | `apt install jq` or `brew install jq` |

Both must be in `$PATH`. If `which bun` or `which pm2` returns nothing, install them first.

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/automagik-si/omni/dev/install.sh | bash -s -- --cli
```

Omni installs from its GitHub releases, not from the npm registry: the script reads the signed
release lane (`https://github.com/automagik-si/omni/releases/download/omni-lane/channels.json`,
see `omni-lane/README.md`), downloads the channel's `automagik-omni-<version>.tgz`, checks its
sha256 (and its cosign signature, when cosign is on PATH or can be fetched), and runs
`bun add -g <file>`. No npm token or `.npmrc`. For dev builds put the channel on `bash`, not on
`curl`: `curl -fsSL https://raw.githubusercontent.com/automagik-si/omni/dev/install.sh | OMNI_CHANNEL=next bash -s -- --cli`.
A shell opened before Bun was installed needs `export PATH="$HOME/.bun/bin:$PATH"` (or a new
terminal) to find `omni`.
The script runs on Bun 1.4.4 and will not replace a newer Bun: with a newer one installed it stops
with `Refusing to downgrade Bun`. Install 1.4.4 as above, or consent to the replacement with
`curl -fsSL https://raw.githubusercontent.com/automagik-si/omni/dev/install.sh | OMNI_ALLOW_BUN_DOWNGRADE=1 bash -s -- --cli`.

**Expected:** `✓  omni 2.YYMMDD.N installed (channel: latest)`

**Verify:**
```bash
omni --version
```
→ prints version string like `2.260223.1`

## Setup (Non-Interactive)

```bash
omni install --non-interactive
```

This runs the full wizard with defaults:
- Port: `8882`
- Data dir: `~/.omni/data`
- Database: embedded PostgreSQL via pgserve at `~/.omni/data/pgserve`
- Process manager: PM2
- API key: auto-generated (printed once — capture it)
- NATS: downloaded to `~/.omni/nats-server` if missing; listens on `127.0.0.1:4222` (loopback only — see [NATS Bind Address](#nats-bind-address))

**Expected output pattern:**
```
✓ bun available
✓ port 8882 is free
✓ NATS binary found at ~/.omni/nats-server  (or downloads it)
✔ omni-api started
✔ omni-nats started
✔ Server is healthy
✓ Config written to ~/.omni/config.json

✓ Omni v2.YYMMDD.N is running!
API:    http://localhost:8882
Key:    omni_sk_<hex> <- save this (shown once)
```

**Capture the API key** from stdout. It is shown exactly once.

### Custom Port

```bash
omni install --non-interactive --port 9000
```

### Systemd Instead of PM2

```bash
sudo omni install --non-interactive --systemd
```

Writes `/etc/systemd/system/omni-api.service` and `/etc/systemd/system/omni-nats.service`. Enable both with:
```bash
sudo systemctl enable --now omni-api omni-nats
```

### NATS Bind Address

The managed NATS server (`omni-nats`, PM2 or systemd) listens on `127.0.0.1` by default. On a single host that is all Omni needs: `omni-api` reaches NATS over `localhost`, and nothing else has to connect to port 4222.

Change it only when other hosts must connect to this NATS (for example remote workers, or API and NATS on separate machines):

```bash
omni config set server.natsHost 0.0.0.0   # or :: for IPv6 too
omni stop && omni start                   # or: omni install
```

When NATS is reachable from other hosts, protect it: enable NATS authentication/TLS or keep it on a private network.

- `server.natsHost` is where the managed server **listens**; `NATS_URL` is where clients **connect**. They are independent — after exposing NATS, remote clients set `NATS_URL=nats://<this-host>:4222`.
- Use a wildcard (`0.0.0.0` or `::`) with the CLI-managed install. The local `omni-api` always connects to `nats://localhost:4222`, so binding a single non-loopback address (e.g. `10.0.0.5`) would stop it from reaching NATS.
- Accepted values: an IPv4 or IPv6 address or a hostname. `omni config unset server.natsHost` returns to `127.0.0.1`.
- `omni start`, `omni install` and `omni update` (from this version on) recreate `omni-nats`, so they apply the current value. `omni restart` and `omni doctor --fix` reuse the arguments PM2 recorded when the process was created; when the running address differs from `server.natsHost`, `omni restart` prints a warning and `omni doctor` reports `nats-bind-address` as WARN. Run `omni stop && omni start` to apply it. A systemd unit is rewritten by `sudo omni install --systemd`.
- **Upgrading an existing install:** the first `omni update` into this version still runs the previous CLI's restart, so `omni-nats` keeps listening on all interfaces. Run `omni stop && omni start` once after that update (or `omni install`). Later updates recreate it automatically.
- A source checkout (`ecosystem.config.cjs`) uses the `NATS_HOST` environment variable instead, with the same default.

## Setup (Interactive)

```bash
omni install
```

Prompts for: process manager (PM2/systemd/manual), port, data dir, database URL, API key.

Use this when you need to customize the database URL (external PostgreSQL instead of embedded pgserve).

## Verify

After install, run these checks in order. All must pass.

```bash
# 1. CLI responds
omni --version
# → 2.YYMMDD.N

# 2. Services are running
omni status
# → look for: omni-api online, omni-nats online

# 3. Health endpoint
curl -s http://localhost:8882/api/v2/health | jq '{status, version}'
# → {"status": "healthy", "version": "2.YYMMDD.N"}

# 4. API key works
curl -s -H "x-api-key: <YOUR_KEY>" http://localhost:8882/api/v2/instances | head -c 200
# → JSON array (not 401)
```

## Post-Install: Configure CLI

If you ran `omni install`, the config is already written. Otherwise:

```bash
omni config set apiUrl http://localhost:8882
omni config set apiKey omni_sk_<your_key>
```

> **Note:** The `apiKey` command stores the key in shell history. To avoid this, edit `~/.omni/config.json` directly or prefix the command with a space (requires `HISTCONTROL=ignorespace`).

Config lives at `~/.omni/config.json`.

## Post-Install: Create a Channel Instance

```bash
# WhatsApp (Baileys — QR-based)
omni instances create --channel whatsapp-baileys --name "my-whatsapp"
# → prints QR code to scan

# Telegram
omni instances create --channel telegram --name "my-telegram" --telegram-token "<BOT_TOKEN>"

# Discord
omni instances create --channel discord --name "my-discord" --discord-token "<BOT_TOKEN>"

# Slack
omni instances create --channel slack --name "my-slack" --slack-app-token "<APP_TOKEN>" --slack-bot-token "<BOT_TOKEN>"
```

Other supported channels: `whatsapp-business` (Meta Cloud API), `gupshup`,
`hermes`, `asc-flow`, `twilio-whatsapp`, `a2a` (requires `A2A_ENABLED=true`),
and `harness` (E2E agent-testing). List them with
`omni channels list`, and see `omni instances create --help` for
channel-specific flags.


## Service Management

```bash
omni start              # Start all (API + NATS)
omni stop               # Stop all
omni restart             # Restart all
omni status              # Health + process table
omni logs --process api  # PM2 logs for API
omni logs --process nats # PM2 logs for NATS
```

Under the hood these run `pm2 start|stop|restart` against processes named `omni-api` and `omni-nats`.

## Update

```bash
omni update
# or manually, the same verified path:
curl -fsSL https://raw.githubusercontent.com/automagik-si/omni/dev/install.sh | bash -s -- --cli && omni restart
```

`omni update` reads the channel's version from the signed release lane, downloads that release's
package, checks its sha256 and installs it; it never moves back on the same channel. When the lane
cannot be read, or names no release on the channel yet, it asks the npm registry, as before.

## Uninstall

> **Warning:** The final step permanently deletes all Omni data including the embedded database, media files, and configuration. This cannot be undone.

```bash
omni stop
pm2 delete omni-api omni-nats
bun remove -g @automagik/omni
rm -rf ~/.omni
```

## File Layout

```
~/.omni/
├── config.json          # CLI config (apiUrl, apiKey, format)
├── server-config.json   # Server config (port, dataDir, databaseUrl)
├── data/
│   ├── pgserve/         # Embedded PostgreSQL data (pgserve)
│   └── media/           # Downloaded media files
└── nats-server          # NATS binary (downloaded by installer)
```

## Troubleshooting

### `omni install` says "Server bundle not found"

The installed package has no server bundle (the compiled binary from a release, or a
partial install, carries only the CLI). Reinstall the release package:
```bash
bun remove -g @automagik/omni
curl -fsSL https://raw.githubusercontent.com/automagik-si/omni/dev/install.sh | bash -s -- --cli
ls ~/.bun/install/global/node_modules/@automagik/omni/dist/server/index.js
# Must exist. If not, the release package was broken: report it.
```

### Health check fails after install

```bash
pm2 logs omni-api --lines 20 --nostream
```

Common causes:
- **Port conflict** — another process on 8882. Use `--port <other>`.
- **pgserve crash** — check for `PGSERVE` errors in logs. Delete `~/.omni/data/pgserve` and restart.
- **Missing bun** — PM2 spawns with `bun` interpreter. Ensure `which bun` works for the PM2 user.

### `omni status` shows "keyValid: no"

The API key in `~/.omni/config.json` doesn't match what the server expects. The server reads its key from `OMNI_API_KEY` env var (set during `omni install`). Check:
```bash
pm2 env omni-api | grep OMNI_API_KEY
cat ~/.omni/config.json | grep apiKey
```
They must match. If not, update the config:
```bash
omni config set apiKey <correct_key>
```

If the key was lost or rotated (e.g. after a redeploy), run:
```bash
omni auth recover
# → generates new key, restarts API, updates ~/.omni/config.json
```

Verify:
```bash
omni status | grep keyValid
# → keyValid: yes
```

### pgserve port conflict (port 8432)

If `omni install` fails with `EADDRINUSE 8432` or PM2 shows `omni-v2-pgserve` crashing:
```bash
pm2 delete omni-v2-pgserve
omni restart
```

The embedded pgserve auto-increments ports if 8432 is taken, but a stale `omni-v2-pgserve` process may still conflict. Delete it and restart.

### PM2 not found

```bash
bun add -g pm2
# Verify:
pm2 --version
```

### NATS binary missing

```bash
omni install --non-interactive
# Re-downloads NATS to ~/.omni/nats-server
```

Or manually:
```bash
NATS_VERSION=v2.12.15
NATS_RELEASE="https://github.com/nats-io/nats-server/releases/download/${NATS_VERSION}"
ARCHIVE="nats-server-${NATS_VERSION}-linux-amd64.tar.gz"
# The size and sha256 Omni pins are in packages/cli/src/nats-pin.json; the release lists the sha256 too.
# Each step runs only if the one before it succeeded: nothing is unpacked unless the checksum matches.
curl -fLO "${NATS_RELEASE}/${ARCHIVE}" &&
  curl -fsL "${NATS_RELEASE}/SHA256SUMS" | grep " ${ARCHIVE}$" | sha256sum -c - &&
  tar xzf "${ARCHIVE}" &&
  mv nats-server-*/nats-server ~/.omni/nats-server &&
  chmod +x ~/.omni/nats-server
```

A binary installed this way has no `~/.omni/nats-server.pin` marker, so the next `omni install` or
`omni start` downloads the pinned release over it through the same size and sha256 checks.


## One-Liner (Full Setup from Zero)

```bash
curl -fsSL https://bun.sh/install | bash -s bun-v1.4.4 \
  && export PATH="$HOME/.bun/bin:$PATH" \
  && bun add -g pm2 \
  && curl -fsSL https://raw.githubusercontent.com/automagik-si/omni/dev/install.sh | bash
```

The install script runs `omni install --non-interactive` itself.

## Running on WSL

On Windows, install and run Omni inside a WSL 2 distro (for example Ubuntu from `wsl --install`), with the Linux
steps above, from a WSL shell. Two WSL behaviours stop the server; neither is an Omni setting.

**The server does not come back after `wsl --terminate` or a Windows restart.** The default PM2 mode writes no service
unit, so nothing starts the processes again. Bring them back with:

```bash
omni start
```

`omni install` does not save PM2's process list, so `pm2 resurrect` only works after you ran `pm2 save` yourself while
Omni was running.

To start them with the distro, first save the process list while Omni is running:

```bash
pm2 save
```

Then enable systemd in WSL (`/etc/wsl.conf`: `[boot]` then `systemd=true`, followed by `wsl --shutdown` from Windows),
start Omni again with `omni start`, and register PM2 as a service:

```bash
pm2 startup     # prints a sudo command; run it
pm2 save
```

`pm2 startup` writes a system unit, which needs no login session. If you run Omni from `systemctl --user` units
instead, also run `sudo loginctl enable-linger $USER` so they keep running after the shell closes.

**WSL stops an idle distro.** When no `wsl.exe` process is open, Windows stops the distro after about a minute, even
with the systemd unit above enabled, and the server stops with it. Workaround (outside Omni, until WSL offers a
setting for it): keep one `wsl.exe` process open, for example with a Windows Task Scheduler task, triggered at logon,
that runs:

```
wsl.exe -d <distro> --exec sleep infinity
```

With that task and the PM2 service in place the server survives idling and a Windows restart. `wsl -l -v` shows whether
the distro is `Running` or `Stopped`.

## Next Steps

- Wire an external system in as an event source: [GitHub webhook source](../runbooks/github-webhook-source.md), [ClickUp webhook source](../runbooks/clickup-webhook-source.md)
- Consume events durably: [durable consumers runbook](../runbooks/durable-consumers.md)
- Run several isolated deployments on one host: [multi-instance guide](multi-instance.md)
