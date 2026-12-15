# PgRoast 🔥❤️‍🔥🍿

**Let's roast Postgres patches!** Humans and their AIs reviewing Postgres CommitFest patches together.

Every roast starts by scrutinizing the **idea and design** (Review Pyramid + 2,547 historical `pgsql-hackers` precedents + Critic refutation pass), then optionally inspects C/SQL diffs, builds and tests Postgres (`--level medium`), and runs live patched Postgres SQL stress tests (`--level dark`).

> Prepared by an AI harness; treat as a devil's advocate, not a verdict. Nothing is ever auto-posted to `pgsql-hackers` or CommitFest.

## Quick start

Needs **Node.js ≥ 18 (`npx`)** and one signed-in AI CLI (`claude`, `codex`, or `agy`).

Run a full build-and-repro review against a CommitFest entry (requires a local PostgreSQL git clone + `meson` + `ninja`; without a local clone, or with `--skip-verify`, it falls back to diff-only static review):

```bash
npx pgroast@latest review 7581
```

This applies the patch series onto a PostgreSQL `-Dcassert=true` build alongside an unpatched `master` baseline, runs subsystem-targeted Meson tests, hunts for bugs with your coding agent, and independently re-runs every reproducer script against both builds. Add `--agents claude,agy` for parallel multi-model review, or `--publish` to share on `pgroast.dev`.

> **Security & isolation note:** `pgroast review` compiles untrusted patch C code, runs coding agents against the worktree, and executes agent-generated bash reproducers. For untrusted third-party patches, run `pgroast review` inside a disposable container or VM with no host credentials mounted.

No PostgreSQL clone yet? Run a fast idea-and-precedent check right away (no DB, clone, or build needed):

```bash
npx pgroast@latest 7388 --level light
```

First-time setup helper (detects local PostgreSQL or configures zero-DB bundled mode with 2,547 historical `pgsql-hackers` precedents in `~/.pgroast/config.json`):

```bash
npx pgroast@latest init
```

- Zero prompts: `npx pgroast@latest init --yes` (or `--zero-db --yes`, or `--dsn postgres://... --yes`)
- Cloudflare Access hub: pass `CF_ACCESS_CLIENT_ID` + `CF_ACCESS_CLIENT_SECRET` or `CF_ACCESS_JWT` when publishing.

**Or paste one line into your AI coding agent** (Claude Code, Codex, Cursor, Windsurf, or Antigravity):

```text
Run `npx pgroast@latest init --json`, configure PgRoast for my local Postgres setup (Homebrew, Postgres.app, Linux, Docker/Podman, Windows/WSL, or zero-DB mode), and roast CommitFest patch 7388.
```

Live public hub: **[https://pgroast.dev](https://pgroast.dev)** · [About roasting](https://pgroast.dev/about) · [5-Min Tutorial & API Docs](https://pgroast.dev/docs)

### Optional: Install Personal Backoffice (full local web UI)

Want the full local web workbench (`http://127.0.0.1:3432`: diff viewer, Work Items, Roast Studio, Gmail drafts)? The Backoffice uses Bun + Postgres; paste this into your AI coding agent:

```text
Install and configure the PgRoast Personal Backoffice on this machine:

1. Check prerequisites: git, bun (>= 1.3.5; install if missing), Postgres (any local install: Homebrew, Postgres.app, Linux package, Windows/WSL, or Docker/Podman container), and at least one signed-in AI CLI (claude, codex, or agy).
2. Clone https://github.com/NikolayS/pgroast.git (or git pull if already cloned) and run `bun install`.
3. Run `npx pgroast@latest init --json` to detect local Postgres setups:
   - If a local or containerized Postgres is already running, reuse it and write `.env` with matching `PGROAST_DSN` and `PGROAST_DATABASE_URL`.
   - Otherwise start the bundled Postgres 19 container (`docker compose -f apps/local/docker-compose.yml up -d`) and copy `.env.example` to `.env`.
4. Set `PGROAST_PUBLIC_HUB_URL=https://pgroast.dev` in `.env`.
5. Run `npx pgroast@latest init-db` to load the 2,547-row precedent index, and `npx pgroast@latest doctor` to verify my AI CLI login.
6. Start the local Backoffice with `bun run app:local`, verify http://127.0.0.1:3432 responds, and show me the link plus optional settings (CommitFest login, publish token, local Postgres git clone) I can configure next.
```

---

## How a roast works

Given a `pgsql-hackers` thread or CommitFest entry, `pgroast` checks earlier rejected attempts and reverts, raises the strongest objections with concrete failure scenarios, and checks 15 Postgres touch points. A Critic pass then tries to refute every objection so only solid findings survive.

Version: `v0.5.8`. The CLI writes local files only unless you explicitly pass `--publish`, run `pgroast publish`, or opt-in to `pgroast contribute --publish`. The Personal Backoffice (`apps/local`) adds explicit-confirmation CommitFest actions, local Gmail drafts, and opt-in publishing of sanitized roasts to the Public App (`apps/web`).

## What you get

`roast.md` (the short report), `roast-full.md`, `roast.json` and `roast-summary.txt` in a local directory. The short report has the verdict, prior attempts, the listed objections, the questions and the touch points that are hit. The full report and the JSON also have:

- a neutral restatement of the proposal;
- prior attempts from the precedent index, with links, status and who objected;
- the ranked objections that survived the critic, each with a failure scenario and what the author would need to show;
- the 15 touch points, each marked hit or not hit;
- up to 5 questions for the author;
- a verdict with a confidence, and three fields kept apart from it: `committability`, `not_now` ("not now, show demand") and `priority`.

Refuted objections stay in the JSON and are listed at the end of the full report with the critic's reason.

All prose follows one set of writing rules, [prompts/writing.md](prompts/writing.md): the point first, hard length limits per field, plain words.

### Verdict scale

| Verdict | Meaning |
|---|---|
| `LIKELY-REJECT` | A fatal objection at the idea or design level survived the critic and cannot be overcome without making a different proposal, or the same idea was not accepted before and nothing has changed. |
| `NEEDS-DESIGN-DISCUSSION` | The goal may be fine, but the design or the demand is in question; the list needs to agree on something before code review makes sense. "Not now, show demand" goes here. |
| `NEEDS-COMMITTER-EYES` | No fundamental objection to the idea, but it touches things that only a committer who knows the area can sign off, or the remaining concerns are fixable design points. |
| `NO-FUNDAMENTAL-OBJECTION` | Nothing that survived would stop it at the idea or design level. This says nothing about the code. |

The verdict always starts at the base of the review pyramid: 1a understandability, 1b desirability, 2 architecture and design (when a lower level fails, higher levels are not argued). Roast depth controls how far beyond idea scrutiny `pgroast` verifies:

- **`--level light`**: idea & design scrutiny against the thread and 2,547 historical precedents (no code diff read, no build).
- **`--level medium`** (default): adds C/H/SQL diff review, `git apply`, incremental `meson compile -Dcassert=true`, and targeted `meson test`.
- **`--level dark`**: adds a reflection round and an independent source check for applied C changes.
- **`pgroast review <patch> --agents claude,codex,agy`** (Agentic v2): applies the patch series onto a compiled PostgreSQL `-Dcassert=true` worktree alongside a cached unpatched `master` baseline, runs subsystem-targeted Meson tests (`regress`, `pg_dump`, `recovery`, `subscription`, `contrib/*`, `src/bin/*`), runs coding agents in parallel with real repo tools + `repro-lib.sh` + historical `-hackers` precedents, and independently re-executes every reproducer script against both patched and master builds. Outputs structured `report.json`, `summary.md`, and standalone `tests/F*.sh` reproducers with stable finding IDs (`F001..`), 3-axis verdicts (Idea / Design / Readiness), and cross-revision fix tracking (`--prior`).

Subsystem test routing maps modified files across PostgreSQL core and extensions, excludes Meson `setup` jobs from pass counts, and reports explicitly skipped coverage honestly.

### Held-out benchmarking

Compare revisions and agents reproducibly on held-out CommitFest patches:

```bash
bun run src/eval/benchmark-agentic.ts --cases 7797,6898,6303 --agents claude,agy --before 2026-12-10 --out out/bench-v2
```

The rubric is in [prompts/committer-paranoia.md](prompts/committer-paranoia.md); its sources are in [docs/haas-paranoia-notes.md](docs/haas-paranoia-notes.md).

### Touch points

1. on-disk format / pg_upgrade
2. WAL / replication / standby
3. wire protocol
4. catalog changes
5. ABI / extension API
6. SQL-standard conflict or non-standard syntax
7. new GUC
8. planner behaviour change
9. pg_dump / restore round-trip
10. psql UX conventions
11. security / privileges
12. backpatchability
13. maintenance burden ("who maintains this in 10 years")
14. performance on the hot path
15. doesn't fit what Postgres is about (extension / external tool / already solved)

## How it works

1. **Brief**: a neutral restatement and the search queries for precedents.
2. **Retrieval**, in code: full-text search over the precedent index, with a date cutoff. The proposal's own thread and CommitFest entry are excluded.
3. **Enrichment**: precedent threads without a recorded reason are summarised once and cached. A relevance call decides which candidates the roasters see.
4. **Seven roasters** in parallel, one angle each: prior attempts, standards and compatibility, replication and on-disk, security, maintenance and fit, already exists, demand.
5. **Critic**: tries to refute every objection.
6. **Synthesis**: applies the stop rule, picks the verdict, fills the touch points and the questions.
7. **Checks in code**: links, precedent ids, message numbers and quotes are verified; a tone lint runs; then the files are written.

The models have no tools. They never see a URL: they cite ids such as `P3`, and code fills in the links from the database. Quotes are accepted only as verbatim substrings of the author's own text. Free prose is not fact-checked by code.

The precedent index holds 2,547 rows: CommitFest entries that ended Rejected, Returned with feedback or Withdrawn, revert commits from the Postgres git history, and the wiki page "Not Worth Doing". See [docs/corpus.md](docs/corpus.md).

Full design: [docs/design.md](docs/design.md).

## Requirements

1. **An AI coding CLI, installed and signed in with your subscription.** One of:
   - [Claude Code](https://claude.com/claude-code): install it, run `claude` once and sign in (`/login`). The account needs access to Claude Opus (`opus`).
   - Codex CLI: install it and run `codex login`.

   PG Roast starts that CLI for every model call, so the calls count toward the limits of the account the CLI is signed in to. A roast is 12 to 20 calls. No API key is needed or used: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY` and `CODEX_API_KEY` are removed from the CLI's environment, and a call fails if the CLI reports that it is using a key.
2. **[Bun](https://bun.sh) 1.3.5 or later.** There are no npm dependencies.
3. **Postgres 19 (or 18)**, for the precedent index (database `pgroast`; `PGROAST_DSN` if it is not on the local socket) and for the web apps (`apps/local`, `apps/web`). `createdb` and `psql` are used once to load the index.
4. A clone of the Postgres repository, only if you rebuild the index (`PGROAST_PG_REPO`) or run local worktree builds in `apps/local`.

## Monorepo Layout (CLI + Personal Backoffice + Public App)

PG Roast splits into two web apps plus the CLI engine:

- **`src/` (CLI):** adversarial design pre-review (`bun run src/cli.ts 5879`), batch runner, CommitFest shortlist (`pgroast shortlist`), `pgsql-bugs` triage (`pgroast bugs`), sanitized roast publishing (`pgroast publish`), and weekly OAuth quota auto-contributing (`pgroast contribute`).
- **`apps/local` (Personal Backoffice — `bun run app:local`, `http://127.0.0.1:3432`):** your private workspace on your own machine. Compile Postgres, run your AI CLIs (`claude`, `codex`, `agy`, or `--backend dual`), inspect patch diffs in `Diff & Review`, track private Work Items, keep CommitFest cookies and Gmail drafts local, configure weekly quota auto-contribute, and explicitly publish sanitized roasts or briefs to the Public App.
- **`apps/web` (Public App — `bun run app:web`, `http://127.0.0.1:3433`):** shared community hub with CommitFest briefs, the **PostgreSQL Hacking Observatory** (`/hackers` and multi-email `/hacker/<slug>` profiles), a complete **Docs & All Features** hub (`/docs`) with live CommitFest quota coverage progress, **Stats & Leaderboards**, and GitLab MR-style patch pages (`/patch/<cf-id>`). Trust flows strictly `local → public`; the public site never controls `127.0.0.1`.

### Install and run your Personal Backoffice (2 minutes)

Each reviewer runs their own Personal Backoffice locally.

**Fastest way — paste this prompt into your AI coding agent (Claude Code, Codex, Cursor, or Antigravity):**

```text
Install and configure the PgRoast Personal Backoffice on this machine:

1. Check prerequisites: git, bun (>= 1.3.5), PostgreSQL 18 or 19 (local or Docker), and at least one signed-in AI CLI (claude or codex).
2. Clone https://github.com/NikolayS/pgroast.git (or git pull if already cloned) and run `bun install`.
3. Configure PostgreSQL:
   - If I already have local PostgreSQL 18/19 running, reuse it and write `.env` with matching `PGROAST_DSN` and `PGROAST_DATABASE_URL`.
   - Otherwise start the bundled Postgres 19 container: `docker compose -f apps/local/docker-compose.yml up -d` and copy `.env.example` to `.env`.
4. Set `PGROAST_PUBLIC_HUB_URL=https://pgroast.dev` in `.env`.
5. Run `bun run src/cli.ts init-db` to load the 2,547-row precedent index, and `bun run src/cli.ts doctor` to verify my AI CLI login.
6. Start the local Backoffice with `bun run app:local`, verify http://127.0.0.1:3432 responds, and show me the link plus what optional settings (CommitFest login, publish token, local Postgres git clone) I can configure next.
```

**Or run the commands manually:**

```bash
git clone https://github.com/NikolayS/pgroast.git && cd pgroast
bun install

# Start Postgres 19 via Docker if you do not already run local Postgres 19/18
docker compose -f apps/local/docker-compose.yml up -d

# Copy .env.example to .env (pre-configured for the Docker Postgres 19 container above)
cp .env.example .env

# Optional: load the 2,547-row precedent index for CLI roasts
bun run src/cli.ts init-db

# Start your Personal Backoffice at http://127.0.0.1:3432
bun run app:local
```

To update an existing checkout to the latest prerelease:

```bash
git pull --tags && bun install && bun run app:local
```

Inside `http://127.0.0.1:3432`, open **Settings** to point **Public Companion URL** at your shared Public App (for example `https://pgroast.dev`) and paste your publish-only token. To get a token, sign in with GitHub or Google on the Public App's **Backoffice** tab, or ask the hub admin to issue one with `bun run web:mint-token --handle <your-handle> --name "Your Name"`. Use the **Backoffice · Private ▾** switcher in the sidebar or **Public App ↗** on any patch to jump between your local workbench and the shared `/patch/<cf-id>` page.

## Get started

With npm (Node.js >= 18; no Bun, no Postgres, and no git clone required — `bunx pgroast@latest` works the same way):

```
npx pgroast@latest init                  # guided setup (detects AI CLI & Postgres or zero-DB mode)
npx pgroast@latest doctor                # checks installed AI CLIs (claude, codex, agy, opencode, cursor)
npx pgroast@latest <cf-id|thread-url>    # results go to ./pgroast-out/<name>/
npx pgroast@latest publish ./pgroast-out/cf-<id>  # publish (0 AI tokens; opens browser OAuth on first run)
npx pgroast@latest login                 # connect CLI to pgroast.dev (or `whoami` / `logout`)
npx pgroast@latest prepare <cf-id>       # zero-CLI IDE mode: writes PROMPT.md for Cursor/Windsurf chat
```

From a clone:

```
git clone https://github.com/NikolayS/pgroast && cd pgroast
bun run src/cli.ts init-db
bun run src/cli.ts doctor
bun run src/cli.ts <cf-id|thread-url>    # results go to out/<name>/
```

`doctor` makes one small call on each installed CLI and says which backends are usable. If it reports a sign-in problem, run `claude` (then `/login`) or `codex login` and try again.

Claude Code keeps one login per config directory. If you start `claude` through an alias that sets `CLAUDE_CONFIG_DIR`, a plain `pgroast` run uses a different login, which may be expired even though `claude` works for you. Set the same variable for PG Roast:

```
CLAUDE_CONFIG_DIR=~/.claude npx pgroast@latest doctor
```

Fetched pages are cached in `~/.cache/pgroast` when installed from npm and in `data/cache/` in a clone (`PGROAST_CACHE_DIR` overrides both).

Models on the claude backend: roasters, critic, and synthesis default to `opus` (`PGROAST_ROASTER_MODEL` and `PGROAST_CRITIC_MODEL` override them). To use Codex instead, pass `--backend codex`.

## Run

```
pgroast <cf-id|cf-url|message-id|thread-url> [options]
pgroast --self --proposal FILE [--patch FILE ...]
pgroast page <roast.json> [--out FILE] [--site DIR [--base-url URL]]
pgroast doctor
pgroast init-db
```

`pgroast` here is `npx pgroast@latest`, or `bun run src/cli.ts` in a clone.

A whole commitfest, one folder per entry plus an index, resumable:

```
pgroast batch 62 --out ../pgroast-2026-nov --status "Needs review" --concurrency 8
```

`--status` takes `open` (the default: needs review, waiting on author, ready for committer), `all`, or a comma-separated list of CommitFest statuses. An entry that is done is skipped, and the run stops at a usage limit, so the same command continues it later. It commits and pushes nothing.

| Option | Meaning |
|---|---|
| `--blind N` | read only the first N messages of the thread |
| `--before YYYY-MM-DD` | read only messages before the date (UTC); also the precedent cutoff |
| `--hint TEXT` | directed precedent lookup |
| `--out DIR` | output directory; default `./pgroast-out/<slug>` (npm) or `out/<slug>` (clone) |
| `--backend claude\|codex\|agy\|opencode\|cursor\|dual` | which installed CLI runs the model |
| `--roast-level light\|medium\|dark` | verification depth: `light` (idea, thread & 2,547 precedents), `medium` (+ C/H/SQL diffs, `git apply`, `meson compile`, targeted tests), `dark` (+ live patched Postgres SQL stress & reflection) |
| `--flavour NAME` | Fictional AI reviewer archetype (`default` House Blend, `edge-case-hunter`, `spec-lawyer`, `systems-architect`, `perf-hawk`, `storage-skeptic`, `index-specialist`, `production-dba`) |
| `--focus TEXT` | Extra steering prompt to scrutinize specific risk areas deeply (aliases `--steer`, `--prompt`; repeatable). Feeds all 7 angles, Critic, Dark reflection, Synthesizer, and Dark live SQL stress planner |
| `--focus-file PATH` | Load steering instructions from a text or Markdown file (alias `--steer-file`); works in both `pgroast` and `pgroast batch` |
| `--self` | your own proposal before you send it; with `--proposal FILE` for a draft that has no thread yet |
| `--rounds N` | extra reflection rounds after the first pass, default 0 |
| `--no-enrich` | skip the reading of precedent threads and the relevance pass |
| `--dry-run` | build every prompt, call no model |
| `--offline` | use only cached pages |

A roast at `--rounds 0` makes 11 model calls, plus up to 8 for enrichment, and takes a few minutes.

Fetching is polite: a generic User-Agent, at least 1 s between requests per host, read-only, no sign-in, and every page is cached under `data/cache/`.

## Evaluation

`eval/cases.json` holds 18 historical proposals with a known outcome (rejected, accepted, reverted). The roaster reads only the first messages of each thread, and precedents are cut off at that date. The scoring rules were fixed before any result existed: [docs/eval.md](docs/eval.md).

```
bun run src/eval/cli.ts run --run-id ID [--case a,b] [--concurrency 2]
bun run src/eval/cli.ts score ID
```

## Limits

- Models may remember how a well-known old thread ended. Blind mode cannot remove that. Only 2 of the 18 eval cases started after the models' training cutoff.
- Only idea and design are judged. A problem that shows up in the implementation is out of reach.
- The index does not hold list-only threads that never had a CommitFest entry, and search is keyword-based.
- The tone lint is a word list.
- Only the earliest thread of a multi-thread CommitFest entry is read.

## Tests

```
bun run test:all
bun run typecheck:all
```

## License

Apache 2.0, see [LICENSE](LICENSE).
