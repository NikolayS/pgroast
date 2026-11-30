/**
 * Single source of truth for the Personal Backoffice AI-Agent installation prompt
 * (shown as the default installation path across Setup Backoffice, Docs, Space Switcher,
 * and Patch Detail).
 */

export function buildBackofficeInstallPrompt(origin = "https://pgroast.postgres.ai"): string {
  const cleanOrigin = (origin || "https://pgroast.postgres.ai").replace(/\/$/, "");
  return [
    "Set up PgRoast on this machine:",
    "",
    "Option A — Fast CLI only (recommended — requires Node.js >= 18 / npx, NO Bun or Postgres required):",
    "1. Run `npx pgroast init --json` to inspect my OS, AI CLIs (claude, codex, or agy), and local Postgres setup (Homebrew, Postgres.app, Linux, Docker/Podman, Windows/WSL, or zero-DB mode).",
    "2. Run `npx pgroast init --yes` (or `--zero-db --yes` if no Postgres is running) and `npx pgroast doctor`.",
    "3. Run a test roast with `npx pgroast 7388 --level light`.",
    "",
    "Option B — Full local Personal Backoffice web UI (optional, requires Bun >= 1.3.5 + Postgres):",
    "1. If Bun is not installed yet, install it (`curl -fsSL https://bun.sh/install | bash` on macOS/Linux or `irm bun.sh/install.ps1 | iex` on Windows).",
    "2. Clone https://github.com/NikolayS/pgroast.git (or git pull if already cloned) and run `bun install`.",
    "3. Reuse any running local/container Postgres found by `npx pgroast init --json` and write `.env` with `PGROAST_DSN` and `PGROAST_DATABASE_URL` (or run `docker compose -f apps/local/docker-compose.yml up -d` and copy `.env.example` to `.env`).",
    `4. Set \`PGROAST_PUBLIC_HUB_URL=${cleanOrigin}\` in \`.env\`, run \`npx pgroast init-db\`, and start \`bun run app:local\` (http://127.0.0.1:3432).`,
  ].join("\n");
}

export const BACKOFFICE_MANUAL_COMMANDS = [
  "# Fast CLI only (Node.js >= 18, no Bun or Postgres needed):",
  "npx pgroast init",
  "npx pgroast 7388 --level light",
  "",
  "# Optional full local Backoffice web UI (needs Bun + Postgres):",
  "git clone https://github.com/NikolayS/pgroast.git && cd pgroast",
  "bun install",
  "docker compose -f apps/local/docker-compose.yml up -d",
  "cp .env.example .env",
  "npx pgroast init-db",
  "bun run app:local",
].join("\n");
