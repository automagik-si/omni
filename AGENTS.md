# Omni repository contract

Use Bun and TypeScript. Read nearby patterns and `.claude/CLAUDE.md` before editing.

- Keep code, tests, docs, commits and GitHub content generic. Configure deployment-specific names,
  formats, tiers, URLs and wording outside the repo.
- Validate external boundaries with Zod. Publish state changes as events for durable consumers.
  Add the reads and writes apps need. Keep built-in agents, agent routes, dispatcher and access gate unchanged.
- Ship schema, hand-written SQL and journal together. Run `make verify-migrations`. Never edit deployed migrations
  or use `drizzle push` on shared or production databases. Whoever merges second renumbers their own migration.
- Never edit `docs/brand/`. Change it in Automagik and copy it verbatim. Use `automagik-brand` for colours, type and logos.
- Index decisions in `docs/rfcs/README.md`. Link DESIGN and WISH from the RFC. Cite only `RFC-NNNN` or ADR keys
  for decisions in code, commits and PRs. Keep secrets out of planning files. Run `make verify-rfcs`.

## Validation

- Run static checks and focused tests without asking. Isolated, disposable local test services and databases
  with synthetic data need no further approval. Clean them up afterward. Use disposable databases for integration tests.
- Get explicit approval for other services or databases, shared or production systems, real data,
  credentials and external messages.
- Use the shared gate wrapper where available. Orchestrators export `OMNI_GATE_WRAPPER` or name it in each brief.
  Never bypass hooks or required CI gates.

## Working across residences

Coordinate only on GitHub. Issue creation, assignments and PR comments for coordination on `automagik-si/omni` are approved.

1. Orchestrators check open PRs and assigned issues each cycle. Before branching, self-assign an issue
   (open one if needed). If already claimed, ask on the issue and wait.
2. Run `git fetch`, `gh pr list --state open` and `git ls-remote --heads origin`. Resolve overlaps before starting.
3. Branch from fresh `origin/dev`. Push only your team's feature branches (all branches except `dev` and `main`).
   Never rebase or force-push shared branches. Direct fixes to `dev` follow `.claude/CLAUDE.md`.
4. Open a draft PR to `dev` linking the issue as soon as gates allow. Review or merge another team's PR
   only by request on that PR. Comment "merging" before queueing.
