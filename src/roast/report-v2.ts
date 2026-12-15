// PgRoast v2 structured review report:
// - Explicit revision tracking (v1, v4, ..., base SHA, attachments, thread cutoff)
// - Three-axis verdict (Idea / Design / Readiness) + legacy verdict compatibility
// - Stable-ID findings (F001, F002...) with severity, origin, evidence, state,
//   first-seen revision, found_by agents, verified code excerpts, and runnable reproducers
// - Explicit "What was checked" and "Not checked" lists
// - Historical -hackers prior attempts from PgRoast's 2,547-entry precedent corpus

import type { ReproRunResult } from "./repro-lib.ts";
import type { Confidence, Verdict } from "./schema.ts";

export type FindingSeverity = "BUG" | "RISKY" | "DESIGN" | "NITPICK";
export type FindingOrigin = "introduced" | "pre-existing" | "design";
export type FindingEvidence = "reproduced" | "from_hunk" | "static" | "design_question";
export type FindingState = "open" | "fixed" | "dismissed" | "withdrawn";

export type IdeaVerdictStatus = "PLAUSIBLE" | "NEEDS_EVIDENCE" | "DOUBTFUL";
export type DesignVerdictStatus = "SOUND" | "OPEN_QUESTIONS" | "FLAWED";
export type ReadinessStatus = "READY" | "NEEDS_WORK" | "BLOCKED";

export interface FindingV2 {
  id: string;
  severity: FindingSeverity;
  origin: FindingOrigin;
  evidence: FindingEvidence;
  state: FindingState;
  first_seen_rev: string;
  fixed_in_rev?: string;
  location: string;
  title: string;
  summary: string;
  mechanism: string;
  code_excerpt?: string;
  repro_script?: string;
  repro_filename?: string;
  repro_result?: {
    patched: ReproRunResult;
    master?: ReproRunResult;
  };
  found_by: string[];
  precedent_ids: string[];
}

export interface AgentRunMeta {
  agent: string;
  display_name: string;
  status: "ok" | "error" | "timeout" | "skipped";
  duration_ms: number;
  findings_raw: number;
  error?: string;
}

export interface PriorAttemptV2 {
  id: string;
  title: string;
  outcome: string;
  date: string;
  reason: string;
  url: string;
}

export interface VerifiedFixV2 {
  title: string;
  repro_script?: string;
  patched: ReproRunResult;
  master?: ReproRunResult;
}

export interface ReviewReportV2 {
  schema_version: 2;
  cf_id?: number;
  title: string;
  authors?: string;
  revision: {
    label: string;
    date: string;
    attachments: string[];
    base_ref: string;
    base_sha: string;
    thread_url: string;
    thread_cutoff: string;
    message_count: number;
  };
  verdicts: {
    idea: { status: IdeaVerdictStatus; basis: "thread" | "own" | "precedents"; reason: string };
    design: { status: DesignVerdictStatus; reason: string };
    readiness: { status: ReadinessStatus; summary: string };
    legacy_verdict: Verdict;
    confidence: Confidence;
  };
  assessment: string;
  findings: FindingV2[];
  verified_fixes?: VerifiedFixV2[];
  checks: {
    git_apply: "clean" | "conflict" | "no_patch" | "skipped";
    apply_detail: string;
    meson_compile: "pass" | "fail" | "skipped";
    compile_duration_ms: number;
    compile_detail: string;
    test_suites: string[];
    tests_status: "pass" | "fail" | "skipped";
    tests_run: number;
    tests_passed: number;
    tests_failed: number;
    tests_skipped: number;
    test_detail: string;
    checked: string[];
    not_checked: string[];
  };
  prior_attempts: PriorAttemptV2[];
  agents: {
    runs: AgentRunMeta[];
    elapsed_ms: number;
  };
  created_at: string;
}

/** Extract a clean revision label (e.g. "v4", "v12") from patch attachment names. */
export function detectRevisionLabel(attachmentNames: string[], explicit?: string): string {
  if (explicit && explicit.trim()) return explicit.trim();
  const counts = new Map<string, number>();
  for (const name of attachmentNames) {
    const m = /(?:^|[-_.])(v\d+(?:\.\d+)?)(?:$|[-_.])/i.exec(name);
    if (m?.[1]) {
      const v = m[1].toLowerCase();
      counts.set(v, (counts.get(v) ?? 0) + 1);
    }
  }
  if (counts.size > 0) {
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
  }
  return attachmentNames.length > 0 ? "v1" : "unversioned";
}

/** Public-safe display label for agent/model names (prevents leaking early-access codenames). */
export function publicAgentLabel(raw: string): string {
  const s = (raw || "").toLowerCase();
  if (s.includes("claude") || s.includes("opus") || s.includes("mythos") || s.includes("fable") || s.includes("sonnet")) {
    return "Claude";
  }
  if (s.includes("codex") || s.includes("gpt") || s.includes("astra") || s.includes("openai")) {
    return "Codex";
  }
  if (s.includes("agy") || s.includes("gemini") || s.includes("neon") || s.includes("carbon") || s.includes("google")) {
    return "Gemini";
  }
  if (s.includes("cursor")) return "Cursor";
  if (s.includes("opencode")) return "OpenCode";
  return raw ? raw.slice(0, 24) : "AI";
}

const SEVERITY_RANK: Record<FindingSeverity, number> = {
  BUG: 0,
  RISKY: 1,
  DESIGN: 2,
  NITPICK: 3,
};

const EVIDENCE_RANK: Record<FindingEvidence, number> = {
  reproduced: 0,
  from_hunk: 1,
  static: 2,
  design_question: 3,
};

export function sortFindings(findings: FindingV2[]): FindingV2[] {
  return [...findings].sort((a, b) => {
    const stateA = a.state === "open" ? 0 : 1;
    const stateB = b.state === "open" ? 0 : 1;
    if (stateA !== stateB) return stateA - stateB;
    const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (sevDiff !== 0) return sevDiff;
    const evDiff = EVIDENCE_RANK[a.evidence] - EVIDENCE_RANK[b.evidence];
    if (evDiff !== 0) return evDiff;
    return a.id.localeCompare(b.id);
  });
}

/** Map 3-axis verdicts + open findings cleanly onto PgRoast's legacy Verdict enum
 * so existing CommitFest stats, filters, and list views remain 100% compatible. */
export function mapToLegacyVerdict(
  verdicts: {
    idea: IdeaVerdictStatus;
    design: DesignVerdictStatus;
    readiness: ReadinessStatus;
  },
  findings: FindingV2[],
): Verdict {
  const open = findings.filter((f) => f.state === "open");
  if (verdicts.idea === "DOUBTFUL" || verdicts.design === "FLAWED") {
    return "LIKELY-REJECT";
  }
  const hasReproBug = open.some((f) => f.severity === "BUG" && f.evidence === "reproduced");
  if (hasReproBug || verdicts.readiness === "BLOCKED") {
    return "NEEDS-DESIGN-DISCUSSION";
  }
  const hasOpenBugOrRisky = open.some((f) => f.severity === "BUG" || f.severity === "RISKY" || f.severity === "DESIGN");
  if (verdicts.design === "OPEN_QUESTIONS" || verdicts.idea === "NEEDS_EVIDENCE" || hasOpenBugOrRisky) {
    return "NEEDS-COMMITTER-EYES";
  }
  return "NO-FUNDAMENTAL-OBJECTION";
}

const DEDUP_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "when", "now", "can", "are", "not",
  "into", "does", "without", "because", "after", "before", "while", "which", "only", "also",
  "then", "fail", "fails", "failed", "failing", "error", "bug", "patch", "master", "patched",
  "build", "postgres", "postgresql", "type", "types", "value", "values", "check", "checks",
  "function", "functions", "operator", "operators", "object", "objects", "work", "works",
  "still", "stays", "causes", "using", "under", "during", "internal", "trigger", "triggers",
  "breaking", "breaks", "break", "instead", "more", "than", "other", "same", "already",
]);

function stemToken(t: string): string {
  if (t.length <= 4) return t;
  return t
    .replace(/(?:ing|ied|ies|ed|es|s)$/, "")
    .replace(/e$/, "");
}

function normTokens(s: string): Set<string> {
  const out = new Set<string>();
  for (const raw of (s || "").toLowerCase().replace(/[^a-z0-9_]+/g, " ").split(/\s+/)) {
    if (raw.length < 3 || DEDUP_STOPWORDS.has(raw)) continue;
    const st = stemToken(raw);
    if (st.length >= 3 && !DEDUP_STOPWORDS.has(st)) out.add(st);
  }
  return out;
}

function extractSymbols(s: string): Set<string> {
  const out = new Set<string>();
  for (const m of (s || "").matchAll(/\b([A-Za-z_][A-Za-z0-9_]{4,})(?=\s*\()/g)) {
    const sym = m[1]!.toLowerCase();
    if (!DEDUP_STOPWORDS.has(sym)) out.add(sym);
  }
  return out;
}

function overlapStats(a: Set<string>, b: Set<string>): { inter: number; jaccard: number; containment: number } {
  if (a.size === 0 || b.size === 0) return { inter: 0, jaccard: 0, containment: 0 };
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return {
    inter,
    jaccard: inter / (a.size + b.size - inter),
    containment: inter / Math.min(a.size, b.size),
  };
}

function fileOf(loc: string): string {
  const raw = (loc || "").split(":")[0]!.trim().toLowerCase();
  const base = raw.split("/").pop() || raw;
  return base;
}

function locationSymbolsOnly(loc: string): string {
  // Exclude file/directory path segments before ":" so two unrelated findings in the same file
  // never accumulate fake overlap from "src/bin/pg_dump/pg_dump_sort.c".
  const idx = (loc || "").indexOf(":");
  return idx >= 0 ? (loc || "").slice(idx + 1) : "";
}

export function findingSimilarityScore(
  a: Pick<FindingV2, "location" | "title" | "mechanism"> & { summary?: string; found_by?: string[] },
  b: Pick<FindingV2, "location" | "title" | "mechanism"> & { summary?: string; found_by?: string[] },
  opts?: { allowSameAgent?: boolean },
): number {
  const fa = fileOf(a.location);
  const fb = fileOf(b.location);
  const filesConflict = Boolean(fa && fb && fa !== fb);
  if (filesConflict) return 0;

  const normA = (a.title || "").trim().toLowerCase().replace(/\s+/g, " ");
  const normB = (b.title || "").trim().toLowerCase().replace(/\s+/g, " ");
  if (normA && normA === normB) return 1.0;

  const sharesAgent =
    !opts?.allowSameAgent &&
    Boolean(a.found_by?.length && b.found_by?.length) &&
    a.found_by!.some((x) => b.found_by!.includes(x));

  const titleA = normTokens(a.title);
  const titleB = normTokens(b.title);
  const tStats = overlapStats(titleA, titleB);
  if (tStats.jaccard >= 0.5) return 0.8 + tStats.jaccard * 0.19;
  if (sharesAgent) return 0;

  const sameFile = Boolean(fa && fb && fa === fb);
  if (tStats.containment >= 0.55 && tStats.inter >= 3) return 0.7 + tStats.containment * 0.1;
  if (!sameFile) return 0;

  if (tStats.containment >= 0.4 && tStats.inter >= 2) return 0.6 + tStats.containment * 0.1;

  // Same file: compare title + summary tokens (NEVER path segments!)
  const conciseA = normTokens(`${a.title} ${a.summary || ""}`);
  const conciseB = normTokens(`${b.title} ${b.summary || ""}`);
  const cStats = overlapStats(conciseA, conciseB);
  if (cStats.containment >= 0.38 && cStats.inter >= 4) return 0.5 + cStats.containment * 0.1;

  // Shared C function symbol in title/location-after-colon + meaningful title overlap (not just shared dispatcher/setup words)
  const symA = extractSymbols(`${locationSymbolsOnly(a.location)} ${a.title}`);
  const symB = extractSymbols(`${locationSymbolsOnly(b.location)} ${b.title}`);
  const symStats = overlapStats(symA, symB);
  if (symStats.inter >= 1 && (tStats.inter >= 2 || (cStats.containment >= 0.35 && cStats.inter >= 4))) {
    return 0.45 + Math.min(0.1, cStats.containment * 0.1);
  }

  return 0;
}

export function isSameFinding(
  a: Pick<FindingV2, "location" | "title" | "mechanism"> & { summary?: string; found_by?: string[] },
  b: Pick<FindingV2, "location" | "title" | "mechanism"> & { summary?: string; found_by?: string[] },
): boolean {
  return findingSimilarityScore(a, b) > 0;
}

/** Merge candidate findings across multiple agents and preserve stable IDs (F001..F00N)
 * from any prior revision report using global best-score matching. */
export function mergeFindingsAcrossAgents(
  candidates: Array<Omit<FindingV2, "id" | "state" | "first_seen_rev">>,
  currentRev: string,
  priorFindings: FindingV2[] = [],
): FindingV2[] {
  const merged: Array<Omit<FindingV2, "id" | "state" | "first_seen_rev">> = [];

  for (const cand of candidates) {
    let bestMatch: (typeof merged)[number] | undefined;
    let bestScore = 0;
    for (const m of merged) {
      const sc = findingSimilarityScore(m, cand);
      if (sc > bestScore) {
        bestScore = sc;
        bestMatch = m;
      }
    }
    if (!bestMatch) {
      merged.push({ ...cand, found_by: [...new Set(cand.found_by)], precedent_ids: [...new Set(cand.precedent_ids)] });
      continue;
    }
    const match = bestMatch;
    // Keep the stronger severity, stronger evidence (reproduced beats static!), and prefer
    // an introduced regression proof (patched=BUG, master=OK) together with its coherent prose.
    if (SEVERITY_RANK[cand.severity] < SEVERITY_RANK[match.severity]) match.severity = cand.severity;
    const candProvesIntroduced =
      cand.origin === "introduced" &&
      cand.evidence === "reproduced" &&
      cand.repro_result?.master?.status === "OK";
    const matchProvesIntroduced =
      match.origin === "introduced" &&
      match.evidence === "reproduced" &&
      match.repro_result?.master?.status === "OK";
    const candWinsProof =
      (candProvesIntroduced && !matchProvesIntroduced) ||
      (!matchProvesIntroduced && EVIDENCE_RANK[cand.evidence] < EVIDENCE_RANK[match.evidence]);
    if (candWinsProof) {
      // Take origin, evidence, proof, and coherent explanation from the winning verified candidate!
      match.origin = cand.origin;
      match.evidence = cand.evidence;
      match.title = cand.title;
      match.location = cand.location;
      match.summary = cand.summary;
      match.mechanism = cand.mechanism;
      if (cand.code_excerpt) match.code_excerpt = cand.code_excerpt;
      if (cand.repro_script) {
        match.repro_script = cand.repro_script;
        match.repro_filename = cand.repro_filename;
        match.repro_result = cand.repro_result;
      }
    } else if (!match.repro_script && cand.repro_script) {
      match.repro_script = cand.repro_script;
      match.repro_filename = cand.repro_filename;
      match.repro_result = cand.repro_result;
    }
    if (!match.code_excerpt && cand.code_excerpt) match.code_excerpt = cand.code_excerpt;
    match.found_by = [...new Set([...match.found_by, ...cand.found_by])];
    match.precedent_ids = [...new Set([...match.precedent_ids, ...cand.precedent_ids])];
  }

  // Assign stable IDs via global greedy best-score bipartite matching (order-independent,
  // allows single-agent rewording across revisions, never swaps IDs between distinct same-file bugs).
  let maxIdNum = 0;
  for (const p of priorFindings) {
    const m = /^F(\d+)$/.exec(p.id);
    if (m) maxIdNum = Math.max(maxIdNum, Number(m[1]));
  }
  const pairs: Array<{ itemIdx: number; priorIdx: number; score: number }> = [];
  for (let i = 0; i < merged.length; i++) {
    for (let j = 0; j < priorFindings.length; j++) {
      const score = findingSimilarityScore(merged[i]!, priorFindings[j]!, { allowSameAgent: true });
      if (score > 0) pairs.push({ itemIdx: i, priorIdx: j, score });
    }
  }
  pairs.sort((a, b) => b.score - a.score || a.priorIdx - b.priorIdx || a.itemIdx - b.itemIdx);

  const matchedPriorByItem = new Map<number, FindingV2>();
  const usedPriorIdx = new Set<number>();
  for (const pair of pairs) {
    if (matchedPriorByItem.has(pair.itemIdx) || usedPriorIdx.has(pair.priorIdx)) continue;
    matchedPriorByItem.set(pair.itemIdx, priorFindings[pair.priorIdx]!);
    usedPriorIdx.add(pair.priorIdx);
  }

  const result: FindingV2[] = [];
  for (let i = 0; i < merged.length; i++) {
    const item = merged[i]!;
    const prior = matchedPriorByItem.get(i);
    if (prior) {
      result.push({
        ...item,
        id: prior.id,
        state: "open",
        first_seen_rev: prior.first_seen_rev || currentRev,
        found_by: [...new Set([...prior.found_by, ...item.found_by])],
      });
    } else {
      maxIdNum += 1;
      result.push({
        ...item,
        id: `F${String(maxIdNum).padStart(3, "0")}`,
        state: "open",
        first_seen_rev: currentRev,
      });
    }
  }

  return sortFindings(result);
}

/** Build a compact one-line severity summary like "2 BUG · 1 RISKY" for list badges. */
export function summarizeFindingCounts(findings: FindingV2[]): {
  open: number;
  bug: number;
  risky: number;
  design: number;
  nitpick: number;
  reproduced: number;
  fixed: number;
} {
  const open = findings.filter((f) => f.state === "open");
  return {
    open: open.length,
    bug: open.filter((f) => f.severity === "BUG").length,
    risky: open.filter((f) => f.severity === "RISKY").length,
    design: open.filter((f) => f.severity === "DESIGN").length,
    nitpick: open.filter((f) => f.severity === "NITPICK").length,
    reproduced: open.filter((f) => f.evidence === "reproduced").length,
    fixed: findings.filter((f) => f.state === "fixed").length,
  };
}

/** Render crisp, scannable Markdown summary (for CLI output, files, and legacy summary column). */
export function renderReportV2Markdown(r: ReviewReportV2): string {
  const counts = summarizeFindingCounts(r.findings);
  const out: string[] = [];
  const revSuffix = r.revision.label ? ` ${r.revision.label}` : "";
  out.push(`# Review Summary: ${r.cf_id ? `CF #${r.cf_id}` : r.title}${revSuffix}`);
  out.push("");

  const important = counts.bug + counts.risky;
  const openImportantRepro = r.findings.filter(
    (f) => f.state === "open" && (f.severity === "BUG" || f.severity === "RISKY") && f.evidence === "reproduced",
  ).length;
  const okCount = r.agents?.runs?.filter((x) => x.status === "ok").length ?? 0;
  const totalCount = r.agents?.runs?.length ?? 0;
  const coverageTag =
    totalCount > 0 && okCount < totalCount ? ` · degraded (${okCount}/${totalCount} agents completed)` : "";

  out.push(
    `**Important:** ${important} finding${important === 1 ? "" : "s"}` +
      (openImportantRepro > 0 ? ` (${openImportantRepro} reproduced)` : counts.reproduced > 0 ? ` · ${counts.reproduced} total reproduced` : "") +
      coverageTag,
  );
  out.push(`**Idea verdict:** ${r.verdicts.idea.status} (basis: ${r.verdicts.idea.basis}) -- ${r.verdicts.idea.reason}`);
  out.push(`**Design verdict:** ${r.verdicts.design.status} -- ${r.verdicts.design.reason}`);
  out.push(`**Readiness:** ${r.verdicts.readiness.status.toLowerCase().replace("_", " ")} -- ${r.verdicts.readiness.summary}`);
  out.push(`**Patch reviewed:** ${r.revision.label}${r.revision.date ? ` (${r.revision.date.slice(0, 10)})` : ""} · base \`${r.revision.base_sha || r.revision.base_ref || "unknown"}\``);
  out.push("");

  if (r.findings.length > 0) {
    out.push("## Findings", "");
    out.push("| ID | Severity | Origin | Evidence | State | Since | Finding |");
    out.push("|----|----------|--------|----------|-------|-------|---------|");
    for (const f of r.findings) {
      out.push(
        `| ${f.id} | ${f.severity} | ${f.origin} | ${f.evidence} | ${f.state} | ${f.first_seen_rev} | ${f.title.replace(/\|/g, "\\|")} |`,
      );
    }
    out.push("");
  }

  out.push("## Assessment", "", r.assessment.trim(), "");

  const openFindings = r.findings.filter((f) => f.state === "open");
  if (openFindings.length > 0) {
    out.push("## Open Findings", "");
    for (const f of openFindings) {
      const by = f.found_by.length ? ` (Found by: ${f.found_by.join(", ")})` : "";
      out.push(`### ${f.id}: ${f.title} [${f.severity} · ${f.origin} · ${f.evidence}]${by}`);
      if (f.location) out.push(`- **Location:** \`${f.location}\``);
      out.push("", f.summary.trim(), "");
      if (f.mechanism && f.mechanism.trim() !== f.summary.trim()) {
        out.push(`**Trigger / mechanism:** ${f.mechanism.trim()}`, "");
      }
      if (f.code_excerpt?.trim()) {
        out.push("```c", f.code_excerpt.trim(), "```", "");
      }
      if (f.repro_result) {
        const p = f.repro_result.patched;
        const m = f.repro_result.master;
        out.push(
          `**Reproducer verification:** patched \`${p.status}\` (${p.reason})` +
            (m ? ` · master \`${m.status}\` (${m.reason})` : ""),
          "",
        );
      }
      if (f.repro_script?.trim()) {
        out.push("```bash", f.repro_script.trim(), "```", "");
      }
    }
  }

  const fixedFindings = r.findings.filter((f) => f.state === "fixed");
  if (fixedFindings.length > 0) {
    out.push("## Fixed Since Earlier Revision", "");
    for (const f of fixedFindings) {
      out.push(`- **${f.id}** (${f.severity}, since ${f.first_seen_rev}, fixed in ${f.fixed_in_rev || r.revision.label}): ${f.title}`);
    }
    out.push("");
  }

  if (r.verified_fixes && r.verified_fixes.length > 0) {
    out.push("## Verified Patch Fixes (Master vs Patched)", "");
    for (const vf of r.verified_fixes) {
      out.push(
        `- **${vf.title}**: patched \`${vf.patched.status}\` (${vf.patched.reason})` +
          (vf.master ? ` · master \`${vf.master.status}\` (${vf.master.reason})` : ""),
      );
    }
    out.push("");
  }

  out.push("## What Was Checked", "");
  if (r.checks.checked.length) {
    for (const c of r.checks.checked) out.push(`- ${c}`);
  } else {
    out.push("- Static code and thread inspection only.");
  }
  if (r.checks.not_checked.length) {
    out.push("", "## Not Checked", "");
    for (const n of r.checks.not_checked) out.push(`- ${n}`);
  }
  out.push("");

  if (r.prior_attempts.length > 0) {
    out.push("## Prior Attempts (Historical -hackers Precedents)", "");
    for (const p of r.prior_attempts) {
      out.push(`- [${p.title}](${p.url}) (${p.outcome}, ${p.date}): ${p.reason}`);
    }
    out.push("");
  }

  return out.join("\n").trim() + "\n";
}
