import { renderStripeApiExplorer, type ApiLang } from "./api-docs-view.ts";
import {
  AGENT_GUIDES,
  buildAgentManualCommands,
  buildAgentSetupPrompt,
  renderAgentPickerHtml,
  type AgentGuideId,
} from "./backoffice-prompt.ts";

export type DocsCategory = "all" | "front-office" | "quota" | "backoffice" | "cli" | "safety";

function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

interface FeatureDocItem {
  id: string;
  category: Exclude<DocsCategory, "all">;
  categoryLabel: string;
  title: string;
  summary: string;
  status: "live" | "next";
  actionLabel?: string;
  actionTab?: string;
  actionPath?: string;
  cliSnippet?: string;
}

const ALL_FEATURES: FeatureDocItem[] = [
  // Front Office
  {
    id: "patches",
    category: "front-office",
    categoryLabel: "Front Office",
    title: "CommitFest patches",
    summary: "The home page opens the current CommitFest. Filter by status, AI verdict, author, reviewer or committer, then share the URL. Select coverage to see progress across CommitFests.",
    status: "live",
    actionLabel: "Browse patches →",
    actionTab: "entries",
  },
  {
    id: "brief",
    category: "front-office",
    categoryLabel: "Front Office",
    title: "CommitFest Brief, Shortlist & Closing Candidates",
    summary: "Open the published snapshot from More → CommitFest brief. Filter shortlisted patches by bug fix, feature, or production signal, and inspect patches worth closing or rethinking. Export any brief as offline HTML, Markdown, or JSON.",
    status: "live",
    actionLabel: "Open Brief →",
    actionTab: "brief",
  },
  {
    id: "patch-mr",
    category: "front-office",
    categoryLabel: "Front Office",
    title: "Per-Patch Collaboration Page (/patch/<cf-id>)",
    summary: "Shareable review hub for every CommitFest entry: multi-model verdict consensus bar, readable pgsql-hackers thread timeline with TL;DR and v1→vN revision chips, and live CFBot unified diff with inline matched -hackers comments and Viewed checkboxes.",
    status: "live",
    actionLabel: "Browse patches →",
    actionTab: "entries",
  },
  {
    id: "observatory",
    category: "front-office",
    categoryLabel: "Front Office",
    title: "PostgreSQL Hacking Observatory",
    summary: "Interactive analytics across 66,000+ PostgreSQL commits: velocity & review timelines, 7×24 UTC hacking rhythm heatmap, subsystem bus-factor quadrant, release-cycle trends, and Committers / Authors / Reviewers / Bug Hunters / Rising Stars leaderboards.",
    status: "live",
    actionLabel: "Open Hackers →",
    actionTab: "hackers",
  },
  {
    id: "hacker-profiles",
    category: "front-office",
    categoryLabel: "Front Office",
    title: "Unified Multi-Email Hacker Profiles (/hacker/<slug>)",
    summary: "Personal contributor pages that merge multiple email addresses, .mailmap aliases, diacritics, and recognized postgresql.org roles into one identity. Includes 52-week heatmap, radial 24h UTC clock, career chart, subsystem DNA, interactive collaboration constellation, commits, reviews, and mailing list activity.",
    status: "live",
    actionLabel: "Explore Profiles →",
    actionTab: "hackers",
  },
  {
    id: "mailing-lists",
    category: "front-office",
    categoryLabel: "Front Office",
    title: "Full PostgreSQL Mailing Lists Archive (Continuous Sync)",
    summary: "All 49 PostgreSQL public mailing lists cataloged and continuously synced with incremental /since/ watermarks + optional authenticated .mbox historical backfill, full-text search, active thread tracking, and direct links to /hacker/<slug> profiles.",
    status: "live",
    actionLabel: "Open Lists →",
    actionTab: "lists",
  },
  {
    id: "cf-stats",
    category: "front-office",
    categoryLabel: "Front Office",
    title: "CommitFest Intelligence & Bottleneck Observatory",
    summary: "6 decision-focused visualizations: 736-square clickable Queue unit chart, Ready-for-Committer Warnings vs. Clean Pickups, 36-patch Dark Evidence Matrix, Subsystem Load vs. Committer Capacity, Author Track Record Beeswarm, and exact Production-Hit triage table.",
    status: "live",
    actionLabel: "Open Stats →",
    actionTab: "stats",
  },
  {
    id: "opinions-team",
    category: "front-office",
    categoryLabel: "Front Office",
    title: "Multi-Model Roasts & Team Coordination",
    summary: "Compare attributed roasts across Claude, Codex, and Antigravity runs (with roast level and flavour recorded on every roast). Search, filter, sort, and paginate all roasts, or post opt-in team claims.",
    status: "live",
    actionLabel: "Open Roasts →",
    actionTab: "opinions",
  },
  {
    id: "themes-seo",
    category: "front-office",
    categoryLabel: "Front Office",
    title: "Day/Night Themes, iOS Home Screen App & SEO",
    summary: "Auto Day/Night themes (Warm Paper by day, Espresso by night across 8 themes), standalone iOS Safari / Android Add-to-Home-Screen app mode, About page, /sitemap.xml, and /llms.txt.",
    status: "live",
    actionLabel: "Open About →",
    actionTab: "about",
  },

  // Weekly Quota Auto-Contribute
  {
    id: "quota-queue",
    category: "quota",
    categoryLabel: "Auto-Contribute",
    title: "Soft-Lease Community Work Queue (/api/v1/contribute/next)",
    summary: "Assigns the highest-value open CommitFest patch with a 45-minute soft lease per backend so multiple contributors never waste quota roasting the same patch with the same model.",
    status: "live",
    actionLabel: "Open Contribute →",
    actionTab: "contribute",
    cliSnippet: "npx pgroast@latest contribute --dry-run",
  },
  {
    id: "quota-window",
    category: "quota",
    categoryLabel: "Auto-Contribute",
    title: "Weekly Reset Window Scheduler (Claude, Codex, Antigravity)",
    summary: "Configure each subscription CLI's weekly reset day/hour (UTC), pre-reset window (e.g. 18 hours before reset), and per-window patch cap. Only spends leftover weekly capacity right before it expires, and stops immediately on any usage or rate limit.",
    status: "live",
    actionLabel: "Open Contribute →",
    actionTab: "contribute",
    cliSnippet: "npx pgroast@latest contribute --init",
  },
  {
    id: "quota-archetype",
    category: "quota",
    categoryLabel: "Auto-Contribute",
    title: "Automatic Subsystem-to-Archetype Routing",
    summary: "Automatically picks the right fictional reviewer archetype for each patch: WAL/buffer patches go to Storage Skeptic, B-tree/GIN/GiST to Index Specialist, planner/executor to Perf Hawk, SQL/parser to Spec Lawyer, replication/hooks to Systems Architect, and pg_stat/backup to Production DBA.",
    status: "live",
    actionLabel: "Try Live Preview →",
    actionTab: "contribute",
    cliSnippet: "npx pgroast@latest contribute --once --flavour auto-by-subsystem",
  },
  {
    id: "quota-progress",
    category: "quota",
    categoryLabel: "Auto-Contribute",
    title: "Live Community Coverage & Progress Tracking",
    summary: "Track overall CommitFest roast coverage (unroasted, baseline, 1+ community roast, 2+ cross-model consensus, active leases, backend breakdown, and top contributors) on the Contribute page or in the terminal.",
    status: "live",
    actionLabel: "Track Progress →",
    actionTab: "contribute",
    cliSnippet: "npx pgroast@latest contribute --status",
  },

  // Personal Backoffice
  {
    id: "bo-workbench",
    category: "backoffice",
    categoryLabel: "Personal Backoffice",
    title: "Local PostgreSQL 19 CommitFest Workbench (127.0.0.1:3432)",
    summary: "Private local web app backed by PostgreSQL 19. Search entries with structured tokens (status:ready, no:committer, has:novel, cfbot:pass, is:starred), save custom searches, add private notes and tags, and keep local Work Items.",
    status: "live",
    actionLabel: "Set up Backoffice →",
    actionTab: "connect",
  },
  {
    id: "bo-studio",
    category: "backoffice",
    categoryLabel: "Personal Backoffice",
    title: "Roast Studio: 3 Verification Levels (Idea-First) × 8 Review Flavours",
    summary: "Every roast starts with idea & design scrutiny (Review Pyramid + 2,547 historical precedents + Critic filter). Light runs that core triage only; Medium adds real C/H/SQL diff review, git apply, meson compile, and targeted tests; Dark adds -Dcassert build, isolated patched PG live SQL stress tests, and a reflection pass.",
    status: "live",
    actionLabel: "Set up Backoffice →",
    actionTab: "connect",
  },
  {
    id: "bo-build-diff",
    category: "backoffice",
    categoryLabel: "Personal Backoffice",
    title: "Git Patch Apply, Build/Test & Inline Diff Comment Compiler",
    summary: "Create isolated PostgreSQL git worktrees, apply CFBot patches, run meson/make builds and tests locally (or on a remote SSH host), inspect unified diffs with inline comments, and compile comments into plain-text 72-column -hackers replies.",
    status: "live",
    actionLabel: "Set up Backoffice →",
    actionTab: "connect",
  },
  {
    id: "bo-drafts-bugs",
    category: "backoffice",
    categoryLabel: "Personal Backoffice",
    title: "4-Gate Email Drafts, Pushback Analysis & pgsql-bugs Triage",
    summary: "Checks every draft against Confidentiality, cfbot attachment rules, 72-column plain-text etiquette, and thread freshness before saving to Gmail drafts (never auto-sends). Also runs long-thread Pushback extraction and production-hit pgsql-bugs triage.",
    status: "live",
    actionLabel: "Set up Backoffice →",
    actionTab: "connect",
  },
  {
    id: "bo-quota-ui",
    category: "backoffice",
    categoryLabel: "Personal Backoffice",
    title: "Backoffice Bulk Roast, Quota Burn & Live Log Stream",
    summary: "Launch parallel Bulk Roasts (1–4 workers, up to 300 patches) directly from the Backoffice Jobs view in either soft-leased Queue mode or CommitFest Batch mode, configure weekly reset schedules, and inspect live streaming logs.",
    status: "live",
    actionLabel: "Set up Backoffice →",
    actionTab: "connect",
    cliSnippet: "npx pgroast@latest batch 62 --out ./out/cf62 --status open --concurrency 3",
  },

  // CLI
  {
    id: "cli-roast",
    category: "cli",
    categoryLabel: "CLI (npx pgroast@latest)",
    title: "Single-Patch & Self-Roast Pre-Review",
    summary: "Roast any CommitFest ID, URL, or message-id against 2,547 historical rejected attempts and reverts. Authors can run --self --proposal FILE --patch FILE to check their own draft before posting to -hackers.",
    status: "live",
    cliSnippet: "npx pgroast@latest 5879 --level medium --flavour edge-case-hunter",
  },
  {
    id: "cli-batch-shortlist",
    category: "cli",
    categoryLabel: "CLI (npx pgroast@latest)",
    title: "Batch CommitFest Roaster, Shortlist & Bugs Triage",
    summary: "Resumably roast a full CommitFest (`batch`), rank shortlisted and closing candidates with git-log subsystem expert routing (`shortlist`), extract stuck-thread blockers (`pushback`), or triage recent `pgsql-bugs` (`bugs`).",
    status: "live",
    cliSnippet: "npx pgroast@latest batch 62 --out ./out/cf62 --status open --limit 10",
  },
  {
    id: "cli-publish-contribute",
    category: "cli",
    categoryLabel: "CLI (npx pgroast@latest)",
    title: "CLI Publish & Weekly Quota Auto-Contribute",
    summary: "Connect CLI via GitHub/Google OAuth (`npx pgroast@latest login` / `logout` / `whoami`), publish any local roast (`npx pgroast@latest publish`), or automate weekly quota roasting (`npx pgroast@latest contribute`).",
    status: "live",
    cliSnippet: "npx pgroast@latest publish ./pgroast-out/cf-5879",
  },
  {
    id: "cli-doctor-db",
    category: "cli",
    categoryLabel: "CLI (npx pgroast@latest)",
    title: "Environment Doctor, Precedent DB Loader & Static HTML Cards",
    summary: "Check installed AI CLIs and subscription logins (`doctor`), load the 2,547-row precedent index into local Postgres (`init-db`), and render standalone HTML cards (`page`).",
    status: "live",
    cliSnippet: "npx pgroast@latest init && npx pgroast@latest doctor",
  },

  // Privacy & Safety
  {
    id: "safe-gate",
    category: "safety",
    categoryLabel: "Privacy & Safety",
    title: "Public-Confidentiality Hard Gate (Client + Server)",
    summary: "Blocks local filesystem paths, tokens, cookies, API keys, and internal codenames on both the local CLI/Backoffice and the Public App server (HTTP 422) before any roast or brief can be published.",
    status: "live",
  },
  {
    id: "safe-human",
    category: "safety",
    categoryLabel: "Privacy & Safety",
    title: "Zero Auto-Posting & Zero Living Committer Impersonation",
    summary: "Nothing ever posts to pgsql-hackers or CommitFest automatically; humans review and take ownership. AI personas use fictional engineering archetypes only — never living people's names.",
    status: "live",
  },
  {
    id: "safe-privacy",
    category: "safety",
    categoryLabel: "Privacy & Safety",
    title: "Zero Raw Emails, Zero Localhost Control & Encrypted Local Secrets",
    summary: "Hacker profiles show unified email counts and domains only (never raw harvestable emails). Public App never controls your localhost; Backoffice binds 127.0.0.1 with per-boot Bearer auth and AES-256-GCM encrypted cookies/tokens.",
    status: "live",
  },
];

export function renderDocsTab(params: {
  origin: string;
  category: DocsCategory;
  search: string;
  apiEndpointId: string;
  apiLang: ApiLang;
  apiParams: Record<string, string>;
  apiLiveStatus: string;
  apiLiveOk: boolean | null;
  apiLiveMeta: string;
  apiLiveBody: string;
  apiLiveLoading: boolean;
  selectedAgent?: AgentGuideId;
}): string {
  const {
    origin,
    category,
    search,
    apiEndpointId,
    apiLang,
    apiParams,
    apiLiveStatus,
    apiLiveOk,
    apiLiveMeta,
    apiLiveBody,
    apiLiveLoading,
  } = params;
  const selectedAgent: AgentGuideId = params.selectedAgent || "claude";
  const activeGuide = AGENT_GUIDES.find((g) => g.id === selectedAgent) || AGENT_GUIDES[0]!;
  const filteredFeatures = filterDocsFeatures(category, search);

  const categories: Array<{ id: DocsCategory; label: string; count: number }> = [
    { id: "all", label: "All features", count: ALL_FEATURES.length },
    { id: "front-office", label: "Front Office", count: ALL_FEATURES.filter((f) => f.category === "front-office").length },
    { id: "quota", label: "Auto-Contribute", count: ALL_FEATURES.filter((f) => f.category === "quota").length },
    { id: "backoffice", label: "Personal Backoffice", count: ALL_FEATURES.filter((f) => f.category === "backoffice").length },
    { id: "cli", label: "CLI", count: ALL_FEATURES.filter((f) => f.category === "cli").length },
    { id: "safety", label: "Privacy & Safety", count: ALL_FEATURES.filter((f) => f.category === "safety").length },
  ];

  const cliCommands: Array<{ cmd: string; desc: string }> = [
    { cmd: "npx pgroast@latest init", desc: "Guided cross-platform setup (zero-DB, Homebrew, Postgres.app, Linux, Windows/WSL, Docker/Podman, or custom DSN)" },
    { cmd: "npx pgroast@latest init --yes", desc: "Zero-prompt auto-configuration — detects your AI CLI & Postgres setup and saves ~/.pgroast/config.json" },
    { cmd: "npx pgroast@latest init --agent", desc: "Print a ready-to-paste onboarding prompt with your machine probe for Claude Code / Codex / Cursor / agy" },
    { cmd: "npx pgroast@latest doctor", desc: "Check installed AI CLIs (claude, codex, agy, opencode, cursor) and your local login status" },
    { cmd: "npx pgroast@latest prepare 7388 --level light", desc: "Zero-CLI mode: write PROMPT.md so Cursor IDE / Windsurf chat can roast directly" },
    { cmd: "npx pgroast@latest 7388 --level light", desc: "Roast one patch locally (idea, thread & 2,547 precedents — no account or Postgres needed)" },
    { cmd: "npx pgroast@latest page ./pgroast-out/cf-7388/roast.json", desc: "Render a self-contained HTML report locally (zero LLM calls)" },
    { cmd: "npx pgroast@latest 7388 --level medium --flavour edge-case-hunter", desc: "Code-aware roast: idea scrutiny + C/H/SQL diffs + git apply + meson compile + targeted tests" },
    { cmd: 'npx pgroast@latest 7388 --level dark --focus "Check WAL crash safety, lock ordering, and standby replay"', desc: "Steered roast: guide all 7 angles, Critic, and Dark live Postgres SQL tests toward specific risk areas (repeatable --focus or --focus-file notes.md)" },
    { cmd: "npx pgroast@latest --self --proposal draft.txt --patch 0001.patch", desc: "Pre-check your own draft proposal privately before posting to pgsql-hackers" },
    { cmd: "npx pgroast@latest login", desc: "Connect CLI to pgroast.dev via GitHub/Google OAuth (opens browser automatically — zero copy-paste; pass --token on SSH)" },
    { cmd: "npx pgroast@latest whoami", desc: "Show your connected handle, auth method (GitHub/Google), and live verification status" },
    { cmd: "npx pgroast@latest logout", desc: "Disconnect CLI and remove saved credentials from ~/.pgroast/auth.json" },
    { cmd: "npx pgroast@latest publish ./pgroast-out/cf-7388", desc: "Upload an existing local roast (0 AI tokens burned; runs confidentiality gate first)" },
    { cmd: "npx pgroast@latest pushback 7388", desc: "Read an entire long-stuck thread and extract blocking objections with quotes" },
    { cmd: "npx pgroast@latest batch 62 --out ./out/cf62 --status open --limit 10 --concurrency 3", desc: "Resumably roast open entries of CommitFest #62 in parallel; stops cleanly on quota limit" },
    { cmd: "npx pgroast@latest shortlist ./out/cf62 --pg-repo ~/postgres", desc: "Rank shortlisted and closing candidates with git-log subsystem expert routing" },
    { cmd: "npx pgroast@latest bugs --days 14 --limit 30", desc: "Triage recent pgsql-bugs threads (production hits vs synthetic hunts)" },
    { cmd: "npx pgroast@latest contribute --init", desc: "Create ~/.pgroast/contribute.json with weekly reset schedules for installed CLIs" },
    { cmd: "npx pgroast@latest contribute --status", desc: "Show live CommitFest coverage progress and your weekly reset countdowns" },
    { cmd: "npx pgroast@latest contribute --dry-run", desc: "Preview the next queued patch and auto-selected flavour (zero LLM calls)" },
    { cmd: "npx pgroast@latest contribute --once --backend claude --level medium --publish", desc: "Claim, roast, and publish 1 CommitFest patch right now" },
    { cmd: "npx pgroast@latest init-db", desc: "Optional: load the 2,547-row historical precedent index into your local Postgres DB" },
  ];

  return `
    <div class="page-head">
      <div class="page-head-main">
        <div class="viz-kicker">Documentation &amp; Quickstart</div>
        <h1 class="page-title">Start in 5 Minutes &amp; Full Reference</h1>
        <div class="page-sub">
          Run your first patch roast with <code class="mono">npx pgroast@latest</code> — no global install, no account, and no Backoffice required.
        </div>
      </div>
      <div class="row" style="gap:6px;flex-wrap:wrap;">
        <a class="btn btn-primary btn-sm" href="#quickstart">5-Min CLI Tutorial ↓</a>
        <a class="btn btn-secondary btn-sm" href="#backoffice-install">Backoffice Agent Prompt ↓</a>
        <a class="btn btn-secondary btn-sm" href="#cli-playground">CLI Playground ↓</a>
        <a class="btn btn-secondary btn-sm" href="#api-reference">API Reference ↓</a>
        <button type="button" class="btn btn-ghost btn-sm" data-open-about="">What is a roast?</button>
      </div>
    </div>

    <!-- 1. STEP-BY-STEP BEGINNER TUTORIAL -->
    <section class="card" id="quickstart">
      <div class="card-head">
        <div>
          <div class="viz-kicker">Step-by-Step Tutorial</div>
          <h2>Roast One Postgres Patch in 5 Minutes</h2>
          <div class="dim" style="font-size:12.5px;margin-top:3px;">
            <strong>No Bun, no Backoffice, no account, and nothing leaves your machine.</strong> You only need <strong>Node.js &ge; 18 (<code class="mono">npx</code>)</strong> and either one logged-in AI CLI (<code class="mono">claude</code>, <code class="mono">codex</code>, <code class="mono">agy</code>, <code class="mono">opencode</code>, or <code class="mono">cursor</code>) or <code class="mono">npx pgroast@latest prepare</code> inside Cursor IDE.
          </div>
        </div>
        <span class="pill p-ok">Uses your existing AI CLI login · Zero API keys</span>
      </div>

      <div class="sheet-callout" style="margin-bottom:14px;">
        <div style="font-weight:600;font-size:13px;margin-bottom:6px;">One-line onboarding (macOS, Linux, WSL, Windows · any Postgres setup or zero-DB)</div>
        <div class="cli-bar" style="margin-bottom:6px;">
          <span class="cli-bar-label">Terminal</span>
          <code class="mono cli-bar-cmd">npx pgroast@latest init</code>
          <button type="button" class="btn btn-primary btn-sm" data-copy-snippet="npx pgroast@latest init">Copy</button>
        </div>
        <div class="cli-bar">
          <span class="cli-bar-label">AI agent</span>
          <code class="mono cli-bar-cmd">Run npx pgroast@latest init --json, configure PgRoast for my local Postgres setup (or zero-DB mode), and roast CommitFest patch 7388.</code>
          <button type="button" class="btn btn-secondary btn-sm" data-copy-snippet="Run npx pgroast@latest init --json, configure PgRoast for my local Postgres setup (or zero-DB mode), and roast CommitFest patch 7388.">Copy</button>
        </div>
        <div class="dim" style="font-size:11.5px;margin-top:6px;">
          Auto-detects Homebrew, Postgres.app, Linux sockets, Docker/Podman containers, Windows TCP, or zero-DB bundled mode (2,547 precedents built in) and saves <code class="mono">~/.pgroast/config.json</code>. Add <code class="mono">--yes</code> for zero prompts.
        </div>
      </div>

      <div class="qs-steps">
        <div class="qs-step">
          <div class="qs-step-head">
            <span class="intro-num">1</span>
            <strong>Run guided setup (or check CLIs)</strong>
          </div>
          <p class="muted" style="font-size:12.5px;margin:0;line-height:1.5;">
            Detects Node.js, your AI CLI (<code class="mono">claude</code>, <code class="mono">codex</code>, <code class="mono">agy</code>, <code class="mono">opencode</code>, or <code class="mono">cursor</code>), and local/container Postgres — or picks zero-DB mode with no Postgres needed.
          </p>
          <div class="qs-cmd">
            <code class="mono">npx pgroast@latest init</code>
            <button type="button" class="btn btn-ghost btn-sm" data-copy-snippet="npx pgroast@latest init">Copy</button>
          </div>
        </div>

        <div class="qs-step">
          <div class="qs-step-head">
            <span class="intro-num">2</span>
            <strong>Roast one patch (Light, idea first)</strong>
          </div>
          <p class="muted" style="font-size:12.5px;margin:0;line-height:1.5;">
            Every roast checks the <strong>idea and design</strong> against 2,547 past Postgres precedents first. Light needs no Postgres checkout and writes to <code class="mono">./pgroast-out/cf-7388/</code>.
          </p>
          <div class="qs-cmd">
            <code class="mono">npx pgroast@latest 7388 --level light</code>
            <button type="button" class="btn btn-ghost btn-sm" data-copy-snippet="npx pgroast@latest 7388 --level light">Copy</button>
          </div>
        </div>

        <div class="qs-step">
          <div class="qs-step-head">
            <span class="intro-num">3</span>
            <strong>Read locally (or test real code)</strong>
          </div>
          <p class="muted" style="font-size:12.5px;margin:0;line-height:1.5;">
            Open <code class="mono">./pgroast-out/cf-7388/roast.md</code> or build an HTML report. With a local <code class="mono">postgres</code> repo, run <code class="mono">--level medium</code> (compile + tests) or <code class="mono">--level dark</code> (+ live Postgres SQL).
          </p>
          <div class="qs-cmd">
            <code class="mono">npx pgroast@latest page ./pgroast-out/cf-7388/roast.json</code>
            <button type="button" class="btn btn-ghost btn-sm" data-copy-snippet="npx pgroast@latest page ./pgroast-out/cf-7388/roast.json">Copy</button>
          </div>
        </div>

        <div class="qs-step" id="identity-auth">
          <div class="qs-step-head">
            <span class="intro-num">4</span>
            <strong>Connect &amp; publish (0 extra AI tokens)</strong>
          </div>
          <p class="muted" style="font-size:12.5px;margin:0;line-height:1.5;">
            Upload the roast from Step 2 without re-running your AI CLI. On first run, it opens your browser for GitHub/Google authorization automatically and saves <code class="mono">~/.pgroast/auth.json</code> (<code class="mono">0600</code>) — zero copy-paste:
          </p>
          <div class="qs-cmd">
            <code class="mono">npx pgroast@latest publish ./pgroast-out/cf-7388</code>
            <button type="button" class="btn btn-ghost btn-sm" data-copy-snippet="npx pgroast@latest publish ./pgroast-out/cf-7388">Copy</button>
          </div>
          <div class="dim" style="font-size:11.5px;">
            Connect upfront with <code class="mono">npx pgroast@latest login</code>, inspect with <code class="mono">npx pgroast@latest whoami</code>, disconnect with <code class="mono">npx pgroast@latest logout</code>, or add <code class="mono">--publish</code> to future roasts.
          </div>
        </div>
      </div>
    </section>

    <!-- 2. PER-AGENT SETUP INSTRUCTIONS (AI AGENT PROMPTS) -->
    <section class="card" id="backoffice-install">
      <div class="card-head">
        <div>
          <div class="viz-kicker">AI Agent Setup Guides</div>
          <h2>Paste Instructions Into Your AI Agent</h2>
          <div class="dim" style="font-size:12.5px;margin-top:3px;">
            Pick your agent below for a tailored, zero-confusion prompt (no irrelevant CLIs, no unnecessary repo clone or Postgres install).
          </div>
        </div>
        <div class="row" style="gap:6px;flex-wrap:wrap;">
          <button type="button" class="btn btn-primary btn-sm" data-copy-bo-prompt="1">Copy ${esc(activeGuide.label)} Prompt</button>
          <button type="button" class="btn btn-secondary btn-sm" data-docs-nav="connect">Open Backoffice &amp; CLI →</button>
        </div>
      </div>
      ${renderAgentPickerHtml(selectedAgent)}
      <div class="dim" style="font-size:12px;margin-bottom:8px;">
        <strong>${esc(activeGuide.label)}</strong> (<code class="mono">${esc(activeGuide.cliLabel)}</code>) — ${esc(activeGuide.tagline)}
      </div>
      <pre class="agent-prompt-pre mono">${esc(buildAgentSetupPrompt(selectedAgent, origin))}</pre>
      <details class="agent-manual-fold">
        <summary>Prefer manual terminal commands for ${esc(activeGuide.label)}?</summary>
        <pre class="agent-prompt-pre mono" style="margin-top:8px;">${esc(buildAgentManualCommands(selectedAgent, origin))}</pre>
      </details>
    </section>

    <!-- 3. INTERACTIVE CLI PLAYGROUND -->
    <section class="card" id="cli-playground">
      <div class="card-head">
        <div>
          <div class="viz-kicker">Interactive CLI Builder</div>
          <h2>CLI Playground (<code class="mono">npx pgroast@latest</code>)</h2>
          <div class="dim" style="font-size:12px;">Pick a task, AI CLI, roast level (every level starts with idea &amp; design scrutiny), and flavour — copy the exact runnable command.</div>
        </div>
        <span class="pill p-ok">5 AI CLIs + Zero-CLI IDE mode</span>
      </div>
      <div class="quota-preview-controls" style="margin-bottom:10px;">
        <label>
          <span class="dim" style="font-size:11px;display:block;margin-bottom:3px;">Command</span>
          <select id="pg-cli-cmd">
            <option value="roast" selected>Roast 1 patch (local only)</option>
            <option value="prepare">Zero-CLI IDE prepare (Cursor / Windsurf)</option>
            <option value="publish">Publish existing local roast (0 AI tokens)</option>
            <option value="login">Connect CLI to pgroast.dev (login)</option>
            <option value="logout">Disconnect CLI (logout)</option>
            <option value="contribute">Quota auto-contribute (--once)</option>
            <option value="batch">Bulk CommitFest batch</option>
            <option value="pushback">Pushback thread archaeology</option>
            <option value="shortlist">Shortlist &amp; closing report</option>
            <option value="bugs">pgsql-bugs production triage</option>
          </select>
        </label>
        <label>
          <span class="dim" style="font-size:11px;display:block;margin-bottom:3px;">AI CLI Backend</span>
          <select id="pg-cli-backend">
            <option value="claude" selected>claude (Claude Code CLI)</option>
            <option value="codex">codex (OpenAI Codex CLI)</option>
            <option value="agy">agy (Antigravity CLI)</option>
            <option value="opencode">opencode (OpenCode CLI)</option>
            <option value="cursor">cursor (Cursor CLI agent)</option>
            <option value="dual">dual (Claude + agy)</option>
          </select>
        </label>
        <label>
          <span class="dim" style="font-size:11px;display:block;margin-bottom:3px;">Model (optional)</span>
          <input type="text" id="pg-cli-model" value="" placeholder="Leave blank for CLI default" />
        </label>
        <label>
          <span class="dim" style="font-size:11px;display:block;margin-bottom:3px;">Flavour (Lens)</span>
          <select id="pg-cli-flavour">
            <option value="default" selected>House Blend (default)</option>
            <option value="auto-by-subsystem">Auto by subsystem</option>
            <option value="edge-case-hunter">The Edge-Case Hunter</option>
            <option value="spec-lawyer">The Spec Lawyer</option>
            <option value="systems-architect">The Systems Architect</option>
            <option value="perf-hawk">The Perf Hawk</option>
            <option value="storage-skeptic">The Storage Skeptic</option>
            <option value="index-specialist">The Index Specialist</option>
            <option value="production-dba">The Production DBA</option>
          </select>
        </label>
        <label>
          <span class="dim" style="font-size:11px;display:block;margin-bottom:3px;">Roast Level (all include idea check)</span>
          <select id="pg-cli-level">
            <option value="light" selected>Light (idea, thread &amp; precedents)</option>
            <option value="medium">Medium (idea + code, build &amp; tests)</option>
            <option value="dark">Dark (idea + build + live PG SQL)</option>
          </select>
        </label>
        <label>
          <span class="dim" style="font-size:11px;display:block;margin-bottom:3px;">CF # / Patch ID</span>
          <input type="text" id="pg-cli-target" value="7388" placeholder="Patch ID or CF #" />
        </label>
        <label style="grid-column:1 / -1;">
          <span class="dim" style="font-size:11px;display:block;margin-bottom:3px;">Steering / focus prompt (optional — adds <code class="mono">--focus</code> to roast &amp; batch)</span>
          <input type="text" id="pg-cli-focus" value="" placeholder='e.g. Check WAL logging, lock ordering under concurrent DDL, and pg_upgrade compatibility' />
        </label>
      </div>
      <div class="cli-bar">
        <span class="cli-bar-label">CMD</span>
        <code class="mono cli-bar-cmd" id="pg-cli-output">npx pgroast@latest 7388 --backend claude --level light --flavour default</code>
        <button type="button" class="btn btn-primary btn-sm" id="pg-cli-copy-btn">Copy</button>
      </div>
      <div class="dim" style="font-size:11.5px;margin-top:6px;">
        Tip: <code class="mono">npx pgroast@latest</code> always runs the latest release without installing globally. Run <code class="mono">npx pgroast@latest login</code> (opens browser once — zero copy-paste), <code class="mono">npx pgroast@latest whoami</code>, or <code class="mono">npx pgroast@latest logout</code> to manage your frontoffice connection.
      </div>
    </section>

    <!-- 3. ARCHITECTURE AT A GLANCE -->
    <section class="card">
      <div class="card-head">
        <h2>How the Three Pieces Fit Together</h2>
        <span class="pill p-ok">Local → Public Trust Model</span>
      </div>
      <div class="intro-grid" style="grid-template-columns:repeat(auto-fit,minmax(220px,1fr));">
        <div class="intro-step">
          <div class="intro-step-head"><span class="intro-num">1</span><strong>CLI (<code class="mono">npx pgroast@latest</code>)</strong></div>
          <p>Fastest way to start. Runs locally on your AI CLI login against 2,547 Postgres precedents. Writes local files only unless you run <code class="mono">publish</code> or opt-in <code class="mono">contribute</code>.</p>
        </div>
        <div class="intro-step">
          <div class="intro-step-head"><span class="intro-num">2</span><strong>Personal Backoffice (optional)</strong></div>
          <p>Optional local PostgreSQL 19 web UI on <code class="mono">127.0.0.1:3432</code> for power reviewers: compile Postgres, inspect diffs, manage Work Items, run Roast Studio, and draft 72-col Gmail replies.</p>
        </div>
        <div class="intro-step">
          <div class="intro-step-head"><span class="intro-num">3</span><strong>Public App (this site)</strong></div>
          <p>Shared hub: CommitFest Briefs, <code class="mono">/patch/&lt;id&gt;</code> pages, Hacking Observatory, <code class="mono">/hacker/&lt;slug&gt;</code> profiles, Mailing Lists Archive, Stats, and the Quota Contribute queue.</p>
        </div>
      </div>
    </section>

    <!-- 4. COMPLETE CLI REFERENCE -->
    <section class="card" id="cli-reference">
      <div class="card-head">
        <div>
          <h2>CLI Command Reference (<code class="mono">npx pgroast@latest</code>)</h2>
          <div class="dim" style="font-size:12px;">Every command works via <code class="mono">npx pgroast@latest …</code> or <code class="mono">bunx pgroast …</code> without global installation</div>
        </div>
      </div>
      <div class="docs-cli-list">
        ${cliCommands
          .map(
            (c) => `
          <div class="docs-cli-row">
            <div style="min-width:0;flex:1;">
              <code class="mono docs-cli-cmd">${esc(c.cmd)}</code>
              <div class="muted" style="font-size:12px;margin-top:3px;">${esc(c.desc)}</div>
            </div>
            <button type="button" class="btn btn-ghost btn-sm" data-copy-snippet="${esc(c.cmd)}">Copy</button>
          </div>
        `,
          )
          .join("")}
      </div>
    </section>

    <!-- 5. COMPLETE FEATURE CATALOG (MOVED BELOW QUICKSTART & CLI) -->
    <section class="card" id="all-features">
      <div class="card-head">
        <div>
          <h2>Complete Feature Catalog (${ALL_FEATURES.length})</h2>
          <div class="dim" style="font-size:12px;">Filter by area or search any command, visualization, or safety gate</div>
        </div>
      </div>

      <div class="obs-dir-controls" style="margin-bottom:10px;">
        <div class="search-box" style="flex:1;margin-bottom:0;">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
          <input id="docs-feature-search" type="search" autocomplete="off" value="${esc(search)}" placeholder="Search any feature, command, or topic (e.g. diff, heatmap, quota, gmail, pushback)…" />
        </div>
      </div>

      <div class="chips" role="tablist" aria-label="Feature categories" style="margin-bottom:12px;">
        ${categories
          .map(
            (c) => `
          <button type="button" class="chip ${category === c.id ? "active" : ""}" data-docs-cat="${c.id}">
            ${esc(c.label)} <span class="dim">(${c.count})</span>
          </button>
        `,
          )
          .join("")}
      </div>

      <div class="docs-feature-grid" id="docs-feature-mount">
        ${renderDocsFeatureCards(filteredFeatures)}
      </div>
    </section>

    <!-- 6. STRIPE-STYLE 3-COLUMN INTERACTIVE API REFERENCE (OpenAPI 3.1) -->
    ${renderStripeApiExplorer({
      origin,
      selectedId: apiEndpointId,
      lang: apiLang,
      paramValues: apiParams,
      liveStatus: apiLiveStatus,
      liveOk: apiLiveOk,
      liveMeta: apiLiveMeta,
      liveBody: apiLiveBody,
      liveLoading: apiLiveLoading,
    })}
  `;
}

export function renderDocsFeatureCards(items: FeatureDocItem[]): string {
  if (items.length === 0) {
    return `<div class="empty-state" style="grid-column:1 / -1;">No features match your filter.</div>`;
  }
  return items
    .map(
      (f) => `
    <article class="docs-feature-card">
      <div class="row" style="justify-content:space-between;gap:6px;margin-bottom:6px;">
        <span class="tag-micro">${esc(f.categoryLabel)}</span>
        <span class="pill ${f.status === "live" ? "p-ok" : "p-warn"}">${f.status === "live" ? "Live" : "Next"}</span>
      </div>
      <h3 class="docs-feature-title">${esc(f.title)}</h3>
      <p class="docs-feature-desc">${esc(f.summary)}</p>
      <div class="docs-feature-foot">
        ${
          f.actionTab
            ? `<button type="button" class="btn btn-secondary btn-sm" data-docs-nav="${esc(f.actionTab)}">${esc(f.actionLabel || "Open →")}</button>`
            : f.actionPath
              ? `<a class="btn btn-secondary btn-sm" href="${esc(f.actionPath)}" target="_blank" rel="noopener">${esc(f.actionLabel || "Open ↗")}</a>`
              : ""
        }
        ${
          f.cliSnippet
            ? `<button type="button" class="btn btn-ghost btn-sm mono" style="font-size:11px;max-width:100%;overflow:hidden;text-overflow:ellipsis;" data-copy-snippet="${esc(f.cliSnippet)}" title="Copy CLI command">${esc(f.cliSnippet)}</button>`
            : ""
        }
      </div>
    </article>
  `,
    )
    .join("");
}

export function filterDocsFeatures(category: DocsCategory, search: string): FeatureDocItem[] {
  const q = search.trim().toLowerCase();
  return ALL_FEATURES.filter((f) => {
    const okCat = category === "all" || f.category === category;
    const okQ = !q || `${f.title} ${f.summary} ${f.categoryLabel} ${f.cliSnippet || ""}`.toLowerCase().includes(q);
    return okCat && okQ;
  });
}
