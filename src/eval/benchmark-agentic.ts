// Held-out benchmark runner comparing PgRoast legacy vs Agentic v2 on identical
// CommitFest patches, revisions, base commits, and thread cutoffs.
//
// Usage:
//   bun run src/eval/benchmark-agentic.ts --cases 7797,6898,6303 --agents claude,codex,agy --out out/bench-v2
//   bun run src/eval/benchmark-agentic.ts --cases-file cases.json --before 2026-12-10 --out out/bench-v2

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadProposal } from "../thread/load.ts";
import { closePrecedents } from "../roast/precedents.ts";
import { detectAvailableAgents, parseAgentList, runAgenticReview, type AgenticMember } from "../roast/agentic.ts";
import { summarizeFindingCounts, type ReviewReportV2 } from "../roast/report-v2.ts";
import { detectLocalPgRepo } from "../roast/verify.ts";

export interface BenchmarkCase {
  id: string;
  input: string;
  before?: string;
  blind?: number;
  note?: string;
}

export interface BenchmarkCaseResult {
  id: string;
  input: string;
  revision: string;
  base_sha: string;
  verdicts: ReviewReportV2["verdicts"];
  counts: ReturnType<typeof summarizeFindingCounts>;
  elapsed_ms: number;
  agents: ReviewReportV2["agents"]["runs"];
  checks: {
    git_apply: string;
    meson_compile: string;
    tests_passed: number;
    tests_run: number;
    tests_skipped: number;
  };
  error?: string;
}

export function renderBenchmarkMarkdown(results: BenchmarkCaseResult[], agents: AgenticMember[]): string {
  const ok = results.filter((r) => !r.error);
  const totalOpen = ok.reduce((a, r) => a + r.counts.open, 0);
  const totalBugs = ok.reduce((a, r) => a + r.counts.bug, 0);
  const totalRepro = ok.reduce((a, r) => a + r.counts.reproduced, 0);
  const totalSec = ok.reduce((a, r) => a + r.elapsed_ms, 0) / 1000;
  const perHour = totalSec > 0 ? (totalRepro / (totalSec / 3600)).toFixed(1) : "0.0";

  const lines: string[] = [
    "# PgRoast v2 Held-Out Benchmark Summary",
    "",
    `- **Cases:** ${results.length} (${ok.length} succeeded, ${results.length - ok.length} errored)`,
    `- **Agents:** ${agents.join(", ")}`,
    `- **Open findings:** ${totalOpen} (${totalBugs} BUG, ${totalRepro} independently reproduced)`,
    `- **Total wall time:** ${Math.round(totalSec)}s (${perHour} reproduced findings / reviewer-hour)`,
    "",
    "| Case | Rev | Base | Idea / Design / Readiness | Open | BUG | Repro | Build/Tests | Time |",
    "|------|-----|------|---------------------------|------|-----|-------|-------------|------|",
  ];

  for (const r of results) {
    if (r.error) {
      lines.push(`| ${r.id} | — | — | ERROR: ${r.error.replace(/\|/g, "/").slice(0, 80)} | — | — | — | — | ${Math.round(r.elapsed_ms / 1000)}s |`);
      continue;
    }
    const v = `${r.verdicts.idea.status}/${r.verdicts.design.status}/${r.verdicts.readiness.status}`;
    const bt = `${r.checks.git_apply}/${r.checks.meson_compile}/${r.checks.tests_passed}/${r.checks.tests_run}`;
    lines.push(
      `| ${r.id} | ${r.revision} | ${r.base_sha || "—"} | ${v} | ${r.counts.open} | ${r.counts.bug} | ${r.counts.reproduced} | ${bt} | ${Math.round(r.elapsed_ms / 1000)}s |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let cases: BenchmarkCase[] = [];
  let agents: AgenticMember[] = detectAvailableAgents();
  let outDir = resolve("out/bench-v2");
  let pgRepo = detectLocalPgRepo() ?? undefined;
  let globalBefore: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--cases" && argv[i + 1]) {
      cases = argv[++i]!.split(",").map((s) => s.trim()).filter(Boolean).map((id) => ({ id, input: id }));
    } else if (a === "--cases-file" && argv[i + 1]) {
      const raw = JSON.parse(readFileSync(resolve(argv[++i]!), "utf8")) as BenchmarkCase[];
      cases = raw;
    } else if (a === "--agents" && argv[i + 1]) {
      agents = parseAgentList(argv[++i]!);
    } else if (a === "--out" && argv[i + 1]) {
      outDir = resolve(argv[++i]!);
    } else if (a === "--pg-repo" && argv[i + 1]) {
      pgRepo = resolve(argv[++i]!);
    } else if (a === "--before" && argv[i + 1]) {
      globalBefore = argv[++i]!;
    }
  }

  if (cases.length === 0) {
    console.error("Usage: bun run src/eval/benchmark-agentic.ts --cases 7797,6898 [--agents claude,codex,agy] [--before YYYY-MM-DD] [--out DIR]");
    process.exit(2);
  }

  mkdirSync(outDir, { recursive: true });
  const results: BenchmarkCaseResult[] = [];

  for (const c of cases) {
    const caseDir = join(outDir, c.id.replace(/[^a-zA-Z0-9._-]+/g, "_"));
    const existingReport = join(caseDir, "report.json");
    if (existsSync(existingReport)) {
      const rep = JSON.parse(readFileSync(existingReport, "utf8")) as ReviewReportV2;
      results.push({
        id: c.id,
        input: c.input,
        revision: rep.revision.label,
        base_sha: rep.revision.base_sha,
        verdicts: rep.verdicts,
        counts: summarizeFindingCounts(rep.findings),
        elapsed_ms: rep.agents.elapsed_ms,
        agents: rep.agents.runs,
        checks: {
          git_apply: rep.checks.git_apply,
          meson_compile: rep.checks.meson_compile,
          tests_passed: rep.checks.tests_passed,
          tests_run: rep.checks.tests_run,
          tests_skipped: rep.checks.tests_skipped,
        },
      });
      console.log(`[bench] reused cached ${c.id}`);
      continue;
    }

    const t0 = Date.now();
    console.log(`[bench] running ${c.id} (${c.input}) ...`);
    try {
      const proposal = await loadProposal(c.input, {
        before: c.before ?? globalBefore,
        blind: c.blind,
        includeCode: true,
        maxCodeChars: 85_000,
      });
      const rep = await runAgenticReview({
        proposal,
        agents,
        pgRepo,
        outDir: caseDir,
        log: (m) => console.log(`[bench:${c.id}] ${m}`),
      });
      results.push({
        id: c.id,
        input: c.input,
        revision: rep.revision.label,
        base_sha: rep.revision.base_sha,
        verdicts: rep.verdicts,
        counts: summarizeFindingCounts(rep.findings),
        elapsed_ms: rep.agents.elapsed_ms,
        agents: rep.agents.runs,
        checks: {
          git_apply: rep.checks.git_apply,
          meson_compile: rep.checks.meson_compile,
          tests_passed: rep.checks.tests_passed,
          tests_run: rep.checks.tests_run,
          tests_skipped: rep.checks.tests_skipped,
        },
      });
    } catch (err) {
      results.push({
        id: c.id,
        input: c.input,
        revision: "",
        base_sha: "",
        verdicts: {
          idea: { status: "NEEDS_EVIDENCE", basis: "own", reason: "" },
          design: { status: "OPEN_QUESTIONS", reason: "" },
          readiness: { status: "NEEDS_WORK", summary: "" },
          legacy_verdict: "NEEDS-COMMITTER-EYES",
          confidence: "low",
        },
        counts: { open: 0, bug: 0, risky: 0, design: 0, nitpick: 0, reproduced: 0, fixed: 0 },
        elapsed_ms: Date.now() - t0,
        agents: [],
        checks: { git_apply: "skipped", meson_compile: "skipped", tests_passed: 0, tests_run: 0, tests_skipped: 0 },
        error: err instanceof Error ? err.message : String(err),
      });
    }

    writeFileSync(join(outDir, "benchmark.json"), JSON.stringify({ agents, results }, null, 2) + "\n", "utf8");
    writeFileSync(join(outDir, "benchmark.md"), renderBenchmarkMarkdown(results, agents), "utf8");
  }

  await closePrecedents();
  console.log(`Wrote ${join(outDir, "benchmark.md")}`);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
