/**
 * Single source of truth for the Personal Backoffice AI-Agent installation prompt
 * (shown as the default installation path across Setup Backoffice, Docs, Space Switcher,
 * and Patch Detail).
 */

export function buildBackofficeInstallPrompt(origin = "https://pgroast.dev"): string {
  const cleanOrigin = (origin || "https://pgroast.dev").replace(/\/$/, "");
  return [
    `Set up PgRoast CLI on this machine to roast Postgres CommitFest patches and publish to ${cleanOrigin}:`,
    "",
    "IMPORTANT: Do NOT clone pgroast.git, do NOT install Bun or Postgres, and do NOT force Claude login if Cursor (`agent`), OpenCode (`opencode`), Codex (`codex`), or Antigravity (`agy`) is already installed or preferred.",
    "",
    "1. Check what AI CLIs are installed (`npx pgroast init --json`). Supported backends: `claude`, `codex`, `agy`, `opencode`, `cursor` (Cursor CLI `agent` / `cursor-agent`).",
    "   - If I am already inside Cursor IDE / Windsurf and don't want to install or log into a separate CLI, use the zero-CLI IDE flow: run `npx pgroast prepare 7388 --level light`, read `./out/cf-7388/PROMPT.md`, write `./out/cf-7388/roast.json`, and publish with `npx pgroast publish ./out/cf-7388`.",
    "   - If I want automated Cursor CLI roasting and `agent` is not installed yet, ask me before running `curl https://cursor.com/install -fsS | bash && agent login`.",
    "   - If I use OpenCode and `opencode` is not installed yet, ask me before running `curl -fsSL https://opencode.ai/install | bash && opencode auth login`.",
    "2. Configure fast CLI-only zero-DB mode (bundled 2,547 precedents, no local Postgres required):",
    "   `npx pgroast init --zero-db --yes` (add `--backend cursor` if using Cursor CLI).",
    "3. Run `npx pgroast doctor` to verify my AI CLI works.",
    "4. Run a fast Light roast locally (nothing is published yet):",
    "   `npx pgroast 7388 --level light` (add `--backend cursor` if using Cursor CLI).",
    `5. To publish sanitized roasts to ${cleanOrigin} (works on remote SSH machines without a local browser):`,
    `   - Ask me for my publish token (starts with \`pgroast_pub_\`) or invite code, then run:`,
    `     \`npx pgroast login --hub ${cleanOrigin} --token <MY_TOKEN>\``,
    `   - Publish the roast: \`npx pgroast publish ./out/cf-7388 --hub ${cleanOrigin}\` (or add \`--publish --hub ${cleanOrigin}\` to future roasts).`,
    "",
    "(Only if I explicitly ask for the optional local Backoffice web UI at http://127.0.0.1:3432: clone https://github.com/NikolayS/pgroast.git, install Bun >= 1.3.5 + Postgres, set `PGROAST_PUBLIC_HUB_URL=" + cleanOrigin + "`, and run `bun run app:local`.)",
  ].join("\n");
}

export const BACKOFFICE_MANUAL_COMMANDS = [
  "# Fast CLI only (Node.js >= 18; NO git clone, NO Bun, NO Postgres needed):",
  "npx pgroast init --zero-db --yes",
  "npx pgroast doctor",
  "npx pgroast 7388 --level light",
  "",
  "# Save your publish token once (works over SSH too) and publish to https://pgroast.dev:",
  "npx pgroast login --hub https://pgroast.dev --token pgroast_pub_YOUR_TOKEN",
  "npx pgroast publish ./out/cf-7388 --hub https://pgroast.dev",
  "",
  "# Optional: use Cursor CLI instead of Claude Code:",
  "# curl https://cursor.com/install -fsS | bash && agent login",
  "# npx pgroast 7388 --level light --backend cursor --publish --hub https://pgroast.dev",
  "",
  "# Optional full local Backoffice web UI (needs Bun + Postgres):",
  "git clone https://github.com/NikolayS/pgroast.git && cd pgroast",
  "bun install && cp .env.example .env",
  "docker compose -f apps/local/docker-compose.yml up -d",
  "npx pgroast init-db && bun run app:local",
].join("\n");
