// LLM backend. One entry point: backend.complete({system, prompt, model, schema, label}) -> parsed JSON.
//
// The real backend shells out to an installed CLI in headless mode: Claude Code (`claude -p`) or
// Codex (`codex exec`). Both run on the user's subscription login; API key variables are removed
// from the child's environment and are never read here.
//
// The model gets text in and returns text out, with every tool switched off; all retrieval is
// done by our code. That matters twice: links cannot come from a model-side search, and during
// evaluation the model cannot look up how a thread ended.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ANGLES, validate, type Angle, type JsonSchema } from "./schema.ts";

export interface CompleteArgs {
  system: string;
  prompt: string;
  model: string;
  schema: JsonSchema;
  /** Short name for the transcript files, e.g. "roaster-security". */
  label: string;
}

export interface LlmBackend {
  readonly dryRun: boolean;
  complete<T>(args: CompleteArgs): Promise<T>;
  stats(): { calls: number; costUsd: number | null };
  /** Exact resolved model IDs (+ :effort) observed from CLI output per stage, when available. */
  resolvedModels?(): Partial<Models>;
}

export type SingleBackendName = "claude" | "codex" | "agy" | "opencode" | "cursor";
export type BackendName = SingleBackendName | "dual";
export const CLI_BACKENDS: readonly SingleBackendName[] = ["claude", "codex", "agy", "opencode", "cursor"];
export const BACKENDS: readonly BackendName[] = ["claude", "codex", "agy", "opencode", "cursor", "dual"];

export const DEFAULT_ROASTER_MODEL = "opus";
export const DEFAULT_CRITIC_MODEL = "opus";
export const DEFAULT_AGY_MODEL = "gemini-4-neon-high";
export const DEFAULT_AGY_CRITIC_MODEL = "gemini-4-neon-xhigh";
/** Shown where a model name is needed and the Codex CLI's configured default is used. */
export const CODEX_DEFAULT = "codex-default";
/** Shown where a model name is needed and the OpenCode CLI's configured default is used. */
export const OPENCODE_DEFAULT = "opencode-default";
/** Shown where a model name is needed and the Cursor CLI's configured default is used. */
export const CURSOR_DEFAULT = "cursor-default";

/** True when a Claude model name is a weaker tier (Sonnet/Haiku) than Opus/Mythos/Fable. */
export function isWeakClaudeModel(model: string): boolean {
  const base = splitModelAndEffort(model).model;
  return /(sonnet|haiku)/i.test(base) && !/(opus|mythos|fable)/i.test(base);
}

/** Warning string when a user explicitly selects a weaker Claude model (Sonnet/Haiku). */
export function claudeModelQualityWarning(model: string): string | null {
  const base = splitModelAndEffort(model).model;
  if (!isWeakClaudeModel(base)) return null;
  return `using "${base}" on the claude backend — weaker models than Opus/Mythos produce shallower Postgres design objections and more false positives. Omit --model to use Opus (recommended).`;
}

/**
 * By default, PG Roast enforces Opus, Mythos or Fable on the claude backend.
 * When `allowWeaker: true` (explicit user `--model` / env override), Sonnet/Haiku
 * are permitted with a quality warning; non-Claude model strings are still rejected.
 */
export function assertAllowedModel(model: string, opts?: { allowWeaker?: boolean }): string {
  const base = splitModelAndEffort(model).model;
  if (/(opus|mythos|fable)/i.test(base) && !/(sonnet|haiku)/i.test(base)) {
    return model;
  }
  if (opts?.allowWeaker && /(sonnet|haiku)/i.test(base)) {
    return model;
  }
  throw new Error(
    `model "${model}" is not allowed: on the claude backend PG Roast defaults to Opus, Mythos or Fable (pass --model sonnet explicitly if you want a lighter model with lower review depth)`,
  );
}

/** Allow Gemini 4 Neon, Claude Opus/Mythos/Fable, and other non-empty agy model identifiers. */
export function assertAllowedAgyModel(model: string): string {
  const m = model.trim();
  if (!m) throw new Error("agy model must not be empty");
  return m;
}

export interface Models {
  roaster: string;
  critic: string;
  synth: string;
  brief: string;
}

type Env = Record<string, string | undefined>;

export function dualCriticBackend(env: Env = process.env): "agy" | "claude" {
  const v = (env.PGROAST_DUAL_CRITIC_BACKEND ?? "agy").trim().toLowerCase();
  if (v === "claude" || v === "agy") return v;
  throw new Error(`PGROAST_DUAL_CRITIC_BACKEND must be "agy" or "claude", got "${v}"`);
}

/**
 * claude: PGROAST_ROASTER_MODEL / PGROAST_CRITIC_MODEL, Opus, Mythos or Fable only.
 * codex: PGROAST_CODEX_MODEL for every stage, or the CLI's configured default. No names are guessed.
 * agy: PGROAST_AGY_MODEL (default gemini-4-neon-high) / PGROAST_AGY_CRITIC_MODEL (defaults to PGROAST_AGY_MODEL).
 * dual: cross-family (Claude + agy); roasters alternate across families, Critic and Synthesis run on opposite families.
 */
export function splitModelAndEffort(raw: string, fallbackEffort = ""): { model: string; effort: string } {
  const trimmed = raw.trim();
  const m = trimmed.match(/^(.+?):(low|medium|high|xhigh|max|ultra)$/i);
  if (m?.[1] && m[2]) {
    return { model: m[1].trim(), effort: m[2].toLowerCase() };
  }
  return { model: trimmed, effort: fallbackEffort.trim().toLowerCase() };
}

export function modelsFromEnv(env: Env = process.env, backend: BackendName = "claude"): Models {
  if (backend === "codex") {
    const rawModel = env.PGROAST_CODEX_MODEL?.trim() || CODEX_DEFAULT;
    const rawEffort = env.PGROAST_CODEX_EFFORT?.trim().toLowerCase() || "";
    const parsed = splitModelAndEffort(rawModel, rawEffort);
    const full =
      parsed.model && parsed.model !== CODEX_DEFAULT
        ? parsed.effort
          ? `${parsed.model}:${parsed.effort}`
          : parsed.model
        : parsed.effort
          ? `${CODEX_DEFAULT}:${parsed.effort}`
          : CODEX_DEFAULT;
    return { roaster: full, critic: full, synth: full, brief: full };
  }
  if (backend === "agy") {
    const roaster = assertAllowedAgyModel(env.PGROAST_AGY_MODEL?.trim() || DEFAULT_AGY_MODEL);
    const critic = assertAllowedAgyModel(env.PGROAST_AGY_CRITIC_MODEL?.trim() || roaster);
    return { roaster, critic, synth: critic, brief: roaster };
  }
  if (backend === "opencode") {
    const m = env.PGROAST_OPENCODE_MODEL?.trim() || OPENCODE_DEFAULT;
    return { roaster: m, critic: m, synth: m, brief: m };
  }
  if (backend === "cursor") {
    const m = env.PGROAST_CURSOR_MODEL?.trim() || CURSOR_DEFAULT;
    return { roaster: m, critic: m, synth: m, brief: m };
  }
  if (backend === "dual") {
    const claude = modelsFromEnv(env, "claude");
    const agyRoaster = assertAllowedAgyModel(env.PGROAST_AGY_MODEL?.trim() || DEFAULT_AGY_MODEL);
    const agyCritic = assertAllowedAgyModel(env.PGROAST_AGY_CRITIC_MODEL?.trim() || DEFAULT_AGY_CRITIC_MODEL);
    const criticOn = dualCriticBackend(env);
    return {
      roaster: `${claude.roaster}+${agyRoaster}`,
      critic: criticOn === "agy" ? agyCritic : claude.critic,
      synth: criticOn === "agy" ? claude.synth : agyCritic,
      brief: criticOn === "agy" ? claude.brief : agyRoaster,
    };
  }
  const rawClaudeEffort = env.PGROAST_CLAUDE_EFFORT?.trim().toLowerCase() || "";
  const fmtClaude = (raw: string, explicit: boolean): string => {
    const parsed = splitModelAndEffort(raw, rawClaudeEffort);
    assertAllowedModel(parsed.model, { allowWeaker: explicit });
    return parsed.effort ? `${parsed.model}:${parsed.effort}` : parsed.model;
  };
  const roaster = fmtClaude(env.PGROAST_ROASTER_MODEL || DEFAULT_ROASTER_MODEL, Boolean(env.PGROAST_ROASTER_MODEL?.trim()));
  const critic = fmtClaude(env.PGROAST_CRITIC_MODEL || DEFAULT_CRITIC_MODEL, Boolean(env.PGROAST_CRITIC_MODEL?.trim()));
  return { roaster, critic, synth: critic, brief: roaster };
}

/** Variables that would make a CLI bill an API key. The CLIs must use their subscription login. */
export const API_KEY_VARS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
] as const;

/** The environment for a spawned CLI: the caller's, without any API key variable. Pure when `env` is passed. */
export function childEnv(env: Env = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v != null && !(API_KEY_VARS as readonly string[]).includes(k)) out[k] = v;
  }
  return out;
}

/**
 * Environment for spawning `claude`: strips API keys, and if CLAUDE_CONFIG_DIR is unset
 * while `~/.claude/.claude.json` exists on disk, sets CLAUDE_CONFIG_DIR to `~/.claude`
 * so `claude -p` picks up the same subscription login as interactive sessions.
 */
export function resolveClaudeEnv(
  env: Env = process.env,
  exists: (path: string) => boolean = existsSync,
): Record<string, string> {
  const out = childEnv(env);
  if (!out.CLAUDE_CONFIG_DIR) {
    const home = out.HOME || homedir();
    const candidate = join(home, ".claude");
    if (exists(join(candidate, ".claude.json"))) {
      out.CLAUDE_CONFIG_DIR = candidate;
    }
  }
  return out;
}

export function onPath(bin: string): string | null {
  if (!bin) return null;
  if (typeof Bun !== "undefined" && typeof Bun.which === "function") return Bun.which(bin);
  const isWin = process.platform === "win32";
  const sep = isWin ? ";" : ":";
  const hasSep = bin.includes("/") || (isWin && bin.includes("\\"));
  const exts = isWin
    ? (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM")
        .split(";")
        .map((e) => e.trim())
        .filter(Boolean)
    : [""];
  const check = (candidate: string): string | null => {
    if (!existsSync(candidate)) return null;
    try {
      const st = statSync(candidate);
      if (!st.isFile()) return null;
      if (!isWin && (st.mode & 0o111) === 0) return null;
      return candidate;
    } catch {
      return null;
    }
  };
  if (hasSep) {
    for (const ext of exts) {
      const hit = check(ext && !bin.toLowerCase().endsWith(ext.toLowerCase()) ? `${bin}${ext}` : bin);
      if (hit) return hit;
    }
    return check(bin);
  }
  for (const dir of (process.env.PATH || "").split(sep)) {
    if (!dir) continue;
    for (const ext of exts) {
      const name = ext && !bin.toLowerCase().endsWith(ext.toLowerCase()) ? `${bin}${ext}` : bin;
      const hit = check(join(dir, name));
      if (hit) return hit;
    }
  }
  return null;
}

/** True when running inside a Cursor IDE / Cursor Agent shell environment. */
export function isInsideCursorIde(env: Env = process.env): boolean {
  if (env.CURSOR_TRACE_ID || env.CURSOR_AGENT || env.CURSOR_CLI) return true;
  const askpass = (env.VSCODE_GIT_ASKPASS_NODE || env.VSCODE_GIT_ASKPASS_MAIN || env.VSCODE_IPC_HOOK_CLI || "").toLowerCase();
  return askpass.includes("cursor");
}

/** Resolve the Cursor headless agent CLI binary (`PGROAST_CURSOR_BIN`, `cursor-agent`, or `agent`). */
export function resolveCursorBin(env: Env = process.env, which: (b: string) => string | null = onPath): string | null {
  if (env.PGROAST_CURSOR_BIN?.trim()) return which(env.PGROAST_CURSOR_BIN.trim());
  return which("cursor-agent") ?? which("agent");
}

/** --backend / PGROAST_BACKEND, else prefers cursor inside Cursor IDE, else claude, codex, agy, opencode, cursor. */
export function pickBackend(flag: string | undefined, env: Env = process.env, which: (b: string) => string | null = onPath): BackendName {
  const want = (flag ?? env.PGROAST_BACKEND ?? "").trim().toLowerCase();
  if (want) {
    if (!(BACKENDS as readonly string[]).includes(want)) {
      throw new Error(`unknown backend "${want}": use claude, codex, agy, opencode, cursor, or dual`);
    }
    return want as BackendName;
  }
  const inCursor = isInsideCursorIde(env);
  if (inCursor && resolveCursorBin(env, which)) return "cursor";
  if (which("claude")) return "claude";
  if (which("codex")) return "codex";
  if (which("agy")) return "agy";
  if (which("opencode")) return "opencode";
  if (resolveCursorBin(env, which)) return "cursor";
  if (inCursor) {
    throw new Error(
      "running inside Cursor IDE, but no headless AI CLI (`agent` / `cursor-agent`) is on PATH.\n" +
        "Either roast right inside Cursor IDE with zero CLI install:\n" +
        "  npx pgroast@latest prepare <CF_ID> --level light\n" +
        "Or install Cursor CLI once:\n" +
        "  curl https://cursor.com/install -fsS | bash && agent login",
    );
  }
  throw new Error(
    "none of the claude, codex, agy, opencode, or cursor (`agent` / `cursor-agent`) CLIs is on PATH: install one and sign in (run `pgroast doctor`), or use `npx pgroast@latest prepare <CF_ID>` with your IDE chat",
  );
}

// ---------------------------------------------------------------------------------------------
// JSON extraction

/** Pull the first complete top-level JSON object out of a model reply. */
export function extractJson(text: string): unknown {
  const t = text.trim();
  try {
    return JSON.parse(t);
  } catch {
    // fall through
  }
  for (let start = t.indexOf("{"); start >= 0; start = t.indexOf("{", start + 1)) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < t.length; i++) {
      const c = t[i]!;
      if (inStr) {
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === "{") depth++;
      else if (c === "}") {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(t.slice(start, i + 1));
          } catch {
            break; // try the next "{"
          }
        }
      }
    }
  }
  throw new Error("no JSON object found in the reply");
}

export function parseAndValidate<T>(text: string, schema: JsonSchema): { value?: T; errors: string[] } {
  let value: unknown;
  try {
    value = extractJson(text);
  } catch (e) {
    return { errors: [(e as Error).message] };
  }
  const errors = validate(value, schema);
  return errors.length ? { errors } : { value: value as T, errors: [] };
}

export function repairPrompt(prompt: string, badReply: string, errors: string[]): string {
  return [
    prompt,
    "",
    "---",
    "Your previous reply was rejected by the validator:",
    ...errors.slice(0, 20).map((e) => `- ${e}`),
    "",
    "Previous reply:",
    badReply.slice(0, 20000),
    "",
    "Return the corrected JSON object only. Keep the content; fix the format.",
  ].join("\n");
}

// ---------------------------------------------------------------------------------------------
// Concurrency

export class Semaphore {
  private waiting: (() => void)[] = [];
  private active = 0;
  constructor(private readonly limit: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>((r) => this.waiting.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Transcript

export class Transcript {
  private n = 0;
  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }
  next(label: string): string {
    this.n++;
    return join(this.dir, `${String(this.n).padStart(2, "0")}-${label.replace(/[^A-Za-z0-9_.-]+/g, "_")}`);
  }
  write(base: string, suffix: string, content: string): void {
    writeFileSync(base + suffix, content);
  }
}

function promptFile(args: CompleteArgs): string {
  return `# model: ${args.model}\n# label: ${args.label}\n\n===== SYSTEM =====\n${args.system}\n\n===== PROMPT =====\n${args.prompt}\n`;
}

// ---------------------------------------------------------------------------------------------
// CLI backends: Claude Code (`claude -p`) and Codex (`codex exec`)

export interface RawReply {
  text: string;
  costUsd: number | null;
  model: string;
  durationMs: number;
  usage: unknown;
}

/** How to run one CLI: the command line, what goes to stdin, how to read the output. */
export interface CliDriver {
  name: SingleBackendName;
  bin: string;
  checkModel(model: string): void;
  argv(args: CompleteArgs, prompt?: string): string[];
  stdin(args: CompleteArgs, prompt: string): string;
  parse(stdout: string, args?: CompleteArgs): RawReply;
  /** Optional custom environment builder (defaults to childEnv()). */
  env?: () => Record<string, string>;
  /** What to tell the user when a call fails because nobody is signed in. */
  loginHint: string;
}

/**
 * Claude Code keeps one login per config directory, and "CLAUDE_CONFIG_DIR not set" is a
 * different login from "CLAUDE_CONFIG_DIR=~/.claude". A shell alias that sets the variable for
 * interactive use therefore leaves a plain `claude -p` on another, possibly expired, login.
 */
export function claudeLoginHint(env: Env = process.env): string {
  const dir = env.CLAUDE_CONFIG_DIR;
  return (
    "run `claude` and sign in with your subscription (/login), then try again. " +
    (dir
      ? `This run used the login of CLAUDE_CONFIG_DIR=${dir}`
      : "CLAUDE_CONFIG_DIR is not set here, so the CLI's default login was used. If `claude` works for you interactively, check whether you start it through an alias that sets CLAUDE_CONFIG_DIR (`alias | grep claude`), and set the same value for pgroast, for example CLAUDE_CONFIG_DIR=~/.claude pgroast ...")
  );
}

/**
 * Flags that take every tool away from the model:
 *   --tools ""            no built-in tools
 *   --strict-mcp-config   no MCP servers (none are passed)
 *   --safe-mode           no CLAUDE.md, skills, plugins, hooks, custom agents
 *   --disable-slash-commands
 * The init event of the stream is then checked: if it lists any tool or MCP server, the call fails.
 */
export function claudeArgs(model: string, system: string, effortOverride?: string): string[] {
  const { model: baseModel, effort } = splitModelAndEffort(model, effortOverride ?? process.env.PGROAST_CLAUDE_EFFORT ?? "");
  return [
    "-p",
    "--model",
    baseModel,
    ...(effort ? ["--effort", effort] : []),
    "--system-prompt",
    system,
    "--tools",
    "",
    "--strict-mcp-config",
    "--safe-mode",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--output-format",
    "stream-json",
    "--verbose",
  ];
}

/** Read the stream-json output of `claude -p`. Throws when a tool is present or used. */
export function parseClaudeStream(stdout: string, args?: CompleteArgs): RawReply {
  let text: string | null = null;
  let costUsd: number | null = null;
  let model = "";
  let durationMs = 0;
  let usage: unknown = null;
  let sawInit = false;
  for (const line of stdout.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (ev.type === "system" && ev.subtype === "init") {
      sawInit = true;
      const tools = (ev.tools as unknown[]) ?? [];
      const mcp = (ev.mcp_servers as unknown[]) ?? [];
      if (tools.length > 0 || mcp.length > 0) {
        throw new Error(
          `the model session has tools (${JSON.stringify(tools)}) or MCP servers (${JSON.stringify(mcp)}); refusing to use its output`,
        );
      }
      // The subscription login must be in use, never an API key.
      if (ev.apiKeySource != null && ev.apiKeySource !== "none") {
        throw new Error(`claude is using an API key (source: ${String(ev.apiKeySource)}); PG Roast runs on the subscription login only`);
      }
      model = String(ev.model ?? "");
    } else if (ev.type === "assistant") {
      const content = ((ev.message as Record<string, unknown> | undefined)?.content as { type?: string }[]) ?? [];
      if (content.some((c) => c.type === "tool_use" || c.type === "server_tool_use")) {
        throw new Error("the model tried to call a tool; refusing to use its output");
      }
    } else if (ev.type === "result") {
      if (ev.is_error) throw new Error(`claude returned an error: ${String(ev.result ?? ev.subtype ?? "unknown")}`);
      text = String(ev.result ?? "");
      costUsd = typeof ev.total_cost_usd === "number" ? ev.total_cost_usd : null;
      durationMs = typeof ev.duration_ms === "number" ? ev.duration_ms : 0;
      usage = ev.usage ?? null;
    }
  }
  if (!sawInit) throw new Error("no init event in the claude output; cannot confirm that tools are off");
  if (text == null) throw new Error("no result event in the claude output");
  const allowWeakerReply = Boolean(args?.model && isWeakClaudeModel(args.model));
  if (model && !/(opus|mythos|fable)/i.test(model) && !(allowWeakerReply && /(sonnet|haiku)/i.test(model))) {
    throw new Error(`claude answered with model "${model}", which is not allowed`);
  }
  return { text, costUsd, model, durationMs, usage };
}

export function claudeDriver(bin = process.env.PGROAST_CLAUDE_BIN ?? "claude"): CliDriver {
  return {
    name: "claude",
    bin,
    checkModel: (m) => void assertAllowedModel(m, { allowWeaker: isWeakClaudeModel(m) }),
    argv: (a) => claudeArgs(a.model, a.system),
    stdin: (_a, prompt) => prompt,
    parse: (out, a) => parseClaudeStream(out, a),
    env: () => resolveClaudeEnv(),
    get loginHint() {
      return claudeLoginHint();
    },
  };
}

/** Codex features that give the model a way to act or look things up. All are switched off. */
export const CODEX_DISABLED_FEATURES = [
  "shell_tool",
  "unified_exec",
  "apps",
  "plugins",
  "browser_use",
  "computer_use",
  "in_app_browser",
  "image_generation",
  "tool_suggest",
  "skill_search",
  "memories",
] as const;

/**
 * `codex exec` has no single "no tools" switch, so several layers are used:
 *   --disable <feature>    shell, apps, plugins, browser, computer use, ... off
 *   -c web_search="disabled"
 *   --ignore-user-config   no user MCP servers or profiles (the login is still used)
 *   --ignore-rules, --ephemeral, --skip-git-repo-check
 *   -s read-only           and an empty working directory: nothing to read, no network, no writes
 * and then the event stream is checked: any item that is not a message or reasoning fails the call.
 */
export function codexArgs(model: string, cwd: string, effortOverride?: string): string[] {
  const { model: baseModel, effort } = splitModelAndEffort(model, effortOverride || process.env.PGROAST_CODEX_EFFORT || "");
  return [
    "exec",
    "--json",
    "--ephemeral",
    "--skip-git-repo-check",
    "--ignore-user-config",
    "--ignore-rules",
    "-s",
    "read-only",
    "-C",
    cwd,
    "-c",
    'web_search="disabled"',
    ...(effort ? ["-c", `model_reasoning_effort="${effort}"`] : []),
    ...CODEX_DISABLED_FEATURES.flatMap((f) => ["--disable", f]),
    ...(baseModel && baseModel !== CODEX_DEFAULT ? ["-m", baseModel] : []),
    "-", // the prompt comes from stdin
  ];
}

const CODEX_TEXT_ITEMS = new Set(["agent_message", "reasoning"]);

/** Read the JSONL events of `codex exec --json`. Throws when the model used any tool. */
export function parseCodexStream(stdout: string): RawReply {
  let text: string | null = null;
  let usage: unknown = null;
  let model = "";
  let sawEvent = false;
  for (const line of stdout.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    sawEvent = true;
    const type = String(ev.type ?? "");
    if (typeof ev.model === "string") model = ev.model;
    if (type.startsWith("item.")) {
      const item = (ev.item ?? {}) as Record<string, unknown>;
      const kind = String(item.type ?? item.item_type ?? "");
      if (kind === "error") throw new Error(`codex reported an error: ${String(item.message ?? "unknown")}`);
      if (!CODEX_TEXT_ITEMS.has(kind)) {
        throw new Error(`the model used a tool (${kind || "unknown item"}); refusing to use its output`);
      }
      if (kind === "agent_message" && type === "item.completed") text = String(item.text ?? "");
    } else if (type === "turn.failed" || type === "error") {
      const err = (ev.error ?? ev) as Record<string, unknown>;
      throw new Error(`codex failed: ${String(err.message ?? JSON.stringify(ev)).slice(0, 500)}`);
    } else if (type === "turn.completed") {
      usage = ev.usage ?? null;
    }
  }
  if (!sawEvent) throw new Error("no events in the codex output; cannot confirm that no tool was used");
  if (text == null) throw new Error("no final message in the codex output");
  return { text, costUsd: null, model: model || CODEX_DEFAULT, durationMs: 0, usage };
}

export function codexDriver(cwd: string, bin = process.env.PGROAST_CODEX_BIN ?? "codex"): CliDriver {
  return {
    name: "codex",
    bin,
    checkModel: () => undefined,
    argv: (a) => codexArgs(a.model, cwd),
    // codex exec has no system-prompt flag: the instructions lead the prompt.
    stdin: (a, prompt) =>
      `${a.system}\n\n---\n\nYou have no tools in this task and need none: do not run commands, read files or search. Answer from the text below only.\n\n${prompt}`,
    parse: parseCodexStream,
    loginHint: "run `codex login` and sign in with your ChatGPT subscription, then try again",
  };
}

/** Combined prompt for `agy -p`: system instructions + explicit no-tools guard + user prompt. */
export function agyPrompt(system: string, prompt: string): string {
  return `${system}\n\n---\n\nYou have no tools in this task and need none: do not run commands, read files, search the web, or call any tool. Answer from the text below only.\n\n${prompt}`;
}

/** Flags for Antigravity CLI (`agy`) headless JSON mode with slash commands disabled. */
export function agyArgs(model: string, combinedPrompt: string): string[] {
  return [
    "--model",
    model,
    "--disable-slash-commands",
    "--output-format",
    "json",
    "-p",
    combinedPrompt,
  ];
}

/**
 * Parse the JSON output of `agy --output-format json -p ...`:
 * `{ status, response, duration_seconds, num_turns, usage }`.
 * Throws if `status !== "SUCCESS"`, `num_turns > 1` (guarantees no tool calls), or `response` is empty.
 */
export function parseAgyJson(stdout: string): RawReply {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error("empty output from agy");
  let ev: Record<string, unknown>;
  try {
    ev = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    try {
      ev = extractJson(trimmed) as Record<string, unknown>;
    } catch {
      throw new Error("no JSON object found in the agy output");
    }
  }
  const status = String(ev.status ?? "");
  if (status !== "SUCCESS") {
    const detail = String(ev.error ?? ev.message ?? ev.response ?? "unknown").slice(0, 400);
    throw new Error(`agy returned status "${status || "unknown"}": ${detail}`);
  }
  if (typeof ev.num_turns === "number" && ev.num_turns > 1) {
    throw new Error(`agy took ${ev.num_turns} turns (tool call suspected); refusing to use its output`);
  }
  const text = typeof ev.response === "string" ? ev.response : "";
  if (!text.trim()) throw new Error("empty response in the agy output");
  const durationMs = typeof ev.duration_seconds === "number" ? Math.round(ev.duration_seconds * 1000) : 0;
  const model = typeof ev.model === "string" ? ev.model : "";
  return { text, costUsd: null, model, durationMs, usage: ev.usage ?? null };
}

export function agyDriver(_cwd: string, bin = process.env.PGROAST_AGY_BIN ?? "agy"): CliDriver {
  return {
    name: "agy",
    bin,
    checkModel: (m) => void assertAllowedAgyModel(m),
    argv: (a, prompt) => agyArgs(a.model, agyPrompt(a.system, prompt ?? a.prompt)),
    stdin: () => "",
    parse: parseAgyJson,
    loginHint: "run `agy` and sign in with your Google/Antigravity account, then try again",
  };
}

/** Combined prompt for OpenCode CLI (`opencode run --format json`). */
export function opencodePrompt(system: string, prompt: string): string {
  return `${system}\n\n---\n\nYou have no tools in this task and need none: do not run commands, read files, search the web, or call any tool. Answer from the text below only.\n\n${prompt}`;
}

const STDIN_PROMPT_FALLBACK_BYTES = 60_000;
const STDIN_ARG_STUB = "Follow the instructions and prompt provided on stdin. Output the requested JSON object only.";

/** Flags for OpenCode headless CLI (`opencode run --format json`). Full prompt is always piped via stdin to avoid Linux E2BIG. */
export function opencodeArgs(model: string, combinedPrompt?: string): string[] {
  const cleanModel = model.trim();
  const useStdin = !combinedPrompt || combinedPrompt.length > STDIN_PROMPT_FALLBACK_BYTES;
  return [
    "run",
    "--format",
    "json",
    ...(cleanModel && cleanModel !== OPENCODE_DEFAULT ? ["--model", cleanModel] : []),
    useStdin ? STDIN_ARG_STUB : combinedPrompt,
  ];
}

/**
 * Parse JSONL stream from `opencode run --format json`.
 * Rejects if any `tool_use` event occurred (preserves the no-tools invariant) and extracts
 * concatenated `type === "text"` (`part.text`) + optional cost/tokens from `step_finish`.
 */
export function parseOpenCodeStream(stdout: string): RawReply {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error("empty output from opencode");
  const textParts: string[] = [];
  let costUsd: number | null = null;
  let usage: unknown = null;
  let model = "";
  let sawEvent = false;
  let firstTs = 0;
  let lastTs = 0;
  for (const line of trimmed.split("\n")) {
    const l = line.trim();
    if (!l.startsWith("{")) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(l) as Record<string, unknown>;
    } catch {
      continue;
    }
    sawEvent = true;
    const ts = typeof ev.timestamp === "number" ? ev.timestamp : 0;
    if (ts > 0) {
      if (!firstTs) firstTs = ts;
      lastTs = ts;
    }
    const type = String(ev.type ?? "");
    const part = (ev.part && typeof ev.part === "object" ? ev.part : {}) as Record<string, unknown>;
    if (typeof ev.model === "string" && ev.model.trim()) model = ev.model.trim();
    else if (typeof part.model === "string" && part.model.trim()) model = part.model.trim();

    if (type === "error" || part.type === "error") {
      const detail = String(ev.error ?? ev.message ?? part.error ?? part.text ?? "unknown").slice(0, 400);
      throw new Error(`opencode reported an error: ${detail}`);
    }
    if (type === "tool_use" || part.type === "tool") {
      const toolName = String(part.tool ?? ev.tool ?? "unknown");
      throw new Error(`opencode used a tool (${toolName}); refusing to use its output`);
    }
    if (type === "text" || part.type === "text") {
      const chunk = typeof part.text === "string" ? part.text : typeof ev.text === "string" ? ev.text : "";
      if (chunk) textParts.push(chunk);
    } else if (type === "step_finish" || part.type === "step-finish") {
      if (typeof part.cost === "number") costUsd = (costUsd ?? 0) + part.cost;
      if (part.tokens) usage = part.tokens;
    }
  }
  if (!sawEvent) throw new Error("no JSON events in the opencode output; cannot confirm that no tool was used");
  const text = textParts.join("").trim();
  if (!text) throw new Error("no text output in the opencode stream");
  const durationMs = firstTs && lastTs >= firstTs ? lastTs - firstTs : 0;
  return { text, costUsd, model: model || OPENCODE_DEFAULT, durationMs, usage };
}

export function opencodeDriver(_cwd: string, bin = process.env.PGROAST_OPENCODE_BIN ?? "opencode"): CliDriver {
  return {
    name: "opencode",
    bin,
    checkModel: () => undefined,
    argv: (a, prompt) => opencodeArgs(a.model, opencodePrompt(a.system, prompt ?? a.prompt)),
    stdin: (a, prompt) => {
      const full = opencodePrompt(a.system, prompt ?? a.prompt);
      return full.length > STDIN_PROMPT_FALLBACK_BYTES ? full : "";
    },
    parse: parseOpenCodeStream,
    loginHint: "install OpenCode (`curl -fsSL https://opencode.ai/install | bash`) and run `opencode auth login`, then try again",
  };
}

/** Combined prompt for Cursor headless CLI (`agent -p` / `cursor-agent -p`). */
export function cursorPrompt(system: string, prompt: string): string {
  return `${system}\n\n---\n\nYou have no tools in this task and need none: do not run commands, read files, search the web, or call any tool. Answer from the text below only.\n\n${prompt}`;
}

/** Flags for Cursor headless CLI (`agent` / `cursor-agent`) in read-only ask + JSON print mode. Switches to stdin when prompt > 60 KB to prevent Linux E2BIG. */
export function cursorArgs(model: string, cwd: string, combinedPrompt: string): string[] {
  const cleanModel = model.trim();
  const useStdin = combinedPrompt.length > STDIN_PROMPT_FALLBACK_BYTES;
  return [
    "-p",
    "--mode",
    "ask",
    "--output-format",
    "json",
    "--workspace",
    cwd,
    ...(cleanModel && cleanModel !== CURSOR_DEFAULT ? ["--model", cleanModel] : []),
    useStdin ? STDIN_ARG_STUB : combinedPrompt,
  ];
}

/**
 * Parse JSON output from `agent -p --output-format json` (`{ type: "result", subtype: "success", is_error: false, result, duration_ms, usage }`).
 */
export function parseCursorJson(stdout: string): RawReply {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error("empty output from cursor agent");
  let ev: Record<string, unknown> | null = null;
  try {
    ev = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    // Handle NDJSON / prefixed log lines by looking for the final result object
    for (const line of trimmed.split("\n").reverse()) {
      const l = line.trim();
      if (!l.startsWith("{")) continue;
      try {
        const parsed = JSON.parse(l) as Record<string, unknown>;
        if (parsed.type === "result" || typeof parsed.result === "string") {
          ev = parsed;
          break;
        }
      } catch {
        // continue
      }
    }
    if (!ev) {
      try {
        ev = extractJson(trimmed) as Record<string, unknown>;
      } catch {
        throw new Error("no JSON object found in the cursor agent output");
      }
    }
  }
  if (ev.is_error === true || (typeof ev.subtype === "string" && ev.subtype !== "success" && ev.subtype !== "")) {
    const detail = String(ev.error ?? ev.message ?? ev.result ?? "unknown").slice(0, 400);
    throw new Error(`cursor agent returned error (${String(ev.subtype || "error")}): ${detail}`);
  }
  const text = typeof ev.result === "string" ? ev.result : typeof ev.response === "string" ? ev.response : "";
  if (!text.trim()) throw new Error("empty result in the cursor agent output");
  const durationMs = typeof ev.duration_ms === "number" ? Math.round(ev.duration_ms) : 0;
  const usageObj = ev.usage && typeof ev.usage === "object" ? (ev.usage as Record<string, unknown>) : null;
  const rawModel =
    (typeof ev.model === "string" && ev.model.trim()) ||
    (typeof ev.model_id === "string" && ev.model_id.trim()) ||
    (typeof usageObj?.model === "string" && usageObj.model.trim()) ||
    "";
  const model = rawModel || CURSOR_DEFAULT;
  return { text, costUsd: null, model, durationMs, usage: ev.usage ?? null };
}

export function cursorDriver(cwd: string, bin?: string): CliDriver {
  const resolved = bin ?? process.env.PGROAST_CURSOR_BIN ?? (onPath("cursor-agent") ? "cursor-agent" : "agent");
  return {
    name: "cursor",
    bin: resolved,
    checkModel: () => undefined,
    argv: (a, prompt) => cursorArgs(a.model, cwd, cursorPrompt(a.system, prompt ?? a.prompt)),
    stdin: (a, prompt) => {
      const full = cursorPrompt(a.system, prompt ?? a.prompt);
      return full.length > STDIN_PROMPT_FALLBACK_BYTES ? full : "";
    },
    parse: parseCursorJson,
    loginHint: "install Cursor CLI (`curl https://cursor.com/install -fsS | bash`) and run `agent login`, then try again",
  };
}

export interface CliBackendOptions {
  backend?: SingleBackendName;
  transcriptDir: string;
  concurrency?: number;
  timeoutMs?: number;
  log?: (msg: string) => void;
  /** Injected for tests: replaces the process spawn. */
  runner?: (args: CompleteArgs, prompt: string) => Promise<RawReply>;
}

/** Run a CLI once: argv, stdin in, stdout out. API key variables are removed from its environment. */
export function runCli(
  bin: string,
  argv: string[],
  stdin: string,
  cwd: string,
  timeoutMs: number,
  env: Record<string, string> = childEnv(),
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, argv, { cwd, stdio: ["pipe", "pipe", "pipe"], env });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${bin} timed out after ${Math.round(timeoutMs / 1000)} s`));
    }, timeoutMs);
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin);
  });
}

export function stageForLabel(label: string): keyof Models | null {
  if (label === "brief") return "brief";
  if (label === "critic" || label.startsWith("critic-") || label.endsWith("-supervisor")) return "critic";
  if (label === "synth" || label === "tone-repair" || label === "reduce") return "synth";
  if (label.startsWith("roaster-") || label.includes("-roaster-") || label.startsWith("map-")) return "roaster";
  return null;
}

export function formatResolvedModelSpec(requestedModel: string, observedModel: string): string {
  const obsClean = observedModel.trim().replace(/\[\d+[km]\]$/i, "");
  if (!obsClean || obsClean === CODEX_DEFAULT) return requestedModel;
  const req = splitModelAndEffort(requestedModel);
  const obs = splitModelAndEffort(obsClean);
  const effort = obs.effort || req.effort;
  return effort ? `${obs.model}:${effort}` : obs.model;
}

export class CliBackend implements LlmBackend {
  readonly dryRun = false;
  readonly driver: CliDriver;
  private calls = 0;
  private cost = 0;
  private costKnown = true;
  private readonly observedModels: Partial<Models> = {};
  private readonly sem: Semaphore;
  private readonly transcript: Transcript;
  private readonly cwd: string;

  constructor(private readonly opts: CliBackendOptions) {
    this.sem = new Semaphore(opts.concurrency ?? Number(process.env.PGROAST_CONCURRENCY || 3));
    this.transcript = new Transcript(opts.transcriptDir);
    // An empty directory: nothing for a session to pick up, even if a tool slipped through.
    this.cwd = mkdtempSync(join(tmpdir(), "pgroast-llm-"));
    const b = opts.backend ?? "claude";
    this.driver =
      b === "codex"
        ? codexDriver(this.cwd)
        : b === "agy"
          ? agyDriver(this.cwd)
          : b === "opencode"
            ? opencodeDriver(this.cwd)
            : b === "cursor"
              ? cursorDriver(this.cwd)
              : claudeDriver();
  }

  stats() {
    return { calls: this.calls, costUsd: this.costKnown ? this.cost : null };
  }

  resolvedModels(): Partial<Models> {
    return { ...this.observedModels };
  }

  private async runOnce(args: CompleteArgs, prompt: string): Promise<RawReply> {
    if (this.opts.runner) return this.opts.runner(args, prompt);
    const timeoutMs = this.opts.timeoutMs ?? Number(process.env.PGROAST_LLM_TIMEOUT_MS || 900_000);
    const d = this.driver;
    const r = await runCli(d.bin, d.argv(args, prompt), d.stdin(args, prompt), this.cwd, timeoutMs, d.env ? d.env() : childEnv());
    try {
      const parsed = d.parse(r.stdout, args);
      if (!parsed.model) parsed.model = args.model;
      return parsed;
    } catch (e) {
      const detail = `${r.stdout.slice(-300)} ${r.stderr.slice(-500)}`;
      const login = /log ?in|sign ?in|auth|unauthori[sz]ed|401|credential/i.test(detail + (e as Error).message) ? ` Not signed in? ${d.loginHint}.` : "";
      throw new Error(`${(e as Error).message} (${d.name} exit ${r.code}; stderr: ${r.stderr.trim().slice(-400)})${login}`);
    }
  }

  async complete<T>(args: CompleteArgs): Promise<T> {
    this.driver.checkModel(args.model);
    return this.sem.run(async () => {
      const log = this.opts.log ?? ((m: string) => console.error(m));
      let prompt = args.prompt;
      let lastErrors: string[] = [];
      // One call, plus one repair retry when the reply is not valid JSON for the schema.
      for (let attempt = 1; attempt <= 2; attempt++) {
        const base = this.transcript.next(attempt === 1 ? args.label : `${args.label}-repair`);
        this.transcript.write(base, ".prompt.txt", promptFile({ ...args, prompt }));
        const t0 = Date.now();
        this.calls++;
        let reply: RawReply;
        try {
          reply = await this.runOnce(args, prompt);
        } catch (e) {
          this.transcript.write(base, ".error.txt", String((e as Error).message));
          throw e;
        }
        if (reply.costUsd == null) this.costKnown = false;
        else this.cost += reply.costUsd;
        const stage = stageForLabel(args.label);
        if (stage && reply.model) {
          this.observedModels[stage] = formatResolvedModelSpec(args.model, reply.model);
        }
        this.transcript.write(base, ".response.txt", reply.text);
        const parsed = parseAndValidate<T>(reply.text, args.schema);
        this.transcript.write(
          base,
          ".meta.json",
          JSON.stringify(
            {
              label: args.label,
              attempt,
              backend: this.driver.name,
              requested_model: args.model,
              model: reply.model,
              wall_ms: Date.now() - t0,
              cost_usd: reply.costUsd,
              usage: reply.usage,
              validation_errors: parsed.errors,
            },
            null,
            1,
          ),
        );
        log(`  llm ${args.label}${attempt > 1 ? " (repair)" : ""}: ${reply.model}, ${Math.round((Date.now() - t0) / 1000)} s${parsed.errors.length ? `, INVALID: ${parsed.errors[0]}` : ""}`);
        if (parsed.value !== undefined) return parsed.value;
        lastErrors = parsed.errors;
        prompt = repairPrompt(args.prompt, reply.text, parsed.errors);
      }
      throw new Error(`"${args.label}": reply still invalid after one repair retry: ${lastErrors.slice(0, 5).join("; ")}`);
    });
  }
}

/** Kept as a name for the default backend. */
export class ClaudeCliBackend extends CliBackend {
  constructor(opts: Omit<CliBackendOptions, "backend">) {
    super({ ...opts, backend: "claude" });
  }
}

/** Deterministic stage/angle routing for cross-family `--backend dual`. */
export function routeDualStage(
  label: string,
  criticOn: "agy" | "claude" = "agy",
): { backend: "claude" | "agy"; role: "brief" | "roaster" | "critic" | "synth" } {
  const synthOn: "claude" | "agy" = criticOn === "agy" ? "claude" : "agy";
  if (label === "critic" || label.startsWith("critic-") || label.endsWith("-supervisor")) {
    return { backend: criticOn, role: "critic" };
  }
  if (label === "synth" || label === "tone-repair" || label === "reduce") {
    return { backend: synthOn, role: "synth" };
  }
  if (label === "brief" || label === "relevance" || label.startsWith("enrich-")) {
    return { backend: synthOn, role: "brief" };
  }
  // Roaster angles (round 0, reflection rounds, supervisor follow-ups): alternate across families.
  const angle = ANGLES.find((a) => label.endsWith(`-${a}`) || label === a) as Angle | undefined;
  if (angle) {
    const idx = ANGLES.indexOf(angle);
    return { backend: idx % 2 === 0 ? "claude" : "agy", role: "roaster" };
  }
  // Map chunks or generic labels (e.g. pushback map-1, map-2): alternate by trailing number, else synthOn.
  const num = label.match(/(\d+)$/);
  if (num) return { backend: Number(num[1]) % 2 === 1 ? "claude" : "agy", role: "roaster" };
  return { backend: synthOn, role: "roaster" };
}

export interface DualBackendOptions {
  transcriptDir: string;
  concurrency?: number;
  timeoutMs?: number;
  log?: (msg: string) => void;
  env?: Env;
  /** Injected for tests: receives which family was chosen along with CompleteArgs & prompt. */
  runner?: (family: "claude" | "agy", args: CompleteArgs, prompt: string) => Promise<RawReply>;
}

/**
 * Cross-family backend: splits roaster angles across Claude and `agy` (Gemini 4 Neon),
 * and runs Critic and Synthesis on opposite families (configurable via PGROAST_DUAL_CRITIC_BACKEND).
 */
export class DualBackend implements LlmBackend {
  readonly dryRun = false;
  readonly criticOn: "agy" | "claude";
  readonly claudeModels: Models;
  readonly agyModels: Models;
  private readonly claude: CliBackend;
  private readonly agy: CliBackend;

  constructor(opts: DualBackendOptions) {
    const env = opts.env ?? process.env;
    this.criticOn = dualCriticBackend(env);
    this.claudeModels = modelsFromEnv(env, "claude");
    const agyRoaster = assertAllowedAgyModel(env.PGROAST_AGY_MODEL?.trim() || DEFAULT_AGY_MODEL);
    const agyCritic = assertAllowedAgyModel(env.PGROAST_AGY_CRITIC_MODEL?.trim() || DEFAULT_AGY_CRITIC_MODEL);
    this.agyModels = { roaster: agyRoaster, critic: agyCritic, synth: agyCritic, brief: agyRoaster };
    this.claude = new CliBackend({
      backend: "claude",
      transcriptDir: join(opts.transcriptDir, "claude"),
      concurrency: opts.concurrency,
      timeoutMs: opts.timeoutMs,
      log: opts.log,
      runner: opts.runner ? (a, p) => opts.runner!("claude", a, p) : undefined,
    });
    this.agy = new CliBackend({
      backend: "agy",
      transcriptDir: join(opts.transcriptDir, "agy"),
      concurrency: opts.concurrency,
      timeoutMs: opts.timeoutMs,
      log: opts.log,
      runner: opts.runner ? (a, p) => opts.runner!("agy", a, p) : undefined,
    });
  }

  stats() {
    const a = this.claude.stats();
    const b = this.agy.stats();
    return {
      calls: a.calls + b.calls,
      costUsd: a.costUsd != null && b.costUsd != null ? a.costUsd + b.costUsd : null,
    };
  }

  resolvedModels(): Partial<Models> {
    const c = this.claude.resolvedModels();
    const g = this.agy.resolvedModels();
    const roaster =
      c.roaster && g.roaster ? `${c.roaster}+${g.roaster}` : c.roaster || g.roaster;
    return {
      ...(roaster ? { roaster } : {}),
      ...(this.criticOn === "agy"
        ? { critic: g.critic, synth: c.synth, brief: c.brief }
        : { critic: c.critic, synth: g.synth, brief: g.brief }),
    };
  }

  async complete<T>(args: CompleteArgs): Promise<T> {
    const { backend, role } = routeDualStage(args.label, this.criticOn);
    const model = backend === "claude" ? this.claudeModels[role] : this.agyModels[role];
    const target = backend === "claude" ? this.claude : this.agy;
    return target.complete<T>({ ...args, model });
  }
}

/** Factory for creating any single-CLI or dual cross-family backend. */
export function createBackend(
  backend: BackendName,
  opts: Omit<CliBackendOptions, "backend"> & { env?: Env },
): LlmBackend {
  if (backend === "dual") {
    return new DualBackend({
      transcriptDir: opts.transcriptDir,
      concurrency: opts.concurrency,
      timeoutMs: opts.timeoutMs,
      log: opts.log,
      env: opts.env,
    });
  }
  return new CliBackend({ ...opts, backend });
}

// ---------------------------------------------------------------------------------------------
// Dry run: print the prompts, call nothing, return a stub that fits the schema.

export function stubFor(schema: JsonSchema): unknown {
  if (schema.nullable) return null;
  switch (schema.type) {
    case "string":
      return schema.enum ? schema.enum[0] : "(dry run)";
    case "integer":
    case "number":
      return schema.minimum ?? 0;
    case "boolean":
      return false;
    case "array":
      return Array.from({ length: schema.minItems ?? 0 }, () => stubFor(schema.items));
    case "object":
      return Object.fromEntries(Object.entries(schema.properties).map(([k, v]) => [k, stubFor(v)]));
  }
}

export class DryRunBackend implements LlmBackend {
  readonly dryRun = true;
  private calls = 0;
  private readonly transcript: Transcript | null;
  constructor(
    private readonly opts: { transcriptDir?: string; print?: (s: string) => void; stubs?: Record<string, unknown> } = {},
  ) {
    this.transcript = opts.transcriptDir ? new Transcript(opts.transcriptDir) : null;
  }
  stats() {
    return { calls: this.calls, costUsd: 0 };
  }
  async complete<T>(args: CompleteArgs): Promise<T> {
    this.calls++;
    const text = promptFile(args);
    if (this.transcript) this.transcript.write(this.transcript.next(args.label), ".prompt.txt", text);
    (this.opts.print ?? ((s: string) => console.log(s)))(
      `\n######## DRY RUN: ${args.label} (model ${args.model}; ${text.length} chars; not sent) ########\n${text}`,
    );
    return (this.opts.stubs?.[args.label] ?? stubFor(args.schema)) as T;
  }
}
