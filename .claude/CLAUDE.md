# Omni technical reference

What the code doesn't tell you by itself. The shared contract (approvals, claims, design records) is in `AGENTS.md`.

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

Some packages have their own `CLAUDE.md` with wire-format and provider details. Read it before changing that package.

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
`bun test`. The exception is the two DSH plugins under `apps/`: they run on Node, so their tests use `node --test`
through `bun run test` in each plugin's folder.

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

**`make test`, `test-api`, `test-sweep`, `check`, `check-all`, `setup` and `dev` first run
`drizzle-kit push --force` against the database in `.env`.** Run them only when `.env` points to a disposable local
database. Never run them against one the API has migrated or that holds data you need.

Tests run with `LOG_LEVEL=silent`; use `make test TEST_LOG_LEVEL=debug` to see logs. A test that asserts on log output
calls `configureLogging({ level })` itself.

## Database migrations

The API migrates its database at startup (`migrateDb()`). Migrations are written by hand.

1. Edit `packages/db/src/schema.ts`.
2. Write `packages/db/drizzle/NNNN_short_name.sql` with the next free number, in the style of the latest ones.
3. Append an entry to `packages/db/drizzle/meta/_journal.json`: `idx` is the file number, `when` is the previous entry's
   value plus 100000000, and `tag` is the file name without `.sql`.
4. Run `make verify-migrations`, then `make test-pg-gate`.
5. Ship the schema, the SQL and the journal entry in the same PR.

Rules for the SQL, most of them enforced by `scripts/verify-migration-contract.ts`:

- Open with a `--` comment that says what changes, why, and the issue or PR.
- Make it additive and idempotent (`IF NOT EXISTS`). Replicas can race at startup, and a migration can meet a database
  that is already half migrated.
- `DROP TABLE`, `DROP COLUMN`, `ALTER COLUMN ... TYPE` and `TRUNCATE` need a header line `-- destructive: <why>`.
- No `BEGIN` or `COMMIT`: the migrator's pooled connection rejects them.
- `when` must strictly increase. The migrator skips an out-of-order entry without an error.
- For a change to only one side, write `// no-migration-needed: <why>` on the changed `schema.ts` line, or
  `-- no-schema-change: <why>` in the migration header.

What not to do, and why:

- Don't edit, delete, renumber or squash a migration that is on the base branch. Deployed databases track it by content
  hash.
- Don't run `drizzle-kit generate` or add snapshots. The snapshots stop at `0026`, so it would compare against a very old
  schema and propose recreating most of it.
- Don't use `drizzle-kit push` on a database that `migrateDb()` manages, or in CI or production. It creates tables without
  journal entries, and the next startup fails with "relation already exists".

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
- A human merges the `dev` to `main` promotion, with the version unchanged. `main` only verifies artifacts that are
  already published. Production is decided outside this repository.
