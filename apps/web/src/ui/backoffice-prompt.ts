/**
 * Single source of truth for the Personal Backoffice AI-Agent installation prompt
 * (shown as the default installation path across Setup Backoffice, Docs, Space Switcher,
 * and Patch Detail).
 */

export function buildBackofficeInstallPrompt(origin = "https://pgroast.dev"): string {
  const cleanOrigin = (origin || "https://pgroast.dev").replace(/\/$/, "");
  const hubFlag = cleanOrigin === "https://pgroast.dev" ? "" : ` --hub ${cleanOrigin}`;
  return [
    `Set up PgRoast CLI on this machine to roast Postgres CommitFest patches and publish to ${cleanOrigin}:`,
    "",
    "IMPORTANT: Do NOT clone pgroast.git, do NOT install Bun or Postgres, and do NOT force Claude login if Cursor (`agent`), OpenCode (`opencode`), Codex (`codex`), or Antigravity (`agy`) is already installed or preferred.",
    "",
    "1. Check what AI CLIs are installed (`npx pgroast@latest init --json`). Supported backends: `claude`, `codex`, `agy`, `opencode`, `cursor` (Cursor CLI `agent` / `cursor-agent`).",
    "   - If I am already inside Cursor IDE / Windsurf and don't want to install or log into a separate CLI, use the zero-CLI IDE flow: run `npx pgroast@latest prepare 7388 --level light`, read `./out/cf-7388/PROMPT.md`, write `./out/cf-7388/roast.json`, and publish with `npx pgroast@latest publish ./out/cf-7388`.",
    "   - If I want automated Cursor CLI roasting and `agent` is not installed yet, ask me before running `curl https://cursor.com/install -fsS | bash && agent login`.",
    "   - If I use OpenCode and `opencode` is not installed yet, ask me before running `curl -fsSL https://opencode.ai/install | bash && opencode auth login`.",
    "2. Configure fast CLI-only zero-DB mode (bundled 2,547 precedents, no local Postgres required):",
    "   `npx pgroast@latest init --zero-db --yes` (add `--backend cursor` if using Cursor CLI).",
    "3. Run `npx pgroast@latest doctor` to verify my AI CLI works.",
    "4. Run a fast Light roast locally (nothing is published yet):",
    "   `npx pgroast@latest 7388 --level light` (add `--backend cursor` if using Cursor CLI).",
    `5. Publish the roast to ${cleanOrigin}:`,
    `   - Local machine (zero copy-paste): run \`npx pgroast@latest publish ./out/cf-7388${hubFlag}\` — it opens my browser for GitHub/Google sign-in on first run and saves \`~/.pgroast/auth.json\` automatically (or add \`--publish${hubFlag}\` to future roasts).`,
    `   - Remote SSH / headless box: tell me to open ${cleanOrigin}/auth/cli in my local browser and paste the \`npx pgroast@latest login${hubFlag} --token ...\` command shown there.`,
    "",
    "(Only if I explicitly ask for the optional local Backoffice web UI at http://127.0.0.1:3432: clone https://github.com/NikolayS/pgroast.git, install Bun >= 1.3.5 + Postgres, set `PGROAST_PUBLIC_HUB_URL=" + cleanOrigin + "`, and run `bun run app:local`.)",
  ].join("\n");
}

export const BACKOFFICE_MANUAL_COMMANDS = [
  "# Fast CLI only (Node.js >= 18; NO git clone, NO Bun, NO Postgres needed):",
  "npx pgroast@latest init --zero-db --yes",
  "npx pgroast@latest doctor",
  "npx pgroast@latest 7388 --level light",
  "",
  "# Publish to https://pgroast.dev (default hub — opens browser automatically on first run):",
  "npx pgroast@latest publish ./out/cf-7388",
  "",
  "# Optional: use Cursor CLI instead of Claude Code:",
  "# curl https://cursor.com/install -fsS | bash && agent login",
  "# npx pgroast@latest 7388 --level light --backend cursor --publish",
  "",
  "# Optional full local Backoffice web UI (needs Bun + Postgres):",
  "git clone https://github.com/NikolayS/pgroast.git && cd pgroast",
  "bun install && cp .env.example .env",
  "docker compose -f apps/local/docker-compose.yml up -d",
  "npx pgroast@latest init-db && bun run app:local",
].join("\n");
