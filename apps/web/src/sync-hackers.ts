#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadWebConfig } from "./config.ts";
import { WebDatabase } from "./db.ts";
import { syncHackersToDb } from "./hackers.ts";

function parseCliArgs(argv: string[]) {
  let repo = process.env.PGROAST_POSTGRES_REPO || "";
  let ref = "HEAD";
  let doFetch = false;
  let noFetch = false;
  let fetchContributors = true;
  let since = "";
  let maxCount = 0;
  let daemon = false;
  let intervalMin = 30;
  let force = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--repo" && argv[i + 1]) repo = argv[++i]!;
    else if (a === "--ref" && argv[i + 1]) ref = argv[++i]!;
    else if (a === "--fetch") doFetch = true;
    else if (a === "--no-fetch") noFetch = true;
    else if (a === "--no-contributors") fetchContributors = false;
    else if (a === "--since" && argv[i + 1]) since = argv[++i]!;
    else if (a === "--max" && argv[i + 1]) maxCount = Number(argv[++i]!) || 0;
    else if (a === "--daemon") daemon = true;
    else if (a === "--interval" && argv[i + 1]) intervalMin = Math.max(10, Number(argv[++i]!) || 30);
    else if (a === "--force") force = true;
  }

  if (daemon && !noFetch) doFetch = true;

  if (!repo) {
    const candidates = [
      join(homedir(), "github", "postgres"),
      join(homedir(), "postgres"),
      join(homedir(), "work", "postgres"),
    ];
    repo = candidates.find((p) => existsSync(join(p, ".git"))) || "";
  }
  return { repo, ref, doFetch, fetchContributors, since, maxCount, daemon, intervalMin, force };
}

function fetchLatestRef(repo: string, defaultRef: string): string {
  console.log(`[hackers-sync] Fetching upstream master in ${repo}…`);
  const f = spawnSync("git", ["-C", repo, "fetch", "upstream", "master"], { stdio: "inherit" });
  if (f.status === 0) return "upstream/master";
  const f2 = spawnSync("git", ["-C", repo, "fetch", "origin", "master"], { stdio: "inherit" });
  if (f2.status === 0) return "origin/master";
  return defaultRef;
}

function resolveGitSha(repo: string, ref: string): string {
  const r = spawnSync("git", ["-C", repo, "rev-parse", ref], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "";
}

const args = parseCliArgs(process.argv.slice(2));
if (!args.repo || !existsSync(join(args.repo, ".git"))) {
  console.error("Error: Postgres git repo not found. Pass --repo /path/to/postgres or set PGROAST_POSTGRES_REPO.");
  process.exit(1);
}

const cfg = loadWebConfig();
const db = await WebDatabase.create({ databaseUrl: cfg.databaseUrl });

let lastKnownSha = "";
const seedLastKnownSha = async () => {
  try {
    const rows = (await db.sql.unsafe(
      `SELECT sha FROM ${db.t("pg_commits")} ORDER BY committed_at DESC LIMIT 1`,
    )) as Array<{ sha: string }>;
    if (rows[0]?.sha) lastKnownSha = rows[0].sha;
  } catch {
    // ignore if table is empty
  }
};

const runOnce = async (forceSync: boolean) => {
  const effectiveRef = args.doFetch ? fetchLatestRef(args.repo, args.ref) : args.ref;
  const tipSha = resolveGitSha(args.repo, effectiveRef);
  if (!forceSync && tipSha && lastKnownSha && tipSha === lastKnownSha) {
    console.log(
      JSON.stringify({
        ok: true,
        at: new Date().toISOString(),
        skipped: true,
        reason: "no_new_commits",
        tipSha: tipSha.slice(0, 12),
      }),
    );
    return;
  }
  const result = await syncHackersToDb(db, {
    repoPath: args.repo,
    ref: effectiveRef,
    since: args.since || undefined,
    maxCount: args.maxCount || undefined,
    fetchContributors: args.fetchContributors,
  });
  if (tipSha) lastKnownSha = tipSha;
  console.log(JSON.stringify({ ok: true, at: new Date().toISOString(), tipSha: tipSha.slice(0, 12), ...result }));
};

try {
  await seedLastKnownSha();
  await runOnce(args.force || !args.daemon);
  if (args.daemon) {
    console.log(`[hackers-sync] Continuous daemon mode active — polling every ${args.intervalMin} min.`);
    for (;;) {
      await new Promise((r) => setTimeout(r, args.intervalMin * 60_000));
      try {
        await runOnce(false);
      } catch (err) {
        console.error(`[hackers-sync] Daemon poll error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
} finally {
  if (!args.daemon) await db.close();
}
