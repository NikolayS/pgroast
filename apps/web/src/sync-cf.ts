#!/usr/bin/env bun
/**
 * Sync active / open PostgreSQL CommitFests from commitfest.postgresql.org into
 * public_entries (preserving all existing AI verdicts, scores, and opinions).
 *
 * Usage:
 *   bun run web:sync-cf                        # one-shot sync of all Open / In Progress CommitFests
 *   bun run web:sync-cf 62 63                  # sync specific CommitFest IDs
 *   bun run web:sync-cf --daemon --interval 30 # continuous daemon mode (default: 30 min)
 */

import { CF_BASE, parseArchive, parseList } from "../../../src/corpus/cf.ts";
import { loadWebConfig } from "./config.ts";
import { WebDatabase } from "./db.ts";

async function fetchHtml(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: { "User-Agent": "pgroast-web/0.5 (+https://pgroast.postgres.ai)" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return await res.text();
}

function parseCfCliArgs(argv: string[]): { cliIds: number[]; daemon: boolean; intervalMin: number } {
  const cliIds: number[] = [];
  let daemon = false;
  let intervalMin = 30;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--daemon") daemon = true;
    else if (a === "--interval" && argv[i + 1]) intervalMin = Math.max(5, Number(argv[++i]!) || 30);
    else {
      const n = Number(a);
      if (Number.isInteger(n) && n > 0) cliIds.push(n);
    }
  }
  return { cliIds, daemon, intervalMin };
}

async function syncOnce(db: WebDatabase, cliIds: number[]): Promise<{ cfIds: number[]; totalUpserted: number }> {
  const archHtml = await fetchHtml(`${CF_BASE}/archive/`);
  const allCfs = parseArchive(archHtml);
  const byId = new Map(allCfs.map((c) => [c.id, c]));

  let cfIds = cliIds;
  if (cfIds.length === 0) {
    const active = allCfs.filter((c) => /open|in progress/i.test(c.state || ""));
    // Include latest 1 closed non-draft CF for recent comparison alongside all Open / In Progress CFs
    const latestClosed = allCfs.filter((c) => /closed/i.test(c.state || "") && !/draft/i.test(c.name || "")).slice(-1);
    const latestTwo = allCfs.slice(-2);
    cfIds = Array.from(new Set([...latestClosed.map((c) => c.id), ...active.map((c) => c.id), ...latestTwo.map((c) => c.id)])).sort(
      (a, b) => a - b,
    );
  }

  let totalUpserted = 0;
  for (const id of cfIds) {
    const meta = byId.get(id);
    const html = await fetchHtml(`${CF_BASE}/${id}/`);
    const rows = parseList(html);
    const cfLabel = meta?.name || `CF #${id}`;
    const cfState = meta?.state || "";
    console.log(`[cf-sync] CommitFest #${id} (${cfLabel}, ${cfState || "unknown"}): parsed ${rows.length} patches`);

    const isClosedCf = /closed/i.test(cfState);
    for (const r of rows) {
      const isBug =
        r.tags.some((t) => /bug/i.test(t)) ||
        /\b(bug\s*#\d+|fix\b|crash|segfault|panic|leak|deadlock|race)\b/i.test(r.title);
      // Only let closed CFs fill missing public_entries without clobbering active CF statuses
      if (isClosedCf) {
        await db.ensurePublicEntryIfMissing({
          cf_id: r.id,
          title: r.title,
          status: r.status || "Needs review",
          authors: r.authors,
          reviewers: r.reviewers,
          committer: r.committer,
          kind: isBug ? "bugfix" : "feature",
        });
      } else {
        await db.upsertPublicEntry({
          cf_id: r.id,
          title: r.title,
          status: r.status || "Needs review",
          authors: r.authors,
          reviewers: r.reviewers,
          committer: r.committer,
          kind: isBug ? "bugfix" : "feature",
        });
      }
      totalUpserted++;
    }

    await db.syncCommitfestSnapshot(
      {
        id,
        name: cfLabel,
        state: cfState,
        startDate: meta?.start || "",
        endDate: meta?.end || "",
      },
      rows.map((r) => ({
        cf_id: r.id,
        status: r.status || "Needs review",
        hasHumanReviewers: Boolean((r.reviewers || "").trim() || (r.committer || "").trim()),
      })),
    );
  }
  console.log(JSON.stringify({ ok: true, at: new Date().toISOString(), cfIds, totalUpserted }));
  return { cfIds, totalUpserted };
}

async function main(): Promise<void> {
  const { cliIds, daemon, intervalMin } = parseCfCliArgs(process.argv.slice(2));
  const cfg = loadWebConfig();
  const db = await WebDatabase.create({ databaseUrl: cfg.databaseUrl });
  try {
    await syncOnce(db, cliIds);
    if (daemon) {
      console.log(`[cf-sync] Continuous daemon mode active — polling every ${intervalMin} min.`);
      for (;;) {
        await new Promise((r) => setTimeout(r, intervalMin * 60_000));
        try {
          await syncOnce(db, cliIds);
        } catch (err) {
          console.error(`[cf-sync] Daemon poll error: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  } finally {
    if (!daemon) await db.close();
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("sync-cf failed:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
