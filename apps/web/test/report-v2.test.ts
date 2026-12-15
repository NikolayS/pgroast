import { expect, test } from "bun:test";
import { parseReportV2, renderFindingCountsPills, renderReportV2Body, type ReportViewV2 } from "../src/ui/report-v2-view.ts";
import { attachReviews } from "../src/ui/patch-list.ts";

const sampleV2: ReportViewV2 = {
  schema_version: 2,
  cf_id: 7797,
  title: "Synced failover slot publishes remote catalog_xmin after local decoding",
  revision: {
    label: "v4",
    date: "2026-12-12",
    attachments: ["v4-0001-clear-candidates.patch", "v4-0002-fix-xmin.patch"],
    base_ref: "master",
    base_sha: "cfd973719ba",
    thread_url: "https://www.postgresql.org/message-id/flat/test",
    thread_cutoff: "2026-12-15",
    message_count: 14,
  },
  verdicts: {
    idea: { status: "PLAUSIBLE", basis: "own", reason: "Fixes two real PG 17+ synced failover slot bugs." },
    design: { status: "OPEN_QUESTIONS", reason: "Check whether in-memory slot.c Assert should stay on back branches." },
    readiness: { status: "NEEDS_WORK", summary: "Add test coverage for commit 0001." },
    legacy_verdict: "NEEDS-COMMITTER-EYES",
    confidence: "high",
  },
  assessment: "v4 fixes both catalog_xmin publication and stale candidate fields.",
  findings: [
    {
      id: "F001",
      severity: "BUG",
      origin: "pre-existing",
      evidence: "reproduced",
      state: "fixed",
      first_seen_rev: "v1",
      fixed_in_rev: "v4",
      location: "src/backend/replication/logical/slotsync.c:412",
      title: "Direct copy leaves stale candidates after cancelled decoding",
      summary: "Resolved by commit 0001.",
      mechanism: "Cancel decoding -> direct copy -> confirm.",
      found_by: ["Gemini", "Claude"],
      precedent_ids: [],
    },
    {
      id: "F002",
      severity: "RISKY",
      origin: "introduced",
      evidence: "reproduced",
      state: "open",
      first_seen_rev: "v4",
      location: "src/backend/replication/slot.c:910",
      title: "Assert checks in-memory catalog_xmin rather than on-disk persistence",
      summary: "Four callers invoke ReplicationSlotsComputeRequiredXmin() before ReplicationSlotSave().",
      mechanism: "Comment claims on-disk persistence while checking in-memory field.",
      code_excerpt: "Assert(!TransactionIdFollows(effective_catalog_xmin, catalog_xmin));",
      repro_script: "#!/usr/bin/env bash\nresult BUG 'reproduced <script>xss</script>'",
      repro_filename: "tests/F002.sh",
      repro_result: {
        patched: { status: "BUG", exitCode: 1, reason: "Comment/code mismatch verified", durationMs: 1400 },
        master: { status: "OK", exitCode: 0, reason: "No assert on master", durationMs: 1200 },
      },
      found_by: ["Codex"],
      precedent_ids: ["P1"],
    },
  ],
  checks: {
    git_apply: "clean",
    apply_detail: "Applied 2 patches",
    meson_compile: "pass",
    compile_duration_ms: 21000,
    compile_detail: "Compiled with -Dcassert=true",
    test_suites: ["recovery/040_standby_failover_slots_sync"],
    tests_status: "pass",
    tests_run: 1,
    tests_passed: 1,
    tests_failed: 0,
    tests_skipped: 0,
    test_detail: "1/1 passed",
    checked: ["Ran 040_standby_failover_slots_sync (44/44 OK on v4)"],
    not_checked: ["PG 17/18 back branches"],
  },
  prior_attempts: [
    {
      id: "P1",
      title: "Synchronize logical replication slots from primary to standby",
      outcome: "Returned with feedback",
      date: "2022-02-18",
      reason: "Earlier attempt let primary remove catalog tuples.",
      url: "https://commitfest.postgresql.org/patch/3393/",
    },
  ],
  agents: {
    runs: [{ agent: "codex", display_name: "Codex", status: "ok", duration_ms: 42000, findings_raw: 1 }],
    elapsed_ms: 42000,
  },
  created_at: "2026-12-15T20:00:00Z",
};

test("report v2 view parses defensively, escapes XSS, renders unified findings, patched-vs-master, reproducer, and fixed items", () => {
  const parsed = parseReportV2(JSON.stringify(sampleV2));
  expect(parsed?.schema_version).toBe(2);
  expect(parseReportV2("{}")).toBeNull();
  // Partial/malformed v2 payload must normalize cleanly instead of throwing during render
  const partial = parseReportV2(JSON.stringify({ schema_version: 2, verdicts: {}, findings: [{}] }));
  expect(partial?.schema_version).toBe(2);
  expect(() => renderReportV2Body(partial!, 123)).not.toThrow();

  const html = renderReportV2Body(sampleV2, 999);
  expect(html).toContain("PLAUSIBLE");
  expect(html).toContain("OPEN QUESTIONS");
  expect(html).toContain("NEEDS WORK");
  expect(html).toContain("F002");
  expect(html).toContain("Patched vs master");
  expect(html).toContain("Fixed Since Earlier Revision");
  expect(html).toContain("FIXED in v4");
  expect(html).toContain("Prior Attempts on pgsql-hackers");
  expect(html).toContain("tests/F002.sh");
  expect(html).toContain("&lt;script&gt;xss&lt;/script&gt;");
  expect(html).not.toContain("<script>xss</script>");
});

test("patch list prefers highest revision and keeps pills concise", () => {
  const pills = renderFindingCountsPills(
    { open: 2, bug: 1, risky: 1, design: 0, nitpick: 0, reproduced: 1, fixed: 0 },
    "v4",
  );
  expect(pills).toContain("v4");
  expect(pills).toContain("1 BUG");
  expect(pills).toContain("1 reproduced");

  // v4 medium must beat older v2 dark review on the list row
  const entries = attachReviews(
    [{ cf_id: 7797, title: "Slot sync", status: "Needs review", authors: "Dmitry", verdict: "NEEDS-COMMITTER-EYES" }],
    [
      {
        cf_id: 7797,
        verdict: "NEEDS-COMMITTER-EYES",
        roast_level: "dark",
        summary_preview: "Old v2 dark review.",
        revision_label: "v2",
        finding_counts: { open: 3, bug: 2, risky: 1, design: 0, nitpick: 0, reproduced: 2, fixed: 0 },
        created_at: "2026-12-10T20:00:00Z",
      },
      {
        cf_id: 7797,
        verdict: "NEEDS-COMMITTER-EYES",
        roast_level: "medium",
        summary_preview: "v4 fixes catalog_xmin.",
        revision_label: "v4",
        finding_counts: { open: 1, bug: 0, risky: 1, design: 0, nitpick: 0, reproduced: 1, fixed: 1 },
        created_at: "2026-12-15T20:00:00Z",
      },
    ],
  );
  expect(entries[0]?.review?.revision).toBe("v4");
  expect(entries[0]?.review?.findingCounts?.bug).toBe(0);
  expect(entries[0]?.review?.findingCounts?.risky).toBe(1);

  // Higher reviewed revision v2 MUST win even if older v1 matches entry.verdict
  const entries2 = attachReviews(
    [{ cf_id: 7901, title: "CYCLE marks", status: "Needs review", authors: "Nik", verdict: "NEEDS-DESIGN-DISCUSSION" }],
    [
      {
        cf_id: 7901,
        verdict: "NEEDS-DESIGN-DISCUSSION",
        roast_level: "dark",
        summary_preview: "Old v1 review.",
        revision_label: "v1",
        created_at: "2026-12-01T10:00:00Z",
      },
      {
        cf_id: 7901,
        verdict: "NEEDS-COMMITTER-EYES",
        roast_level: "dark",
        summary_preview: "New v2 review.",
        revision_label: "v2",
        created_at: "2026-12-02T10:00:00Z",
      },
    ],
  );
  expect(entries2[0]?.review?.revision).toBe("v2");
  expect(entries2[0]?.review?.finding).toContain("New v2 review.");
  expect(entries2[0]?.verdict).toBe("NEEDS-COMMITTER-EYES");
});
