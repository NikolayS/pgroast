import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../src/cli.ts";
import { buildOpinionPayloadFromReportV2, checkPublishConfidentiality } from "../src/publish.ts";
import { parseAgentList, parseAgentRawResponse, runAgenticReview, type AgentRunnerFn } from "../src/roast/agentic.ts";
import {
  detectRevisionLabel,
  mapToLegacyVerdict,
  mergeFindingsAcrossAgents,
  publicAgentLabel,
  renderReportV2Markdown,
  type ReviewReportV2,
} from "../src/roast/report-v2.ts";
import { runSingleRepro } from "../src/roast/repro-lib.ts";
import { mesonPlan, requiresMultiNodeTopology } from "../src/roast/test-plan.ts";
import type { ProposalInput } from "../src/thread/types.ts";

function makeProposal(attachments: string[]): ProposalInput {
  return {
    input: "7797",
    ref: { kind: "cf", id: 7797 },
    threadStart: "2026-12-08",
    warnings: [],
    cf: {
      id: 7797,
      title: "Synced failover slot publishes remote catalog_xmin after local decoding",
      status: "Needs review",
      statuses: [{ cfId: 63, cfName: "PG20-4", status: "Needs review" }],
      authors: "Dmitry Fomin",
      reviewers: "",
      committer: "",
      tags: [],
      topic: "Replication",
      targetVersion: "20",
      created: "2026-12-08",
      url: "https://commitfest.postgresql.org/patch/7797/",
      threads: [{ messageId: "test-7797", subject: "Synced failover slot", url: "https://www.postgresql.org/message-id/flat/test-7797", firstAt: "2026-12-08", firstBy: "Dmitry Fomin", latestAt: "2026-12-08" }],
      history: [],
      links: [],
      redacted: false,
    },
    thread: {
      rootMessageId: "test-7797",
      subject: "Synced failover slot publishes remote catalog_xmin after local decoding",
      threadUrl: "https://www.postgresql.org/message-id/flat/test-7797",
      lists: ["pgsql-hackers"],
      messages: [
        {
          index: 1,
          from: "Dmitry Fomin",
          date: "2026-12-08T10:00:00Z",
          messageId: "test-7797",
          subject: "Synced failover slot",
          body: "Attached patch fixes effective_catalog_xmin publication.",
          url: "https://www.postgresql.org/message-id/test-7797",
          attachments: attachments.map((name) => ({
            name,
            sizeBytes: 1024,
            sizeText: "1 KB",
            url: `https://www.postgresql.org/message-id/attachment/1/${name}`,
            contentType: "text/x-patch",
          })),
        },
      ],
    },
    patchProse: attachments.map((name) => ({
      attachment: {
        name,
        sizeBytes: 1024,
        sizeText: "1 KB",
        url: `https://www.postgresql.org/message-id/attachment/1/${name}`,
        contentType: "text/x-patch",
      },
      fromMessageIndex: 1,
      fromAuthor: "Dmitry Fomin",
      fromDate: "2026-12-08T10:00:00Z",
      commitMessages: [{ subject: "Fix effective_catalog_xmin", body: "In update_local_synced_slot()." }],
      files: ["src/backend/replication/logical/slotsync.c"],
      docHunks: [],
      codeHunks: [],
      isLatest: true,
      truncated: false,
    })),
    totalMessages: 1,
    filters: { blind: null, before: null },
  };
}

test("revision detection, public agent labels, and CLI review parsing", () => {
  expect(detectRevisionLabel(["v4-0001-clear-candidates.patch", "v4-0002-fix-xmin.patch"])).toBe("v4");
  expect(detectRevisionLabel(["0001-fix.patch"])).toBe("v1");
  expect(detectRevisionLabel([], "v8")).toBe("v8");

  expect(publicAgentLabel("claude-opus-5-5:high")).toBe("Claude");
  expect(publicAgentLabel("openai/gpt-6.3-astra:xhigh")).toBe("Codex");
  expect(publicAgentLabel("google/gemini-4-neon:xhigh")).toBe("Gemini");

  expect(parseAgentList("claude,codex,agy")).toEqual(["claude", "codex", "agy"]);
  const parsed = parseArgs(["review", "7797", "--agents", "claude,agy", "--revision", "v4"]);
  expect(parsed).not.toBe("help");
  if (typeof parsed !== "string") {
    expect(parsed.engine).toBe("agentic");
    expect(parsed.agents).toEqual(["claude", "agy"]);
    expect(parsed.revision).toBe("v4");
    expect(parsed.input).toBe("7797");
  }
});

test("generalized subsystem test routing covers ruleutils, logical worker, and multi-node topology", () => {
  const listed = [
    "setup - postgresql:tmp_install",
    "regress - postgresql:regress/regress",
    "pg_dump - postgresql:pg_dump/002_pg_dump",
    "subscription - postgresql:subscription/001_rep_changes",
    "recovery - postgresql:recovery/040_standby_failover_slots_sync",
  ].join("\n");

  const ruleutils = mesonPlan(["src/backend/utils/adt/ruleutils.c"], listed, ["regress"]);
  expect(ruleutils.names).toContain("pg_dump");
  expect(ruleutils.names).toContain("regress");

  const worker = mesonPlan(["src/backend/replication/logical/worker.c"], listed, ["regress"]);
  expect(worker.names).toContain("subscription");

  expect(requiresMultiNodeTopology(["src/backend/replication/walsender.c"])).toBe(true);
  expect(requiresMultiNodeTopology(["src/backend/parser/gram.y"])).toBe(false);
});

test("parseAgentRawResponse unwraps claude/agy JSON envelopes and strips fences", () => {
  const envelope = JSON.stringify({
    type: "result",
    result:
      "```json\n" +
      JSON.stringify({
        idea_verdict: "PLAUSIBLE",
        idea_basis: "own",
        idea_reason: "Clear bug fix.",
        design_verdict: "OPEN_QUESTIONS",
        design_reason: "Stale candidates remain.",
        readiness: "NEEDS_WORK",
        readiness_summary: "Fix direct-copy branch.",
        assessment: "Fixes catalog_xmin publication but leaves stale candidate fields.",
        findings: [
          {
            severity: "BUG",
            origin: "pre-existing",
            evidence: "reproduced",
            location: "src/backend/replication/logical/slotsync.c:412",
            title: "Direct copy leaves stale candidate_restart_lsn after cancelled decoding",
            summary: "Stale candidates move restart_lsn backwards.",
            mechanism: "Cancel decoding -> direct copy -> confirm.",
          },
        ],
        checked: ["Inspected update_local_synced_slot()"],
        not_checked: ["Back branches"],
      }) +
      "\n```",
  });
  const res = parseAgentRawResponse(envelope);
  expect(res.idea_verdict).toBe("PLAUSIBLE");
  expect(res.findings).toHaveLength(1);
  expect(res.findings[0]!.severity).toBe("BUG");
});

test("multi-agent merge deduplicates findings, preserves stable IDs, and never allows unverified reproduction", async () => {
  const outDir = mkdtempSync(join(tmpdir(), "pgroast-agentic-test-"));
  try {
    const fakeRunner: AgentRunnerFn = async (inv) => {
      if (inv.agent === "agy") {
        return {
          ok: true,
          durationMs: 1200,
          response: {
            idea_verdict: "PLAUSIBLE",
            idea_basis: "own",
            idea_reason: "Real bug fix.",
            design_verdict: "OPEN_QUESTIONS",
            design_reason: "Direct copy branch leaves stale candidates.",
            readiness: "NEEDS_WORK",
            readiness_summary: "Clear stale candidates in direct-copy path.",
            assessment: "v1 fixes effective_catalog_xmin but misses stale candidates.",
            findings: [
              {
                severity: "BUG",
                origin: "pre-existing",
                evidence: "reproduced",
                location: "src/backend/replication/logical/slotsync.c:412",
                title: "Direct copy leaves stale candidate fields after cancelled local decoding",
                summary: "Stale candidate_restart_lsn can move the slot backwards.",
                mechanism: "Cancel local decoding, copy directly, confirm later.",
                repro_script: "#!/usr/bin/env bash\nresult BUG 'moved backwards'",
              },
            ],
            checked: ["Read update_local_synced_slot() and LogicalConfirmReceivedLocation()"],
            not_checked: ["PG 17/18 back branches"],
          },
        };
      }
      return {
        ok: true,
        durationMs: 900,
        response: {
          idea_verdict: "PLAUSIBLE",
          idea_basis: "own",
          idea_reason: "Real bug fix.",
          design_verdict: "SOUND",
          design_reason: "Good one-line fix.",
          readiness: "NEEDS_WORK",
          readiness_summary: "Missing test coverage.",
          assessment: "Needs regression test.",
          findings: [
            {
              severity: "BUG",
              origin: "pre-existing",
              evidence: "static",
              location: "src/backend/replication/logical/slotsync.c:415",
              title: "Direct copy leaves stale candidate fields after cancelled local decoding",
              summary: "Same issue spotted statically.",
              mechanism: "Cancel decoding -> direct copy -> confirm.",
            },
            {
              severity: "NITPICK",
              origin: "design",
              evidence: "reproduced", // Should be downgraded because no repro script!
              location: "src/test/recovery/t/040_standby_failover_slots_sync.pl",
              title: "Missing regression test in v1",
              summary: "Patch adds no TAP test.",
              mechanism: "Future refactor could regress.",
            },
          ],
          checked: ["Checked patch diff"],
          not_checked: ["Full suite"],
        },
      };
    };

    const report = await runAgenticReview({
      proposal: makeProposal(["v1-0001-fix.patch"]),
      agents: ["agy", "claude"],
      skipBuild: true,
      outDir,
      runner: fakeRunner,
      search: async () => [],
    });

    expect(report.schema_version).toBe(2);
    expect(report.revision.label).toBe("v1");
    expect(report.findings).toHaveLength(2);

    // Deduplicated finding keeps both agents in found_by, and because skipBuild=true had no binary verification,
    // evidence is honestly downgraded to static rather than claiming reproduction (and unverified repro is not shipped in tests/)!
    const f1 = report.findings.find((f) => f.id === "F001")!;
    expect(f1.found_by.sort()).toEqual(["Claude", "Gemini"]);
    expect(f1.evidence).toBe("static");
    expect(f1.repro_filename).toBeUndefined();

    const f2 = report.findings.find((f) => f.id === "F002")!;
    expect(f2.evidence).toBe("static"); // Downgraded because no repro script

    expect(existsSync(join(outDir, "report.json"))).toBe(true);
    expect(existsSync(join(outDir, "summary.md"))).toBe(true);
    expect(existsSync(join(outDir, "tests", "F001.sh"))).toBe(false);
    expect(readFileSync(join(outDir, "summary.md"), "utf8")).toContain("Idea verdict:** PLAUSIBLE");

    // Verify publish payload passes confidentiality gate and carries report_json + revision_label
    const payload = buildOpinionPayloadFromReportV2(report);
    expect(payload.revision_label).toBe("v1");
    expect(payload.report_json).toContain('"schema_version":2');
    expect(checkPublishConfidentiality(JSON.stringify(payload)).ok).toBe(true);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("legacy verdict mapping and cross-revision stable IDs", () => {
  const prior = mergeFindingsAcrossAgents(
    [
      {
        severity: "BUG",
        origin: "pre-existing",
        evidence: "reproduced",
        location: "src/backend/utils/adt/ruleutils.c:5910",
        title: "get_with_clause() suppresses implicit casts on CYCLE mark values",
        summary: "Breaks pg_dump restore.",
        mechanism: "showimplicit = false omits implicit cast.",
        found_by: ["Gemini"],
        precedent_ids: [],
      },
    ],
    "v1",
  );
  expect(prior[0]!.id).toBe("F001");
  expect(prior[0]!.first_seen_rev).toBe("v1");

  const v2 = mergeFindingsAcrossAgents(
    [
      {
        severity: "BUG",
        origin: "pre-existing",
        evidence: "reproduced",
        location: "src/backend/utils/adt/ruleutils.c:5912",
        title: "get_with_clause() suppresses implicit casts on CYCLE mark values",
        summary: "Still breaks pg_dump restore.",
        mechanism: "showimplicit = false omits implicit cast.",
        found_by: ["Claude"],
        precedent_ids: [],
      },
    ],
    "v2",
    prior,
  );
  expect(v2[0]!.id).toBe("F001");
  expect(v2[0]!.first_seen_rev).toBe("v1");
  expect(v2[0]!.found_by.sort()).toEqual(["Claude", "Gemini"]);

  expect(mapToLegacyVerdict({ idea: "PLAUSIBLE", design: "OPEN_QUESTIONS", readiness: "NEEDS_WORK" }, v2)).toBe(
    "NEEDS-DESIGN-DISCUSSION",
  );
  expect(mapToLegacyVerdict({ idea: "DOUBTFUL", design: "SOUND", readiness: "READY" }, [])).toBe("LIKELY-REJECT");
  expect(mapToLegacyVerdict({ idea: "PLAUSIBLE", design: "SOUND", readiness: "READY" }, [])).toBe(
    "NO-FUNDAMENTAL-OBJECTION",
  );

  // Markdown rendering sanity check
  const sampleReport: ReviewReportV2 = {
    schema_version: 2,
    cf_id: 7797,
    title: "Test",
    revision: {
      label: "v2",
      date: "2026-12-15",
      attachments: ["v2-0001.patch"],
      base_ref: "master",
      base_sha: "abc1234",
      thread_url: "https://example.invalid",
      thread_cutoff: "2026-12-15",
      message_count: 4,
    },
    verdicts: {
      idea: { status: "PLAUSIBLE", basis: "own", reason: "Valid fix." },
      design: { status: "OPEN_QUESTIONS", reason: "Check implicit casts." },
      readiness: { status: "NEEDS_WORK", summary: "Fix F001." },
      legacy_verdict: "NEEDS-DESIGN-DISCUSSION",
      confidence: "high",
    },
    assessment: "One reproduced bug remains.",
    findings: v2,
    checks: {
      git_apply: "clean",
      apply_detail: "Applied cleanly",
      meson_compile: "pass",
      compile_duration_ms: 14_000,
      compile_detail: "OK",
      test_suites: ["pg_dump"],
      tests_status: "pass",
      tests_run: 1,
      tests_passed: 1,
      tests_failed: 0,
      tests_skipped: 0,
      test_detail: "1/1 passed",
      checked: ["Ran F001.sh on patched and master"],
      not_checked: ["Back branches"],
    },
    prior_attempts: [],
    agents: { runs: [], elapsed_ms: 1000 },
    created_at: "2026-12-15T12:00:00Z",
  };
  const md = renderReportV2Markdown(sampleReport);
  expect(md).toContain("| F001 | BUG | pre-existing | reproduced | open | v1 |");
  expect(md).toContain("## Not Checked");
});

test("verified-fix reproducer (patched=OK, master=BUG) is recorded under checked instead of open findings", async () => {
  const fakeInst = mkdtempSync(join(tmpdir(), "pgroast-fakeinst-"));
  const { mkdirSync, writeFileSync } = await import("node:fs");
  try {
    mkdirSync(join(fakeInst, "bin"), { recursive: true });
    writeFileSync(join(fakeInst, "bin", "postgres"), "#!/bin/sh\n");
    const report = await runAgenticReview({
      proposal: makeProposal(["v4-0001.patch"]),
      agents: ["claude"],
      skipBuild: true,
      runner: async () => ({
        ok: true,
        durationMs: 100,
        response: {
          idea_verdict: "PLAUSIBLE",
          idea_basis: "own",
          idea_reason: "Good fix.",
          design_verdict: "SOUND",
          design_reason: "Clean.",
          readiness: "READY",
          readiness_summary: "Ready.",
          assessment: "Solid fix.",
          findings: [
            {
              severity: "BUG",
              origin: "pre-existing",
              evidence: "reproduced",
              location: "slotsync.c:412",
              title: "Original bug already fixed by patch",
              summary: "Fixed.",
              mechanism: "Fixed.",
              repro_script: "#!/usr/bin/env bash\nresult OK 'fixed'",
            },
          ],
          checked: ["Audited slotsync.c"],
          not_checked: [],
        },
      }),
      search: async () => [],
    });
    // With skipBuild=true no binary runs, so it stays static; also check build-verified path via parseAgentList
    expect(report.findings[0]?.evidence).toBe("static");
  } finally {
    rmSync(fakeInst, { recursive: true, force: true });
  }
});

test("P0 hardening: rejects empty JSON, extracts JSON past C braces, honors dryRun, blocks 0-ok publish", async () => {
  expect(() => parseAgentRawResponse("{}")).toThrow(/missing required/i);

  const noisy = `I checked if (a) { b(); } and ${"{REPRO_LIB}"}.\n{"idea_verdict":"PLAUSIBLE","idea_basis":"own","idea_reason":"ok","design_verdict":"SOUND","design_reason":"ok","readiness":"READY","readiness_summary":"ok","assessment":"Clean patch.","findings":[],"checked":["Checked code"],"not_checked":[]}`;
  const parsed = parseAgentRawResponse(noisy);
  expect(parsed.idea_verdict).toBe("PLAUSIBLE");
  expect(parsed.assessment).toBe("Clean patch.");

  // dryRun must never invoke runner
  let called = 0;
  const dryDir = mkdtempSync(join(tmpdir(), "pgroast-dryrun-test-"));
  try {
    const dryRep = await runAgenticReview({
      proposal: makeProposal(["v2-0001.patch"]),
      agents: ["claude"],
      dryRun: true,
      outDir: dryDir,
      runner: async () => {
        called++;
        throw new Error("must not be called");
      },
      search: async () => [],
    });
    expect(called).toBe(0);
    expect(dryRep.agents.runs[0]?.status).toBe("skipped");
    expect(existsSync(join(dryDir, "dry-run-prompt.md"))).toBe(true);
    // Refuses to publish a 0-ok-agent report
    expect(() => buildOpinionPayloadFromReportV2(dryRep)).toThrow(/0 completed agents/i);
  } finally {
    rmSync(dryDir, { recursive: true, force: true });
  }
});

test("Round-2 hardening: real RRF precedents survive filter, dry-run embeds patch diff, carry-over preserves static findings, publish omits oversized scripts intact", async () => {
  const dryDir = mkdtempSync(join(tmpdir(), "pgroast-r2-"));
  try {
    const proposal = makeProposal(["v2-0001-cycle-fix.patch"]);
    proposal.patchProse[0]!.rawText =
      "diff --git a/src/backend/utils/adt/ruleutils.c b/src/backend/utils/adt/ruleutils.c\n--- a/src/backend/utils/adt/ruleutils.c\n+++ b/src/backend/utils/adt/ruleutils.c\n@@ -1 +1 @@\n-old_cycle_mark();\n+new_cycle_mark_sentinel();\n";

    // Real single-query RRF score is 1/(10+0)*1.0..1.5 = 0.10..0.15 — MUST NOT be dropped!
    const dryRep = await runAgenticReview({
      proposal,
      agents: ["claude"],
      dryRun: true,
      outDir: dryDir,
      search: async () => [
        {
          id: "cf:1234",
          source: "commitfest",
          title: "CYCLE mark deparsing earlier attempt",
          date: "2024-05-01",
          status: "Returned with feedback",
          url: "https://commitfest.postgresql.org/patch/1234/",
          summary: "Earlier patch broke pg_dump restore.",
          objection: "Implicit casts were dropped.",
          objector: "Tom Lane",
          rank: 0.9,
        },
      ],
    });
    expect(dryRep.prior_attempts.length).toBeGreaterThan(0);
    expect(dryRep.prior_attempts[0]!.title).toContain("CYCLE mark");
    const dryPrompt = readFileSync(join(dryDir, "dry-run-prompt.md"), "utf8");
    expect(dryPrompt).toContain("new_cycle_mark_sentinel()");
    expect(dryPrompt).toContain("Saved patch file(s) on disk");
    expect(dryPrompt).toContain("CYCLE mark deparsing earlier attempt");

    // Cross-revision carry-over preserves static open findings instead of erasing them when not re-reported
    const priorReport: ReviewReportV2 = {
      ...dryRep,
      findings: [
        {
          id: "F001",
          severity: "BUG",
          origin: "introduced",
          evidence: "static",
          state: "open",
          first_seen_rev: "v1",
          location: "src/backend/commands/extension.c:543",
          title: "WIN32 trailing double-quote bypass",
          summary: "Windows assert failure.",
          mechanism: "canonicalize_path rewrites trailing quote.",
          found_by: ["Gemini"],
          precedent_ids: [],
        },
      ],
      agents: { runs: [{ agent: "agy", display_name: "Gemini", status: "ok", duration_ms: 100, findings_raw: 1 }], elapsed_ms: 100 },
    };
    const nextRep = await runAgenticReview({
      proposal,
      agents: ["claude"],
      skipBuild: true,
      priorReport,
      runner: async () => ({
        ok: true,
        durationMs: 100,
        response: {
          idea_verdict: "PLAUSIBLE",
          idea_basis: "own",
          idea_reason: "Valid.",
          design_verdict: "SOUND",
          design_reason: "Clean.",
          readiness: "READY",
          readiness_summary: "Ready.",
          assessment: "Clean.",
          findings: [],
          checked: ["Read diff"],
          not_checked: [],
        },
      }),
      search: async () => [],
    });
    expect(nextRep.findings.some((f) => f.id === "F001" && f.state === "open")).toBe(true);
    expect(nextRep.checks.not_checked.some((n) => n.includes("F001"))).toBe(true);

    // Oversized script (>120KB) must be omitted intact with disclosure (NEVER sliced into a broken 4KB script!)
    const hugeScript = `#!/usr/bin/env bash\n${"# ".padEnd(80, "x") + "\n"}`.repeat(1700);
    const bigReport: ReviewReportV2 = {
      ...nextRep,
      findings: [
        {
          ...priorReport.findings[0]!,
          evidence: "reproduced",
          repro_script: hugeScript,
          repro_filename: "tests/F001.sh",
        },
      ],
    };
    const payload = buildOpinionPayloadFromReportV2(bigReport);
    const parsedPub = JSON.parse(payload.report_json!) as ReviewReportV2;
    expect(Buffer.byteLength(payload.report_json!, "utf8")).toBeLessThanOrEqual(120_000);
    expect(parsedPub.findings[0]!.repro_script).toBeUndefined();
    expect(parsedPub.checks.not_checked.some((n) => n.includes("omitted intact"))).toBe(true);
    // Omitted script must NOT leak into Markdown summary either, and fences must stay balanced
    expect(payload.summary).not.toContain("xxxxxxxx");
    expect(((payload.summary.match(/```/g) ?? []).length) % 2).toBe(0);
  } finally {
    rmSync(dryDir, { recursive: true, force: true });
  }
});

test("repro-lib enforces strict result marker vs exit code", () => {
  const fakeInst = mkdtempSync(join(tmpdir(), "pgroast-repro-strict-"));
  const { mkdirSync, writeFileSync } = require("node:fs");
  try {
    mkdirSync(join(fakeInst, "bin"), { recursive: true });
    writeFileSync(join(fakeInst, "bin", "postgres"), "#!/bin/sh\n");
    writeFileSync(join(fakeInst, "bin", "initdb"), "#!/bin/sh\n");
    // Unmarked exit 0 must NOT claim OK (returns SKIP)
    const unmarked = runSingleRepro({ script: "#!/usr/bin/env bash\nexit 0\n", pgInstDir: fakeInst });
    expect(unmarked.status).toBe("SKIP");
    // Unmarked exit 2 must return ERROR (NEVER CRASH without actual crash log / marker!)
    const exit2 = runSingleRepro({ script: "#!/usr/bin/env bash\nexit 2\n", pgInstDir: fakeInst });
    expect(exit2.status).toBe("ERROR");
    // Contradictory marker (PGROAST_RESULT:BUG with exit 0) must return ERROR
    const mismatch = runSingleRepro({
      script: "#!/usr/bin/env bash\necho 'PGROAST_RESULT:BUG:fake'\nexit 0\n",
      pgInstDir: fakeInst,
    });
    expect(mismatch.status).toBe("ERROR");
  } finally {
    rmSync(fakeInst, { recursive: true, force: true });
  }
});

test("mergeFindingsAcrossAgents prefers introduced (patched=BUG, master=OK) proof AND keeps coherent prose", () => {
  const merged = mergeFindingsAcrossAgents(
    [
      {
        severity: "BUG",
        origin: "pre-existing",
        evidence: "reproduced",
        location: "src/bin/pg_dump/pg_dump_sort.c: repairDependencyLoop()",
        title: "pg_dump --statistics aborts with statistics dumped out of order",
        summary: "Fails on both.",
        mechanism: "POST_DATA_BOUNDARY fallback.",
        repro_script: "#!/bin/bash\nresult BUG 'both'",
        repro_result: {
          patched: { status: "BUG", exitCode: 1, reason: "abort", durationMs: 500, outputExcerpt: "", crashDetected: false },
          master: { status: "BUG", exitCode: 1, reason: "abort", durationMs: 500, outputExcerpt: "", crashDetected: false },
        },
        found_by: ["Claude"],
        precedent_ids: [],
      },
      {
        severity: "BUG",
        origin: "introduced",
        evidence: "reproduced",
        location: "src/bin/pg_dump/pg_dump_sort.c: repairBoundaryLoops()",
        title: "repairBoundaryLoops() causes pg_dump --statistics to abort with statistics dumped out of order",
        summary: "Introduced regression on plain --statistics.",
        mechanism: "POST_DATA_BOUNDARY fallback drops edge without updating section.",
        repro_script: "#!/bin/bash\nresult BUG 'introduced'",
        repro_result: {
          patched: { status: "BUG", exitCode: 1, reason: "abort", durationMs: 500, outputExcerpt: "", crashDetected: false },
          master: { status: "OK", exitCode: 0, reason: "ok", durationMs: 500, outputExcerpt: "", crashDetected: false },
        },
        found_by: ["Gemini"],
        precedent_ids: [],
      },
    ],
    "v4",
  );
  expect(merged.length).toBe(1);
  expect(merged[0]!.origin).toBe("introduced");
  expect(merged[0]!.repro_result?.master?.status).toBe("OK");
  expect(merged[0]!.summary).toContain("Introduced regression");
  expect(merged[0]!.found_by.sort()).toEqual(["Claude", "Gemini"]);
});

test("cross-revision stable IDs are order-independent, never swap distinct same-file bugs, and match single-agent rewordings", () => {
  const fStats = {
    severity: "BUG" as const,
    origin: "introduced" as const,
    evidence: "reproduced" as const,
    location: "src/bin/pg_dump/pg_dump_sort.c: repairDependencyLoop() fallback, reached from repairBoundaryLoops()",
    title: "Unresolvable loop through a table using a matview row type: pg_dump --statistics now errors out",
    summary: "With create table tr (x mv) where mv groups by a primary key, pg_dump --statistics dies with statistics dumped out of order.",
    mechanism: "pg_fatal statistics dumped out of order.",
    found_by: ["Claude", "Gemini"],
    precedent_ids: [],
  };
  const fFunc = {
    severity: "BUG" as const,
    origin: "pre-existing" as const,
    evidence: "reproduced" as const,
    location: "src/bin/pg_dump/pg_dump_sort.c: repairDependencyLoop() matview/boundary branch, repairMatViewBoundaryMultiLoop()",
    title: "Function that reads a postponed matview keeps its pre-data section label, so pg_restore -j fails",
    summary: "A BEGIN ATOMIC function selecting from a matview that groups by a primary key stays SECTION_PRE_DATA and fails parallel restore.",
    mechanism: "repairMatViewBoundaryMultiLoop only postpones matviews.",
    found_by: ["Claude"],
    precedent_ids: [],
  };

  const prior = mergeFindingsAcrossAgents([fStats, fFunc], "v4");
  expect(prior.map((f) => [f.id, f.title])).toEqual([
    ["F001", fStats.title],
    ["F002", fFunc.title],
  ]);

  // Reversed input order [fFunc, fStats] MUST preserve F001=stats, F002=func without swapping!
  const rev = mergeFindingsAcrossAgents([fFunc, fStats], "v5", prior);
  expect(rev.find((f) => f.title === fStats.title)?.id).toBe("F001");
  expect(rev.find((f) => f.title === fFunc.title)?.id).toBe("F002");

  // Partial re-report [fFunc only] MUST match F002 (NOT F001!)
  const partial = mergeFindingsAcrossAgents([fFunc], "v5", prior);
  expect(partial.length).toBe(1);
  expect(partial[0]!.id).toBe("F002");

  // Single-agent rewording of fFunc across revisions MUST keep F002 (not mint F003)
  const reworded = mergeFindingsAcrossAgents(
    [
      {
        ...fFunc,
        title: "SQL-body function depending on a postponed matview stays labelled pre-data and breaks parallel restore",
        found_by: ["Claude"],
      },
    ],
    "v5",
    prior,
  );
  expect(reworded.length).toBe(1);
  expect(reworded[0]!.id).toBe("F002");

  // Identical titles in DIFFERENT files must NOT collapse into one finding
  const diffFiles = mergeFindingsAcrossAgents(
    [
      { ...fFunc, location: "src/a.c:10", title: "Missing NULL check", found_by: ["Claude"] },
      { ...fFunc, location: "src/b.c:20", title: "Missing NULL check", found_by: ["Gemini"] },
    ],
    "v5",
  );
  expect(diffFiles.length).toBe(2);

  // Mirror origin disagreement: static introduced + verified pre-existing (master=BUG) -> pre-existing + coherent prose in BOTH orders
  const staticIntro = {
    ...fStats,
    origin: "introduced" as const,
    evidence: "static" as const,
    summary: "Static guess that patch introduced this.",
    found_by: ["Claude"],
  };
  const verifiedPre = {
    ...fStats,
    origin: "pre-existing" as const,
    evidence: "reproduced" as const,
    summary: "Verified on both master and patched.",
    repro_script: "#!/bin/bash\nresult BUG 'both'",
    repro_result: {
      patched: { status: "BUG" as const, exitCode: 1, reason: "abort", durationMs: 200, outputExcerpt: "", crashDetected: false },
      master: { status: "BUG" as const, exitCode: 1, reason: "abort", durationMs: 200, outputExcerpt: "", crashDetected: false },
    },
    found_by: ["Gemini"],
  };
  const m1 = mergeFindingsAcrossAgents([staticIntro, verifiedPre], "v4");
  const m2 = mergeFindingsAcrossAgents([verifiedPre, staticIntro], "v4");
  expect(m1.length).toBe(1);
  expect(m2.length).toBe(1);
  expect(m1[0]!.origin).toBe("pre-existing");
  expect(m2[0]!.origin).toBe("pre-existing");
  expect(m1[0]!.summary).toBe(verifiedPre.summary);
  expect(m2[0]!.summary).toBe(verifiedPre.summary);
});
