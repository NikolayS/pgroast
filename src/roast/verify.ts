// Real PostgreSQL verification harness for Medium and Dark roasts.
//
// - Medium: git apply in a pooled incremental worktree + meson compile + targeted meson test
//           + surrounding source context extraction from the patched tree.
// - Dark:   everything in Medium + boots a throwaway isolated patched PostgreSQL cluster
//           (Unix socket only, no TCP, ephemeral data dir) and executes LLM-proposed pure-SQL
//           adversarial stress tests & EXPLAIN (ANALYZE, BUFFERS) checks via psql, watching
//           the server log for crashes, TRAP assertions, PANICs, and unexpected behavior.
//
// Safety:
// - Never modifies the user's primary postgres checkout.
// - Uses an atomic lock per pooled worktree slot (~/.pgroast/verify-pool/slot-0..3).
// - Never runs LLM-generated shell commands — Dark live tests run pure SQL via psql only.
// - Always stops its own throwaway pg_ctl instance and deletes temp data/socket dirs in finally.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ProposalInput } from "../thread/types.ts";
import type { RoastLevel } from "./flavours.ts";
import type { LlmBackend } from "./llm.ts";
import { checkCode, codePacket, type CodeCheck } from "./code-check.ts";
import { mesonCounts, mesonPlan, requiresMultiNodeTopology, sqlSkipped } from "./test-plan.ts";
import type { JsonSchema } from "./schema.ts";

export interface LiveSqlCaseResult {
  name: string;
  category: string;
  sql: string;
  status: "pass" | "error" | "crash" | "timeout" | "skipped";
  durationMs: number;
  outputExcerpt: string;
  errorExcerpt: string;
}

export interface VerificationReport {
  level: RoastLevel;
  codeRead: boolean;
  codeFilesCount: number;
  codeHunksChars: number;
  pgRepoUsed: string | null;
  baseRef: string;
  gitApply: "clean" | "conflict" | "no_patch" | "skipped";
  applyDetail: string;
  mesonCompile: "pass" | "fail" | "skipped";
  compileDurationMs: number;
  compileDetail: string;
  testsStatus: "pass" | "fail" | "skipped";
  testsRun: number;
  testsPassed: number;
  testsFailed: number;
  testSuites: string[];
  testDetail: string;
  liveReproStatus: "pass" | "issue_found" | "crash" | "skipped";
  liveReproCases: LiveSqlCaseResult[];
  codeCheck?: CodeCheck;
  coverageNotes?: string[];
  surroundingContext: string;
  evidenceBadges: string[];
}

export const DARK_SQL_CASES_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    cases: {
      type: "array",
      minItems: 1,
      maxItems: 5,
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          category: { type: "string", enum: ["edge_case", "subxact_error", "explain_perf", "reproducer", "null_boundary"] },
          goal: { type: "string" },
          sql: { type: "string" },
        },
      },
    },
  },
};

interface DarkSqlPlan {
  cases: Array<{ name: string; category: string; goal: string; sql: string }>;
}

const POOL_ROOT = join(homedir(), ".pgroast", "verify-pool");
const MAX_SLOTS = 4;

export function detectLocalPgRepo(explicit?: string): string | null {
  const candidates = [
    explicit,
    process.env.PGROAST_PG_REPO,
    join(homedir(), "github", "postgres"),
    join(homedir(), "postgres"),
    join(homedir(), "work", "postgres"),
  ].filter((p): p is string => Boolean(p && p.trim()));
  for (const p of candidates) {
    const abs = resolve(p);
    if (existsSync(join(abs, ".git")) && existsSync(join(abs, "meson.build"))) {
      return abs;
    }
  }
  return null;
}

function runCmd(
  bin: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): { status: number; stdout: string; stderr: string; timedOut: boolean } {
  const res = spawnSync(bin, args, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    encoding: "utf8",
    timeout: opts.timeoutMs ?? 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const timedOut = Boolean(res.error && (res.error as NodeJS.ErrnoException).code === "ETIMEDOUT");
  return {
    status: res.status ?? (timedOut ? 124 : 1),
    stdout: res.stdout || "",
    stderr: res.stderr || "",
    timedOut,
  };
}

function resolveBaseRef(pgRepo: string): { ref: string; sha: string; fullSha: string } {
  // Prefer canonical master tracking refs before falling back to local HEAD so a topic branch HEAD
  // cannot accidentally masquerade as upstream master just because it has a newer commit timestamp.
  let best: { ref: string; sha: string; fullSha: string; ts: number } | null = null;
  for (const ref of ["upstream/master", "origin/master", "master"]) {
    const r = runCmd("git", ["-C", pgRepo, "show", "-s", "--format=%h %H %ct", ref], { timeoutMs: 5_000 });
    if (r.status !== 0) continue;
    const [sha = "", fullSha = "", tsRaw = "0"] = r.stdout.trim().split(/\s+/);
    const ts = Number(tsRaw) || 0;
    if (!best || ts > best.ts) {
      best = { ref, sha, fullSha, ts };
    }
  }
  if (best) return { ref: best.ref, sha: best.sha, fullSha: best.fullSha };
  const head = runCmd("git", ["-C", pgRepo, "show", "-s", "--format=%h %H", "HEAD"], { timeoutMs: 5_000 });
  if (head.status === 0) {
    const [sha = "", fullSha = ""] = head.stdout.trim().split(/\s+/);
    return { ref: "HEAD", sha, fullSha };
  }
  return { ref: "HEAD", sha: "", fullSha: "" };
}

function resetSlotWorktree(slotDir: string, commitRef: string): void {
  runCmd("git", ["-C", slotDir, "reset", "--hard", commitRef], { timeoutMs: 20_000 });
  runCmd("git", ["-C", slotDir, "clean", "-fdx", "-e", "build", "-e", "inst"], { timeoutMs: 20_000 });
}

function applyPatchSeriesCleanly(
  slotDir: string,
  baseCommit: string,
  baseLabel: string,
  rawPatchFiles: Array<{ attachment: { name: string }; rawText?: string }>,
  tmpPatchDir: string,
): { ok: boolean; alreadyApplied: boolean; errors: string[] } {
  const errors: string[] = [];
  let alreadyApplied = false;
  const appliedModes: Array<"--3way" | "--recount"> = [];

  for (let i = 0; i < rawPatchFiles.length; i++) {
    const pf = rawPatchFiles[i]!;
    const pFile = join(tmpPatchDir, `${String(i).padStart(2, "0")}-${pf.attachment.name.replace(/[^a-zA-Z0-9._-]/g, "_")}`);
    writeFileSync(pFile, pf.rawText!);

    // Check already-applied BEFORE --3way, because `git apply --3way` exits 0 with an empty diff
    // when a patch with index headers is already committed on baseCommit.
    const preRev = runCmd("git", ["-C", slotDir, "apply", "--reverse", "--check", pFile], { timeoutMs: 10_000 });
    if (preRev.status === 0) {
      alreadyApplied = true;
      errors.push(`${pf.attachment.name}: patch appears ALREADY APPLIED / committed on ${baseLabel}`);
      resetSlotWorktree(slotDir, baseCommit);
      return { ok: false, alreadyApplied, errors };
    }

    let usedMode: "--3way" | "--recount" = "--3way";
    let ap = runCmd("git", ["-C", slotDir, "apply", "--3way", pFile], { timeoutMs: 20_000 });
    if (ap.status !== 0) {
      // Clean up any conflict markers/index entries left by --3way before retrying with --recount,
      // replaying prior patches with the exact mode that succeeded for each one.
      resetSlotWorktree(slotDir, baseCommit);
      let reapplied = true;
      for (let j = 0; j < i; j++) {
        const prevFile = join(tmpPatchDir, `${String(j).padStart(2, "0")}-${rawPatchFiles[j]!.attachment.name.replace(/[^a-zA-Z0-9._-]/g, "_")}`);
        const prevMode = appliedModes[j] ?? "--3way";
        const rp = runCmd("git", ["-C", slotDir, "apply", prevMode, prevFile], { timeoutMs: 20_000 });
        if (rp.status !== 0) {
          reapplied = false;
          break;
        }
      }
      if (reapplied) {
        usedMode = "--recount";
        ap = runCmd("git", ["-C", slotDir, "apply", "--recount", pFile], { timeoutMs: 20_000 });
      }
    }
    if (ap.status !== 0) {
      const reason = (ap.stderr || ap.stdout).trim().split("\n").slice(0, 3).join(" | ").slice(0, 450);
      errors.push(`${pf.attachment.name}: ${reason}`);
      resetSlotWorktree(slotDir, baseCommit);
      return { ok: false, alreadyApplied: false, errors };
    }
    appliedModes.push(usedMode);
  }

  // Verify the patch series actually changed the worktree (guards against silent empty 3-way no-ops)
  const diffCheck = runCmd("git", ["-C", slotDir, "status", "--porcelain"], { timeoutMs: 10_000 });
  if (diffCheck.status === 0 && diffCheck.stdout.trim().length === 0) {
    errors.push(`Patch series produced no diff on ${baseLabel} (already applied or empty).`);
    return { ok: false, alreadyApplied: true, errors };
  }
  return { ok: true, alreadyApplied: false, errors: [] };
}

function isBackbranchPatchName(name: string): boolean {
  return /(?:^|[-_.])(?:REL_?\d+|PG(?:1[0-9])|backbranch|backport)(?:$|[-_.])/i.test(name);
}

function acquirePoolSlot(log: (m: string) => void): { slotDir: string; lockDir: string } | null {
  mkdirSync(POOL_ROOT, { recursive: true });
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    for (let i = 0; i < MAX_SLOTS; i++) {
      const slotDir = join(POOL_ROOT, `slot-${i}`);
      const lockDir = join(POOL_ROOT, `slot-${i}.lock`);
      try {
        mkdirSync(lockDir);
        writeFileSync(join(lockDir, "pid"), `${process.pid}\n`);
        return { slotDir, lockDir };
      } catch {
        // Reclaim stale lock older than 45 minutes or dead PID
        try {
          const st = statSync(lockDir);
          const pidFile = join(lockDir, "pid");
          let alive = true;
          if (existsSync(pidFile)) {
            const pid = Number(readFileSync(pidFile, "utf8").trim());
            if (pid > 0) {
              try {
                process.kill(pid, 0);
              } catch {
                alive = false;
              }
            }
          }
          if (!alive || Date.now() - st.mtimeMs > 45 * 60_000) {
            rmSync(lockDir, { recursive: true, force: true });
          }
        } catch {
          // ignore race
        }
      }
    }
    // Wait briefly before retrying slot acquisition
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
  }
  log("verify: all build pool slots busy after 90s; skipping compile/test");
  return null;
}

function releasePoolSlot(lockDir: string): void {
  try {
    rmSync(lockDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

export function selectTargetedMesonSuites(touchedFiles: string[]): string[] {
  const suites = new Set<string>();
  for (const f of touchedFiles) {
    const contribMatch = f.match(/^contrib\/([^/]+)\//);
    if (contribMatch?.[1]) {
      suites.add(contribMatch[1]);
      continue;
    }
    const modMatch = f.match(/^src\/test\/modules\/([^/]+)\//);
    if (modMatch?.[1]) {
      suites.add(modMatch[1]);
      continue;
    }
    const binMatch = f.match(/^src\/bin\/([^/]+)\//);
    if (binMatch?.[1]) {
      suites.add(binMatch[1]);
      continue;
    }
    if (f.startsWith("src/pl/plpgsql/")) {
      suites.add("plpgsql");
      continue;
    }
    if (f.startsWith("src/interfaces/libpq/")) {
      suites.add("libpq");
      continue;
    }
    if (f.startsWith("src/test/isolation/")) {
      suites.add("isolation");
      continue;
    }
  }
  if (suites.size === 0 && touchedFiles.some((f) => f.startsWith("src/backend/") || f.startsWith("src/include/"))) {
    suites.add("regress");
  }
  return Array.from(suites).slice(0, 3);
}

function extractSurroundingSourceContext(worktreeDir: string, touchedFiles: string[], maxTotalChars = 16_000): string {
  const parts: string[] = [];
  let total = 0;
  const codeFiles = touchedFiles.filter((f) => /\.(?:c|h)$/.test(f)).slice(0, 5);
  for (const rel of codeFiles) {
    if (total >= maxTotalChars) break;
    const full = join(worktreeDir, rel);
    if (!existsSync(full)) continue;
    // Get modified line numbers via git diff -U0
    const diff = runCmd("git", ["-C", worktreeDir, "diff", "-U0", "HEAD", "--", rel], { timeoutMs: 5_000 });
    const hunkStarts = Array.from(diff.stdout.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm))
      .map((m) => ({ start: Number(m[1]), len: Number(m[2] || 1) }))
      .slice(0, 3);
    if (hunkStarts.length === 0) continue;
    try {
      const fileLines = readFileSync(full, "utf8").split("\n");
      const snippets: string[] = [];
      for (const h of hunkStarts) {
        const s = Math.max(0, h.start - 18);
        const e = Math.min(fileLines.length, h.start + Math.min(h.len, 30) + 18);
        const body = fileLines
          .slice(s, e)
          .map((ln, idx) => `${String(s + idx + 1).padStart(5, " ")} | ${ln}`)
          .join("\n");
        snippets.push(body);
      }
      const block = `### Patched source context: ${rel}\n\`\`\`c\n${snippets.join("\n...\n")}\n\`\`\``;
      if (total + block.length > maxTotalChars) {
        parts.push(block.slice(0, maxTotalChars - total) + "\n[... truncated ...]");
        total = maxTotalChars;
      } else {
        parts.push(block);
        total += block.length;
      }
    } catch {
      // ignore read errors
    }
  }
  return parts.join("\n\n");
}

function buildEvidenceBadges(r: Omit<VerificationReport, "evidenceBadges">): string[] {
  const badges: string[] = [];
  if (r.codeRead) {
    badges.push(`Code Diff (${r.codeFilesCount} file${r.codeFilesCount === 1 ? "" : "s"})`);
  } else {
    badges.push("Thread + Precedents (no code read)");
  }
  if (r.gitApply === "clean") badges.push("git apply ✓");
  else if (r.gitApply === "conflict") badges.push("git apply ✗ conflict");
  else if (r.gitApply === "no_patch") badges.push("No patch attachment");

  if (r.mesonCompile === "pass") {
    const secs = Math.max(1, Math.round(r.compileDurationMs / 1000));
    badges.push(`meson compile ✓ (${secs}s)`);
  } else if (r.mesonCompile === "fail") {
    badges.push("meson compile ✗ failed");
  }

  if (r.testsStatus === "pass") {
    badges.push(`tests ✓ (${r.testsPassed}/${r.testsRun})`);
  } else if (r.testsStatus === "fail") {
    badges.push(r.testsFailed > 0 ? `tests ✗ (${r.testsFailed} failed)` : "tests ✗ (suite error)");
  }

  const skips = r.liveReproCases.filter(c => c.status === "skipped").length;
  if (skips) badges.push(`live SQL skipped (${skips}/${r.liveReproCases.length})`);
  if (r.liveReproStatus === "crash") {
    badges.push(`live SQL stress ✗ CRASH/ASSERT`);
  } else if (r.liveReproStatus === "issue_found") {
    badges.push(`live SQL stress ⚠ (${r.liveReproCases.length} cases)`);
  } else if (r.liveReproStatus === "pass" && !skips) {
    badges.push(`live SQL stress ✓ (${r.liveReproCases.length} cases)`);
  }
  return badges;
}

interface VerificationOptions {
  proposal: ProposalInput;
  level: RoastLevel;
  pgRepo?: string;
  focusPrompt?: string;
  backend?: LlmBackend;
  model?: string;
  log?: (msg: string) => void;
}

// Capture source while the patch is applied. Release the limited build slot
// before waiting for the independent reviewer, including when a build failed.
export async function runPatchVerification(opts: VerificationOptions): Promise<VerificationReport> {
  let packet: Record<string, string> = {};
  const report = await verifyInPool(opts, p => { packet = p; });
  if (Object.keys(packet).length && opts.backend && opts.model) {
    try {
      opts.log?.("verify: independent code check against parent and enclosing functions");
      report.codeCheck = await checkCode(opts.backend, opts.model, packet);
    } catch {
      (report.coverageNotes ??= []).push("Independent code check unavailable.");
    }
  }
  return report;
}

async function verifyInPool(opts: VerificationOptions, capture: (packet: Record<string, string>) => void): Promise<VerificationReport> {
  const log = opts.log ?? (() => {});
  const level = opts.level;
  const latestPatches = opts.proposal.patchProse
    .filter((pp) => pp.isLatest !== false)
    .sort((a, b) => a.attachment.name.localeCompare(b.attachment.name));

  const codeHunks = latestPatches.flatMap((pp) => pp.codeHunks ?? []);
  const codeFilesCount = new Set(codeHunks.map((h) => h.path)).size;
  const codeHunksChars = codeHunks.reduce((a, h) => a + h.text.length, 0);
  const touchedFiles = [...new Set(latestPatches.flatMap((pp) => pp.files))];

  const base: Omit<VerificationReport, "evidenceBadges"> = {
    level,
    codeRead: level !== "light" && codeHunks.length > 0,
    codeFilesCount,
    codeHunksChars,
    pgRepoUsed: null,
    baseRef: "",
    gitApply: "skipped",
    applyDetail: "",
    mesonCompile: "skipped",
    compileDurationMs: 0,
    compileDetail: "",
    testsStatus: "skipped",
    testsRun: 0,
    testsPassed: 0,
    testsFailed: 0,
    testSuites: [],
    testDetail: "",
    liveReproStatus: "skipped",
    liveReproCases: [],
    surroundingContext: "",
  };

  if (level === "light") {
    return { ...base, evidenceBadges: buildEvidenceBadges(base) };
  }

  const allRawPatchFiles = latestPatches.filter((pp) => Boolean(pp.rawText && pp.rawText.includes("diff --git")));
  if (allRawPatchFiles.length === 0) {
    base.gitApply = "no_patch";
    base.applyDetail = "No unified diff (.patch/.diff) attachment found in latest thread message.";
    return { ...base, evidenceBadges: buildEvidenceBadges(base) };
  }
  const masterOnlyPatches = allRawPatchFiles.filter((pp) => !isBackbranchPatchName(pp.attachment.name));
  const rawPatchFiles = masterOnlyPatches.length > 0 ? masterOnlyPatches : allRawPatchFiles;
  if (rawPatchFiles.length < allRawPatchFiles.length) {
    const skipped = allRawPatchFiles
      .filter((pp) => isBackbranchPatchName(pp.attachment.name))
      .map((pp) => pp.attachment.name)
      .join(", ");
    log(`verify: skipping backbranch patch(es) for master build: ${skipped}`);
  }

  const pgRepo = detectLocalPgRepo(opts.pgRepo);
  if (!pgRepo) {
    base.applyDetail = "No local PostgreSQL git repo configured (set PGROAST_PG_REPO to enable apply/build/test).";
    return { ...base, evidenceBadges: buildEvidenceBadges(base) };
  }
  base.pgRepoUsed = pgRepo;
  const resolvedBase = resolveBaseRef(pgRepo);
  const baseRef = resolvedBase.ref;
  const baseCommit = resolvedBase.fullSha || baseRef;
  const baseLabel = resolvedBase.sha ? `${baseRef} (${resolvedBase.sha})` : baseRef;
  base.baseRef = baseLabel;

  const mesonCheck = runCmd("which", ["meson"], { timeoutMs: 5_000 });
  const hasMeson = mesonCheck.status === 0;

  const slot = acquirePoolSlot(log);
  if (!slot) {
    base.applyDetail = "All verification build slots busy; code diff was still inspected.";
    return { ...base, evidenceBadges: buildEvidenceBadges(base) };
  }

  const { slotDir, lockDir } = slot;
  const buildDir = join(slotDir, "build");
  const instDir = join(slotDir, "inst");
  const tmpPatchDir = mkdtempSync(join(tmpdir(), "pgroast-patch-"));

  try {
    // 1. Ensure pooled isolated git worktree exists and is cleanly reset to immutable baseCommit
    //    (preserving build/ for fast incremental compiles without touching the primary checkout!)
    let needCreate = !existsSync(join(slotDir, ".git"));
    if (!needCreate) {
      const rst = runCmd("git", ["-C", slotDir, "reset", "--hard", baseCommit], { timeoutMs: 30_000 });
      if (rst.status !== 0) {
        log(`verify: worktree slot reset failed, pruning and recreating ${slotDir}...`);
        runCmd("git", ["-C", pgRepo, "worktree", "prune"], { timeoutMs: 15_000 });
        rmSync(slotDir, { recursive: true, force: true });
        needCreate = true;
      } else {
        runCmd("git", ["-C", slotDir, "clean", "-fdx", "-e", "build", "-e", "inst"], { timeoutMs: 30_000 });
      }
    }
    if (needCreate) {
      log(`verify: creating isolated git worktree at ${slotDir} @ ${baseLabel}...`);
      runCmd("git", ["-C", pgRepo, "worktree", "prune"], { timeoutMs: 15_000 });
      const wtAdd = runCmd("git", ["-C", pgRepo, "worktree", "add", "--detach", slotDir, baseCommit], { timeoutMs: 60_000 });
      if (wtAdd.status !== 0) {
        base.applyDetail = `Could not create worktree: ${(wtAdd.stderr || wtAdd.stdout).trim().slice(0, 300)}`;
        log(`verify: worktree creation FAILED: ${base.applyDetail}`);
        return { ...base, evidenceBadges: buildEvidenceBadges(base) };
      }
    } else {
      log(`verify: reusing isolated git worktree ${slotDir} @ ${baseLabel}`);
    }

    // 2. Apply all latest master patch attachments in filename order
    const appliedRes = applyPatchSeriesCleanly(slotDir, baseCommit, baseLabel, rawPatchFiles, tmpPatchDir);
    if (!appliedRes.ok) {
      base.gitApply = "conflict";
      base.applyDetail = appliedRes.errors.join("\n");
      log(
        appliedRes.alreadyApplied
          ? `verify: ALREADY APPLIED on ${baseLabel} (${appliedRes.errors[0]})`
          : `verify: git apply CONFLICT on ${baseLabel} (${appliedRes.errors[0]})`,
      );
      return { ...base, evidenceBadges: buildEvidenceBadges(base) };
    }

    base.gitApply = "clean";
    base.applyDetail = `Applied ${rawPatchFiles.length} patch file(s) cleanly onto ${baseLabel}.`;
    base.surroundingContext = extractSurroundingSourceContext(slotDir, touchedFiles);
    log(`verify: git apply clean (${rawPatchFiles.length} patch file(s)) on ${baseLabel}`);

    const notes: string[] = [];
    base.coverageNotes = notes;
    if (level === "dark" && opts.backend && !opts.backend.dryRun && opts.model) {
      capture(codePacket(slotDir, rawPatchFiles.flatMap(p => p.files)));
    }

    if (!hasMeson) {
      base.compileDetail = "meson not found on PATH; skipped build/test.";
      return { ...base, evidenceBadges: buildEvidenceBadges(base) };
    }

    // 3. Setup meson build directory once per slot (reused across patches for ~5-15s incremental compiles!)
    if (!existsSync(join(buildDir, "build.ninja"))) {
      log(`verify: running initial meson setup in ${buildDir} (one-time per slot)...`);
      const setup = runCmd(
        "meson",
        ["setup", buildDir, slotDir, `--prefix=${instDir}`, "-Dcassert=true", "-Dinjection_points=true", "-Ddebug=false", "-Doptimization=1", "-Ddocs=disabled"],
        { cwd: slotDir, timeoutMs: 120_000 },
      );
      if (setup.status !== 0) {
        base.mesonCompile = "fail";
        base.compileDetail = `meson setup failed: ${(setup.stderr || setup.stdout).slice(-600)}`;
        return { ...base, evidenceBadges: buildEvidenceBadges(base) };
      }
    }

    // 4. Incremental meson compile
    log(`verify: meson compile ...`);
    const tCompile = Date.now();
    const comp = runCmd("meson", ["compile", "-C", buildDir], { cwd: slotDir, timeoutMs: 300_000 });
    base.compileDurationMs = Date.now() - tCompile;
    if (comp.status !== 0) {
      base.mesonCompile = "fail";
      const errOut = `${comp.stderr}\n${comp.stdout}`.trim();
      const errLines = errOut
        .split("\n")
        .filter((l) => /error:|warning:|FAILED:|undefined symbol|ninja: build stopped/i.test(l))
        .slice(-18);
      base.compileDetail = (errLines.length ? errLines.join("\n") : errOut.slice(-900)).slice(0, 1200);
      log(`verify: meson compile FAILED (${Math.round(base.compileDurationMs / 1000)}s)`);
      return { ...base, evidenceBadges: buildEvidenceBadges(base) };
    }
    base.mesonCompile = "pass";
    base.compileDetail = `Compiled cleanly with -Dcassert=true in ${Math.round(base.compileDurationMs / 1000)}s.`;
    log(`verify: meson compile PASS (${Math.round(base.compileDurationMs / 1000)}s)`);

    // Setup jobs are prerequisites, never evidence of patch coverage. On macOS
    // initdb also needs libpq at the configured install path before setup.
    if (process.platform === "darwin") {
      const install = runCmd("meson", ["install", "-C", buildDir, "--no-rebuild", "--quiet"], { timeoutMs: 60_000 });
      if (install.status !== 0) notes.push("Install failed before Meson test setup.");
    }
    const appliedFiles = rawPatchFiles.flatMap(p => p.files);
    const listed = runCmd("meson", ["test", "-C", buildDir, "--list", "--no-rebuild"], { cwd: slotDir, timeoutMs: 15_000 });
    const plan = mesonPlan(appliedFiles, listed.stdout, selectTargetedMesonSuites(appliedFiles));
    if (plan.missing.length) notes.push("Unavailable TAP targets: " + plan.missing.join(", "));
    base.testSuites = plan.names;
    if (plan.names.length) {
      const runTests = (args: string[]) => runCmd("meson", ["test", "-C", buildDir, "--print-errorlogs", "--no-rebuild", ...args],
        { cwd: slotDir, timeoutMs: 240_000 });
      log(`verify: meson test (${plan.names.join(", ")}) ...`);
      if (plan.setup && runTests(["--suite", "setup"]).status !== 0) {
        notes.push("Meson setup failed. No patch tests ran.");
      } else {
        const tst = runTests(plan.args);
        const combined = tst.stdout + "\n" + tst.stderr;
        const { testsSkipped, ...counts } = mesonCounts(combined, tst.status);
        Object.assign(base, counts);
        if (testsSkipped) notes.push(`Meson skipped ${testsSkipped} test(s).`);
        if (!base.testsRun) notes.push("No passing or failing test results reported by Meson.");
        base.testDetail = base.testsStatus === "fail" ? combined.slice(-1400).trim() :
          `${base.testsPassed}/${base.testsRun} passed in ${plan.names.join(", ")}.`;
        log(`verify: ${base.testDetail.slice(0, 140)}`);
      }
    }

    // A single standalone primary cannot exercise multi-node replication/recovery paths.
    if (level === "dark" && requiresMultiNodeTopology(appliedFiles)) {
      notes.push("Standalone SQL skipped. Multi-node replication/recovery paths require primary+standby topology.");
    } else if (level === "dark" && opts.backend && !opts.backend.dryRun && opts.model) {
      await runDarkLiveSqlStress({
        base,
        slotDir,
        buildDir,
        instDir,
        proposal: opts.proposal,
        codeHunks,
        focusPrompt: opts.focusPrompt,
        backend: opts.backend,
        model: opts.model,
        log,
      });
    }

    return { ...base, evidenceBadges: buildEvidenceBadges(base) };
  } finally {
    try {
      rmSync(tmpPatchDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    // Always restore clean worktree so next run starts cleanly
    if (existsSync(join(slotDir, ".git"))) {
      runCmd("git", ["-C", slotDir, "reset", "--hard", baseRef], { timeoutMs: 20_000 });
      runCmd("git", ["-C", slotDir, "clean", "-fdx", "-e", "build", "-e", "inst"], { timeoutMs: 20_000 });
    }
    releasePoolSlot(lockDir);
  }
}

async function runDarkLiveSqlStress(args: {
  base: Omit<VerificationReport, "evidenceBadges">;
  slotDir: string;
  buildDir: string;
  instDir: string;
  proposal: ProposalInput;
  codeHunks: { path: string; text: string }[];
  focusPrompt?: string;
  backend: LlmBackend;
  model: string;
  log: (m: string) => void;
}): Promise<void> {
  const { base, buildDir, instDir, proposal, codeHunks, focusPrompt, backend, model, log } = args;

  const touchesServerCode = codeHunks.some((h) => /^(?:src\/backend\/|contrib\/|src\/include\/|src\/pl\/)/.test(h.path));
  if (codeHunks.length > 0 && !touchesServerCode) {
    log("verify(dark): patch modifies client/doc files only; skipping live SQL server stress cases");
    return;
  }

  // Install patched binaries into slot's isolated instDir (~2s)
  const instRes = runCmd("meson", ["install", "-C", buildDir, "--no-rebuild", "--quiet"], { timeoutMs: 60_000 });
  if (instRes.status !== 0) {
    log("verify(dark): meson install failed; skipping live SQL stress tests");
    return;
  }
  const initdbBin = join(instDir, "bin", "initdb");
  const pgCtlBin = join(instDir, "bin", "pg_ctl");
  const psqlBin = join(instDir, "bin", "psql");
  if (!existsSync(initdbBin) || !existsSync(pgCtlBin) || !existsSync(psqlBin)) {
    return;
  }

  // Ask LLM for 3-5 targeted pure-SQL adversarial test cases based on the actual code diff
  log("verify(dark): generating adversarial SQL stress tests against patched Postgres ...");
  const diffPreview = codeHunks
    .map((h) => `--- ${h.path} ---\n${h.text}`)
    .join("\n\n")
    .slice(0, 28_000);
  let plan: DarkSqlPlan;
  try {
    plan = await backend.complete<DarkSqlPlan>({
      label: "dark-sql-plan",
      model,
      system: [
        "You are a PostgreSQL kernel QA engineer designing pure-SQL adversarial tests to run against a freshly compiled patched PostgreSQL 20devel server.",
        "Return 3 to 5 self-contained SQL test scripts (standard SQL + EXPLAIN (ANALYZE, BUFFERS) + SAVEPOINT/ROLLBACK TO + NULL/edge-case/type/partition/error-path inputs).",
        "Rules:",
        "- Pure SQL only (no \\! shell escapes, no COPY PROGRAM, no filesystem paths).",
        "- Each case must set up its own temporary tables/objects or drop them cleanly.",
        "- Target the EXACT code paths modified in the patch diff below (reproduce the bug, test edge cases, boundary inputs, subtransaction aborts, or EXPLAIN plans).",
        "- Return JSON matching the schema only.",
      ].join("\n"),
      prompt: [
        `Patch title: ${proposal.cf?.title || proposal.thread.subject}`,
        `Touched files: ${codeHunks.map((h) => h.path).join(", ")}`,
        ...(focusPrompt?.trim()
          ? ["", "## Human Reviewer Steering Focus (prioritize SQL test cases targeting this)", focusPrompt.trim()]
          : []),
        "",
        "## Patch Code Diff",
        diffPreview,
        "",
        'Return JSON: { "cases": [{ "name": string, "category": "edge_case"|"subxact_error"|"explain_perf"|"reproducer"|"null_boundary", "goal": string, "sql": string }] }',
      ].join("\n"),
      schema: DARK_SQL_CASES_SCHEMA,
    });
  } catch (err) {
    log(`verify(dark): SQL plan generation failed (${err instanceof Error ? err.message.slice(0, 120) : err})`);
    return;
  }

  const tmpRun = mkdtempSync(join(tmpdir(), "pgroast-darkpg-"));
  const dataDir = join(tmpRun, "pgdata");
  const sockDir = join(tmpRun, "sock");
  const logFile = join(tmpRun, "postgres.log");
  mkdirSync(sockDir, { recursive: true });
  const port = 55000 + Math.floor(Math.random() * 4000);

  let started = false;
  try {
    const init = runCmd(initdbBin, ["-D", dataDir, "--no-sync", "--auth=trust", "-U", "postgres"], { timeoutMs: 45_000 });
    if (init.status !== 0) {
      log(`verify(dark): initdb failed: ${(init.stderr || init.stdout).slice(0, 200)}`);
      return;
    }
    const start = runCmd(
      pgCtlBin,
      [
        "-D",
        dataDir,
        "-l",
        logFile,
        "-w",
        "-o",
        `-p ${port} -k ${sockDir} -c listen_addresses='' -c fsync=off -c synchronous_commit=off`,
        "start",
      ],
      { timeoutMs: 30_000 },
    );
    if (start.status !== 0) {
      log(`verify(dark): pg_ctl start failed: ${(start.stderr || start.stdout).slice(0, 200)}`);
      return;
    }
    started = true;
    log(`verify(dark): booted throwaway patched PostgreSQL on socket port ${port}; running ${plan.cases.length} SQL stress case(s)...`);

    let anyCrash = false;
    let anyError = false;

    for (let i = 0; i < plan.cases.length; i++) {
      const c = plan.cases[i]!;
      // Strip any psql meta-commands that could touch shell/files (\!, \o, \i, \! etc.)
      const safeSql = c.sql
        .split("\n")
        .filter((ln) => !/^\s*\\[!oiswge]/i.test(ln))
        .join("\n");
      const sqlFile = join(tmpRun, `case-${i}.sql`);
      writeFileSync(sqlFile, `SET statement_timeout = '10s';\nSET lock_timeout = '5s';\n${safeSql}\n`);

      const t0 = Date.now();
      const r = runCmd(
        psqlBin,
        ["-h", sockDir, "-p", String(port), "-U", "postgres", "-d", "postgres", "-X", "-v", "ON_ERROR_STOP=0", "-f", sqlFile],
        { timeoutMs: 22_000 },
      );
      const dur = Date.now() - t0;
      const cleanStderr = r.stderr
        .split(tmpRun + "/")
        .join("")
        .replace(/\/(?:var\/folders|private\/var\/folders|tmp)\/[^\s:]*pgroast-darkpg-[A-Za-z0-9_-]+\//g, "");
      const pgLog = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
      const crashed =
        /TRAP:|PANIC:|segmentation fault|was terminated by signal|server closed the connection unexpectedly/i.test(
          `${cleanStderr}\n${pgLog}`,
        );
      const handledSubxact =
        c.category === "subxact_error" &&
        r.status === 0 &&
        /\bROLLBACK\s+TO\b/i.test(safeSql) &&
        !/current transaction is aborted/i.test(cleanStderr);
      let status: LiveSqlCaseResult["status"] = "pass";
      if (crashed) {
        status = "crash";
        anyCrash = true;
      } else if (r.timedOut) {
        status = "timeout";
        anyError = true;
      } else if ((/ERROR:/i.test(cleanStderr) || r.status !== 0) && !handledSubxact) {
        status = "error";
        anyError = true;
      } else if (sqlSkipped(cleanStderr) || sqlSkipped(r.stdout)) {
        status = "skipped";
      }
      base.liveReproCases.push({
        name: c.name.slice(0, 120),
        category: c.category,
        sql: safeSql.slice(0, 1500),
        status,
        durationMs: dur,
        outputExcerpt: r.stdout.trim().slice(0, 900),
        errorExcerpt: (crashed ? `${cleanStderr}\n${pgLog.slice(-600)}` : cleanStderr).trim().slice(0, 900),
      });
      log(`verify(dark):   case #${i + 1} "${c.name}" -> ${status} (${dur}ms)`);
      if (crashed) break;
    }

    base.liveReproStatus = anyCrash ? "crash" : anyError ? "issue_found" :
      base.liveReproCases.some(c => c.status === "pass") ? "pass" : "skipped";
  } finally {
    if (started) {
      runCmd(pgCtlBin, ["-D", dataDir, "-m", "immediate", "stop"], { timeoutMs: 15_000 });
    }
    try {
      rmSync(tmpRun, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export function renderVerificationForPrompt(v: VerificationReport): string {
  const lines: string[] = [
    `## Patch Verification & Code Evidence (${v.level.toUpperCase()} roast)`,
    `Badges: ${v.evidenceBadges.join(" | ")}`,
  ];
  if (v.gitApply !== "skipped") {
    lines.push(`- **git apply (${v.baseRef || "master"}):** ${v.gitApply.toUpperCase()} — ${v.applyDetail}`);
  }
  if (v.mesonCompile !== "skipped") {
    lines.push(`- **meson compile (-Dcassert=true):** ${v.mesonCompile.toUpperCase()} (${Math.round(v.compileDurationMs / 1000)}s) — ${v.compileDetail}`);
  }
  if (v.testsStatus !== "skipped") {
    lines.push(`- **meson test (${v.testSuites.join(", ")}):** ${v.testsStatus.toUpperCase()} (${v.testsPassed}/${v.testsRun} passed, ${v.testsFailed} failed)`);
    if (v.testsStatus === "fail" && v.testDetail) {
      lines.push(`\`\`\`\n${v.testDetail.slice(0, 1200)}\n\`\`\``);
    }
  }
  if (v.liveReproCases.length > 0) {
    lines.push(`- **Live patched PostgreSQL SQL stress tests (${v.liveReproStatus.toUpperCase()}):**`);
    for (const c of v.liveReproCases) {
      lines.push(`  - **[${c.status.toUpperCase()}] ${c.name} (${c.category}, ${c.durationMs}ms)**`);
      if (c.outputExcerpt) lines.push(`    Output:\n\`\`\`\n${c.outputExcerpt.slice(0, 500)}\n\`\`\``);
      if (c.errorExcerpt) lines.push(`    Errors/Logs:\n\`\`\`\n${c.errorExcerpt.slice(0, 600)}\n\`\`\``);
    }
  }
  for (const note of v.coverageNotes ?? []) lines.push("- Coverage: " + note);
  if (v.surroundingContext) {
    lines.push("", v.surroundingContext);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------
// Dual-build workspace session for Agentic Review Engine (patched + unpatched master baseline)

export interface DualBuildSession {
  pgRepo: string;
  baseRef: string;
  baseSha: string;
  slotDir: string;
  buildDir: string;
  /** Non-null ONLY when git apply, meson compile, AND meson install all succeeded for THIS patch. */
  patchedInstDir: string | null;
  patchedReady: boolean;
  masterInstDir: string | null;
  appliedFiles: string[];
  patchFiles: string[];
  gitApply: "clean" | "conflict" | "no_patch";
  applyDetail: string;
  mesonCompile: "pass" | "fail" | "skipped";
  compileDurationMs: number;
  compileDetail: string;
  testsStatus: "pass" | "fail" | "skipped";
  testsRun: number;
  testsPassed: number;
  testsFailed: number;
  testsSkipped: number;
  testSuites: string[];
  testDetail: string;
  coverageNotes: string[];
  cleanup: () => void;
}

function ensureInjectionPointsConfigured(buildDir: string, cwd: string, log: (m: string) => void): boolean {
  const optsPath = join(buildDir, "meson-info", "intro-buildoptions.json");
  if (!existsSync(optsPath)) return false;
  try {
    const opts = JSON.parse(readFileSync(optsPath, "utf8")) as Array<{ name?: string; value?: unknown }>;
    const ip = opts.find((o) => o.name === "injection_points");
    if (ip && ip.value === true) return true;
    if (ip && ip.value === false) {
      log(`verify: enabling -Dinjection_points=true on existing meson build ${buildDir}...`);
      const cfg = runCmd("meson", ["configure", buildDir, "-Dinjection_points=true"], { cwd, timeoutMs: 60_000 });
      return cfg.status === 0;
    }
    return false;
  } catch {
    return false;
  }
}

function acquireNamedLock(lockDir: string, timeoutMs = 60_000): boolean {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      mkdirSync(lockDir);
      writeFileSync(join(lockDir, "pid"), `${process.pid}\n`);
      return true;
    } catch {
      // Reclaim stale lock from dead PID or older than 45 minutes
      try {
        const st = statSync(lockDir);
        const pidFile = join(lockDir, "pid");
        let alive = true;
        if (existsSync(pidFile)) {
          const pid = Number(readFileSync(pidFile, "utf8").trim());
          if (pid > 0) {
            try {
              process.kill(pid, 0);
            } catch {
              alive = false;
            }
          }
        }
        if (!alive || Date.now() - st.mtimeMs > 45 * 60_000) {
          rmSync(lockDir, { recursive: true, force: true });
        }
      } catch {
        // ignore race
      }
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  }
  return false;
}

function ensureMasterBuild(
  pgRepo: string,
  baseCommit: string,
  baseSha: string,
  log: (m: string) => void,
): string | null {
  mkdirSync(POOL_ROOT, { recursive: true });
  const masterDir = join(POOL_ROOT, "master");
  const lockDir = join(POOL_ROOT, "master.lock");
  const buildDir = join(masterDir, "build");
  // Immutable per-SHA install directory so concurrent reviews on newer commits never overwrite
  // binaries out from under an active comparison.
  const shaKey = (baseSha || "head").replace(/[^a-zA-Z0-9_-]/g, "");
  const instDir = join(masterDir, `inst-${shaKey}`);
  const stampFile = join(instDir, ".pgroast-base-sha");
  const expectedStamp = baseSha ? `${baseSha}+ip1` : "";

  const isValidInstall = () =>
    Boolean(
      expectedStamp &&
        existsSync(join(instDir, "bin", "postgres")) &&
        existsSync(stampFile) &&
        readFileSync(stampFile, "utf8").trim() === expectedStamp,
    );

  // Fast path: already built at exact immutable baseSha with injection_points=true
  if (isValidInstall()) {
    log(`verify: reusing cached master baseline build (${baseSha})`);
    return instDir;
  }

  // Acquire master lock with stale-PID reclamation
  if (!acquireNamedLock(lockDir, 60_000)) {
    log("verify: master baseline lock busy; proceeding without master comparison build");
    return isValidInstall() ? instDir : null;
  }

  try {
    if (isValidInstall()) {
      return instDir;
    }

    let needCreate = !existsSync(join(masterDir, ".git"));
    if (!needCreate) {
      const rst = runCmd("git", ["-C", masterDir, "reset", "--hard", baseCommit], { timeoutMs: 30_000 });
      if (rst.status !== 0) {
        runCmd("git", ["-C", pgRepo, "worktree", "prune"], { timeoutMs: 15_000 });
        rmSync(masterDir, { recursive: true, force: true });
        needCreate = true;
      } else {
        runCmd("git", ["-C", masterDir, "clean", "-fdx", "-e", "build", "-e", "inst-*", "-e", "inst"], { timeoutMs: 30_000 });
      }
    }
    if (needCreate) {
      log(`verify: creating persistent master baseline worktree @ ${baseSha || baseCommit}...`);
      runCmd("git", ["-C", pgRepo, "worktree", "prune"], { timeoutMs: 15_000 });
      const wt = runCmd("git", ["-C", pgRepo, "worktree", "add", "--detach", masterDir, baseCommit], { timeoutMs: 60_000 });
      if (wt.status !== 0) return null;
    }
    let ipReady = false;
    if (!existsSync(join(buildDir, "build.ninja"))) {
      log("verify: configuring master baseline meson build (-Dcassert=true -Dinjection_points=true)...");
      const setup = runCmd(
        "meson",
        ["setup", buildDir, masterDir, `--prefix=${instDir}`, "-Dcassert=true", "-Dinjection_points=true", "-Ddebug=false", "-Doptimization=1", "-Ddocs=disabled"],
        { cwd: masterDir, timeoutMs: 180_000 },
      );
      if (setup.status !== 0) return null;
      ipReady = true;
    } else {
      ipReady = ensureInjectionPointsConfigured(buildDir, masterDir, log);
      runCmd("meson", ["configure", buildDir, `--prefix=${instDir}`], { cwd: masterDir, timeoutMs: 30_000 });
    }
    // Remove any stale stamp before installing
    try {
      rmSync(stampFile, { force: true });
    } catch {
      // ignore
    }
    log("verify: compiling & installing master baseline build...");
    const comp = runCmd("meson", ["compile", "-C", buildDir], { cwd: masterDir, timeoutMs: 300_000 });
    if (comp.status !== 0) return null;
    const inst = runCmd("meson", ["install", "-C", buildDir, "--no-rebuild", "--quiet"], { timeoutMs: 90_000 });
    if (inst.status !== 0) return null;
    if (expectedStamp && ipReady) writeFileSync(stampFile, `${expectedStamp}\n`, "utf8");
    return existsSync(join(instDir, "bin", "postgres")) ? instDir : null;
  } finally {
    releasePoolSlot(lockDir);
  }
}

/** Prepare an isolated patched Postgres worktree + installed patched binaries +
 * cached unpatched master baseline binaries. Caller MUST invoke session.cleanup() in finally! */
export function prepareDualBuild(opts: {
  proposal: ProposalInput;
  pgRepo?: string;
  withMasterBaseline?: boolean;
  runTests?: boolean;
  log?: (msg: string) => void;
}): DualBuildSession | null {
  const log = opts.log ?? (() => {});
  const pgRepo = detectLocalPgRepo(opts.pgRepo);
  if (!pgRepo) {
    log("verify: no local PostgreSQL git repo found (pass --pg-repo or set PGROAST_PG_REPO)");
    return null;
  }
  const latestPatches = opts.proposal.patchProse
    .filter((pp) => pp.isLatest !== false)
    .sort((a, b) => a.attachment.name.localeCompare(b.attachment.name));
  const allRaw = latestPatches.filter((pp) => Boolean(pp.rawText && pp.rawText.includes("diff --git")));
  const masterOnly = allRaw.filter((pp) => !isBackbranchPatchName(pp.attachment.name));
  const rawPatchFiles = masterOnly.length > 0 ? masterOnly : allRaw;

  const resolvedBase = resolveBaseRef(pgRepo);
  const baseRef = resolvedBase.ref;
  const baseSha = resolvedBase.sha;
  const baseCommit = resolvedBase.fullSha || baseRef;
  const baseLabel = baseSha ? `${baseRef} (${baseSha})` : baseRef;

  const slot = acquirePoolSlot(log);
  if (!slot) return null;
  const { slotDir, lockDir } = slot;
  const buildDir = join(slotDir, "build");
  const patchedInstDir = join(slotDir, "inst");
  const tmpPatchDir = mkdtempSync(join(tmpdir(), "pgroast-dual-"));
  const coverageNotes: string[] = [];

  const cleanup = () => {
    try {
      rmSync(tmpPatchDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    if (existsSync(join(slotDir, ".git"))) {
      resetSlotWorktree(slotDir, baseCommit);
    }
    releasePoolSlot(lockDir);
  };

  try {
    // 1. Reset pooled worktree to immutable baseCommit
    let needCreate = !existsSync(join(slotDir, ".git"));
    if (!needCreate) {
      const rst = runCmd("git", ["-C", slotDir, "reset", "--hard", baseCommit], { timeoutMs: 30_000 });
      if (rst.status !== 0) {
        runCmd("git", ["-C", pgRepo, "worktree", "prune"], { timeoutMs: 15_000 });
        rmSync(slotDir, { recursive: true, force: true });
        needCreate = true;
      } else {
        runCmd("git", ["-C", slotDir, "clean", "-fdx", "-e", "build", "-e", "inst"], { timeoutMs: 30_000 });
      }
    }
    if (needCreate) {
      runCmd("git", ["-C", pgRepo, "worktree", "prune"], { timeoutMs: 15_000 });
      const wtAdd = runCmd("git", ["-C", pgRepo, "worktree", "add", "--detach", slotDir, baseCommit], { timeoutMs: 60_000 });
      if (wtAdd.status !== 0) {
        cleanup();
        return null;
      }
    }

    const session: DualBuildSession = {
      pgRepo,
      baseRef,
      baseSha,
      slotDir,
      buildDir,
      patchedInstDir: null,
      patchedReady: false,
      masterInstDir: null,
      appliedFiles: [],
      patchFiles: rawPatchFiles.map((p) => p.attachment.name),
      gitApply: rawPatchFiles.length === 0 ? "no_patch" : "clean",
      applyDetail: "",
      mesonCompile: "skipped",
      compileDurationMs: 0,
      compileDetail: "",
      testsStatus: "skipped",
      testsRun: 0,
      testsPassed: 0,
      testsFailed: 0,
      testsSkipped: 0,
      testSuites: [],
      testDetail: "",
      coverageNotes,
      cleanup,
    };

    if (rawPatchFiles.length === 0) {
      session.applyDetail = "No unified diff (.patch/.diff) attachment found in latest thread message.";
      return session;
    }

    // 2. Apply patches cleanly onto immutable baseCommit
    const appliedRes = applyPatchSeriesCleanly(slotDir, baseCommit, baseLabel, rawPatchFiles, tmpPatchDir);
    if (!appliedRes.ok) {
      session.gitApply = "conflict";
      session.applyDetail = appliedRes.errors.join("\n");
      return session;
    }

    session.appliedFiles = [...new Set(rawPatchFiles.flatMap((p) => p.files))];
    session.applyDetail = `Applied ${rawPatchFiles.length} patch file(s) cleanly onto ${baseLabel}.`;
    log(`verify: ${session.applyDetail}`);

    // 3. Meson setup + compile + install patched build
    if (runCmd("which", ["meson"], { timeoutMs: 5_000 }).status !== 0) {
      session.compileDetail = "meson not found on PATH; skipped build/test.";
      return session;
    }

    if (!existsSync(join(buildDir, "build.ninja"))) {
      log(`verify: configuring patched meson build in ${buildDir}...`);
      const setup = runCmd(
        "meson",
        ["setup", buildDir, slotDir, `--prefix=${patchedInstDir}`, "-Dcassert=true", "-Dinjection_points=true", "-Ddebug=false", "-Doptimization=1", "-Ddocs=disabled"],
        { cwd: slotDir, timeoutMs: 180_000 },
      );
      if (setup.status !== 0) {
        session.mesonCompile = "fail";
        session.compileDetail = `meson setup failed: ${(setup.stderr || setup.stdout).slice(-600)}`;
        return session;
      }
    } else {
      ensureInjectionPointsConfigured(buildDir, slotDir, log);
    }

    const t0 = Date.now();
    const comp = runCmd("meson", ["compile", "-C", buildDir], { cwd: slotDir, timeoutMs: 300_000 });
    session.compileDurationMs = Date.now() - t0;
    if (comp.status !== 0) {
      session.mesonCompile = "fail";
      const errOut = `${comp.stderr}\n${comp.stdout}`.trim();
      const errLines = errOut.split("\n").filter((l) => /error:|warning:|FAILED:|undefined symbol|ninja: build stopped/i.test(l)).slice(-18);
      session.compileDetail = (errLines.length ? errLines.join("\n") : errOut.slice(-900)).slice(0, 1200);
      return session;
    }
    session.mesonCompile = "pass";
    session.compileDetail = `Compiled cleanly with -Dcassert=true in ${Math.round(session.compileDurationMs / 1000)}s.`;
    log(`verify: ${session.compileDetail}`);

    const inst = runCmd("meson", ["install", "-C", buildDir, "--no-rebuild", "--quiet"], { timeoutMs: 90_000 });
    if (inst.status !== 0) {
      coverageNotes.push("Patched meson install failed; live reproducers unavailable.");
    } else if (existsSync(join(patchedInstDir, "bin", "postgres"))) {
      session.patchedInstDir = patchedInstDir;
      session.patchedReady = true;
    }

    // 4. Targeted Meson tests (excluding setup jobs from pass count!)
    if (opts.runTests !== false) {
      const listed = runCmd("meson", ["test", "-C", buildDir, "--list", "--no-rebuild"], { cwd: slotDir, timeoutMs: 15_000 });
      const plan = mesonPlan(session.appliedFiles, listed.stdout, selectTargetedMesonSuites(session.appliedFiles));
      if (plan.missing.length) coverageNotes.push("Unavailable TAP targets: " + plan.missing.join(", "));
      session.testSuites = plan.names;
      if (plan.names.length) {
        const runTests = (args: string[]) =>
          runCmd("meson", ["test", "-C", buildDir, "--print-errorlogs", "--no-rebuild", ...args], { cwd: slotDir, timeoutMs: 240_000 });
        log(`verify: meson test (${plan.names.join(", ")}) ...`);
        if (plan.setup && runTests(["--suite", "setup"]).status !== 0) {
          coverageNotes.push("Meson setup failed. No patch tests ran.");
        } else {
          const tst = runTests(plan.args);
          const combined = tst.stdout + "\n" + tst.stderr;
          const counts = mesonCounts(combined, tst.status);
          session.testsPassed = counts.testsPassed;
          session.testsFailed = counts.testsFailed;
          session.testsRun = counts.testsRun;
          session.testsStatus = counts.testsStatus;
          session.testsSkipped = counts.testsSkipped;
          if (counts.testsSkipped) coverageNotes.push(`Meson skipped ${counts.testsSkipped} test(s).`);
          if (!counts.testsRun) coverageNotes.push("No passing or failing test results reported by Meson.");
          session.testDetail =
            counts.testsStatus === "fail"
              ? combined.slice(-1400).trim()
              : `${counts.testsPassed}/${counts.testsRun} passed in ${plan.names.join(", ")}.`;
          log(`verify: ${session.testDetail.slice(0, 140)}`);
        }
      }
    }

    // 5. Ensure unpatched master baseline build is cached & ready for patched-vs-master repros
    if (opts.withMasterBaseline !== false) {
      session.masterInstDir = ensureMasterBuild(pgRepo, baseCommit, baseSha, log);
      if (!session.masterInstDir) {
        coverageNotes.push("Unpatched master baseline build unavailable; reproducers run on patched build only.");
      }
    }

    return session;
  } catch (err) {
    cleanup();
    throw err;
  }
}
