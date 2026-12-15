import { slotSyncTouched } from "./code-check.ts";

/** Meson lists each test as "suite - project:test". Never count tmp_install,
 * install_test_files or initdb_cache as tests of the patch. */
export function mesonPlan(files: string[], listed: string, fallback: string[]) {
  const tests = new Map<string, string>();
  for (const line of listed.split("\n")) {
    const m = /^([\w.-]+)\s+-\s+(?:[\w.-]+:)?([\w./-]+)/.exec(line);
    if (m) tests.set(m[2]!, m[1]!);
  }
  const wanted = new Set<string>();
  for (const file of files) {
    const tap = /^src\/test\/([\w-]+)\/t\/(\d+_[\w-]+)\.pl$/.exec(file);
    if (tap) wanted.add(tap[1] + "/" + tap[2]);
  }
  if (slotSyncTouched(files)) {
    const name = [...tests.keys()].find(n => /^recovery\/\d+_standby_failover_slots_sync$/.test(n));
    wanted.add(name ?? "recovery/*_standby_failover_slots_sync");
  }
  const missing = [...wanted].filter(name => !tests.has(name));
  const selected = [...wanted].filter(name => tests.has(name));
  // Positional names and --suite would intersect. Expand explicit suites
  // to names so selecting a TAP test still covers other touched components.
  if (selected.length) {
    for (const [name, suite] of tests) {
      if (suite !== "regress" && fallback.includes(suite) && !wanted.has(name)) selected.push(name);
    }
  }
  const suites = new Set(tests.values());
  const names = selected.length ? selected : fallback.filter(s => !tests.size || suites.has(s));
  if (!names.length && !wanted.size && suites.has("regress")) names.push("regress");
  return {
    names, missing, setup: suites.has("setup"),
    args: selected.length ? selected : names.flatMap(s => ["--suite", s]),
  };
}

export function mesonCounts(output: string, status: number) {
  const rows = output.split("Summary of Failures:")[0]!.split("\n").filter(line => /^\s*\d+\/\d+\s+/.test(line) &&
    !/\bsetup\s+-\s+|postgresql:setup\b/.test(line));
  const testsPassed = rows.filter(line => /\sOK\s+\d+(?:\.\d+)?s\b/.test(line)).length;
  const failures = rows.filter(line => /\s(?:FAIL|ERROR|TIMEOUT|UNEXPECTEDPASS)\s/.test(line)).length;
  const testsSkipped = rows.filter(line => /\sSKIP\s/.test(line)).length;
  const testsFailed = Math.max(failures, status !== 0 ? 1 : 0);
  const testsRun = testsPassed + testsFailed;
  const testsStatus = testsFailed ? "fail" : testsPassed ? "pass" : "skipped";
  return { testsPassed, testsFailed, testsRun, testsStatus, testsSkipped } as const;
}

export function sqlSkipped(log: string): boolean {
  return /(?:^|\n)(?:[^\n]*?\b(?:NOTICE|WARNING|INFO):\s*)?\s*(?:skip(?:ped|ping)?(?:\b|:)|#\s*skip\b)/i.test(log);
}
