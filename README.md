<p align="center">
  <picture>
    <img src=".github/assets/omni-header-multichannel.png" alt="Omni — One API, Every Channel" width="800" />
  </picture>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square" alt="Apache 2.0 License" /></a>
  <img src="https://img.shields.io/badge/runtime-Bun-f9f1e1?style=flat-square&logo=bun" alt="Bun" />
  <a href="https://github.com/automagik-si/omni/releases/latest"><img src="https://img.shields.io/github/v/release/automagik-si/omni?style=flat-square&color=8b5cf6" alt="Latest release" /></a>
  <img src="https://img.shields.io/badge/event%20bus-NATS%20JetStream-27AAE1?style=flat-square" alt="NATS JetStream" />
  <img src="https://img.shields.io/badge/journal-PostgreSQL-336791?style=flat-square" alt="PostgreSQL" />
</p>

<p align="center"><strong>One API, every channel.</strong></p>
<p align="center">Event-driven omnichannel messaging for WhatsApp, Discord, Slack, Telegram, and more — backed by NATS JetStream and PostgreSQL.<br/>Apache-2.0 open source, part of <a href="https://automagik.si">Automagik</a>.</p>

<p align="center">
  <a href="#install">Install</a> •
  <a href="#quick-start">Quick Start</a> •
  <a href="#channels">Channels</a> •
  <a href="#ai-agents">AI Agents</a> •
  <a href="#cli-reference">CLI</a> •
  <a href="#rest-api">API</a> •
  <a href="#sdks">SDKs</a> •
  <a href="#part-of-automagik">Automagik</a>
</p>

---

Omni connects messaging channels into one event-driven system. Every incoming or outgoing action is recorded in a PostgreSQL journal and published over NATS JetStream, giving your agents and apps one API, one identity graph, and durable event replay across channels.

## Why Omni?

| | |
|---|---|
| **One API, every channel** | Send, receive, and automate across WhatsApp, Discord, Slack, Telegram, and more through one CLI, REST API, and SDK |
| **Event-driven backbone** | Every state change lands in a total-ordered PostgreSQL journal and streams over NATS JetStream |
| **Cross-channel identity** | Resolve the same person across channels and instances |
| **Built for AI agents** | Provider bindings, response gates, debouncing, access rules, agent manifests, and event triggers |
| **Extensible** | Add custom channels with `@omni/channel-sdk` or consume via TypeScript, Go, and Python SDKs |

## Channels

| Channel | Type ID | Highlights |
|---------|---------|------------|
| **WhatsApp** (Baileys) | `whatsapp-baileys` | QR/phone pairing, media, reactions, groups, contacts, presence |
| **WhatsApp Cloud API** (Meta) | `whatsapp-business` | Embedded Signup OAuth, HSM templates, webhooks (HMAC-SHA256), media, location, reactions |
| **Discord** | `discord` | Bots, embeds, polls, buttons, threads, slash commands, voice channels |
| **Slack** | `slack` | Socket Mode or HTTP, bot & user (`xoxp`) tokens, threads, scheduled messages, pins, search |
| **Telegram** | `telegram` | Bot API, inline keyboards, groups, channels, threads, polls |
| **A2A** | `a2a` | Agent-to-agent channel integrations |
| **Gupshup** | `gupshup` | Custom Integration webhook support |
| **H3rmes** (Mutant) | `hermes` | Brazilian WhatsApp gateway — JWT auth, media, templates, interactive, Pix-ready webhooks |
| **ASC Brazil** | `asc` | Brazilian WhatsApp BSP — Cloud API mirror, Meta-format webhooks, typing indicator, templates |
| **ASC Flow** | `asc-flow` | Brazilian BSP via ASC Flow — REST callbacks, URA buttons/lists, Genesys handoff |
| **Twilio WhatsApp** | `twilio-whatsapp` | Twilio sender, webhook, and signature validation |
| **Zenvia** | `zenvia` | Zenvia WhatsApp API v2 outbound and per-instance webhook inbound |
| **Webchat** *(prototype)* | `webchat` | Browser widget over HTTP POST (in) + SSE (out), plus voice echo test over WebSocket |

Also included: **Harness** (`--channel harness`), an E2E agent-testing channel that captures outgoing messages verbatim for test assertions, and **Internal** (`internal`), an internal channel for in-process agent-to-agent routing.

## Install

```bash
# Full install (CLI + server wizard)
curl -fsSL https://raw.githubusercontent.com/automagik-si/omni/dev/install.sh | bash

# CLI only (skip local server setup)
curl -fsSL https://raw.githubusercontent.com/automagik-si/omni/dev/install.sh | bash -s -- --cli

# Full server non-interactive
curl -fsSL https://raw.githubusercontent.com/automagik-si/omni/dev/install.sh | bash -s -- --server

# Dev builds (put OMNI_CHANNEL=next on bash, not on curl)
curl -fsSL https://raw.githubusercontent.com/automagik-si/omni/dev/install.sh | OMNI_CHANNEL=next bash
```

Omni installs from signed [GitHub Releases](https://github.com/automagik-si/omni/releases) (`automagik-omni-<version>.tgz`, verified with SHA-256 and cosign when available) rather than npm. `omni update` updates the same way.

<details>
<summary>Release details, manual source setup, and migrating from @omni/cli</summary>

- **Migrating from `@omni/cli`:** Run `bun remove -g @omni/cli` first.
- **Release lane:** The installer reads the signed release lane ([`omni-lane/README.md`](omni-lane/README.md)) and installs globally with `bun add -g <file>` (Bun 1.4.4; set `OMNI_ALLOW_BUN_DOWNGRADE=1` on `bash` to allow replacing a newer Bun).
- **From a downloaded tarball:**

```bash
bun add -g ./automagik-omni-<version>.tgz
omni install              # bootstrap the local server/runtime with PM2
```

- **Connect CLI to a remote server:**

```bash
omni auth login --api-url https://your-omni-server.example.com --api-key <your-api-key>
```

- **Manual from source:**

```bash
git clone https://github.com/automagik-si/omni.git && cd omni
make setup    # install deps, create .env, start services
```

API runs at `http://localhost:8882` · Swagger docs at `/api/v2/docs` · API key is printed in the startup banner.

</details>

## Quick Start

```bash
# Authenticate (API key is printed in the startup banner)
omni auth login --api-key <your-api-key>

# WhatsApp (Baileys) — scan QR (use whatsapp-business for Meta Cloud API)
omni instances create --name "my-whatsapp" --channel whatsapp-baileys
omni instances qr <id>

# Discord — connect bot
omni instances create --name "my-discord" --channel discord --discord-token <discord-bot-token>
omni instances connect <id>

# Telegram — connect bot
omni instances create --name "my-telegram" --channel telegram --telegram-token <telegram-bot-token>
omni instances connect <id>

# Send a message (--instance is required unless defaultInstance is configured)
omni send --instance <id> --to "+15555550100" --text "Hello from Omni"

# Browse conversations
omni chats list --unread --sort unread
```

## AI Agents

Bind an agent provider to an instance so incoming messages flow through NATS to your agent and back through Omni's response gates:

```text
Message received → NATS event → Agent Dispatcher → Provider → Response gate → Channel reply
```

```bash
# Create a provider
omni providers create \
  --name "my-agent" \
  --schema webhook \
  --base-url "https://agent.example.com/webhook" \
  --api-key <provider-api-key>

# Bind it to an instance
omni instances update <id> --agent-provider <provider-id>
```

Provider schemas: `agno` · `webhook` · `ag-ui` · `claude-code` · `a2a` · `nats-genie`

| Trigger | When | Use Case |
|---------|------|----------|
| **DM** | Direct message | Always reply |
| **Mention** | @bot in group | Respond to mentions |
| **Reply** | Reply to bot's message | Continue thread |
| **Reaction** | Emoji on message | Approvals, priority, lightweight workflows |

**Built-in:** message debouncing · per-key API rate limits · access control · response gates · smart chunking · typing presence · cross-channel identity · self-chat detection

<details>
<summary>Automations & event-driven workflows</summary>

```bash
# Auto-reply
omni automations create --name "welcome" \
  --trigger "message.received" \
  --action send_message --action-config '{"text":"Got it!"}'

# Webhook on connection
omni automations create --name "notify" \
  --trigger "instance.connected" \
  --action webhook --action-config '{"url":"https://your-app.example.com/hook"}'

# Route important senders to a dedicated agent
omni automations create --name "priority-route" \
  --trigger "message.received" \
  --condition '[{"field":"from","operator":"eq","value":"<sender-id>"}]' \
  --action call_agent --agent-id "priority-handler" --provider-id <provider-id>
```

</details>

## Event Backbone

Every state change lands in a total-ordered PostgreSQL journal and is published over NATS JetStream. Filter it, trace causation chains, wait on matching events, or consume durably:

```bash
omni events list --type "message.*" --since 2h        # trailing-* glob type filters
omni events types --since 7d                          # volume, schema status, subscribers
omni events stream --pretty --exclude "custom.chat.*" # live tail
omni events trace <event-id>                          # causation chain as a tree
omni events wait --type "custom.github.*" --timeout 60  # block until matching event

# Durable named consumers — resumable cursors over the journal
omni events consumers create deploy-watcher --type "custom.github.*"
omni events follow --consumer deploy-watcher          # at-least-once, acks as it goes
```

- **Webhook sources** turn external systems into event emitters without code (HMAC-SHA256/SHA1 or token verification, idempotency templates, strict schema validation, connector heartbeat liveness). Recipes: [GitHub](docs/runbooks/github-webhook-source.md) · [ClickUp](docs/runbooks/clickup-webhook-source.md).
- **Event schemas** (`omni events schema register`) validate webhook ingress and automation `emit_event` payloads; invalid payloads dead-letter instead of entering the journal.
- **Agent manifests** (`omni agents manifest apply`, `omni agents graph`) enforce `publishes` at emission time, compile `accepts` into routing automations, and support `--transactional-emissions`.

Deep dives: [event system](docs/architecture/event-system.md) · [durable consumers](docs/runbooks/durable-consumers.md) · [agent publish governance](docs/runbooks/agent-publish-governance.md)

## Architecture

```text
┌─────────────┐  ┌─────────────┐  ┌─────────────┐  ┌─────────────┐
│  WhatsApp   │  │   Discord   │  │    Slack    │  │  Telegram   │  Channels
└──────┬──────┘  └──────┬──────┘  └──────┬──────┘  └──────┬──────┘
       └────────────────┴────────────────┴────────────────┘
                         ┌─────────▼─────────┐
                         │   NATS JetStream  │             Event bus
                         └─────────┬─────────┘
                         ┌─────────▼─────────┐
                         │     Omni Core     │             PostgreSQL journal + routing
                         └─────────┬─────────┘
              ┌────────────────────┼────────────────────┐
        ┌─────▼─────┐        ┌─────▼─────┐        ┌─────▼─────┐
        │  REST API │        │    CLI    │        │  Desktop  │ Interfaces
        └───────────┘        └───────────┘        └───────────┘
```

<details>
<summary>Monorepo structure (packages/*)</summary>

```text
packages/
├── core/                      # Events, identity, schemas
├── db/                        # Drizzle ORM + PostgreSQL
├── api/                       # Hono + REST + OpenAPI
├── cli/                       # `omni` command
├── channel-sdk/               # Plugin SDK
├── channel-whatsapp/          # WhatsApp Baileys
├── channel-whatsapp-business/ # WhatsApp Cloud API (Meta)
├── channel-discord/           # Discord
├── channel-slack/             # Slack
├── channel-telegram/          # Telegram
├── channel-gupshup/           # Gupshup
├── channel-hermes/            # H3rmes (Brazilian WhatsApp gateway)
├── channel-twilio-whatsapp/   # Twilio WhatsApp
├── channel-zenvia/            # Zenvia WhatsApp
├── channel-a2a/               # A2A channel
├── channel-asc/               # ASC Brazil
├── channel-asc-flow/          # ASC Flow
├── channel-webchat/           # Browser Webchat prototype (HTTP + SSE)
├── channel-harness/           # E2E agent-testing channel
├── channel-internal/          # In-process agent-to-agent routing
├── media-processing/          # Media sync and extraction
├── voice-client/              # Voice transport/codec library
├── audio-decode-shim/         # Audio decoding for the bundled build
├── connect/                   # Browser sign-in for an Omni and its owner
├── connector-sdk/             # Connector building blocks
├── connector-clickup/         # ClickUp connector
├── connector-github/          # GitHub connector
├── sdk/                       # TypeScript SDK
├── sdk-go/                    # Go SDK
└── sdk-python/                # Python SDK
```

</details>

## CLI Reference

<details>
<summary><strong>Core commands</strong> — send, chats, messages, instances, persons</summary>

```bash
# Send messages (--instance can be omitted only when defaultInstance is configured)
omni send --instance <id> --to "+15555550100" --text "Hello!"
omni send --instance <id> --to "+15555550100" --media ./photo.jpg --caption "Check this out"
omni send --instance <id> --to "+15555550100" --reaction "👍" --message <message-id>
omni send --instance <id> --to "+15555550100" --sticker ./sticker.webp
omni send --instance <id> --to "+15555550100" --contact --name "Example User" --phone "+15555550101"
omni send --instance <id> --to "+15555550100" --location --lat 37.7749 --lng -122.4194 --address "San Francisco"
omni send --instance <id> --to "discord-channel-id" --poll "Favorite color?" --options "Red,Blue,Green"
omni send --instance <id> --to "discord-channel-id" --embed --title "Alert" --description "Server rebooting" --color "#ff0000"
omni send --instance <id> --to "+15555550100" --presence typing

# Conversations & search
omni chats list --unread --sort unread
omni chats messages <chat-id> --limit 20
omni chats archive <chat-id>
omni chats participants <chat-id> --add "+15555550100"
omni messages search "meeting tomorrow" --instance <id> --limit 10
omni messages read --chat <chat-id> --instance <id>

# Instances (run `omni instances --help` for channel-specific commands)
omni instances list
omni instances create --name "work-whatsapp" --channel whatsapp-baileys
omni instances qr <id>
omni instances create --name "ops-slack" --channel slack --slack-bot-token <bot-token> --slack-app-token <app-token>
omni instances connect <id>
omni instances sync <id> --type all --depth 30
omni instances contacts <id> --limit 50
omni instances groups <id>

# Contact directory
omni persons search "Example User"
omni persons get <id>
omni persons presence <id>
```

</details>

<details>
<summary><strong>Management</strong> — keys, providers, automations, access, webhooks, schedule, tenants</summary>

```bash
# API keys (scopes use namespace:action, e.g. messages:*, instances:read, *)
omni keys create --name "agent-key" --scopes "messages:*,instances:read"
omni keys list --status active
omni keys revoke <id> --reason "Compromised"

# Agent providers (schemas: agno | webhook | ag-ui | claude-code | a2a | nats-genie)
omni providers create --name "webhook-agent" --schema webhook --base-url "https://agent.example.com" --api-key <provider-api-key>
omni providers list
omni providers test <id>

# Automations (actions: webhook | send_message | emit_event | log | call_agent)
omni automations create --name "Auto-reply" --trigger "message.received" --action send_message --action-config '{"text":"Got it!"}'
omni automations list --enabled
omni automations test <id> --event <event-id>

# Access control (modes: disabled | blocklist | allowlist)
omni access create --type deny --instance <id> --phone "+15555550100" --action block
omni access list --instance <id>
omni access check --instance <id> --user "+15555550100"

# Webhook sources (POST /api/v2/webhooks/ingress/:source)
omni webhooks create --name "github-events" \
  --signature-algorithm hmac-sha256 --signature-header "X-Hub-Signature-256" --signature-prefix "sha256=" \
  --signature-secret-env GITHUB_WEBHOOK_SECRET \
  --event-type-mapping '{"source":"header","header":"X-GitHub-Event"}' \
  --idempotency-key-template "github:{headers.x-github-delivery}"
omni webhooks heartbeat github-events
omni webhooks trigger --type "custom.event" --payload '{"key":"value"}'

# Scheduled messages (native on Slack text-only; local sweeper elsewhere)
omni schedule send <instance> <chat-id> "Stand-up in 10" --at 2h
omni schedule list <instance>
omni schedule cancel <id>

# Platform multitenancy (requires OMNI_MULTITENANCY_ENABLED=true and PLATFORM credential)
omni tenants create --slug acme --name "Acme" --max-key-ttl 7776000 --max-key-rate 100 --max-key-budget 1000 --reason "onboarding"
omni tenants keys issue-root <tenant-id> --principal <uuid> --membership <uuid> --role tenant-owner \
  --name root --scopes "tenant:*" --expires <ISO time, at most 90 days ahead> --rate-limit 100 --budget 1000 --reason "bootstrap"
omni multitenancy status
```

Omni runs single-tenant by default — see [platform credential bootstrap](docs/deployment/platform-credential-bootstrap.md).

</details>

<details>
<summary><strong>System & diagnostics</strong> — update, status, doctor, auth, config, events, logs</summary>

```bash
omni update -y                                  # update CLI; restart only services that were already online
omni update -y --no-restart                     # update CLI only; skip restarts and health check
omni status                                     # verify runtime health
omni doctor                                     # diagnose embedded runtime issues
omni doctor --fix                               # repair safe runtime drift in-place (never deletes DB data)
omni auth login --api-key <your-api-key>        # authenticate
omni config set defaultInstance <id>            # CLI settings
omni events list --type "message.*" --since 2h  # event history (trailing-* globs)
omni events types                               # observed event types: volume, schema, subscribers
omni events stream --pretty                     # live tail
omni events trace <event-id>                    # causation chain
omni events wait --type "custom.x.*" --timeout 60
omni events schema register <type> --file s.json
omni events schema validate <type> --file p.json
omni events consumers create <name> --type "custom.x.*"
omni events follow --consumer <name>
omni events replay --start --since 2024-01-01
omni journey show <correlation-id>              # per-message latency timeline
omni batch create --instance <id> --type targeted_chat_sync --chat <chat-id>
omni resync --instance <id>                     # history backfill
omni logs error --limit 50
omni dead-letters list --limit 20
```

</details>

## REST API

| | |
|---|---|
| **Base URL** | `http://localhost:8882/api/v2` |
| **Docs** | [`/api/v2/docs`](http://localhost:8882/api/v2/docs) (Swagger UI) |
| **OpenAPI** | `/api/v2/openapi.json` |
| **Auth** | `x-api-key` header |

Main API groups: `/auth`, `/instances`, `/messages`, `/chats`, `/events` (plus `/events/schemas`, `/events/consumers`, and `/trace`), `/persons`, `/access`, `/settings`, `/providers`, `/automations`, `/webhooks`, `/scheduled-messages`, `/keys`, `/logs`, `/batch-jobs`, `/dead-letters`, `/media`, `/metrics`, `/event-ops`, `/payloads`, `/agents`, `/agent-state`, `/agent-tasks`, `/conversations`, `/context`, `/turns`, `/trust`, `/voice`, `/follow-up`, `/handoffs`, `/journeys`, `/instances/:id/whatsapp-templates`, and `/platform` (flag-gated multitenancy).

## SDKs

```typescript
import { createOmniClient } from '@omni/sdk';

const omni = createOmniClient({
  baseUrl: 'http://localhost:8882',
  apiKey: '<your-api-key>',
});

await omni.messages.send({
  instanceId: '<instance-id>',
  to: '+15555550100',
  text: 'Hello from SDK!',
});
```

- **TypeScript (`@omni/sdk`)** is the primary maintained SDK.
- **Go and Python** generated clients live in `packages/sdk-go` and `packages/sdk-python`. After API changes, regenerate the TypeScript types with `make sdk-generate`, and these two with `bun run generate:sdk-go` and `bun run generate:sdk-python`.

<details>
<summary>Channel SDK — build custom channel plugins</summary>

```typescript
import { BaseChannelPlugin } from '@omni/channel-sdk';
import type { InstanceConfig, OutgoingMessage } from '@omni/channel-sdk';

export class MyPlugin extends BaseChannelPlugin {
  readonly id = 'my-channel';
  readonly name = 'My Channel';
  readonly version = '1.0.0';
  readonly capabilities = { /* ... */ };

  async connect(instanceId: string, config: InstanceConfig) { /* ... */ }
  async disconnect(instanceId: string) { /* ... */ }
  async sendMessage(instanceId: string, message: OutgoingMessage) { /* ... */ }
}
```

</details>

## Desktop app

Omni's UI is the [Automagik desktop app](https://github.com/automagik-si/automagik/tree/dev/apps/desktop) (`omni desktop` opens it with Omni preloaded): it runs Omni on your machine or connects to a remote server. The API serves no web pages of its own.

## Configuration & Development

```bash
make dev           # Start all services + API
make test          # Run test suite
make typecheck     # TypeScript checks
make lint          # Biome lint
make sdk-generate  # Regenerate SDKs from OpenAPI
```

<details>
<summary>Environment variables, managed NATS bind address, and PM2 services</summary>

| Variable | Default | Description |
|----------|---------|-------------|
| `API_PORT` | `8882` | API server port |
| `DATABASE_URL` | `postgresql://...localhost:8432/omni` | PostgreSQL connection |
| `NATS_URL` | `nats://localhost:4222` | Where clients connect to NATS |
| `NATS_HOST` | `127.0.0.1` | Address managed NATS listens on (installer: `omni config set server.natsHost`) |
| `OMNI_API_KEY` | *(auto-generated)* | Override primary API key |

Set `*_MANAGED=false` for external services. Full list in `.env.example`.

Managed NATS listens on loopback (`127.0.0.1`) by default. Set `NATS_HOST` / `server.natsHost` to `0.0.0.0` only when other hosts must connect (protect with NATS auth/TLS or a private network), and apply with **`omni stop && omni start`** — `omni restart` reuses the previous arguments. See [docs/guides/install.md](docs/guides/install.md#nats-bind-address).

| Service | PM2 Name (installer / source checkout) | Port |
|---------|----------------------------------------|------|
| API | `omni-api` / `omni-v2-api` | 8882 |
| NATS | `omni-nats` / `omni-v2-nats` | 4222 |
| PostgreSQL | `autopg-server` (pgserve, managed by `omni install`) | 8432 |

</details>

**Tech stack:** [Bun](https://bun.sh) · [Hono](https://hono.dev) (REST + OpenAPI) · PostgreSQL + [Drizzle](https://orm.drizzle.team) · [NATS JetStream](https://nats.io) · [Zod](https://zod.dev) · [Turborepo](https://turbo.build) · [Biome](https://biomejs.dev)

## Part of Automagik

Omni is Apache-2.0 open source and part of [Automagik](https://automagik.si) — open building blocks that put your own agents to work. Use Omni on its own, or connect it with the rest of the family:

| Project | How it pairs with Omni |
|---|---|
| **[Automagik](https://github.com/automagik-si/automagik)** | Desktop & mobile app and persistent Bot team — `omni desktop` opens the Desktop UI preloaded with Omni |
| **[Arca](https://github.com/automagik-si/arca)** | Self-host Omni, PostgreSQL, NATS, and Cloudflare tunnels on your own Linux machines from a passkey-approved template |
| **[Genie](https://github.com/automagik-si/genie)** | Structured `/wish` engineering loop to turn chat requests into reviewed code branches and pull requests |
| **[Arca OS](https://github.com/automagik-si/arca-os)** | Immutable bare-metal host OS dedicated to running Arca compute nodes |
| **[Workit](https://github.com/automagik-si/workit)** | Google Workspace CLI (`wk`) and hosted Streamable HTTP MCP server (`https://workit.automagik.si/mcp`) |
| **[Alex](https://github.com/automagik-si/alex)** | Agent harness and runtime for reproducible local and hosted execution |
| **[Alexandria](https://github.com/automagik-si/alexandria)** | Open benchmarks and recipes ([live benchmarks](https://automagik.si/alexandria/benchmarks/)) |
| **[automagik.si](https://automagik.si)** | Downloads, documentation, and invite-only early access waitlist for Automagik Cloud (not open for public signup yet) |

---

<p align="center">
  <a href="LICENSE">Apache-2.0</a> — part of <a href="https://automagik.si">Automagik</a>.
</p>
