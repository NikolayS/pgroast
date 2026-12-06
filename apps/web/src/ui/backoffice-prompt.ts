/**
 * Single source of truth for per-agent PgRoast CLI & Backoffice setup prompts
 * and crisp SVG logotypes (shared across Backoffice & CLI tab, Docs, and Patch Detail).
 */

export type AgentGuideId = "claude" | "cursor" | "codex" | "opencode" | "agy" | "any";

export interface AgentGuideMeta {
  id: AgentGuideId;
  label: string;
  cliLabel: string;
  tagline: string;
  logoSvg: string;
}

export const AGENT_GUIDES: AgentGuideMeta[] = [
  {
    id: "claude",
    label: "Claude Code",
    cliLabel: "claude",
    tagline: "Uses your existing Claude subscription login (zero API keys).",
    logoSvg: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 2.5v4.3M12 17.2v4.3M4.8 6.4l3.5 2.4M15.7 15.2l3.5 2.4M2.8 13.5l4.2-.8M17 11.3l4.2-.8M6.2 19.3l2.7-3.4M15.1 8.1l2.7-3.4M17.8 19.3l-2.7-3.4M8.9 8.1 6.2 4.7" stroke="#D97757" stroke-width="2.1" stroke-linecap="round"/><circle cx="12" cy="12" r="2.1" fill="#D97757"/></svg>`,
  },
  {
    id: "cursor",
    label: "Cursor",
    cliLabel: "IDE / agent",
    tagline: "Zero-CLI right inside Cursor chat (`prepare`), or automated Cursor CLI (`agent`).",
    logoSvg: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 2.5 20.5 7.4v9.2L12 21.5 3.5 16.6V7.4L12 2.5Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M12 2.5v9.5l8.5-4.6M12 12 3.5 7.4M12 12v9.5" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" opacity=".8"/><path d="M12 12 20.5 16.6 12 21.5V12Z" fill="currentColor" opacity=".22"/></svg>`,
  },
  {
    id: "codex",
    label: "Codex",
    cliLabel: "codex",
    tagline: "Uses your OpenAI Codex CLI subscription login (zero API keys).",
    logoSvg: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3.2c2.2 0 4.1 1.4 4.7 3.4 2 .4 3.5 2.2 3.5 4.4 0 1.3-.6 2.5-1.5 3.3.5 2-.4 4.1-2.2 5.1-1.3.7-2.8.8-4.1.2-1.2 1.4-3.2 1.8-5 1-1.8-.8-2.8-2.6-2.7-4.5-1.5-1.1-2.2-3.1-1.6-5 .5-1.6 1.8-2.8 3.4-3.1.6-2.7 2.9-4.8 5.5-4.8Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M9.5 10.6 12 9.1l2.5 1.5v2.8L12 14.9l-2.5-1.5v-2.8Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>`,
  },
  {
    id: "opencode",
    label: "OpenCode",
    cliLabel: "opencode",
    tagline: "Uses your OpenCode CLI provider login (zero tool calls during roasting).",
    logoSvg: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="3.2" y="4.2" width="17.6" height="15.6" rx="3.2" stroke="currentColor" stroke-width="1.8"/><path d="m8 9.5 3 2.5-3 2.5M12.8 14.5h3.5" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  },
  {
    id: "agy",
    label: "Antigravity",
    cliLabel: "agy",
    tagline: "Uses your Antigravity (`agy`) Gemini login, or cross-family `dual` mode.",
    logoSvg: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 2.6c.7 4.7 3.9 7.9 8.6 8.6-4.7.7-7.9 3.9-8.6 8.6-.7-4.7-3.9-7.9-8.6-8.6 4.7-.7 7.9-3.9 8.6-8.6Z" fill="#4E86F5" stroke="#4E86F5" stroke-width="1.2" stroke-linejoin="round"/></svg>`,
  },
  {
    id: "any",
    label: "Any AI Agent",
    cliLabel: "auto-detect",
    tagline: "Works in Windsurf, Cline, Roo Code, Aider, Zed, Goose, or any AI agent.",
    logoSvg: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="8.2" stroke="currentColor" stroke-width="1.6" stroke-dasharray="3.2 2.4"/><path d="M12 6.8c.5 2.8 2.4 4.7 5.2 5.2-2.8.5-4.7 2.4-5.2 5.2-.5-2.8-2.4-4.7-5.2-5.2 2.8-.5 4.7-2.4 5.2-5.2Z" fill="currentColor" opacity=".85"/></svg>`,
  },
];

export function renderAgentPickerHtml(selected: AgentGuideId): string {
  return `<div class="agent-picker" role="tablist" aria-label="Choose AI coding agent">${AGENT_GUIDES.map(
    (g) =>
      `<button type="button" role="tab" aria-selected="${g.id === selected ? "true" : "false"}" class="agent-tile${g.id === selected ? " active" : ""}" data-agent-guide="${g.id}"><span class="agent-tile-logo">${g.logoSvg}</span><span class="agent-tile-name">${g.label}</span><span class="agent-tile-cli mono">${g.cliLabel}</span></button>`,
  ).join("")}</div>`;
}

export function buildAgentSetupPrompt(agent: AgentGuideId = "claude", origin = "https://pgroast.dev"): string {
  const cleanOrigin = (origin || "https://pgroast.dev").replace(/\/$/, "");
  const hubFlag = cleanOrigin === "https://pgroast.dev" ? "" : ` --hub ${cleanOrigin}`;
  const backofficeNote = `(Only if I explicitly ask for the optional local Backoffice web UI at http://127.0.0.1:3432: clone https://github.com/NikolayS/pgroast.git, install Bun >= 1.3.5 + Postgres, set \`PGROAST_PUBLIC_HUB_URL=${cleanOrigin}\`, and run \`bun run app:local\`.)`;
  const publishStep = [
    `   - Local machine (zero copy-paste): run \`npx pgroast@latest publish ./pgroast-out/cf-7388${hubFlag}\` — does not re-run the AI; opens my browser once for GitHub/Google authorization and saves \`~/.pgroast/auth.json\` automatically.`,
    `   - Remote SSH / headless box: tell me to open ${cleanOrigin}/auth/cli in my local browser and run the \`npx pgroast@latest login${hubFlag} --token ...\` command shown there.`,
  ];

  if (agent === "any") {
    return [
      `Set up PgRoast on this machine to roast Postgres CommitFest patches and publish to ${cleanOrigin}:`,
      "",
      "IMPORTANT: Do NOT clone pgroast.git, do NOT install Bun or Postgres, and do NOT force me to install a different AI CLI if I already have an AI chat/agent running right here.",
      "",
      "1. Probe installed AI CLIs (`npx pgroast@latest init --json`). Supported CLIs: `claude`, `cursor` (`agent`), `codex`, `opencode`, `agy`.",
      "2. Pick the cleanest path for my machine:",
      "   - If one of those 5 CLIs is already installed and logged in: run `npx pgroast@latest init --zero-db --yes`, verify with `npx pgroast@latest doctor`, and run `npx pgroast@latest 7388 --level light`.",
      "   - Otherwise (Windsurf, Cline, Zed, Aider, Roo Code, Goose, or any IDE chat with no separate CLI): use zero-CLI mode — run `npx pgroast@latest prepare 7388 --level light`, read `./pgroast-out/cf-7388/PROMPT.md`, and write `./pgroast-out/cf-7388/roast.json` directly.",
      `3. Publish the finished roast to ${cleanOrigin} (0 extra AI tokens):`,
      ...publishStep,
      "",
      backofficeNote,
    ].join("\n");
  }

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

  if (agent === "any") {
    return [
      "# Works with ANY AI agent (Windsurf, Cline, Roo Code, Aider, Zed, Goose, etc.):",
      "npx pgroast@latest prepare 7388 --level light",
      "# -> ask your AI agent to read ./pgroast-out/cf-7388/PROMPT.md and write roast.json",
      `npx pgroast@latest publish ./pgroast-out/cf-7388${hubFlag}`,
      "",
      "# Or if you have claude / cursor / codex / opencode / agy CLI installed:",
      "npx pgroast@latest init --zero-db --yes",
      "npx pgroast@latest 7388 --level light",
      `npx pgroast@latest publish ./pgroast-out/cf-7388${hubFlag}`,
      ...backofficeTail,
    ].join("\n");
  }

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
