import { test, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkCode, codePacket, renderCodeCheck, slotSyncTouched, type CodeCheck } from "../src/roast/code-check.ts";
import { mesonCounts, mesonPlan, sqlSkipped } from "../src/roast/test-plan.ts";
import { pickProposalMessages } from "../src/thread/load.ts";
import { cachePath, fetchText } from "../src/thread/fetch.ts";
import type { ThreadMessage } from "../src/thread/types.ts";
import type { LlmBackend } from "../src/roast/llm.ts";

const sync = "src/backend/replication/logical/slotsync.c";
const decoder = "src/backend/replication/logical/logical.c";
const target = "recovery/040_standby_failover_slots_sync";
const listed = [
  "setup - postgresql:tmp_install",
  "setup - postgresql:install_test_files",
  "setup - postgresql:initdb_cache",
  "regress - postgresql:regress/regress",
  "recovery - postgresql:" + target,
].join("\n");

test("CF 7797 selects a two-node TAP target even for the one-line version", () => {
  expect(slotSyncTouched([sync])).toBe(true);
  for (const files of [[sync], [sync, "src/test/recovery/t/040_standby_failover_slots_sync.pl"]]) {
    expect(mesonPlan(files, listed, ["regress"])).toEqual({ setup: true, names: [target], args: [target], missing: [] });
  }
  const mixed = listed + "\nisolation - postgresql:isolation/isolation";
  expect(mesonPlan([sync], mixed, ["isolation"]).args).toEqual([target, "isolation/isolation"]);
  expect(mesonPlan([sync], listed.replace(target, "recovery/other"), ["regress"]).missing).toHaveLength(1);
  expect(mesonPlan(["src/backend/parser/parse_cte.c"], listed, ["regress"]).args).toEqual(["--suite", "regress"]);
});

test("setup, skipped SQL checks and a repeated Meson failure summary cannot inflate evidence", () => {
  const jobs = listed.split("\n").slice(0, 3).map((s, i) => (i + 1) + "/4 " + s + " OK    0.25s").join("\n");
  expect(mesonCounts(jobs, 0)).toMatchObject({ testsRun: 0, testsStatus: "skipped" });
  expect(mesonCounts(jobs + "\n4/4 regress - postgresql:regress/regress  OK  11.39s", 0)).toMatchObject({ testsRun: 1, testsPassed: 1 });
  expect(mesonCounts("1/1 recovery - postgresql:" + target + " SKIP 0.5s", 0))
    .toMatchObject({ testsRun: 0, testsStatus: "skipped", testsSkipped: 1 });
  const failure = "1/1 recovery - postgresql:" + target + " ERROR 14.70s exit status 3";
  expect(mesonCounts(failure + "\nSummary of Failures:\n" + failure, 1)).toMatchObject({ testsRun: 1, testsFailed: 1 });
  expect(sqlSkipped("psql:case-1.sql:15: NOTICE: skip: requires primary with wal_level=logical")).toBe(true);
  expect(sqlSkipped("NOTICE:  skip standby checks: not in recovery")).toBe(true);
  expect(sqlSkipped("NOTICE:  table foo does not exist, skipping")).toBe(false);
});

test("a reviewer helper explicitly for reproduction does not displace the latest series", () => {
  const msg = (index: number, name: string, body = ""): ThreadMessage => ({
    index, from: "Author " + index, date: "", messageId: String(index), subject: "", body, url: "",
    attachments: [{ name, sizeBytes: null, sizeText: "", url: "", contentType: "text/x-patch" }],
  });
  const series = [msg(1, "v1-0001-publish.patch"), msg(6, "v3-0001-publish.patch")];
  const diagnostic = msg(7, "Injection_point_changes.patch", "The attached TAP test is only to help reproduce it.");
  expect(pickProposalMessages([...series, diagnostic]).map(m => m.index)).toEqual([6, 1]);
  expect(pickProposalMessages([...series, msg(8, "fix.patch")])[0]?.index).toBe(8);
  expect(pickProposalMessages([...series, msg(9, "v4-debug.patch", diagnostic.body)])[0]?.index).toBe(9);
});

test("the independent check can see both sides of a staged change far from the first branch", () => {
  const dir = mkdtempSync(join(tmpdir(), "pgroast-functions-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
  try {
    mkdirSync(join(dir, "src/backend/replication/logical"), { recursive: true });
    git("init", "--quiet");
    const code = "void\ncompute(void)\n{\n\tchoose_path();\n" + "\t/* other state */\n".repeat(90);
    writeFileSync(join(dir, sync), code + "\tpublish(old);\n}\n");
    writeFileSync(join(dir, decoder), "void\nLogicalConfirmReceivedLocation(void)\n{\n\tapply_pending();\n}\n");
    git("add", "src");
    git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "parent");
    writeFileSync(join(dir, sync), code + "\tpublish(saved);\n}\n");
    git("add", sync);
    const packet = codePacket(dir, [sync]);
    expect(packet[sync]).toContain("choose_path()");
    expect(packet[sync]).toContain("publish(old)");
    expect(packet[sync]).toContain("publish(saved)");
    expect(packet[decoder]).toContain("apply_pending()");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only findings with matching code reach the report and none imply reproduction", async () => {
  const item = { title: "Pending state", origin: "pre-existing" as const, file: sync, excerpt: "publish(saved);",
    scenario: "A later update can reuse pending state.", check: "Compare two consecutive updates." };
  const response: CodeCheck = { findings: [item, { ...item, excerpt: "not_in_source();" }], unchecked: "Restart" };
  const backend = { dryRun: false, complete: async <T>() => response as T, stats: () => ({ calls: 1, costUsd: null }) } satisfies LlmBackend;
  const result = await checkCode(backend, "mock", { [sync]: "+  publish(saved);" });
  expect(result.findings).toEqual([item]);
  expect(renderCodeCheck(result)).toContain("source inspection only");
  expect(renderCodeCheck(result)).toContain("pre-existing");
});

test("mutable pages refresh online while an offline historical review uses the cached body", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pgroast-thread-age-"));
  const url = "https://www.postgresql.org/message-id/flat/local-fixture";
  try {
    const p = cachePath(url, dir);
    mkdirSync(join(dir, "www.postgresql.org"), { recursive: true });
    writeFileSync(p, "v1");
    utimesSync(p, 1, 1);
    const options = { cacheDir: dir, maxAgeMs: 60_000, fetchImpl: (async () => new Response("v3")) as unknown as typeof fetch };
    expect(await fetchText(url, { ...options, offline: true })).toBe("v1");
    expect(await fetchText(url, options)).toBe("v3");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
