#!/usr/bin/env bun
// pgroast <cf-id|cf-url|message-id|thread-url> [--blind N] [--before DATE] [--hint TEXT] [--out DIR]
//         [--backend claude|codex] [--rounds N] [--self] [--dry-run]
// pgroast --self --proposal FILE [--patch FILE ...]
// pgroast page <roast.json> [--out FILE] [--site DIR [--base-url URL]]
// pgroast pushback <cf-id|cf-url|thread-url> [--out DIR] [--backend claude|codex] [--dry-run] [--offline]
// pgroast doctor
//
// Writes roast.md, roast.json and roast-summary.txt to a local directory. It never posts
// anything anywhere.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderPage, safeUrl, siteFiles } from "./roast/page.ts";
import type { Roast } from "./roast/schema.ts";
import { loadPushbackInput, pushbackSlug, renderPushbackMarkdown, runPushback } from "./roast/pushback.ts";
import { DEFAULT_OUT_ROOT, REPO_ROOT, stats as fetchStats } from "./thread/fetch.ts";
import { loadProposal, validateDate } from "./thread/load.ts";
import { loadLocalProposal } from "./thread/local.ts";
import { runDoctor } from "./roast/doctor.ts";
import {
  isValidRoastFlavour,
  isValidRoastLevel,
  normalizeRoastFlavour,
  normalizeRoastLevel,
  ROAST_FLAVOURS,
  ROAST_LEVELS,
  type RoastFlavour,
  type RoastLevel,
} from "./roast/flavours.ts";
import {
  BACKENDS,
  claudeModelQualityWarning,
  createBackend,
  DryRunBackend,
  modelsFromEnv,
  pickBackend,
  type BackendName,
} from "./roast/llm.ts";
import { closePrecedents } from "./roast/precedents.ts";
import { runRoast, slugFor } from "./roast/pipeline.ts";
import { detectAvailableAgents, parseAgentList, runAgenticReview, type AgenticMember } from "./roast/agentic.ts";
import { summarizeFindingCounts, type ReviewReportV2 } from "./roast/report-v2.ts";
import { detectLocalPgRepo } from "./roast/verify.ts";
import { renderCompactMarkdown, renderMarkdown, renderSummary } from "./roast/render.ts";

export function getCliVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { version?: string };
    return pkg.version || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function makeStyle(useColor: boolean) {
  const wrap = (code: string) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
  return {
    bold: wrap("1"),
    dim: wrap("2"),
    cyan: wrap("36"),
    green: wrap("32"),
    yellow: wrap("33"),
    red: wrap("31"),
  };
}

function colorVerdict(verdict: string, useColor: boolean): string {
  const s = makeStyle(useColor);
  if (verdict === "NO-FUNDAMENTAL-OBJECTION") return s.bold(s.green(verdict));
  if (verdict === "NEEDS-COMMITTER-EYES") return s.bold(s.cyan(verdict));
  if (verdict === "NEEDS-DESIGN-DISCUSSION") return s.bold(s.yellow(verdict));
  if (verdict === "LIKELY-REJECT") return s.bold(s.red(verdict));
  return s.bold(verdict);
}

export function renderUsage(useColor = Boolean(process.stdout.isTTY && !process.env.NO_COLOR)): string {
  const s = makeStyle(useColor);
  const ver = getCliVersion();
  const cmd = (c: string) => s.cyan(c);
  const h = (t: string) => s.bold(t);
  const d = (t: string) => s.dim(t);

  return [
    `${s.bold("pgroast")} ${d(`v${ver}`)} — AI-assisted Postgres patch roasting: idea scrutiny, code diffs, builds, tests & live SQL stress`,
    "",
    h("Usage:"),
    `  ${cmd("pgroast")} <patch> [options]        Roast a CommitFest ID/URL, message-id, or thread URL`,
    `  ${cmd("pgroast review")} <patch> [options] Agentic deep code + reproducer review (Claude/Codex/AGY in compiled PG worktree)`,
    `  ${cmd("pgroast")} <command> [options]      Run a subcommand`,
    "",
    h("Quick Start:"),
    `  ${cmd("pgroast init")}                                  ${d("Guided setup (zero-DB, local Postgres, Docker/Podman, or custom DSN)")}`,
    `  ${cmd("pgroast init --agent")}                          ${d("Print a 1-paste onboarding prompt for your AI coding agent")}`,
    `  ${cmd("pgroast doctor")}                                ${d("Check AI CLIs, Postgres repo, build tools & login")}`,
    `  ${cmd("pgroast 7388 --level light")}                    ${d("Idea & design scrutiny + 2,547 precedents (no Postgres needed)")}`,
    `  ${cmd("pgroast 7388 --level medium")}                   ${d("+ C/H/SQL diffs, git apply, meson compile & tests")}`,
    `  ${cmd("pgroast 7388 --level dark")}                     ${d("+ isolated patched Postgres live SQL stress & reflection")}`,
    `  ${cmd("pgroast 7388 --level medium --publish")}         ${d("Roast locally, run privacy gate & publish to hub")}`,
    "",
    h("Commands:"),
    `  ${cmd("init")} / ${cmd("setup")}          Cross-platform quickstart wizard (--yes, --zero-db, --dsn, --json, --agent)`,
    `  ${cmd("doctor")}                Check AI CLIs, Postgres repo, meson/ninja/psql, and publish token`,
    `  ${cmd("login")} / ${cmd("logout")} / ${cmd("whoami")}  Sign in, sign out, or inspect saved publish auth (~/.pgroast/auth.json)`,
    `  ${cmd("publish")} <path>        Run confidentiality gate and publish a sanitized roast`,
    `  ${cmd("prepare")} <patch>       Build PROMPT.md locally (zero LLM calls) for Cursor IDE / chat roasting`,
    `  ${cmd("contribute")} [flags]    Spend leftover weekly OAuth quota on open CommitFest patches`,
    `  ${cmd("batch")} <cf-num>        Roast open entries of a CommitFest in parallel (resumable)`,
    `  ${cmd("shortlist")} <dir>       Rank finished roasts into shortlist and top-reject lists`,
    `  ${cmd("pushback")} <patch>      Extract blocking objections from a long-stuck thread`,
    `  ${cmd("bugs")} [flags]          Triage recent pgsql-bugs (production hits vs synthetic hunts)`,
    `  ${cmd("page")} <roast.json>     Render a standalone HTML report locally (zero LLM calls)`,
    `  ${cmd("init-db")}               Create the local precedent database (2,547 historical rows)`,
    "",
    h("Options:"),
    `  ${cmd("--level L")}             light (idea), medium ${d("(default: +build/test)")}, dark (+live SQL stress)`,
    `  ${cmd("--flavour NAME")}        default ${d("(House Blend)")}, edge-case-hunter, spec-lawyer, systems-architect,`,
    `                        perf-hawk, storage-skeptic, index-specialist, production-dba`,
    `  ${cmd("--focus TEXT")}          Extra steering prompt / specific areas to scrutinize deeply ${d("(alias: --steer)")}`,
    `  ${cmd("--focus-file PATH")}     Load steering instructions from a text/markdown file`,
    `  ${cmd("--backend NAME")}        claude, codex, agy, opencode, cursor, or dual ${d("(default: PGROAST_BACKEND or auto)")}`,
    `  ${cmd("--model NAME")}          Override model ${d("(e.g. opus, or per-agent: claude=opus,codex=codex-default)")}`,
    `  ${cmd("--agents LIST")}         Coding agents for \`pgroast review\` ${d("(claude, claude-work/cw, codex, agy, or all)")}`,
    `  ${cmd("--prior PATH")}          Prior report.json to track fixed vs open findings across revisions`,
    `  ${cmd("--revision LABEL")}      Override detected patch revision label ${d("(e.g. v4)")}`,
    `  ${cmd("--no-master-baseline")} Skip unpatched master comparison build in \`pgroast review\``,
    `  ${cmd("--effort LEVEL")}        Reasoning effort for claude/codex ${d("(low, medium, high, xhigh, max)")}`,
    `  ${cmd("--pg-repo PATH")}        Local postgres.git path for Medium/Dark apply, build & tests`,
    `  ${cmd("--skip-verify")}         Skip local git apply / meson build / live SQL harness`,
    `  ${cmd("--publish")}             Publish sanitized roast to the Public App after finishing`,
    `  ${cmd("--hub URL")}             Target Public App URL for --publish`,
    `  ${cmd("--token TOK")}           Publish token override for --publish`,
    `  ${cmd("--out DIR")}             Output directory ${d("(default: out/<slug>)")}`,
    `  ${cmd("--self")}                Roast your own draft before posting ${d("(use with --proposal FILE)")}`,
    `  ${cmd("--proposal FILE")}       Draft email file on disk ${d("(with --self)")}`,
    `  ${cmd("--patch FILE")}          Patch file on disk ${d("(repeatable, with --proposal)")}`,
    `  ${cmd("--rounds N")}            Extra review rounds 0..6 ${d("(default: 0; dark defaults to 1)")}`,
    `  ${cmd("--blind N")}             Read only the first N messages of the thread`,
    `  ${cmd("--before DATE")}         Read only messages before YYYY-MM-DD ${d("(also precedent cutoff)")}`,
    `  ${cmd("--hint TEXT")}           Directed precedent lookup hint`,
    `  ${cmd("--no-enrich")}           Skip precedent thread reading and relevance filtering`,
    `  ${cmd("--dry-run")}             Build prompts locally without calling any model`,
    `  ${cmd("--offline")}             Use cached archive pages only`,
    `  ${cmd("-V, --version")}         Show pgroast version`,
    `  ${cmd("-h, --help")}            Show this help message`,
    "",
    d("Run 'pgroast <command> --help' for subcommand options."),
    d("All files stay local unless you pass '--publish' or run 'pgroast publish'."),
  ].join("\n");
}

export interface CliArgs {
  input: string;
  blind?: number;
  before?: string;
  hint?: string;
  out?: string;
  backend?: BackendName;
  model?: string;
  effort?: string;
  pgRepo?: string;
  skipVerify?: boolean;
  publish?: boolean;
  unpublished?: boolean;
  patchRef?: string;
  hubUrl?: string;
  token?: string;
  roastLevel?: RoastLevel;
  roastFlavour?: RoastFlavour;
  focusPrompt?: string;
  focusFile?: string;
  doctor?: boolean;
  initDb?: boolean;
  noEnrich?: boolean;
  self?: boolean;
  proposal?: string;
  patches?: string[];
  rounds?: number;
  page?: { json: string; out?: string; site?: string; baseUrl?: string };
  pushback?: boolean;
  dryRun: boolean;
  offline: boolean;
  /** Agentic v2 review engine mode (`pgroast review` or `--engine agentic` / `--agents`). */
  engine?: "legacy" | "agentic";
  agents?: AgenticMember[];
  priorReport?: string;
  revision?: string;
  noMasterBaseline?: boolean;
}

export function parseArgs(argv: string[]): CliArgs | "help" | "version" {
  const a: CliArgs = { input: "", dryRun: false, offline: false };
  if (argv[0] === "version") return "version";
  if (argv[0] === "page") return parsePageArgs(argv.slice(1));
  const rest = [...argv];
  if (rest[0] === "pushback") {
    rest.shift();
    a.pushback = true;
  } else if (rest[0] === "review") {
    rest.shift();
    a.engine = "agentic";
  }
  const value = (flag: string, inline: string | undefined): string => {
    const v = inline ?? rest.shift();
    if (v == null || v === "") throw new Error(`${flag} needs a value`);
    return v;
  };
  while (rest.length) {
    const tok = rest.shift()!;
    const eq = tok.startsWith("--") && tok.includes("=") ? tok.indexOf("=") : -1;
    const flag = eq > 0 ? tok.slice(0, eq) : tok;
    const inline = eq > 0 ? tok.slice(eq + 1) : undefined;
    switch (flag) {
      case "-h":
      case "--help":
        return "help";
      case "-v":
      case "-V":
      case "--version":
        return "version";
      case "--blind": {
        const n = Number(value(flag, inline));
        if (!Number.isInteger(n) || n < 1) throw new Error("--blind needs a positive integer");
        a.blind = n;
        break;
      }
      case "--before":
        a.before = validateDate(value(flag, inline));
        break;
      case "--hint":
        a.hint = value(flag, inline);
        break;
      case "--out":
        a.out = value(flag, inline);
        break;
      case "--backend": {
        const b = value(flag, inline).toLowerCase();
        if (!(BACKENDS as readonly string[]).includes(b)) {
          throw new Error("--backend must be claude, codex, agy, opencode, cursor, or dual");
        }
        a.backend = b as BackendName;
        break;
      }
      case "--model":
        a.model = value(flag, inline).trim();
        break;
      case "--effort":
        a.effort = value(flag, inline).trim().toLowerCase();
        break;
      case "--pg-repo":
        a.pgRepo = value(flag, inline);
        break;
      case "--skip-verify":
        a.skipVerify = true;
        break;
      case "--publish":
        a.publish = true;
        break;
      case "--unpublished":
        a.unpublished = true;
        break;
      case "--patch-ref":
        a.patchRef = value(flag, inline).trim();
        a.unpublished = true;
        break;
      case "--hub":
        a.hubUrl = value(flag, inline);
        break;
      case "--token":
        a.token = value(flag, inline);
        break;
      case "--roast-level":
      case "--level": {
        const lv = value(flag, inline).toLowerCase();
        if (!isValidRoastLevel(lv)) {
          throw new Error(`--roast-level must be one of: ${ROAST_LEVELS.join(", ")}`);
        }
        a.roastLevel = normalizeRoastLevel(lv);
        break;
      }
      case "--flavour":
      case "--flavor": {
        const fl = value(flag, inline);
        if (!isValidRoastFlavour(fl)) {
          throw new Error(`--flavour must be one of: ${ROAST_FLAVOURS.join(", ")}`);
        }
        a.roastFlavour = normalizeRoastFlavour(fl);
        break;
      }
      case "--focus":
      case "--steer":
      case "--prompt": {
        const txt = value(flag, inline).trim();
        if (txt) a.focusPrompt = a.focusPrompt ? `${a.focusPrompt}\n\n${txt}` : txt;
        break;
      }
      case "--focus-file":
      case "--steer-file":
        a.focusFile = value(flag, inline);
        break;
      case "--self":
        a.self = true;
        break;
      case "--proposal":
        a.proposal = value(flag, inline);
        break;
      case "--patch":
        (a.patches ??= []).push(value(flag, inline));
        break;
      case "--rounds": {
        const n = Number(value(flag, inline));
        if (!Number.isInteger(n) || n < 0 || n > 6) throw new Error("--rounds needs an integer from 0 to 6");
        a.rounds = n;
        break;
      }
      case "--no-enrich":
        a.noEnrich = true;
        break;
      case "--dry-run":
        a.dryRun = true;
        break;
      case "--offline":
        a.offline = true;
        break;
      case "--engine": {
        const eng = value(flag, inline).toLowerCase();
        if (eng !== "legacy" && eng !== "agentic") throw new Error("--engine must be agentic or legacy");
        a.engine = eng;
        break;
      }
      case "--agents":
        a.agents = parseAgentList(value(flag, inline));
        a.engine = "agentic";
        break;
      case "--prior":
        a.priorReport = value(flag, inline);
        break;
      case "--revision":
        a.revision = value(flag, inline);
        break;
      case "--no-master-baseline":
        a.noMasterBaseline = true;
        break;
      default:
        if (flag.startsWith("-") && flag !== "-") throw new Error(`unknown option ${flag}`);
        if (a.input) throw new Error(`unexpected argument "${tok}"`);
        a.input = tok;
    }
  }
  if (a.pushback) {
    if (!a.input) throw new Error("pushback needs a CommitFest patch id or URL, or a thread URL");
    for (const [k, name] of [["blind", "--blind"], ["before", "--before"], ["hint", "--hint"], ["self", "--self"], ["proposal", "--proposal"], ["rounds", "--rounds"], ["noEnrich", "--no-enrich"]] as const) {
      if (a[k] != null) throw new Error(`${name} does not apply to pushback (it reads the whole thread)`);
    }
    if (a.patches?.length) throw new Error("--patch does not apply to pushback");
    return a;
  }
  if (a.input === "doctor") a.doctor = true;
  if (a.input === "init-db") a.initDb = true;
  if (a.proposal) {
    if (!a.self) throw new Error("--proposal is for your own draft: use it with --self");
    if (a.input) throw new Error("give either a thread or --proposal FILE, not both");
    if (a.blind != null || a.before) throw new Error("--blind and --before do not apply to a draft on disk");
    return a;
  }
  if (a.patches?.length) throw new Error("--patch needs --self --proposal FILE");
  if (!a.input) throw new Error("missing input: a CommitFest patch id or URL, a message-id, or a thread URL (or --self --proposal FILE)");
  return a;
}

function parsePageArgs(argv: string[]): CliArgs | "help" {
  const page: NonNullable<CliArgs["page"]> = { json: "" };
  const rest = [...argv];
  while (rest.length) {
    const tok = rest.shift()!;
    const eq = tok.startsWith("--") && tok.includes("=") ? tok.indexOf("=") : -1;
    const flag = eq > 0 ? tok.slice(0, eq) : tok;
    const inline = eq > 0 ? tok.slice(eq + 1) : undefined;
    const value = (): string => {
      const v = inline ?? rest.shift();
      if (v == null || v === "") throw new Error(`${flag} needs a value`);
      return v;
    };
    if (flag === "-h" || flag === "--help") return "help";
    else if (flag === "--out") page.out = value();
    else if (flag === "--site") page.site = value();
    else if (flag === "--base-url") {
      const u = value();
      if (!safeUrl(u)) throw new Error("--base-url must be an http(s) URL");
      page.baseUrl = u;
    } else if (flag.startsWith("--")) throw new Error(`unknown option ${flag} for page`);
    else if (page.json) throw new Error(`unexpected argument "${tok}"`);
    else page.json = tok;
  }
  if (!page.json) throw new Error("page needs the path of a roast.json");
  if (page.out && page.site) throw new Error("give --out FILE or --site DIR, not both");
  if (page.baseUrl && !page.site) throw new Error("--base-url is for --site");
  return { input: "page", dryRun: false, offline: false, page };
}

/** `pgroast page`: roast.json -> static HTML. No model, no network, local files only. */
export function runPage(page: NonNullable<CliArgs["page"]>, log: (m: string) => void = () => undefined): string[] {
  let roast: Roast;
  try {
    roast = JSON.parse(readFileSync(page.json, "utf8")) as Roast;
  } catch (e) {
    throw new Error(`cannot read ${page.json}: ${(e as Error).message}`);
  }
  const missing = ["verdict", "objections", "other_surviving", "refuted", "withdrawn", "touch_points", "questions", "committability", "priority", "rounds", "invariants_loaded", "disclosure", "brief", "input"].filter(
    (k) => (roast as unknown as Record<string, unknown>)?.[k] == null,
  );
  if (missing.length) throw new Error(`${page.json} is not a roast.json of this version (missing: ${missing.join(", ")}); run the roast again`);
  const written: string[] = [];
  const write = (file: string, content: string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    written.push(file);
    log(`wrote ${file}`);
  };
  if (page.site) {
    const dir = resolve(page.site);
    for (const f of siteFiles(roast, page.baseUrl)) write(join(dir, f.path), f.content);
  } else {
    write(resolve(page.out ?? join(dirname(page.json), "roast.html")), renderPage(roast));
  }
  return written;
}

/**
 * Create the precedent database and load the shipped index. Uses createdb, gunzip and psql with
 * the usual libpq environment (PGHOST, PGPORT, PGUSER); the database name is `pgroast`, or
 * the dbname of PGROAST_DSN.
 */
async function initDb(): Promise<number> {
  const { loadPrecedentDb, loadUserConfig } = await import("./setup.ts");
  const { resolveEffectiveDsn } = await import("./corpus/db.ts");
  const cfg = loadUserConfig();
  const dsn = resolveEffectiveDsn();
  const res = loadPrecedentDb({
    dsn,
    psqlBin: cfg?.psqlBin,
    containerRuntime: cfg?.containerRuntime,
    containerName: cfg?.containerName,
  });
  if (!res.ok) {
    console.error(`pgroast: ${res.message}`);
    return 1;
  }
  console.log(res.message);
  return 0;
}

export async function main(rawArgs: string[] = process.argv.slice(2)): Promise<number> {
  if (rawArgs.length === 0) {
    console.log(renderUsage());
    return 0;
  }
  if (rawArgs[0] === "init" || rawArgs[0] === "setup" || rawArgs[0] === "quickstart" || rawArgs[0] === "onboard") {
    return (await import("./setup.ts")).initMain(rawArgs.slice(1));
  }
  if (rawArgs[0] === "batch") return (await import("./batch.ts")).batchMain(rawArgs.slice(1));
  if (rawArgs[0] === "shortlist") return (await import("./shortlist.ts")).shortlistMain(rawArgs.slice(1));
  if (rawArgs[0] === "bugs") return (await import("./bugs.ts")).bugsMain(rawArgs.slice(1));
  if (rawArgs[0] === "publish") return (await import("./publish.ts")).publishMain(rawArgs.slice(1));
  if (rawArgs[0] === "prepare") return (await import("./prepare.ts")).prepareMain(rawArgs.slice(1));
  if (rawArgs[0] === "hackers-reply") return (await import("./hackers-reply.ts")).hackersReplyMain(rawArgs.slice(1));
  if (rawArgs[0] === "login") return (await import("./publish.ts")).loginMain(rawArgs.slice(1), "login");
  if (rawArgs[0] === "logout") return (await import("./publish.ts")).loginMain(rawArgs.slice(1), "logout");
  if (rawArgs[0] === "whoami") return (await import("./publish.ts")).loginMain(rawArgs.slice(1), "whoami");
  if (rawArgs[0] === "contribute") return (await import("./contribute.ts")).contributeMain(rawArgs.slice(1));
  let args: CliArgs | "help" | "version";
  try {
    args = parseArgs(rawArgs);
  } catch (e) {
    console.error(`pgroast: ${(e as Error).message}`);
    console.error("Run 'pgroast --help' for usage.");
    return 2;
  }
  if (args === "version") {
    console.log(`pgroast ${getCliVersion()}`);
    return 0;
  }
  if (args === "help") {
    console.log(renderUsage());
    return 0;
  }
  if (args.page) {
    runPage(args.page, (m) => console.log(m));
    return 0;
  }
  if (args.initDb) return await initDb();
  if (args.doctor) {
    const d = await runDoctor();
    console.log(d.text);
    return d.ok ? 0 : 1;
  }
  const { loadUserConfig } = await import("./setup.ts");
  const userCfg = loadUserConfig();
  const effectiveBackendFlag = args.backend ?? (!process.env.PGROAST_BACKEND ? userCfg?.backend : undefined);
  const effectivePgRepo = args.pgRepo ?? (!process.env.PGROAST_PG_REPO ? userCfg?.pgRepo : undefined);
  const effectiveHubUrl = args.hubUrl ?? (!process.env.PGROAST_PUBLIC_HUB_URL ? userCfg?.hubUrl : undefined);

  const t0 = Date.now();
  const useColor = Boolean(process.stdout.isTTY && !process.env.NO_COLOR);
  const st = makeStyle(useColor);
  const log = (m: string) => console.log(m);
  const warn = (m: string) => console.error(m);

  // Agentic v2 review engine path (`pgroast review <id>` or `--engine agentic` / `--agents ...`)
  if (args.engine === "agentic") {
    // Validate --backend and agent selection BEFORE any network fetches or mkdir side effects!
    const backendAgentMap: Partial<Record<BackendName, AgenticMember[]>> = {
      claude: ["claude"],
      codex: ["codex"],
      agy: ["agy"],
      dual: ["claude", "agy"],
    };
    let backendDerived: AgenticMember[] | undefined;
    if (args.backend) {
      backendDerived = backendAgentMap[args.backend];
      if (!backendDerived) {
        throw new Error(
          `--backend "${args.backend}" is not supported in agentic review mode (supported: claude, codex, agy, dual — or omit --backend and use --agents).`,
        );
      }
    } else if (!args.agents && effectiveBackendFlag) {
      backendDerived = backendAgentMap[effectiveBackendFlag];
      if (!backendDerived) {
        throw new Error(
          `Configured backend "${effectiveBackendFlag}" is not supported in agentic review mode (supported: claude, codex, agy, dual — or pass --agents explicitly).`,
        );
      }
    }
    const available = detectAvailableAgents();
    const agents: AgenticMember[] =
      args.agents ?? backendDerived ?? (available.length > 0 ? [available[0]!] : []);
    if (!args.dryRun && agents.length === 0) {
      throw new Error("No coding agent CLI found on PATH (need at least one of: claude, codex, agy).");
    }

    let publishAuth: { token: string; hubUrl: string } | null = null;
    if (args.publish && !args.dryRun) {
      const { ensurePublishAuth } = await import("./publish.ts");
      const auth = await ensurePublishAuth({
        hubUrl: effectiveHubUrl,
        explicitToken: args.token,
        log,
      });
      publishAuth = { token: auth.token, hubUrl: auth.hubUrl };
    }

    log(`reading ${args.proposal ?? args.input} ...`);
    const proposal = args.proposal
      ? loadLocalProposal(args.proposal, args.patches ?? [], new Date(), { includeCode: true, maxCodeChars: 85_000 })
      : await loadProposal(args.input, {
          blind: args.blind,
          before: args.before,
          offline: args.offline,
          includeCode: true,
          maxCodeChars: 85_000,
        });
    log(
      args.proposal
        ? `draft: "${proposal.thread.subject}", ${proposal.patchProse.length} patch file(s) read`
        : `thread: "${proposal.thread.subject}", ${proposal.thread.messages.length} of ${proposal.totalMessages} messages, ${proposal.patchProse.length} patch file(s) read; fetched ${fetchStats.fetched}, cached ${fetchStats.cached}`,
    );

    const outDir = resolve(args.out ?? join(DEFAULT_OUT_ROOT, slugFor(proposal)));
    mkdirSync(outDir, { recursive: true });

    const focusParts: string[] = [];
    if (args.focusFile) {
      const fp = resolve(args.focusFile);
      if (!existsSync(fp)) throw new Error(`--focus-file not found: ${fp}`);
      const content = readFileSync(fp, "utf8").trim();
      if (content) focusParts.push(content);
    }
    if (args.focusPrompt?.trim()) focusParts.push(args.focusPrompt.trim());
    const focusPrompt = focusParts.join("\n\n").trim() || undefined;

    // Parse optional per-agent models: --model claude=opus,agy=gemini-4-neon-high OR bare --model opus (single agent)
    const perAgentModels: Partial<Record<AgenticMember, string>> = {};
    if (args.model) {
      if (args.model.includes("=")) {
        for (const pair of args.model.split(",")) {
          const [k, v] = pair.split("=").map((s) => s.trim());
          if (!k || !v) continue;
          const ag = k === "cw" ? "claude-work" : k === "cc" ? "claude" : k;
          if (ag === "claude" || ag === "claude-work" || ag === "codex" || ag === "agy") {
            perAgentModels[ag] = v;
          }
        }
      } else if (agents.length === 1) {
        perAgentModels[agents[0]!] = args.model;
      } else {
        throw new Error(`--model "${args.model}" is ambiguous across multiple agents (${agents.join(",")}); use per-agent syntax like --model claude=opus,agy=...`);
      }
    }

    let priorReport: ReviewReportV2 | null = null;
    if (args.priorReport) {
      priorReport = JSON.parse(readFileSync(resolve(args.priorReport), "utf8")) as ReviewReportV2;
    } else if (existsSync(join(outDir, "report.json"))) {
      try {
        const prev = JSON.parse(readFileSync(join(outDir, "report.json"), "utf8")) as ReviewReportV2;
        if (prev?.schema_version === 2) priorReport = prev;
      } catch {
        // ignore invalid prior report
      }
    }

    log(`engine: agentic v2${args.dryRun ? " (dry-run)" : ""} · agents=${(agents.length ? agents : ["claude"]).join(",")} · revision=${args.revision || "auto"}`);
    const report = await runAgenticReview({
      proposal,
      agents: agents.length ? agents : ["claude"],
      models: Object.keys(perAgentModels).length ? perAgentModels : undefined,
      effort: args.effort,
      pgRepo: effectivePgRepo,
      outDir,
      priorReport,
      revisionOverride: args.revision,
      focusPrompt,
      skipBuild: args.skipVerify,
      dryRun: args.dryRun,
      withMasterBaseline: !args.noMasterBaseline,
      log,
    });
    await closePrecedents();

    if (args.dryRun) {
      log(`dry run: wrote prompt and schema to ${outDir}; no build or model calls ran.`);
      return 0;
    }

    const okRuns = report.agents.runs.filter((r) => r.status === "ok");
    if (okRuns.length === 0) {
      warn(`pgroast review: 0 of ${report.agents.runs.length} agent(s) completed cleanly. Diagnostics saved to ${join(outDir, "failed-run.json")}.`);
      return 1;
    }

    const counts = summarizeFindingCounts(report.findings);
    log("");
    log(
      `${st.bold("verdicts:")} Idea=${report.verdicts.idea.status} · Design=${report.verdicts.design.status} · Readiness=${report.verdicts.readiness.status}`,
    );
    log(
      `${st.bold("findings:")} ${counts.open} open (${counts.bug} BUG, ${counts.risky} RISKY, ${counts.design} DESIGN, ${counts.nitpick} NITPICK; ${counts.reproduced} reproduced)` +
        (counts.fixed ? ` · ${counts.fixed} fixed` : "") +
        (okRuns.length < report.agents.runs.length ? ` · degraded (${okRuns.length}/${report.agents.runs.length} agents)` : ""),
    );
    log(`wall time: ${Math.round(report.agents.elapsed_ms / 1000)}s`);
    log(`wrote ${join(outDir, "summary.md")}`);
    log(`wrote ${join(outDir, "report.json")}`);
    if (args.publish && publishAuth) {
      try {
        const { publishReportV2Opinion } = await import("./publish.ts");
        const pub = await publishReportV2Opinion({
          report,
          unpublished: Boolean(args.unpublished || args.proposal),
          patchRef: args.patchRef,
          hubUrl: publishAuth.hubUrl,
          token: publishAuth.token,
        });
        log(`${st.bold(st.green("published:"))} ${pub.patchUrl}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warn(`publish failed (${msg}); local report is preserved at ${outDir}. Republish anytime with:\n  pgroast publish ${outDir}`);
        return 1;
      }
    }
    return 0;
  }

  const backendName: BackendName = args.dryRun ? (effectiveBackendFlag ?? "claude") : pickBackend(effectiveBackendFlag);
  const modelEnv: Record<string, string | undefined> = { ...process.env };
  if (args.model) {
    if (backendName === "codex") modelEnv.PGROAST_CODEX_MODEL = args.model;
    else if (backendName === "opencode") modelEnv.PGROAST_OPENCODE_MODEL = args.model;
    else if (backendName === "cursor") modelEnv.PGROAST_CURSOR_MODEL = args.model;
    else if (backendName === "agy") {
      modelEnv.PGROAST_AGY_MODEL = args.model;
      modelEnv.PGROAST_AGY_CRITIC_MODEL = args.model;
    } else {
      modelEnv.PGROAST_ROASTER_MODEL = args.model;
      modelEnv.PGROAST_CRITIC_MODEL = args.model;
    }
  }
  if (args.effort) {
    modelEnv.PGROAST_CODEX_EFFORT = args.effort;
    modelEnv.PGROAST_CLAUDE_EFFORT = args.effort;
  } else if ((backendName === "claude" || backendName === "dual") && !modelEnv.PGROAST_CLAUDE_EFFORT) {
    modelEnv.PGROAST_CLAUDE_EFFORT = "high";
  }
  const models = modelsFromEnv(modelEnv, backendName);

  if (args.pushback) {
    log(`reading ${args.input} (whole thread) ...`);
    const input = await loadPushbackInput(args.input, { offline: args.offline, noAttachments: true });
    const outDir = resolve(args.out ?? join(DEFAULT_OUT_ROOT, pushbackSlug(input)));
    mkdirSync(outDir, { recursive: true });
    const transcriptDir = join(outDir, "llm");
    const backend = args.dryRun ? new DryRunBackend({ transcriptDir, print: () => undefined }) : createBackend(backendName, { transcriptDir, log });
    const result = await runPushback(input, { backend, models: { map: models.roaster, reduce: models.critic }, backendName: args.dryRun ? "dry-run" : backendName, log });
    result.stats.wall_ms = Date.now() - t0;
    writeFileSync(join(outDir, "pushback.json"), JSON.stringify(result, null, 2) + "\n");
    writeFileSync(join(outDir, "pushback.md"), renderPushbackMarkdown(result));
    log("");
    if (args.dryRun) log(`dry run: no model was called; prompts are in ${transcriptDir}`);
    else {
      log(`${st.bold("bucket:")} ${result.bucket}`);
      log(`${st.bold("objections:")} ${result.objections.length} (${result.objections.filter((o) => o.blocking).length} blocking), from ${result.candidates.length} candidates`);
      for (const w of result.warnings) warn(`warning: ${w}`);
    }
    log(`model calls: ${result.stats.llm_calls}; parts: ${result.stats.chunks}; wall time: ${Math.round(result.stats.wall_ms / 1000)} s`);
    log(`wrote ${join(outDir, "pushback.md")}`);
    log(`wrote ${join(outDir, "pushback.json")}`);
    return 0;
  }

  let publishAuth: { token: string; hubUrl: string } | null = null;
  if (args.publish && !args.dryRun) {
    const { ensurePublishAuth } = await import("./publish.ts");
    const auth = await ensurePublishAuth({
      hubUrl: effectiveHubUrl,
      explicitToken: args.token,
      log,
    });
    publishAuth = { token: auth.token, hubUrl: auth.hubUrl };
  }

  log(`reading ${args.proposal ?? args.input} ...`);
  const includeCode = (args.roastLevel ?? "medium") !== "light";
  const maxCodeChars = (args.roastLevel ?? "medium") === "dark" ? 85_000 : 55_000;
  const proposal = args.proposal
    ? loadLocalProposal(args.proposal, args.patches ?? [], new Date(), { includeCode, maxCodeChars })
    : await loadProposal(args.input, {
        blind: args.blind,
        before: args.before,
        offline: args.offline,
        includeCode,
        maxCodeChars,
      });
  log(
    args.proposal
      ? `draft: "${proposal.thread.subject}", ${proposal.patchProse.length} patch file(s) read`
      : `thread: "${proposal.thread.subject}", ${proposal.thread.messages.length} of ${proposal.totalMessages} messages, ${proposal.patchProse.length} patch file(s) read; fetched ${fetchStats.fetched}, cached ${fetchStats.cached}`,
  );

  const outDir = resolve(args.out ?? join(DEFAULT_OUT_ROOT, slugFor(proposal)));
  mkdirSync(outDir, { recursive: true });
  const transcriptDir = join(outDir, "llm");
  const backend = args.dryRun ? new DryRunBackend({ transcriptDir }) : createBackend(backendName, { transcriptDir, log });
  const effectiveLevel: RoastLevel = args.roastLevel ?? "medium";
  const resolvedPgRepo = detectLocalPgRepo(effectivePgRepo);
  const weakModelWarnings: string[] = [];
  if (!args.dryRun) {
    const baseCalls = effectiveLevel === "dark" ? 14 : effectiveLevel === "medium" ? 12 : 11;
    const extraRounds = args.rounds ?? (effectiveLevel === "dark" ? 1 : 0);
    const estCalls = baseCalls + extraRounds * 4;
    const estMins = effectiveLevel === "dark" ? "5–10" : effectiveLevel === "medium" ? "3–6" : "2–4";
    log(
      `backend: ${backendName} CLI (roaster: ${models.roaster}, critic: ${models.critic}, subscription login, no tools)`,
    );
    log(`plan: level=${effectiveLevel} · est. ~${estCalls} LLM calls (~${estMins} min)`);
    if ((effectiveLevel === "medium" || effectiveLevel === "dark") && !resolvedPgRepo && !args.skipVerify) {
      warn(
        `warning: --level ${effectiveLevel} requested, but no local postgres git checkout was found (--pg-repo ~/postgres). ` +
          `${effectiveLevel === "dark" ? "Build/test and live Postgres SQL stress tests" : "git apply / compile / test checks"} will be skipped; pass --level light for faster idea-only roasts.`,
      );
    }
    if (backendName === "claude" || backendName === "dual") {
      const seen = new Set<string>();
      for (const m of [models.roaster, models.critic]) {
        for (const part of m.split("+")) {
          const w = claudeModelQualityWarning(part.trim());
          if (w && !seen.has(w)) {
            seen.add(w);
            weakModelWarnings.push(w);
            warn(`warning: ${w}`);
          }
        }
      }
    }
  }

  const focusParts: string[] = [];
  if (args.focusFile) {
    const fp = resolve(args.focusFile);
    if (!existsSync(fp)) throw new Error(`--focus-file not found: ${fp}`);
    const content = readFileSync(fp, "utf8").trim();
    if (content) focusParts.push(content);
  }
  if (args.focusPrompt?.trim()) focusParts.push(args.focusPrompt.trim());
  const focusPrompt = focusParts.join("\n\n").trim() || undefined;
  if (focusPrompt) {
    const preview = focusPrompt.replace(/\s+/g, " ");
    log(`focus: "${preview.length > 140 ? `${preview.slice(0, 138)}…` : preview}"`);
  }

  const roast = await runRoast(proposal, {
    backend,
    models,
    backendName: args.dryRun ? "dry-run" : backendName,
    hint: args.hint ?? null,
    enrich: !args.noEnrich,
    mode: args.self ? "self" : "review",
    roastLevel: args.roastLevel,
    roastFlavour: args.roastFlavour,
    focusPrompt,
    pgRepo: effectivePgRepo,
    skipVerify: args.skipVerify,
    offline: args.offline,
    rounds: args.rounds,
    log,
  });
  await closePrecedents();
  for (const w of weakModelWarnings) {
    if (!roast.warnings.includes(w)) roast.warnings.unshift(w);
  }
  roast.stats.wall_ms = Date.now() - t0;

  const summaryText = renderSummary(roast);
  writeFileSync(join(outDir, "roast.json"), JSON.stringify(roast, null, 2) + "\n");
  writeFileSync(join(outDir, "roast.md"), renderCompactMarkdown(roast));
  writeFileSync(join(outDir, "roast-full.md"), renderMarkdown(roast));
  writeFileSync(join(outDir, "roast-summary.txt"), summaryText);
  log("");
  log(`${st.bold(args.dryRun ? "DRY RUN, placeholder verdict:" : "verdict:")} ${colorVerdict(roast.verdict, useColor)} ${st.dim(`(confidence: ${roast.confidence})`)}`);
  log(`${st.bold("objections:")} ${roast.objections.length} listed, ${roast.other_surviving.length} more survived, ${roast.refuted.length} refuted; prior attempts: ${roast.prior_attempts.length}`);
  if (roast.verification?.evidenceBadges?.length) {
    log(`${st.bold("verification:")} ${roast.verification.evidenceBadges.join(" · ")}`);
  }
  for (const x of roast.rounds.slice(1)) log(`round ${x.round} (${x.kind}): ${x.llm_calls} calls, ${x.new_objections} new objection(s), ${x.new_survived} survived, ${x.revised} revised, ${x.withdrawn} withdrawn`);
  log(`LLM calls: ${roast.stats.llm_calls}; wall time: ${Math.round(roast.stats.wall_ms / 1000)} s`);
  if (!args.dryRun) for (const w of roast.warnings) warn(`warning: ${w}`);
  else log(`dry run: prompts are in ${transcriptDir}; roast.md and roast.json hold placeholders`);
  log(`wrote ${join(outDir, "roast.md")} (short report; roast-full.md has everything)`);
  log(`wrote ${join(outDir, "roast.json")}`);
  log(`wrote ${join(outDir, "roast-summary.txt")}`);

  if (args.publish && !args.dryRun && publishAuth) {
    const { publishRoastOpinion } = await import("./publish.ts");
    try {
      const pub = await publishRoastOpinion({
        roast,
        summaryTxt: summaryText,
        unpublished: Boolean(args.unpublished || args.proposal),
        patchRef: args.patchRef,
        hubUrl: publishAuth.hubUrl,
        token: publishAuth.token,
      });
      log(`${st.bold(st.green("published:"))} ${pub.patchUrl}`);
    } catch (pubErr) {
      warn(`publish failed: ${(pubErr as Error).message}`);
      warn(`Your roast is saved locally at ${join(outDir, "roast.json")} — publish later WITHOUT re-running AI:`);
      warn(`  npx pgroast@latest publish "${outDir}" --hub ${publishAuth.hubUrl}`);
      return 1;
    }
  } else if (!args.dryRun) {
    log(`publish later (zero extra AI tokens): npx pgroast@latest publish "${outDir}"`);
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(`pgroast: ${(e as Error).message}`);
      process.exit(1);
    },
  );
}
