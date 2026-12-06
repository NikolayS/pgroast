/**
 * Single source of truth for per-agent PgRoast CLI & Backoffice setup prompts
 * (shared across Backoffice & CLI tab, Docs, and Patch Detail).
 */

export type AgentGuideId = "claude" | "cursor" | "codex" | "opencode" | "agy";

export interface AgentGuideMeta {
  id: AgentGuideId;
  label: string;
  cliLabel: string;
  tagline: string;
}

export const AGENT_GUIDES: AgentGuideMeta[] = [
  {
    id: "claude",
    label: "Claude Code",
    cliLabel: "claude",
    tagline: "Uses your existing Claude subscription login (zero API keys).",
  },
  {
    id: "cursor",
    label: "Cursor",
    cliLabel: "Cursor IDE / agent",
    tagline: "Works zero-CLI right inside Cursor chat (`prepare`), or via Cursor CLI (`agent`).",
  },
  {
    id: "codex",
    label: "Codex",
    cliLabel: "codex",
    tagline: "Uses your OpenAI Codex CLI subscription login (zero API keys).",
  },
  {
    id: "opencode",
    label: "OpenCode",
    cliLabel: "opencode",
    tagline: "Uses your OpenCode CLI provider login (zero tool calls during roasting).",
  },
  {
    id: "agy",
    label: "Antigravity",
    cliLabel: "agy",
    tagline: "Uses your Antigravity (`agy`) Gemini login, or cross-family `dual` mode.",
  },
];

export function buildAgentSetupPrompt(agent: AgentGuideId = "claude", origin = "https://pgroast.dev"): string {
  const cleanOrigin = (origin || "https://pgroast.dev").replace(/\/$/, "");
  const hubFlag = cleanOrigin === "https://pgroast.dev" ? "" : ` --hub ${cleanOrigin}`;
  const backofficeNote = `(Only if I explicitly ask for the optional local Backoffice web UI at http://127.0.0.1:3432: clone https://github.com/NikolayS/pgroast.git, install Bun >= 1.3.5 + Postgres, set \`PGROAST_PUBLIC_HUB_URL=${cleanOrigin}\`, and run \`bun run app:local\`.)`;
  const publishStep = [
    `   - Local machine (zero copy-paste): run \`npx pgroast@latest publish ./pgroast-out/cf-7388${hubFlag}\` — does not re-run the AI; opens my browser once for GitHub/Google authorization and saves \`~/.pgroast/auth.json\` automatically.`,
    `   - Remote SSH / headless box: tell me to open ${cleanOrigin}/auth/cli in my local browser and run the \`npx pgroast@latest login${hubFlag} --token ...\` command shown there.`,
  ];

  if (agent === "cursor") {
    return [
      `Set up PgRoast in Cursor to roast Postgres CommitFest patches and publish to ${cleanOrigin}:`,
      "",
      "IMPORTANT: Do NOT clone pgroast.git, do NOT install Bun or Postgres, and do NOT ask me to install or sign into Claude Code.",
      "",
      "Choose whichever Cursor path fits best:",
      "",
      "Path A — Zero-CLI right inside Cursor IDE chat (fastest, no extra CLI install needed):",
      "1. Run `npx pgroast@latest prepare 7388 --level light` to fetch the CommitFest thread, patch, and 2,547 historical Postgres precedents into `./pgroast-out/cf-7388/PROMPT.md`.",
      "2. Read `./pgroast-out/cf-7388/PROMPT.md` and write the resulting JSON to `./pgroast-out/cf-7388/roast.json` using my current Cursor model.",
      `3. Publish the roast to ${cleanOrigin} (0 extra AI tokens):`,
      ...publishStep,
      "",
      "Path B — Automated Cursor CLI (`agent`) for unattended / batch roasting:",
      "1. Check if `agent` is installed (`npx pgroast@latest doctor`). If missing, ask me before running `curl https://cursor.com/install -fsS | bash && agent login`.",
      "2. Save zero-DB config: `npx pgroast@latest init --zero-db --backend cursor --yes`.",
      "3. Run a fast Light roast locally: `npx pgroast@latest 7388 --level light --backend cursor`.",
      `4. Publish with \`npx pgroast@latest publish ./pgroast-out/cf-7388${hubFlag}\` (or add \`--publish${hubFlag}\` on future roasts).`,
      "",
      backofficeNote,
    ].join("\n");
  }

  if (agent === "codex") {
    return [
      `Set up PgRoast with OpenAI Codex CLI (\`codex\`) to roast Postgres CommitFest patches and publish to ${cleanOrigin}:`,
      "",
      "IMPORTANT: Do NOT clone pgroast.git, do NOT install Bun or Postgres, and do NOT force Claude login — use my `codex` CLI.",
      "",
      "1. Check that `codex` is installed and logged in (`npx pgroast@latest doctor`). If not logged in, tell me to run `codex login`.",
      "2. Configure fast zero-DB mode (2,547 precedents bundled, no local Postgres required):",
      "   `npx pgroast@latest init --zero-db --backend codex --yes`",
      "3. Run a fast Light roast locally (idea & precedents; nothing is published yet):",
      "   `npx pgroast@latest 7388 --level light --backend codex`",
      `4. Publish the finished roast to ${cleanOrigin} (0 extra AI tokens):`,
      ...publishStep,
      "",
      backofficeNote,
    ].join("\n");
  }

  if (agent === "opencode") {
    return [
      `Set up PgRoast with OpenCode CLI (\`opencode\`) to roast Postgres CommitFest patches and publish to ${cleanOrigin}:`,
      "",
      "IMPORTANT: Do NOT clone pgroast.git, do NOT install Bun or Postgres, and do NOT force Claude login — use my `opencode` CLI.",
      "",
      "1. Check if `opencode` is installed and logged in (`npx pgroast@latest doctor`). If missing, ask me before running `curl -fsSL https://opencode.ai/install | bash && opencode auth login`.",
      "2. Configure fast zero-DB mode (2,547 precedents bundled, no local Postgres required):",
      "   `npx pgroast@latest init --zero-db --backend opencode --yes`",
      "3. Run a fast Light roast locally (idea & precedents; nothing is published yet):",
      "   `npx pgroast@latest 7388 --level light --backend opencode`",
      `4. Publish the finished roast to ${cleanOrigin} (0 extra AI tokens):`,
      ...publishStep,
      "",
      backofficeNote,
    ].join("\n");
  }

  if (agent === "agy") {
    return [
      `Set up PgRoast with Antigravity CLI (\`agy\`) to roast Postgres CommitFest patches and publish to ${cleanOrigin}:`,
      "",
      "IMPORTANT: Do NOT clone pgroast.git, do NOT install Bun or Postgres, and do NOT force Claude login — use my `agy` CLI.",
      "",
      "1. Check that `agy` is installed and logged in (`npx pgroast@latest doctor`).",
      "2. Configure fast zero-DB mode (2,547 precedents bundled, no local Postgres required):",
      "   `npx pgroast@latest init --zero-db --backend agy --yes`",
      "3. Run a fast Light roast locally (use `--backend dual` if both `agy` and `claude` are signed in for cross-family verification):",
      "   `npx pgroast@latest 7388 --level light --backend agy`",
      `4. Publish the finished roast to ${cleanOrigin} (0 extra AI tokens):`,
      ...publishStep,
      "",
      backofficeNote,
    ].join("\n");
  }

  // Default: Claude Code
  return [
    `Set up PgRoast with Claude Code (\`claude\`) to roast Postgres CommitFest patches and publish to ${cleanOrigin}:`,
    "",
    "IMPORTANT: Do NOT clone pgroast.git and do NOT install Bun or Postgres for CLI roasting.",
    "",
    "1. Check that `claude` is installed and signed in (`npx pgroast@latest doctor`). If not logged in, tell me to run `claude` and `/login`.",
    "2. Configure fast zero-DB mode (2,547 precedents bundled, no local Postgres required):",
    "   `npx pgroast@latest init --zero-db --backend claude --yes`",
    "3. Run a fast Light roast locally (idea & precedents; nothing is published yet):",
    "   `npx pgroast@latest 7388 --level light --backend claude`",
    `4. Publish the finished roast to ${cleanOrigin} (0 extra AI tokens):`,
    ...publishStep,
    "",
    backofficeNote,
  ].join("\n");
}

export function buildAgentManualCommands(agent: AgentGuideId = "claude", origin = "https://pgroast.dev"): string {
  const cleanOrigin = (origin || "https://pgroast.dev").replace(/\/$/, "");
  const hubFlag = cleanOrigin === "https://pgroast.dev" ? "" : ` --hub ${cleanOrigin}`;
  const backofficeTail = [
    "",
    "# Optional full local Backoffice web UI (needs Bun >= 1.3.5 + Postgres):",
    "git clone https://github.com/NikolayS/pgroast.git && cd pgroast",
    "bun install && cp .env.example .env",
    "docker compose -f apps/local/docker-compose.yml up -d",
    "npx pgroast@latest init-db && bun run app:local",
  ];

  if (agent === "cursor") {
    return [
      "# Option A — Zero-CLI right inside Cursor IDE chat (no extra CLI install):",
      "npx pgroast@latest prepare 7388 --level light",
      "# -> ask Cursor chat to read ./pgroast-out/cf-7388/PROMPT.md and write roast.json",
      `npx pgroast@latest publish ./pgroast-out/cf-7388${hubFlag}`,
      "",
      "# Option B — Automated Cursor CLI (`agent`):",
      "# curl https://cursor.com/install -fsS | bash && agent login",
      "npx pgroast@latest init --zero-db --backend cursor --yes",
      "npx pgroast@latest 7388 --level light --backend cursor",
      `npx pgroast@latest publish ./pgroast-out/cf-7388${hubFlag}`,
      ...backofficeTail,
    ].join("\n");
  }

  if (agent === "codex") {
    return [
      "# Fast CLI only with OpenAI Codex (Node.js >= 18; no Bun or Postgres needed):",
      "npx pgroast@latest init --zero-db --backend codex --yes",
      "npx pgroast@latest doctor",
      "npx pgroast@latest 7388 --level light --backend codex",
      `npx pgroast@latest publish ./pgroast-out/cf-7388${hubFlag}`,
      ...backofficeTail,
    ].join("\n");
  }

  if (agent === "opencode") {
    return [
      "# Fast CLI only with OpenCode (Node.js >= 18; no Bun or Postgres needed):",
      "# curl -fsSL https://opencode.ai/install | bash && opencode auth login",
      "npx pgroast@latest init --zero-db --backend opencode --yes",
      "npx pgroast@latest doctor",
      "npx pgroast@latest 7388 --level light --backend opencode",
      `npx pgroast@latest publish ./pgroast-out/cf-7388${hubFlag}`,
      ...backofficeTail,
    ].join("\n");
  }

  if (agent === "agy") {
    return [
      "# Fast CLI only with Antigravity (Node.js >= 18; no Bun or Postgres needed):",
      "npx pgroast@latest init --zero-db --backend agy --yes",
      "npx pgroast@latest doctor",
      "npx pgroast@latest 7388 --level light --backend agy",
      `npx pgroast@latest publish ./pgroast-out/cf-7388${hubFlag}`,
      ...backofficeTail,
    ].join("\n");
  }

  return [
    "# Fast CLI only with Claude Code (Node.js >= 18; no Bun or Postgres needed):",
    "npx pgroast@latest init --zero-db --backend claude --yes",
    "npx pgroast@latest doctor",
    "npx pgroast@latest 7388 --level light --backend claude",
    `npx pgroast@latest publish ./pgroast-out/cf-7388${hubFlag}`,
    ...backofficeTail,
  ].join("\n");
}

export function buildBackofficeInstallPrompt(origin = "https://pgroast.dev"): string {
  return buildAgentSetupPrompt("claude", origin);
}

export const BACKOFFICE_MANUAL_COMMANDS = buildAgentManualCommands("claude", "https://pgroast.dev");
