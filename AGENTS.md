# Omni repository contract

Omni is a Bun and TypeScript monorepo built around Hono, Drizzle, and NATS.

Brand: docs/brand/ is a byte copy of Automagik's (the skill's SOURCE.json names the commit). Never edit it; change it in automagik and copy again. Agents use the automagik-brand skill for colours, type and logos.

- Validate every external boundary with Zod.
- Represent state changes with events.
- Inspect nearby code and established repository patterns before implementing.
- Do not start services, access databases or production systems, or send external messages without explicit approval.
- Prefer safe static gates for routine validation.
- Use a disposable database for database-backed or full integration tests.

## Two rules for all work

- **General blocks.** Omni is public. It ships general building blocks that any small business can combine into its
  own private support line. Never bake one deployment's code formats, sites or URLs, wording, tiers, or product,
  client or people names into code, tests, fixtures, docs, commits, PRs or issues. Make each one a setting; its value
  lives outside this repository.
- **Events first.** Omni is event-driven: apps attach to its event streams. New capability ships as events that
  durable consumers can read, plus the reads and writes those apps need. Add no new design to Omni's built-in agents,
  agent routes, agent dispatcher or access gate. Existing agent features stay as they are.

## Design records

- Decisions live in `docs/rfcs/README.md`, the one index: RFCs, the frozen multitenancy `ADR-NNNN` keys, and earlier
  records. An RFC is short and links its Genie DESIGN and WISH; it never replaces them.
- Tracked by default, at any depth: `.genie/INDEX.md`, brainstorm `DRAFT.md`/`DESIGN.md`, and wish `*.md` (planning
  Markdown only). Everything else under `.genie` is ignored (runtime state, other brainstorm notes, wish JSON/YAML/
  scripts) and needs a deliberate forced add. Name-based exclusions (`.env*`, `credentials*`, `secrets*`, `*.pem`,
  `*.key`, `config.json`, `*.db*`, logs, caches) cover those non-Markdown files; a wish `.md` with any other name is
  tracked, so never write secrets into one. Files already tracked stay tracked.
- Code, commits and PRs cite `RFC-NNNN` or an ADR key, never a `.genie` path or a wish slug. Write IETF standards with
  a space ("RFC 4122").
- `make verify-rfcs` scans tracked files under `apps/ packages/ scripts/ docs/` only. It fails when one of these does
  not resolve to an index row or a tracked file, beyond the counted allowlist in `scripts/verify-rfcs.ts`: any
  `RFC-NNNN`; `ADR-NNNN` or `ADR-XXX-NNNN`; a `.genie/wishes|brainstorms/...` path, or `wishes|brainstorms/<slug>/...`
  at the start of a word; `wish <hyphenated-slug>`; `wish: <slug>`, ``wish `<slug>` `` or `wish **<slug>**`.
  Not covered: plain one-word `wish <word>` (read as prose), other files and directories, commits and PR bodies.

## Working across residences

Two teams, on two machines with two GitHub accounts, work this repo. Coordinate on GitHub only; there is no shared hc.
For claiming and coordination, GitHub issues, assignments and PR comments on automagik-si/omni are owner-approved
(2026-11-03).

- Claim before you work: self-assign the GitHub issue before branching. For unplanned work, open an issue first
  (neutral wording) and self-assign it. Skip issues assigned to someone else; ask on the issue instead.
- Before branching, run `git fetch`, then check `gh pr list --state open` and `git ls-remote --heads origin` for the
  same files or area. If another claim or branch overlaps, coordinate on the issue or PR; do not start.
- Branch feature work from fresh `origin/dev`. A feature branch is any branch other than `dev` and `main`. Never push
  to a feature branch your team did not create. Never force-push or rebase a shared branch.
- Push and open a draft PR as early as the gate allows, so the other team sees the work. Link the issue.
- Merge only PRs your own team opened; review or merge another team's PR only if they ask on it. Comment "merging" on
  the PR before queueing it.
- Migration numbers: whoever merges second renumbers their own migration, across teams too.
- Orchestrators: at the start of each assignment cycle, read open PRs and assigned issues and avoid overlap.
- Gate wrapper: on a host with a shared gate wrapper (a script that queues bun runs on host load), export
  `OMNI_GATE_WRAPPER` to its path before starting the bots, or have the orchestrator name it in every brief.

## Where things live

| What | Where |
|------|-------|
| Core event types and payloads | `packages/core/src/events/types.ts` |
| Shared Zod schemas | `packages/core/src/schemas/` |
| Shared types | `packages/core/src/types/` |
| Typed errors (`OmniError`, `ERROR_CODES`) | `packages/core/src/errors.ts` |
| IDs (`generateId`, `generateCorrelationId`) | `packages/core/src/ids.ts` |
| Database schema and migrations | `packages/db/src/schema.ts`, `packages/db/drizzle/` |
| HTTP routes (Hono) | `packages/api/src/routes/v2/` |
| OpenAPI schemas, the source of the generated SDKs | `packages/api/src/schemas/openapi/` |
| Channel plugin interface, base class and shared helpers | `packages/channel-sdk/src/` |
| Channels | `packages/channel-*/` |
| CLI commands | `packages/cli/src/commands/` |
| DSH plugins | `apps/omni-channels-dsh`, `apps/omni-canvas-dsh` |

Some packages have their own `AGENTS.md` with wire-format and provider details. Read it before changing that package.

## Code rules

- **Events.** Publish an event for every state change. Core events are typed: `eventBus.publish(type, payload, metadata)`.
  Custom and system events use `eventBus.publishGeneric(...)`. A new core event needs an entry in `CORE_EVENT_TYPES`,
  a payload interface and an `EventPayloadMap` entry.
- **Zod.** Define the schema once and derive the type with `z.infer`. Validate every external input.
- **Channels are plugins.** Extend `BaseChannelPlugin` from `@omni/channel-sdk`. Core never holds channel-specific
  behaviour.
- **Errors.** Throw `OmniError` with a code from `ERROR_CODES`, the context, and `recoverable` when a retry can help.
- **Endpoints.** Every REST endpoint has an OpenAPI schema. After changing one, run `make sdk-generate` and commit the
  result.
- **Database access.** Go through Drizzle. Where the query builder can't express a query, use its `` sql`...` `` template,
  which binds parameters. Never build SQL from strings.
- **Helpers.** Before writing one, search the package's `src/utils/`, `packages/channel-sdk/src/` and
  `packages/core/src/`. Shared helpers go in `@omni/core` or `@omni/channel-sdk`; the rest stay in the package.

## Tooling

Use Bun (the version in `.bun-version`) for installs, scripts, binaries and package tests: `bun`, `bun run`, `bunx`,
`bun test`. In a new checkout, install dependencies with `bun install`, not `make install`, which also changes a
database (see below).

The exception is the two DSH plugins under `apps/`: they run on Node, and `bun run test` in each plugin's folder calls
`node --test`. They need their own setup first; copy the steps from that plugin's job in `.github/workflows/ci.yml`.

Prefer `make` targets, because they load the environment and build what a task needs. `make help` lists them.

| Task | Command |
|------|---------|
| Types, lint | `make typecheck`, `make lint` (`make lint-fix` to apply fixes) |
| One test file, without a database sync | `make test-file F=<path>` |
| Static migration gate, no database | `make verify-migrations` |
| Every real-PostgreSQL suite, on a disposable cluster | `make test-pg-gate` |
| The same gate on a kept cluster, for a fast loop | `make test-pg-gate-warm`, then `make pg-gate-warm-stop` |
| Everything | `make check`, or `make check-all` to add the PostgreSQL gate |
| All tests in one process, to find state leaking between files | `make test-sweep` |

**`make install`, `setup`, `dev`, `test`, `test-api`, `test-sweep`, `check` and `check-all` run
`drizzle-kit push --force` against the database in `.env`.** If `DATABASE_URL` is unset, they use `localhost:8432/omni`,
which can be a real local Omni. Run them only when that database is disposable. Never run them against one the API has
migrated or that holds data you need.

`make test-file`, `test-db` and `test-watch` don't push the schema, but a test that opens a database still uses the one in
`.env`.

`make test` sets `LOG_LEVEL=silent`; use `make test TEST_LOG_LEVEL=debug` to see logs. A test that asserts on log output
calls `configureLogging({ level })` itself.

## Database migrations

The API migrates its database at startup (`applyMigrations()` in `packages/db/src/migrate.ts`). Migrations are written by hand.

1. Edit `packages/db/src/schema.ts`.
2. Write `packages/db/drizzle/NNNN_short_name.sql` with the next free number, in the style of the latest ones.
3. Append an entry to `packages/db/drizzle/meta/_journal.json`: `idx` is the file number, `when` is the previous entry's
   value plus 100000000, and `tag` is the file name without `.sql`. Keep `version` and `breakpoints` as in that entry.
4. Run `make verify-migrations`, then `make test-pg-gate`.
5. Ship the schema, the SQL and the journal entry in the same PR.

Rules for the SQL, most of them enforced by `scripts/verify-migration-contract.ts`:

- Open with a `--` comment that says what changes, why, and the issue or PR.
- Make it additive and idempotent (`IF NOT EXISTS`). Replicas can race at startup, and a migration can meet a database
  that is already half migrated.
- `DROP TABLE`, `DROP COLUMN`, `ALTER COLUMN ... TYPE` and `TRUNCATE` need a header line `-- destructive: <why>`.
- No `BEGIN` or `COMMIT`: the migrator's pooled connection rejects them.
- `when` must strictly increase. Drizzle skips an out-of-order entry, and the API then fails to start with
  "Migration count mismatch".
- For a change to only one side, write `// no-migration-needed: <why>` on the changed `schema.ts` line, or
  `-- no-schema-change: <why>` in the migration header.

What not to do, and why:

- Don't edit, delete, renumber or squash a migration that is on the base branch. Deployed databases track it by content
  hash.
- Don't run `drizzle-kit generate` or add snapshots. The snapshots stop at `0026`, so it would compare against a very old
  schema and propose recreating most of it.
- Don't use `drizzle-kit push` on a database that the API migrates, or in CI or production. It creates tables without
  recording the migrations, and the next startup fails with "relation already exists".

If two branches take the same number, whoever merges second renumbers their own migration: the file name, then the
entry's `tag`, `idx` and `when`.

## Git and releases

- Every change reaches `dev` through a pull request and its merge queue, fixes included. Don't push to `dev` or `main`.
- Commits are `type(scope): description`, with header and body lines up to 100 characters (commitlint checks them). Keep
  PR titles under 90, because GitHub appends the PR number.
- Fix a failing or skipped check at its cause. Never bypass hooks.
- Versions are cut automatically when a PR merges to `dev`. Never bump one by hand.
- Label a docs-only, `docs/rfcs`-only or `.genie`-only PR `no-release` to skip that cut. A PR that changes code,
  workflows, packages or plugins must not carry it.
- A DSH plugin's version moves only when its folder changed. Its `engines.omni` is the oldest Omni it needs, checked by
  `scripts/plugin-compat.ts`; a minimum above the repository's version means "the release this change is cut in".

### Public release boundary

`scripts/release/release-workflow-contract.test.sh` checks this wording, so change both together.

Promotion is a direct `dev` → `main` PR that a human merges, with the version unchanged.
`main` is verification-only: it checks the already published candidate and never builds, publishes, retags or changes a
runtime. `hml.omni.khal.ai` is the legacy HML endpoint. This change neither mutates nor cleans it up. HML and its
configuration files are legacy/reference-only. Production authority is separate/private and lives outside this repository.
