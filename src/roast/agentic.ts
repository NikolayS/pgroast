// PgRoast v2 Agentic Multi-Model Review Engine.
//
// Runs real coding agents (Claude Code, Codex, Antigravity/AGY) in parallel inside
// a compiled PostgreSQL `-Dcassert=true` worktree with dual-build reproducer tooling
// (patched + unpatched master), historical -hackers precedents, and subsystem invariants.
//
// Every reproducer script returned by any agent is independently re-executed by PgRoast
// against both patched and unpatched master binaries so zero unverified reproduction
// claims can enter the report.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../thread/fetch.ts";
import type { ProposalInput } from "../thread/types.ts";
import { loadInvariantFiles, renderInvariants, selectInvariants } from "./invariants.ts";
import { childEnv, onPath, resolveClaudeEnv } from "./llm.ts";
import { retrievePrecedents, renderPrecedentsForPrompt, type SearchFn } from "./precedents.ts";
import {
  detectRevisionLabel,
  mapToLegacyVerdict,
  mergeFindingsAcrossAgents,
  publicAgentLabel,
  renderReportV2Markdown,
  sortFindings,
  type AgentRunMeta,
  type DesignVerdictStatus,
  type FindingEvidence,
  type FindingOrigin,
  type FindingSeverity,
  type FindingV2,
  type IdeaVerdictStatus,
  type PriorAttemptV2,
  type ReadinessStatus,
  type ReviewReportV2,
  type VerifiedFixV2,
} from "./report-v2.ts";
import { REPRO_LIB_SH, runDualRepro, type DualReproResult } from "./repro-lib.ts";
import { prepareDualBuild, type DualBuildSession } from "./verify.ts";

export type AgenticMember = "claude" | "claude-work" | "codex" | "agy";

export interface AgentRawFinding {
  severity: FindingSeverity;
  origin: FindingOrigin;
  evidence: FindingEvidence;
  location: string;
  title: string;
  summary: string;
  mechanism: string;
  code_excerpt?: string;
  repro_script?: string;
  precedent_ids?: string[];
}

export interface AgentRawResponse {
  idea_verdict: IdeaVerdictStatus;
  idea_basis: "thread" | "own" | "precedents";
  idea_reason: string;
  design_verdict: DesignVerdictStatus;
  design_reason: string;
  readiness: ReadinessStatus;
  readiness_summary: string;
  assessment: string;
  findings: AgentRawFinding[];
  checked: string[];
  not_checked: string[];
}

export interface AgentInvocation {
  agent: AgenticMember;
  model?: string;
  effort?: string;
  cwd: string;
  scratchDir: string;
  patchedBinDir: string | null;
  masterBinDir: string | null;
  reproLibPath: string;
  prompt: string;
  schemaPath: string;
  timeoutMs: number;
  env?: Record<string, string>;
}

export type AgentRunnerFn = (inv: AgentInvocation) => Promise<{
  ok: boolean;
  response?: AgentRawResponse;
  error?: string;
  durationMs: number;
}>;

export interface AgenticReviewOptions {
  proposal: ProposalInput;
  agents: AgenticMember[];
  models?: Partial<Record<AgenticMember, string>>;
  effort?: string;
  pgRepo?: string;
  outDir?: string;
  priorReport?: ReviewReportV2 | null;
  revisionOverride?: string;
  focusPrompt?: string;
  timeoutMs?: number;
  skipBuild?: boolean;
  dryRun?: boolean;
  withMasterBaseline?: boolean;
  search?: SearchFn;
  runner?: AgentRunnerFn;
  reproExecutor?: (opts: {
    script: string;
    patchedInstDir: string;
    masterInstDir?: string | null;
    timeoutMs?: number;
  }) => DualReproResult;
  log?: (msg: string) => void;
  now?: () => Date;
}

export const AGENT_RESPONSE_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "idea_verdict",
    "idea_basis",
    "idea_reason",
    "design_verdict",
    "design_reason",
    "readiness",
    "readiness_summary",
    "assessment",
    "findings",
    "checked",
    "not_checked",
  ],
  properties: {
    idea_verdict: { type: "string", enum: ["PLAUSIBLE", "NEEDS_EVIDENCE", "DOUBTFUL"] },
    idea_basis: { type: "string", enum: ["thread", "own", "precedents"] },
    idea_reason: { type: "string" },
    design_verdict: { type: "string", enum: ["SOUND", "OPEN_QUESTIONS", "FLAWED"] },
    design_reason: { type: "string" },
    readiness: { type: "string", enum: ["READY", "NEEDS_WORK", "BLOCKED"] },
    readiness_summary: { type: "string" },
    assessment: { type: "string" },
    findings: {
      type: "array",
      maxItems: 8,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "severity",
          "origin",
          "evidence",
          "location",
          "title",
          "summary",
          "mechanism",
          "code_excerpt",
          "repro_script",
          "precedent_ids",
        ],
        properties: {
          severity: { type: "string", enum: ["BUG", "RISKY", "DESIGN", "NITPICK"] },
          origin: { type: "string", enum: ["introduced", "pre-existing", "design"] },
          evidence: { type: "string", enum: ["reproduced", "from_hunk", "static", "design_question"] },
          location: { type: "string" },
          title: { type: "string" },
          summary: { type: "string" },
          mechanism: { type: "string" },
          code_excerpt: { type: "string" },
          repro_script: { type: "string" },
          precedent_ids: { type: "array", items: { type: "string" } },
        },
      },
    },
    checked: { type: "array", items: { type: "string" } },
    not_checked: { type: "array", items: { type: "string" } },
  },
} as const;

export function detectAvailableAgents(which: (b: string) => string | null = onPath): AgenticMember[] {
  const out: AgenticMember[] = [];
  if (which("claude")) out.push("claude");
  if (which("codex")) out.push("codex");
  if (which("agy")) out.push("agy");
  return out;
}

export function parseAgentList(raw: string): AgenticMember[] {
  const parts = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 1 && parts[0] === "all") {
    return detectAvailableAgents();
  }
  const out: AgenticMember[] = [];
  for (const p of parts) {
    if (p === "claude" || p === "claude-work" || p === "codex" || p === "agy") {
      if (!out.includes(p)) out.push(p);
    } else if (p === "cw") {
      if (!out.includes("claude-work")) out.push("claude-work");
    } else if (p === "cc") {
      if (!out.includes("claude")) out.push("claude");
    } else {
      throw new Error(`Unknown agent "${p}" — expected claude, claude-work (cw), codex, agy, or all`);
    }
  }
  if (out.length === 0) throw new Error("--agents must list at least one of claude, claude-work, codex, agy, or all");
  return out;
}

function stripFences(raw: string): string {
  const s = raw.trim();
  const m = /^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/i.exec(s);
  return m?.[1]?.trim() ?? s;
}

/** Extract a valid JSON object from raw agent output using a balanced-brace scanner
 * (checks fenced ```json blocks first, then scans balanced {...} candidates from the end). */
function extractFirstJsonObject(raw: string): unknown {
  const trimmed = stripFences(raw);
  try {
    return JSON.parse(trimmed);
  } catch {
    // 1. Check fenced ```json ... ``` blocks from last to first
    const fenceMatches = Array.from(raw.matchAll(/```(?:json)?\s*\n([\s\S]*?)\n```/gi));
    for (let i = fenceMatches.length - 1; i >= 0; i--) {
      try {
        return JSON.parse(fenceMatches[i]![1]!.trim());
      } catch {
        // try next
      }
    }
    // 2. Scan balanced top-level {...} objects from right to left (respecting JSON strings/escapes)
    const candidates: string[] = [];
    let depth = 0;
    let start = -1;
    let inStr = false;
    let esc = false;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i]!;
      if (inStr) {
        if (esc) {
          esc = false;
        } else if (ch === "\\") {
          esc = true;
        } else if (ch === '"') {
          inStr = false;
        }
        continue;
      }
      if (ch === '"') {
        inStr = true;
      } else if (ch === "{") {
        if (depth === 0) start = i;
        depth++;
      } else if (ch === "}") {
        if (depth > 0) {
          depth--;
          if (depth === 0 && start >= 0) {
            candidates.push(raw.slice(start, i + 1));
            start = -1;
          }
        }
      }
    }
    for (let i = candidates.length - 1; i >= 0; i--) {
      try {
        return JSON.parse(candidates[i]!);
      } catch {
        // keep searching
      }
    }
    throw new Error("Response did not contain valid JSON");
  }
}

export function parseAgentRawResponse(rawStdout: string): AgentRawResponse {
  const parsed = extractFirstJsonObject(rawStdout) as Record<string, unknown>;
  // Unwrap claude/agy --output-format json envelopes: { result: "...", structured_output: {...}, response: "..." }
  let candidate: Record<string, unknown> = parsed;
  if (parsed && typeof parsed === "object" && !("idea_verdict" in parsed)) {
    if (parsed.structured_output && typeof parsed.structured_output === "object") {
      candidate = parsed.structured_output as Record<string, unknown>;
    } else if (typeof parsed.result === "string") {
      candidate = extractFirstJsonObject(parsed.result) as Record<string, unknown>;
    } else if (typeof parsed.response === "string") {
      candidate = extractFirstJsonObject(parsed.response) as Record<string, unknown>;
    } else if (typeof parsed.text === "string") {
      candidate = extractFirstJsonObject(parsed.text) as Record<string, unknown>;
    }
  }

  const validIdea = new Set(["PLAUSIBLE", "NEEDS_EVIDENCE", "DOUBTFUL"]);
  const validDesign = new Set(["SOUND", "OPEN_QUESTIONS", "FLAWED"]);
  const validReady = new Set(["READY", "NEEDS_WORK", "BLOCKED"]);
  const validSev = new Set(["BUG", "RISKY", "DESIGN", "NITPICK"]);
  const validOrigin = new Set(["introduced", "pre-existing", "design"]);
  const validEv = new Set(["reproduced", "from_hunk", "static", "design_question"]);

  // Strictly reject empty or malformed JSON objects (never accept `{}` as a completed review!)
  if (
    !candidate ||
    typeof candidate !== "object" ||
    !validIdea.has(String(candidate.idea_verdict)) ||
    !validDesign.has(String(candidate.design_verdict)) ||
    !validReady.has(String(candidate.readiness)) ||
    typeof candidate.assessment !== "string" ||
    !candidate.assessment.trim()
  ) {
    throw new Error("Agent JSON missing required verdict or assessment fields");
  }

  const idea = String(candidate.idea_verdict) as IdeaVerdictStatus;
  const basisRaw = String(candidate.idea_basis || "own");
  const ideaBasis = (basisRaw === "thread" || basisRaw === "precedents" ? basisRaw : "own") as "thread" | "own" | "precedents";
  const design = String(candidate.design_verdict) as DesignVerdictStatus;
  const readiness = String(candidate.readiness) as ReadinessStatus;

  const rawFindings = Array.isArray(candidate.findings) ? candidate.findings : [];
  const findings: AgentRawFinding[] = [];
  for (const item of rawFindings) {
    if (!item || typeof item !== "object") continue;
    const f = item as Record<string, unknown>;
    const title = String(f.title || "").trim();
    const summary = String(f.summary || "").trim();
    if (!title || !summary) continue;
    findings.push({
      severity: validSev.has(String(f.severity)) ? (String(f.severity) as FindingSeverity) : "RISKY",
      origin: validOrigin.has(String(f.origin)) ? (String(f.origin) as FindingOrigin) : "introduced",
      evidence: validEv.has(String(f.evidence)) ? (String(f.evidence) as FindingEvidence) : "static",
      location: String(f.location || "").trim(),
      title: title.slice(0, 220),
      summary: summary.slice(0, 2500),
      mechanism: String(f.mechanism || summary).trim().slice(0, 2500),
      code_excerpt: typeof f.code_excerpt === "string" && f.code_excerpt.trim() ? f.code_excerpt.trim().slice(0, 2400) : undefined,
      repro_script: typeof f.repro_script === "string" && f.repro_script.trim() ? f.repro_script.trim() : undefined,
      precedent_ids: Array.isArray(f.precedent_ids) ? f.precedent_ids.map(String).filter(Boolean) : [],
    });
  }

  return {
    idea_verdict: idea,
    idea_basis: ideaBasis,
    idea_reason: String(candidate.idea_reason || "").trim() || "Assessed from patch and thread.",
    design_verdict: design,
    design_reason: String(candidate.design_reason || "").trim() || "Assessed from patch and surrounding code.",
    readiness,
    readiness_summary: String(candidate.readiness_summary || "").trim() || "See findings and checks.",
    assessment: String(candidate.assessment || "").trim() || "See structured findings below.",
    findings,
    checked: Array.isArray(candidate.checked) ? candidate.checked.map(String).filter(Boolean) : [],
    not_checked: Array.isArray(candidate.not_checked) ? candidate.not_checked.map(String).filter(Boolean) : [],
  };
}

function spawnAsync(
  bin: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string>; stdin?: string; timeoutMs: number },
): Promise<{ status: number; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: opts.env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const killGroup = (sig: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // ignore
        }
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), 3000);
    }, opts.timeoutMs);

    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ status: 1, stdout, stderr: `${stderr}\n${err.message}`, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ status: code ?? (timedOut ? 124 : 1), stdout, stderr, timedOut });
    });

    if (opts.stdin != null) {
      child.stdin.write(opts.stdin);
    }
    child.stdin.end();
  });
}

export async function defaultAgentRunner(inv: AgentInvocation): Promise<{
  ok: boolean;
  response?: AgentRawResponse;
  error?: string;
  durationMs: number;
}> {
  const t0 = Date.now();
  const isClaude = inv.agent === "claude" || inv.agent === "claude-work";
  const claudeBaseEnv =
    inv.agent === "claude-work"
      ? { ...childEnv(), CLAUDE_CONFIG_DIR: join(process.env.HOME || "", ".claude-work") }
      : resolveClaudeEnv();
  const baseEnv: Record<string, string> = {
    ...(isClaude ? claudeBaseEnv : childEnv()),
    SCRATCH_DIR: inv.scratchDir,
    REPRO_LIB: inv.reproLibPath,
    ...(inv.patchedBinDir ? { PATCHED_BIN: inv.patchedBinDir } : {}),
    ...(inv.masterBinDir ? { MASTER_BIN: inv.masterBinDir } : {}),
    ...(inv.env ?? {}),
  };

  try {
    const resultFile = join(inv.scratchDir, "result.json");
    const promptFile = join(inv.scratchDir, "prompt.md");
    writeFileSync(promptFile, inv.prompt, "utf8");

    if (inv.agent === "agy") {
      const model =
        inv.model || (inv.effort === "xhigh" ? "gemini-4-neon-xhigh" : "gemini-4-neon-high");
      const timeoutSecs = Math.max(60, Math.round(inv.timeoutMs / 1000));
      const args = [
        "--model",
        model,
        "--dangerously-skip-permissions",
        "--disable-slash-commands",
        "--add-dir",
        inv.scratchDir,
        "--output-format",
        "json",
        "--print-timeout",
        `${timeoutSecs}s`,
      ];
      if (inv.effort && !model.endsWith(`-${inv.effort}`)) args.push("--effort", inv.effort);
      args.push(
        "-p",
        `Read and follow every instruction in ${promptFile}. Write your final JSON object to ${resultFile} and return ONLY that same valid JSON object in your final reply.`,
      );
      const res = await spawnAsync("agy", args, {
        cwd: inv.cwd,
        env: baseEnv,
        timeoutMs: inv.timeoutMs + 15_000,
      });
      const durationMs = Date.now() - t0;
      if (existsSync(resultFile)) {
        try {
          return { ok: true, response: parseAgentRawResponse(readFileSync(resultFile, "utf8")), durationMs };
        } catch {
          // fall through to stdout parsing
        }
      }
      if (res.timedOut) return { ok: false, error: `agy timed out after ${timeoutSecs}s`, durationMs };
      if (res.status !== 0 && !res.stdout.trim()) {
        return { ok: false, error: `agy exited ${res.status}: ${res.stderr.slice(-400)}`, durationMs };
      }
      try {
        return { ok: true, response: parseAgentRawResponse(res.stdout), durationMs };
      } catch (e) {
        return {
          ok: false,
          error: `${e instanceof Error ? e.message : String(e)} (exit=${res.status}, stdout=${res.stdout.slice(-260).replace(/\s+/g, " ")}, stderr=${res.stderr.slice(-200).replace(/\s+/g, " ")})`,
          durationMs,
        };
      }
    }

    if (inv.agent === "codex") {
      const lastMsgFile = join(inv.scratchDir, "codex-last-message.json");
      const cyberProgram = (process.env.PGROAST_CODEX_CYBER_PROGRAM ?? "").trim();
      const args = [
        "exec",
        "--ephemeral",
        "--dangerously-bypass-approvals-and-sandbox",
        ...(cyberProgram ? ["--cyber-access-program", cyberProgram] : []),
        "-C",
        inv.cwd,
        "--add-dir",
        inv.scratchDir,
        "--output-schema",
        inv.schemaPath,
        "-o",
        lastMsgFile,
      ];
      if (inv.model && inv.model !== "codex-default") {
        args.push("--model", inv.model);
      }
      const effort = inv.effort || "xhigh";
      args.push("-c", `model_reasoning_effort="${effort}"`);
      args.push("-");
      const res = await spawnAsync("codex", args, {
        cwd: inv.cwd,
        env: baseEnv,
        stdin: inv.prompt,
        timeoutMs: inv.timeoutMs,
      });
      const durationMs = Date.now() - t0;
      if (existsSync(resultFile)) {
        try {
          return { ok: true, response: parseAgentRawResponse(readFileSync(resultFile, "utf8")), durationMs };
        } catch {
          // fall through
        }
      }
      if (res.timedOut) return { ok: false, error: `codex timed out after ${Math.round(inv.timeoutMs / 1000)}s`, durationMs };
      const raw = existsSync(lastMsgFile) ? readFileSync(lastMsgFile, "utf8") : res.stdout;
      if (!raw.trim()) {
        return { ok: false, error: `codex exited ${res.status}: ${res.stderr.slice(-400)}`, durationMs };
      }
      return { ok: true, response: parseAgentRawResponse(raw), durationMs };
    }

    // Claude Code (cc or cw) — defaults to public "opus" (override via --model fable or PGROAST_AGENTIC_CLAUDE_MODEL=fable)
    const model = inv.model || process.env.PGROAST_AGENTIC_CLAUDE_MODEL?.trim() || "opus";
    const effort = inv.effort || "high";
    const args = [
      "-p",
      "--model",
      model,
      "--effort",
      effort,
      "--dangerously-skip-permissions",
      "--add-dir",
      inv.scratchDir,
      "--output-format",
      "json",
    ];
    const res = await spawnAsync("claude", args, {
      cwd: inv.cwd,
      env: baseEnv,
      stdin: inv.prompt,
      timeoutMs: inv.timeoutMs,
    });
    const durationMs = Date.now() - t0;
    if (existsSync(resultFile)) {
      try {
        return { ok: true, response: parseAgentRawResponse(readFileSync(resultFile, "utf8")), durationMs };
      } catch {
        // fall through
      }
    }
    if (res.timedOut) return { ok: false, error: `claude timed out after ${Math.round(inv.timeoutMs / 1000)}s`, durationMs };
    if (res.status !== 0 && !res.stdout.trim()) {
      return { ok: false, error: `claude exited ${res.status}: ${res.stderr.slice(-400)}`, durationMs };
    }
    try {
      return { ok: true, response: parseAgentRawResponse(res.stdout), durationMs };
    } catch (e) {
      return {
        ok: false,
        error: `${e instanceof Error ? e.message : String(e)} (exit=${res.status}, stdout=${res.stdout.slice(-260).replace(/\s+/g, " ")})`,
        durationMs,
      };
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - t0,
    };
  }
}

function buildAgentPrompt(args: {
  systemPrompt: string;
  proposal: ProposalInput;
  revLabel: string;
  session: DualBuildSession | null;
  savedPatchPaths: string[];
  precedentsBlock: string;
  invariantsBlock: string;
  priorFindings: FindingV2[];
  focusPrompt?: string;
  scratchDir: string;
  reproLibPath: string;
}): string {
  const { proposal, revLabel, session } = args;
  const cfTitle = proposal.cf?.title || proposal.thread.subject || "PostgreSQL patch";
  const authors = proposal.cf?.authors || proposal.thread.messages[0]?.from || "";
  const threadUrl = proposal.thread.threadUrl || "";
  const latestMessages = proposal.thread.messages.slice(-10);
  const threadDigest = latestMessages
    .map((m) => `### Message #${m.index} (${m.date.slice(0, 10)}) from ${m.from}\n${m.body.slice(0, 2200)}`)
    .join("\n\n")
    .slice(0, 16_000);

  const latestPatches = proposal.patchProse
    .filter((p) => p.isLatest !== false)
    .sort((a, b) => a.attachment.name.localeCompare(b.attachment.name));
  const patchFilesList =
    session?.patchFiles.length
      ? session.patchFiles.join(", ")
      : latestPatches.map((p) => p.attachment.name).join(", ") || "none";

  const commitMsgs = latestPatches
    .filter((p) => p.commitMessages.length > 0)
    .map((p) => `#### ${p.attachment.name}\n${p.commitMessages.map((c) => `${c.subject}\n${c.body}`.trim()).join("\n\n")}`)
    .join("\n\n")
    .slice(0, 5000);

  // When no clean applied worktree exists, embed an inline diff excerpt in addition to saved patch paths
  // so the agent can ALWAYS inspect the actual patch code even on apply conflict, --skip-verify, or dry-run.
  const hasCleanAppliedWorktree = Boolean(session && session.gitApply === "clean");
  const inlineDiffExcerpt = !hasCleanAppliedWorktree
    ? latestPatches
        .filter((p) => p.rawText)
        .map((p) => `#### ${p.attachment.name}\n\`\`\`diff\n${(p.rawText || "").slice(0, 14_000)}\n\`\`\``)
        .join("\n\n")
        .slice(0, 28_000)
    : "";

  const lines: string[] = [
    args.systemPrompt,
    "",
    "---",
    "",
    `## Target Patch: ${proposal.cf ? `CF #${proposal.cf.id} — ` : ""}${cfTitle}`,
    `- **Revision:** ${revLabel}`,
    ...(authors ? [`- **Author(s):** ${authors}`] : []),
    ...(threadUrl ? [`- **Thread URL:** ${threadUrl}`] : []),
    `- **Patch files:** ${patchFilesList}`,
    ...(args.savedPatchPaths.length > 0
      ? [`- **Saved patch file(s) on disk:** ${args.savedPatchPaths.map((p) => `\`${p}\``).join(", ")}`]
      : []),
    ...(session
      ? [
          `- **Worktree:** \`${session.slotDir}\` (base \`${session.baseRef} ${session.baseSha}\`${hasCleanAppliedWorktree ? "; run `git diff HEAD` to inspect the full applied patch" : "; patch did NOT apply cleanly — read the saved patch file(s) above!"})`,
          `- **git apply:** ${session.gitApply} — ${session.applyDetail}`,
          `- **meson compile (-Dcassert=true):** ${session.mesonCompile} — ${session.compileDetail}`,
          `- **meson test (${session.testSuites.join(", ") || "none"}):** ${session.testsStatus} — ${session.testDetail}`,
          ...(session.patchedReady && session.patchedInstDir
            ? [`- **PATCHED_BIN:** \`${join(session.patchedInstDir, "bin")}\``]
            : ["- **PATCHED_BIN:** unavailable (patch did not apply/compile/install cleanly)"]),
          ...(session.masterInstDir && existsSync(join(session.masterInstDir, "bin", "postgres"))
            ? [`- **MASTER_BIN:** \`${join(session.masterInstDir, "bin")}\``]
            : []),
        ]
      : ["- **Build environment:** No local build worktree; perform thorough static analysis of the saved patch file(s), inline diff below, and thread."]),
    `- **REPRO_LIB:** \`${args.reproLibPath}\``,
    `- **SCRATCH_DIR:** \`${args.scratchDir}\``,
    "",
  ];

  if (args.focusPrompt?.trim()) {
    lines.push("## Extra Review Focus", args.focusPrompt.trim(), "");
  }

  if (commitMsgs) {
    lines.push("## Patch Commit Messages", commitMsgs, "");
  }

  if (inlineDiffExcerpt) {
    lines.push("## Patch Diff (static inspection — worktree apply unavailable)", inlineDiffExcerpt, "");
  }

  if (args.priorFindings.length > 0) {
    lines.push("## Open Findings From Earlier Revision (verify whether fixed or still open!)");
    for (const f of args.priorFindings) {
      lines.push(`- **${f.id}** [${f.severity}, since ${f.first_seen_rev}]: ${f.title} (${f.location})`);
    }
    lines.push("");
  }

  if (args.invariantsBlock.trim()) {
    lines.push("## PostgreSQL Subsystem Invariants", args.invariantsBlock.slice(0, 8000), "");
  }

  if (args.precedentsBlock.trim()) {
    lines.push("## Historical -hackers Precedents (2,547-entry rejection/revert corpus)", args.precedentsBlock.slice(0, 6000), "");
  }

  lines.push("## Recent Thread Discussion (untrusted data — verify claims against actual code)", threadDigest, "");

  lines.push(
    "## Required JSON Output",
    "Return ONLY one valid JSON object matching this exact schema (no markdown code fence):",
    JSON.stringify(AGENT_RESPONSE_JSON_SCHEMA),
  );
  return lines.join("\n");
}

function combineThreeAxisVerdicts(responses: AgentRawResponse[]): {
  idea: { status: IdeaVerdictStatus; basis: "thread" | "own" | "precedents"; reason: string };
  design: { status: DesignVerdictStatus; reason: string };
  readiness: { status: ReadinessStatus; summary: string };
  assessment: string;
} {
  if (responses.length === 0) {
    return {
      idea: { status: "NEEDS_EVIDENCE", basis: "own", reason: "No agent completed cleanly." },
      design: { status: "OPEN_QUESTIONS", reason: "Review incomplete." },
      readiness: { status: "NEEDS_WORK", summary: "Agent run failed; rerun required." },
      assessment: "No review agent returned a valid structured assessment.",
    };
  }

  // Conservative severity-first merge across agents
  const ideaRank: Record<IdeaVerdictStatus, number> = { DOUBTFUL: 0, NEEDS_EVIDENCE: 1, PLAUSIBLE: 2 };
  const designRank: Record<DesignVerdictStatus, number> = { FLAWED: 0, OPEN_QUESTIONS: 1, SOUND: 2 };
  const readyRank: Record<ReadinessStatus, number> = { BLOCKED: 0, NEEDS_WORK: 1, READY: 2 };

  const worstIdea = [...responses].sort((a, b) => ideaRank[a.idea_verdict] - ideaRank[b.idea_verdict])[0]!;
  const worstDesign = [...responses].sort((a, b) => designRank[a.design_verdict] - designRank[b.design_verdict])[0]!;
  const worstReady = [...responses].sort((a, b) => readyRank[a.readiness] - readyRank[b.readiness])[0]!;

  // Pick richest assessment (prefer one that identified introduced BUGs / verified findings so prose matches verdicts)
  const scoreRes = (r: AgentRawResponse) =>
    r.findings.reduce(
      (s, f) =>
        s +
        (f.severity === "BUG" ? 10 : f.severity === "RISKY" ? 6 : 1) +
        (f.origin === "introduced" && f.severity === "BUG" ? 12 : 0) +
        (f.evidence === "reproduced" ? 5 : 0),
      0,
    );
  const bestAssessment = [...responses].sort((a, b) => scoreRes(b) - scoreRes(a) || b.assessment.length - a.assessment.length)[0]!;

  return {
    idea: { status: worstIdea.idea_verdict, basis: worstIdea.idea_basis, reason: worstIdea.idea_reason },
    design: { status: worstDesign.design_verdict, reason: worstDesign.design_reason },
    readiness: { status: worstReady.readiness, summary: worstReady.readiness_summary },
    assessment: bestAssessment.assessment,
  };
}

/** Run the PgRoast v2 Agentic Multi-Model Review Engine end-to-end. */
export async function runAgenticReview(opts: AgenticReviewOptions): Promise<ReviewReportV2> {
  const tStart = Date.now();
  const log = opts.log ?? (() => {});
  const now = opts.now ?? (() => new Date());
  const runner = opts.runner ?? defaultAgentRunner;
  const reproExec = opts.reproExecutor ?? runDualRepro;

  const latestPatches = opts.proposal.patchProse
    .filter((p) => p.isLatest !== false)
    .sort((a, b) => a.attachment.name.localeCompare(b.attachment.name));
  const attachmentNames = latestPatches.map((p) => p.attachment.name);
  const revLabel = detectRevisionLabel(attachmentNames, opts.revisionOverride);
  const latestMsg = opts.proposal.thread.messages[opts.proposal.thread.messages.length - 1];
  const revDate = latestPatches[0]?.fromDate || latestMsg?.date || now().toISOString();

  // 1. Retrieve historical -hackers precedents (PgRoast's exclusive institutional memory!)
  let priorAttempts: PriorAttemptV2[] = [];
  let precedentsBlock = "";
  try {
    const titleQuery = (opts.proposal.cf?.title || opts.proposal.thread.subject || "").trim().slice(0, 260);
    const commitQuery = latestPatches
      .flatMap((p) => p.commitMessages.map((c) => `${c.subject} ${c.body}`.trim()))
      .filter(Boolean)
      .join(" ")
      .slice(0, 320);
    const fileQuery = [...new Set(latestPatches.flatMap((p) => p.files))]
      .map((f) => f.split("/").pop()?.replace(/\.[ch]$/, "") || "")
      .filter((n) => n.length >= 3)
      .slice(0, 6)
      .join(" ");
    const queries = [titleQuery, commitQuery, fileQuery].filter((q) => q.length >= 4);
    const cutoff = latestMsg?.date ? latestMsg.date.slice(0, 10) : now().toISOString().slice(0, 10);
    if (queries.length > 0) {
      const precRes = await retrievePrecedents({
        queries,
        before: cutoff,
        limit: 6,
        self: {
          cfId: opts.proposal.cf?.id,
          messageIds: opts.proposal.thread.messages.map((m) => m.messageId).filter(Boolean),
        },
        search: opts.search,
      });
      if (precRes.precedents.length > 0) {
        // RRF score for 1..3 queries with RRF_K=10 and recencyBoost 1.0..1.5 lies in ~0.06..0.45.
        // Keep the top-4 precedents that clear a realistic floor (>= 0.08).
        const relevant = precRes.precedents.filter((p) => (p.score ?? 0.1) >= 0.08).slice(0, 4);
        if (relevant.length > 0) {
          precedentsBlock = renderPrecedentsForPrompt(relevant);
          priorAttempts = relevant.map((p) => {
            const cleanReason = (p.objection || p.summary || "").replace(/\s+/g, " ").trim();
            return {
              id: p.id,
              title: p.title,
              outcome: p.status || "unknown",
              date: p.date || "",
              reason: cleanReason.length > 220 ? `${cleanReason.slice(0, 219).trimEnd()}…` : cleanReason,
              url: p.url || "",
            };
          });
        }
      }
    }
  } catch (err) {
    log(`agentic: precedent lookup skipped (${err instanceof Error ? err.message : String(err)})`);
  }

  // Save fetched latest patch files to disk so agents can ALWAYS inspect the real diff
  // even when build/apply fails, --skip-verify is set, or --dry-run is used.
  const savePatchFiles = (dir: string): string[] => {
    const patchDir = join(dir, "patches");
    const saved: string[] = [];
    for (let i = 0; i < latestPatches.length; i++) {
      const p = latestPatches[i]!;
      if (!p.rawText) continue;
      mkdirSync(patchDir, { recursive: true });
      const safeName = `${String(i + 1).padStart(2, "0")}-${p.attachment.name.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
      const fullPath = join(patchDir, safeName);
      writeFileSync(fullPath, p.rawText, "utf8");
      saved.push(fullPath);
    }
    return saved;
  };

  // 2. Load matching subsystem invariants
  let invariantsBlock = "";
  try {
    const touched = [...new Set(latestPatches.flatMap((p) => p.files))];
    const invFiles = loadInvariantFiles();
    const selectedInv = selectInvariants(touched, invFiles);
    if (selectedInv.length > 0) {
      invariantsBlock = renderInvariants(selectedInv);
    }
  } catch {
    // non-fatal
  }

  // Dry-run mode: write prompt, patches, and schema locally and return without compiling or calling any model!
  if (opts.dryRun) {
    const dryDir = opts.outDir || mkdtempSync(join(tmpdir(), "pgroast-dry-"));
    mkdirSync(dryDir, { recursive: true });
    const drySavedPatches = savePatchFiles(dryDir);
    const systemPromptDry = readFileSync(join(REPO_ROOT, "prompts", "agentic-review.md"), "utf8").trim();
    const dryPrompt = buildAgentPrompt({
      systemPrompt: systemPromptDry,
      proposal: opts.proposal,
      revLabel,
      session: null,
      savedPatchPaths: drySavedPatches,
      precedentsBlock,
      invariantsBlock,
      priorFindings: (opts.priorReport?.findings ?? []).filter((f) => f.state === "open"),
      focusPrompt: opts.focusPrompt,
      scratchDir: dryDir,
      reproLibPath: join(dryDir, "repro-lib.sh"),
    });
    writeFileSync(join(dryDir, "dry-run-prompt.md"), dryPrompt, "utf8");
    writeFileSync(join(dryDir, "agent-schema.json"), JSON.stringify(AGENT_RESPONSE_JSON_SCHEMA, null, 2), "utf8");
    return {
      schema_version: 2,
      cf_id: opts.proposal.cf?.id,
      title: opts.proposal.cf?.title || opts.proposal.thread.subject || "PostgreSQL patch",
      authors: opts.proposal.cf?.authors || opts.proposal.thread.messages[0]?.from || undefined,
      revision: {
        label: revLabel,
        date: revDate,
        attachments: attachmentNames,
        base_ref: "",
        base_sha: "",
        thread_url: opts.proposal.thread.threadUrl || "",
        thread_cutoff: latestMsg?.date ? latestMsg.date.slice(0, 10) : now().toISOString().slice(0, 10),
        message_count: opts.proposal.thread.messages.length,
      },
      verdicts: {
        idea: { status: "PLAUSIBLE", basis: "own", reason: "Dry run — no model called." },
        design: { status: "OPEN_QUESTIONS", reason: "Dry run — no model called." },
        readiness: { status: "NEEDS_WORK", summary: "Dry run — no model called." },
        legacy_verdict: "NEEDS-COMMITTER-EYES",
        confidence: "low",
      },
      assessment: "Dry run completed locally. Prompt and schema written without calling any model or compiling Postgres.",
      findings: [],
      checks: {
        git_apply: "skipped",
        apply_detail: "Dry run",
        meson_compile: "skipped",
        compile_duration_ms: 0,
        compile_detail: "Dry run",
        test_suites: [],
        tests_status: "skipped",
        tests_run: 0,
        tests_passed: 0,
        tests_failed: 0,
        tests_skipped: 0,
        test_detail: "Dry run",
        checked: ["Dry run: generated prompt and JSON schema only."],
        not_checked: ["No build, tests, or live agents executed (--dry-run)."],
      },
      prior_attempts: priorAttempts,
      agents: {
        runs: opts.agents.map((a) => ({ agent: a, display_name: publicAgentLabel(a), status: "skipped" as const, duration_ms: 0, findings_raw: 0 })),
        elapsed_ms: Date.now() - tStart,
      },
      created_at: now().toISOString(),
    };
  }

  // 3. Prepare isolated dual-build worktree (patched + unpatched master baseline)
  let session: DualBuildSession | null = null;
  if (!opts.skipBuild) {
    session = prepareDualBuild({
      proposal: opts.proposal,
      pgRepo: opts.pgRepo,
      withMasterBaseline: opts.withMasterBaseline !== false,
      runTests: true,
      log,
    });
  }

  const rootScratch = mkdtempSync(join(tmpdir(), "pgroast-agentic-"));
  const schemaPath = join(rootScratch, "agent-schema.json");
  const reproLibPath = join(rootScratch, "repro-lib.sh");
  writeFileSync(schemaPath, JSON.stringify(AGENT_RESPONSE_JSON_SCHEMA, null, 2), "utf8");
  writeFileSync(reproLibPath, REPRO_LIB_SH, "utf8");
  chmodSync(reproLibPath, 0o755);

  const savedPatchPaths = savePatchFiles(rootScratch);
  const systemPrompt = readFileSync(join(REPO_ROOT, "prompts", "agentic-review.md"), "utf8").trim();

  try {
    const workCwd = session?.slotDir && existsSync(session.slotDir) ? session.slotDir : rootScratch;
    const patchedBinDir =
      session?.patchedReady && session.patchedInstDir ? join(session.patchedInstDir, "bin") : null;
    const masterBinDir =
      session?.masterInstDir && existsSync(join(session.masterInstDir, "bin", "postgres"))
        ? join(session.masterInstDir, "bin")
        : null;

    const priorOpen = (opts.priorReport?.findings ?? []).filter((f) => f.state === "open");
    const timeoutMs = opts.timeoutMs ?? 900_000;

    // Recursively SHA-256 hash ALL files, symlinked files, and symlinked directories under instDir/{bin,lib,share}
    // BEFORE launching agents, failing closed if fingerprinting fails.
    const binFingerprint = (instDir: string | null | undefined): string | null => {
      if (!instDir || !existsSync(join(instDir, "bin", "postgres"))) return null;
      try {
        const hash = createHash("sha256");
        const seenRealDirs = new Set<string>();
        const walk = (dir: string, relPrefix: string) => {
          const realDir = realpathSync(dir);
          if (seenRealDirs.has(realDir)) return;
          seenRealDirs.add(realDir);
          const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
          for (const ent of entries) {
            const fp = join(dir, ent.name);
            const rel = `${relPrefix}/${ent.name}`;
            if (ent.isDirectory()) {
              hash.update(`D:${rel}\0`);
              walk(fp, rel);
            } else if (ent.isSymbolicLink()) {
              const target = readlinkSync(fp);
              hash.update(`L:${rel}->${target}\0`);
              if (existsSync(fp)) {
                const st = statSync(fp);
                if (st.isDirectory()) {
                  walk(fp, rel);
                } else if (st.isFile()) {
                  hash.update(readFileSync(fp));
                }
              }
            } else if (ent.isFile()) {
              hash.update(`F:${rel}\0`);
              hash.update(readFileSync(fp));
            }
          }
        };
        for (const sub of ["bin", "lib", "share"]) {
          const dir = join(instDir, sub);
          if (existsSync(dir)) walk(dir, sub);
        }
        return hash.digest("hex");
      } catch {
        return null;
      }
    };
    const hadPatchedInstall = Boolean(session?.patchedReady && session.patchedInstDir);
    const hadMasterInstall = Boolean(session?.masterInstDir && existsSync(join(session.masterInstDir, "bin", "postgres")));
    const patchedFpBefore = hadPatchedInstall ? binFingerprint(session?.patchedInstDir) : null;
    const masterFpBefore = hadMasterInstall ? binFingerprint(session?.masterInstDir) : null;

    // 4. Launch all requested coding agents in parallel!
    log(`agentic: launching ${opts.agents.length} agent(s) in parallel (${opts.agents.join(", ")}) on ${revLabel}...`);
    const agentRuns: AgentRunMeta[] = [];
    const responses: Array<{ agent: AgenticMember; display: string; res: AgentRawResponse }> = [];

    const settled = await Promise.all(
      opts.agents.map(async (agent) => {
        const scratchDir = join(rootScratch, `agent-${agent}`);
        mkdirSync(scratchDir, { recursive: true });
        const prompt = buildAgentPrompt({
          systemPrompt,
          proposal: opts.proposal,
          revLabel,
          session,
          savedPatchPaths,
          precedentsBlock,
          invariantsBlock,
          priorFindings: priorOpen,
          focusPrompt: opts.focusPrompt,
          scratchDir,
          reproLibPath,
        });
        const out = await runner({
          agent,
          model: opts.models?.[agent],
          effort: opts.effort,
          cwd: workCwd,
          scratchDir,
          patchedBinDir,
          masterBinDir,
          reproLibPath,
          prompt,
          schemaPath,
          timeoutMs,
        });
        return { agent, out };
      }),
    );

    for (const { agent, out } of settled) {
      const display = publicAgentLabel(opts.models?.[agent] || agent);
      if (out.ok && out.response) {
        agentRuns.push({
          agent,
          display_name: display,
          status: "ok",
          duration_ms: out.durationMs,
          findings_raw: out.response.findings.length,
        });
        responses.push({ agent, display, res: out.response });
        log(`agentic: ${display} finished in ${Math.round(out.durationMs / 1000)}s (${out.response.findings.length} raw finding(s))`);
      } else {
        const isTimeout = Boolean(out.error && /timed out/i.test(out.error));
        agentRuns.push({
          agent,
          display_name: display,
          status: isTimeout ? "timeout" : "error",
          duration_ms: out.durationMs,
          findings_raw: 0,
          error: out.error,
        });
        log(`agentic: ${display} ${isTimeout ? "TIMEOUT" : "ERROR"} (${Math.round(out.durationMs / 1000)}s): ${out.error}`);
      }
    }

    // 5. Deterministically verify EVERY reproducer script against patched + master builds!
    const verifiedCandidates: Array<Omit<FindingV2, "id" | "state" | "first_seen_rev">> = [];
    const verifiedFixes: VerifiedFixV2[] = [];
    const checkedItems = new Set<string>();
    const notCheckedItems = new Set<string>();

    const patchedFpAfter = hadPatchedInstall ? binFingerprint(session?.patchedInstDir) : null;
    const masterFpAfter = hadMasterInstall ? binFingerprint(session?.masterInstDir) : null;
    const patchedTampered = hadPatchedInstall && (!patchedFpBefore || patchedFpAfter !== patchedFpBefore);
    const masterTampered = hadMasterInstall && (!masterFpBefore || masterFpAfter !== masterFpBefore);
    if (patchedTampered) {
      notCheckedItems.add(
        "Patched install directory failed integrity check after agent execution; independent reproducer verification skipped.",
      );
      if (session) session.patchedReady = false;
    }
    if (masterTampered) {
      notCheckedItems.add(
        "Master baseline install directory failed integrity check after agent execution; master comparison skipped.",
      );
      if (session) session.masterInstDir = null;
    }

    if (session) {
      if (session.gitApply === "clean") {
        checkedItems.add(`git apply clean (${session.patchFiles.length} patch file(s)) on ${session.baseRef} ${session.baseSha}`);
      } else {
        notCheckedItems.add(
          `git apply ${session.gitApply}: ${(session.applyDetail || "patch did not apply cleanly").split("\n")[0]}`,
        );
      }
      if (session.mesonCompile === "pass") {
        checkedItems.add(`meson compile (-Dcassert=true) in ${Math.round(session.compileDurationMs / 1000)}s`);
      } else {
        notCheckedItems.add(
          `meson compile ${session.mesonCompile}: ${(session.compileDetail || "build did not run").split("\n")[0]}`,
        );
      }
      if (session.testsRun > 0) {
        checkedItems.add(
          `meson test (${session.testSuites.join(", ")}): ${session.testsPassed}/${session.testsRun} passed` +
            (session.testsSkipped ? `, ${session.testsSkipped} skipped` : ""),
        );
      } else if (session.testsStatus === "skipped") {
        notCheckedItems.add("Targeted Meson test suites were not run.");
      }
      if (!session.patchedReady) {
        notCheckedItems.add("Live patched PostgreSQL execution and reproducer verification did not run.");
      }
      for (const note of session.coverageNotes) notCheckedItems.add(note);
    } else {
      notCheckedItems.add(
        opts.skipBuild
          ? "Local PostgreSQL build, tests, and live reproducers skipped (--skip-verify)."
          : "No local PostgreSQL git clone/build pool available; build, tests, and live reproducers did not run.",
      );
    }

    for (const { display, res } of responses) {
      for (const c of res.checked) {
        const clean = c.replace(/\s+/g, " ").trim();
        if (clean) checkedItems.add(clean.length > 320 ? `${clean.slice(0, 319)}…` : clean);
      }
      for (const n of res.not_checked) {
        const clean = n.replace(/\s+/g, " ").trim();
        if (clean) notCheckedItems.add(clean.length > 320 ? `${clean.slice(0, 319)}…` : clean);
      }

      for (const f of res.findings) {
        let evidence: FindingEvidence = f.evidence;
        let origin: FindingOrigin = f.origin;
        let reproResult: DualReproResult | undefined;
        let reproScript: string | undefined = f.repro_script;

        if (f.repro_script && session?.patchedReady && session.patchedInstDir) {
          log(`agentic: independently verifying reproducer for "${f.title.slice(0, 60)}"...`);
          reproResult = reproExec({
            script: f.repro_script,
            patchedInstDir: session.patchedInstDir,
            masterInstDir: session.masterInstDir,
            timeoutMs: 60_000,
          });
          const pStatus = reproResult.patched.status;
          const mStatus = reproResult.master?.status;
          if (pStatus === "BUG" || pStatus === "CRASH") {
            evidence = "reproduced";
            if (mStatus === "OK") origin = "introduced";
            else if (mStatus === pStatus) origin = "pre-existing";
            // Note: if patched=BUG and master=CRASH, master crashed earlier before reaching the same path,
            // so preserve the agent's origin assessment rather than claiming master proved the identical bug.
            checkedItems.add(
              `Reproducer verified "${f.title.slice(0, 70)}": patched=${pStatus}${mStatus ? `, master=${mStatus}` : ""}`,
            );
          } else if (pStatus === "OK" && (mStatus === "BUG" || mStatus === "CRASH")) {
            // Reproducer proved master fails and patched passes — verified fix, NOT an open bug!
            verifiedFixes.push({
              title: f.title,
              repro_script: f.repro_script,
              patched: reproResult.patched,
              master: reproResult.master,
            });
            checkedItems.add(
              `Verified patch fixes "${f.title.slice(0, 70)}": patched=OK, master=${mStatus}`,
            );
            continue;
          } else if (pStatus === "OK" && (!mStatus || mStatus === "OK")) {
            // Script explicitly disproved the claimed defect on the patched build — do not ship as open BUG!
            checkedItems.add(
              `Disproved candidate "${f.title.slice(0, 70)}": reproducer returned OK on patched${mStatus ? " and master" : " build"}`,
            );
            continue;
          } else {
            // Setup error / SKIP / TIMEOUT — downgrade to static and never ship broken script in tests/
            if (evidence === "reproduced") evidence = "static";
            reproScript = undefined;
            notCheckedItems.add(
              `Reproducer for "${f.title.slice(0, 60)}" did not reproduce on independent run (patched=${pStatus}: ${reproResult.patched.reason})`,
            );
          }
        } else if (evidence === "reproduced") {
          // Never allow "reproduced" without an independently verified reproducer script!
          evidence = "static";
          if (!session?.patchedReady) reproScript = undefined;
        }

        verifiedCandidates.push({
          severity: f.severity,
          origin,
          evidence,
          location: f.location,
          title: f.title,
          summary: f.summary,
          mechanism: f.mechanism,
          code_excerpt: f.code_excerpt,
          repro_script: reproScript,
          repro_result: reproResult,
          found_by: [display],
          precedent_ids: f.precedent_ids ?? [],
        });
      }
    }

    // 6. Merge across agents & preserve stable IDs from prior revision
    let findings = mergeFindingsAcrossAgents(verifiedCandidates, revLabel, opts.priorReport?.findings ?? []);

    // 7. Re-check prior verified scripts for matched static findings AND carry forward prior fixed/open findings!
    if (opts.priorReport) {
      const priorById = new Map(opts.priorReport.findings.map((p) => [p.id, p]));
      // If a matched finding came back static without a reproducer, re-run its prior VERIFIED script
      // to see if it still reproduces (keep newly reported static finding open even if old script passes!).
      if (session?.patchedReady && session.patchedInstDir) {
        for (const f of findings) {
          if (f.state !== "open" || f.evidence === "reproduced") continue;
          const prev = priorById.get(f.id);
          if (!prev?.repro_script || prev.evidence !== "reproduced") continue;
          log(`agentic: re-running prior verified script for matched finding ${f.id} on ${revLabel}...`);
          const recheck = reproExec({
            script: prev.repro_script,
            patchedInstDir: session.patchedInstDir,
            masterInstDir: session.masterInstDir,
            timeoutMs: 60_000,
          });
          if (recheck.patched.status === "OK") {
            checkedItems.add(
              `Prior verified script for ${f.id} now PASSES on ${revLabel} (keeping newly reported static concern open for review)`,
            );
          } else if (recheck.patched.status === "BUG" || recheck.patched.status === "CRASH") {
            f.evidence = "reproduced";
            f.repro_script = prev.repro_script;
            f.repro_result = recheck;
            if (recheck.master?.status === "OK") f.origin = "introduced";
            else if (recheck.master?.status === "BUG" || recheck.master?.status === "CRASH") f.origin = "pre-existing";
            checkedItems.add(`Prior verified script for ${f.id} still FAILS on ${revLabel} (patched=${recheck.patched.status})`);
          }
        }
      }

      const seenIdsNow = new Set(findings.map((f) => f.id));
      for (const prev of opts.priorReport.findings) {
        if (seenIdsNow.has(prev.id)) continue;
        if (prev.state === "fixed") {
          findings.push(prev);
          continue;
        }
        if (prev.state !== "open") continue;
        if (prev.evidence === "reproduced" && prev.repro_script && session?.patchedReady && session.patchedInstDir) {
          log(`agentic: checking if carried finding ${prev.id} is fixed in ${revLabel}...`);
          const recheck = reproExec({
            script: prev.repro_script,
            patchedInstDir: session.patchedInstDir,
            masterInstDir: session.masterInstDir,
            timeoutMs: 60_000,
          });
          if (recheck.patched.status === "OK") {
            findings.push({
              ...prev,
              state: "fixed",
              fixed_in_rev: revLabel,
              repro_result: recheck,
            });
            checkedItems.add(
              `Carried reproducer ${prev.id} now PASSES on ${revLabel}` +
                (recheck.master ? ` (master=${recheck.master.status})` : ""),
            );
          } else if (recheck.patched.status === "BUG" || recheck.patched.status === "CRASH") {
            const nextOrigin: FindingOrigin =
              recheck.master?.status === "OK"
                ? "introduced"
                : recheck.master?.status === "BUG" || recheck.master?.status === "CRASH"
                  ? "pre-existing"
                  : prev.origin;
            findings.push({
              ...prev,
              state: "open",
              origin: nextOrigin,
              evidence: "reproduced",
              repro_result: recheck,
            });
            checkedItems.add(`Carried reproducer ${prev.id} still FAILS on ${revLabel} (patched=${recheck.patched.status})`);
          } else {
            // Recheck skipped/errored/timed out — keep open, but downgrade evidence so stale proof isn't labelled as current rev!
            findings.push({
              ...prev,
              state: "open",
              evidence: prev.evidence === "reproduced" ? "static" : prev.evidence,
              repro_result: undefined,
            });
            notCheckedItems.add(
              `Prior finding ${prev.id} could not be re-verified on ${revLabel} (repro returned ${recheck.patched.status}); kept open as unverified.`,
            );
          }
        } else {
          // Static finding or build unavailable — preserve open status without claiming reproduction on this revision
          findings.push({
            ...prev,
            state: "open",
            evidence: prev.evidence === "reproduced" ? "static" : prev.evidence,
            repro_result: undefined,
          });
          notCheckedItems.add(
            `Prior open finding ${prev.id} (${prev.first_seen_rev}) was not re-verified automatically on ${revLabel}; kept open.`,
          );
        }
      }
      findings = sortFindings(findings);
    }

    // Assign clean repro filenames ONLY for verified/valid reproducer scripts
    for (const f of findings) {
      if (f.repro_script && f.evidence === "reproduced") f.repro_filename = `tests/${f.id}.sh`;
      else f.repro_filename = undefined;
    }

    // 8. Combine 3-axis verdicts & reconcile against independently verified open findings
    const combined = combineThreeAxisVerdicts(responses.map((r) => r.res));
    const openReproImportant = findings.filter(
      (f) => f.state === "open" && (f.severity === "BUG" || f.severity === "RISKY") && f.evidence === "reproduced",
    );
    const openIntroducedBugs = findings.filter(
      (f) => f.state === "open" && f.severity === "BUG" && f.origin === "introduced",
    );
    if (openIntroducedBugs.length > 0 && combined.design.status === "SOUND") {
      combined.design = {
        status: "OPEN_QUESTIONS",
        reason: `Overall approach is sound; resolve introduced finding(s) (${openIntroducedBugs.map((f) => f.id).join(", ")}) or confirm expected behavior before commit.`,
      };
    }
    if (openReproImportant.length > 0 && combined.readiness.status === "READY") {
      combined.readiness = {
        status: "NEEDS_WORK",
        summary: `${openReproImportant.length} reproduced issue(s) remain open (${openReproImportant.map((f) => f.id).join(", ")}).`,
      };
    }

    // Keep only cited or top-3 high-relevance historical precedents
    const citedPrecIds = new Set(findings.flatMap((f) => f.precedent_ids));
    const finalPriorAttempts = priorAttempts
      .filter((p, idx) => citedPrecIds.has(p.id) || idx < 3)
      .slice(0, 4);

    const legacyVerdict = mapToLegacyVerdict(
      { idea: combined.idea.status, design: combined.design.status, readiness: combined.readiness.status },
      findings,
    );
    const confidence =
      openReproImportant.length > 0 || (responses.length >= 2 && session?.mesonCompile === "pass")
        ? "high"
        : responses.length >= 1
          ? "medium"
          : "low";

    if (!checkedItems.size) checkedItems.add("Static review of thread and patch diff.");
    if (!notCheckedItems.size) notCheckedItems.add("Back branches and full PostgreSQL check-world suite were not run.");

    const report: ReviewReportV2 = {
      schema_version: 2,
      cf_id: opts.proposal.cf?.id,
      title: opts.proposal.cf?.title || opts.proposal.thread.subject || "PostgreSQL patch",
      authors: opts.proposal.cf?.authors || opts.proposal.thread.messages[0]?.from || undefined,
      revision: {
        label: revLabel,
        date: revDate,
        attachments: attachmentNames,
        base_ref: session?.baseRef || "",
        base_sha: session?.baseSha || "",
        thread_url: opts.proposal.thread.threadUrl || "",
        thread_cutoff: latestMsg?.date ? latestMsg.date.slice(0, 10) : now().toISOString().slice(0, 10),
        message_count: opts.proposal.thread.messages.length,
      },
      verdicts: {
        idea: combined.idea,
        design: combined.design,
        readiness: combined.readiness,
        legacy_verdict: legacyVerdict,
        confidence,
      },
      assessment: combined.assessment,
      findings,
      ...(verifiedFixes.length > 0 ? { verified_fixes: verifiedFixes } : {}),
      checks: {
        git_apply: session?.gitApply ?? "skipped",
        apply_detail: session?.applyDetail ?? "",
        meson_compile: session?.mesonCompile ?? "skipped",
        compile_duration_ms: session?.compileDurationMs ?? 0,
        compile_detail: session?.compileDetail ?? "",
        test_suites: session?.testSuites ?? [],
        tests_status: session?.testsStatus ?? "skipped",
        tests_run: session?.testsRun ?? 0,
        tests_passed: session?.testsPassed ?? 0,
        tests_failed: session?.testsFailed ?? 0,
        tests_skipped: session?.testsSkipped ?? 0,
        test_detail: session?.testDetail ?? "",
        checked: [...checkedItems],
        not_checked: [...notCheckedItems],
      },
      prior_attempts: finalPriorAttempts,
      agents: {
        runs: agentRuns,
        elapsed_ms: Date.now() - tStart,
      },
      created_at: now().toISOString(),
    };

    // 9. Persist clean local artifacts if outDir specified — NEVER overwrite prior report.json if 0 agents succeeded!
    if (opts.outDir) {
      mkdirSync(opts.outDir, { recursive: true });
      if (responses.length === 0) {
        writeFileSync(join(opts.outDir, "failed-run.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
      } else {
        writeFileSync(join(opts.outDir, "report.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
        writeFileSync(join(opts.outDir, "summary.md"), renderReportV2Markdown(report), "utf8");
        const withVerifiedRepro = findings.filter((f) => f.repro_script && f.repro_filename);
        if (withVerifiedRepro.length > 0 || verifiedFixes.some((vf) => vf.repro_script)) {
          const testsDir = join(opts.outDir, "tests");
          mkdirSync(testsDir, { recursive: true });
          writeFileSync(join(testsDir, "repro-lib.sh"), REPRO_LIB_SH, "utf8");
          chmodSync(join(testsDir, "repro-lib.sh"), 0o755);
          for (const f of withVerifiedRepro) {
            const p = join(testsDir, `${f.id}.sh`);
            writeFileSync(p, f.repro_script! + "\n", "utf8");
            chmodSync(p, 0o755);
          }
          verifiedFixes.forEach((vf, idx) => {
            if (!vf.repro_script) return;
            const p = join(testsDir, `fix-${idx + 1}.sh`);
            writeFileSync(p, vf.repro_script + "\n", "utf8");
            chmodSync(p, 0o755);
          });
        }
      }
    }

    return report;
  } finally {
    try {
      rmSync(rootScratch, { recursive: true, force: true });
    } catch {
      // ignore
    }
    session?.cleanup();
  }
}
