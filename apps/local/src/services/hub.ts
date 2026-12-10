import type { AppDatabase } from "../db.ts";
import type { AppSettings, RoastJson, RoastRunRecord } from "../types.ts";
import { publicConfidentialityCheck } from "./gates.ts";
import { buildShortlistAndTop50, classifyEntryKind, detectProductionSignal, extractWorkaroundFinding } from "./shortlist.ts";
import { buildStatsReport } from "./stats.ts";

function buildRichMarkdownFromLocalRoast(roast: RoastJson): string {
  const parts: string[] = [];
  if (roast.verdict_reasoning?.trim()) {
    parts.push(`### Verdict Reasoning\n\n${roast.verdict_reasoning.trim()}`);
  }
  const objs = roast.objections || [];
  if (objs.length > 0) {
    const oLines: string[] = [`### Key Objections (${objs.length})`];
    objs.slice(0, 8).forEach((o, idx) => {
      const nov = o.novelty === "open_in_thread" ? "open in thread" : o.novelty === "revisits_precedent" ? "revisits precedent" : "new";
      oLines.push(`**${idx + 1}. ${o.title}** \`[${o.severity || "moderate"} · ${nov}]\``);
      if (o.failure_scenario?.trim()) oLines.push(o.failure_scenario.trim());
      if (o.argument?.trim()) oLines.push(o.argument.trim());
      if (o.author_must_show?.trim()) oLines.push(`*Author must show:* ${o.author_must_show.trim()}`);
      oLines.push("");
    });
    parts.push(oLines.join("\n").trim());
  }
  const qs = (roast.questions || []).filter((q) => q && q.trim());
  if (qs.length > 0) {
    parts.push(`### Questions for the Author\n\n${qs.slice(0, 5).map((q, i) => `${i + 1}. ${q.trim()}`).join("\n")}`);
  }
  return parts.join("\n\n").slice(0, 15_600).trim();
}

const HUB_FETCH_TIMEOUT_MS = 15_000;

export async function buildHubCfAccessHeaders(db: AppDatabase): Promise<Record<string, string>> {
  const cf = await db.getHubCfAccessDecrypted();
  const clientId = cf.clientId || (process.env.PGROAST_CF_ACCESS_CLIENT_ID || process.env.CF_ACCESS_CLIENT_ID || "").trim();
  const clientSecret =
    cf.clientSecret || (process.env.PGROAST_CF_ACCESS_CLIENT_SECRET || process.env.CF_ACCESS_CLIENT_SECRET || "").trim();
  const headers: Record<string, string> = {};
  if (clientId && clientSecret) {
    headers["CF-Access-Client-Id"] = clientId;
    headers["CF-Access-Client-Secret"] = clientSecret;
  }
  const jwt = (process.env.PGROAST_CF_ACCESS_JWT || process.env.CF_ACCESS_JWT || "").trim();
  if (jwt) headers["cf-access-jwt-assertion"] = jwt;
  return headers;
}

async function readSafeJson<T>(res: Response): Promise<T & { error?: string }> {
  const text = await res.text();
  const wwwAuth = (res.headers.get("www-authenticate") || "").toLowerCase();
  const loc = (res.headers.get("location") || "").toLowerCase();
  const finalUrl = (res.url || "").toLowerCase();
  if (
    wwwAuth.includes("cloudflare-access") ||
    loc.includes("cloudflareaccess.com") ||
    finalUrl.includes("cloudflareaccess.com") ||
    (/cloudflare\s*access/i.test(text) && /<html|<!doctype/i.test(text))
  ) {
    return {
      error:
        "Public Companion is behind Cloudflare Access. Add your CF-Access-Client-Id and CF-Access-Client-Secret in Settings -> Public Companion Hub.",
    } as T & { error?: string };
  }
  if (!text.trim()) return {} as T & { error?: string };
  try {
    return JSON.parse(text) as T & { error?: string };
  } catch {
    return { error: `Unexpected non-JSON response (HTTP ${res.status}): ${text.slice(0, 140)}` } as T & { error?: string };
  }
}

function resolveHubBase(settings: AppSettings, overrideUrl?: string): string {
  const raw = (overrideUrl || settings.publicHubUrl || "").trim().replace(/\/$/, "");
  if (!raw) {
    throw new Error("Public Companion URL is not configured. Set it in Settings -> Public Companion Hub (e.g. https://pgroast.dev).");
  }
  if (!/^https?:\/\//i.test(raw)) {
    throw new Error(`Public Companion URL must start with http:// or https:// (got "${raw}").`);
  }
  return raw;
}

export interface HubEntryRemoteStatus {
  ok: boolean;
  cfId: number;
  hubUrl: string;
  patchUrl: string;
  remoteOpinionCount: number;
  latestRemoteVerdict: string;
  latestRemoteLevel: string;
  error?: string;
}

export async function checkHubEntryStatus(
  db: AppDatabase,
  settings: AppSettings,
  cfId: number,
): Promise<HubEntryRemoteStatus> {
  let hubBase = "https://pgroast.dev";
  try {
    hubBase = resolveHubBase(settings);
  } catch {
    // fallback default
  }
  const patchUrl = `${hubBase}/patch/${cfId}`;
  try {
    const cfHeaders = await buildHubCfAccessHeaders(db);
    const res = await fetch(`${hubBase}/api/v1/entries/${cfId}`, {
      headers: { Accept: "application/json", ...cfHeaders },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      return { ok: false, cfId, hubUrl: hubBase, patchUrl, remoteOpinionCount: 0, latestRemoteVerdict: "", latestRemoteLevel: "", error: `HTTP ${res.status}` };
    }
    const data = await readSafeJson<{
      opinions?: Array<{ verdict?: string; roast_level?: string }>;
    }>(res);
    const ops = data.opinions ?? [];
    return {
      ok: true,
      cfId,
      hubUrl: hubBase,
      patchUrl,
      remoteOpinionCount: ops.length,
      latestRemoteVerdict: ops[0]?.verdict || "",
      latestRemoteLevel: ops[0]?.roast_level || "",
    };
  } catch (err) {
    return {
      ok: false,
      cfId,
      hubUrl: hubBase,
      patchUrl,
      remoteOpinionCount: 0,
      latestRemoteVerdict: "",
      latestRemoteLevel: "",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function publishOpinionToHub(
  db: AppDatabase,
  settings: AppSettings,
  input: {
    cfId: number;
    backend?: string;
    roastLevel?: string;
    roastFlavour?: string;
    verdict: string;
    confidence?: string;
    summary?: string;
    useFullRoast?: boolean;
    unpublished?: boolean;
    patchRef?: string;
    confirm: boolean;
  },
): Promise<{ ok: true; opinion: unknown; hubUrl: string }> {
  if (!input.confirm) {
    await db.logAudit("hub_publish_opinion", `cf:${input.cfId}`, { reason: "confirm=true required" }, "blocked");
    throw new Error("Explicit confirmation (confirm: true) is required before publishing to the public companion.");
  }
  const hubBase = resolveHubBase(settings);
  const token = await db.getHubTokenDecrypted();
  if (!token) {
    throw new Error("No publish-only token configured. Sign in via Settings -> Frontoffice Connection.");
  }

  const entry = await db.getEntry(input.cfId);
  let resolvedSummary = (input.summary || "").trim();
  const extraModels: Record<string, string> = {};
  if (input.useFullRoast && entry?.roast_json) {
    try {
      const parsed = JSON.parse(entry.roast_json) as RoastJson & { verification?: { evidenceBadges?: string[] } };
      const rich = buildRichMarkdownFromLocalRoast(parsed);
      if (rich) resolvedSummary = rich;
      if (parsed.verification?.evidenceBadges?.length) {
        extraModels.evidence = parsed.verification.evidenceBadges.join(" | ");
      }
    } catch {
      // keep manual summary
    }
  }
  const isUnpublished = Boolean(input.unpublished || input.patchRef?.trim());
  const cleanPatchRef = (input.patchRef || "").trim().slice(0, 160);
  if (isUnpublished) {
    extraModels.unpublished = "true";
    if (cleanPatchRef) extraModels.patch_ref = cleanPatchRef;
    if (!/^\s*(?:\*\*)?\[UNPUBLISHED PATCH\]/i.test(resolvedSummary)) {
      resolvedSummary = `**[UNPUBLISHED PATCH]**${cleanPatchRef ? ` (${cleanPatchRef})` : ""} This roast reviewed a local or fork branch rather than a patch version posted to CommitFest/pgsql-hackers.\n\n${resolvedSummary}`.slice(0, 16_000);
    }
  }
  const payload = {
    cf_id: input.cfId,
    entry: entry
      ? {
          cf_id: entry.cf_id,
          title: entry.title,
          status: entry.status,
          topic: entry.topic,
          authors: entry.authors,
          reviewers: entry.reviewers,
          committer: entry.committer,
          thread_url: entry.thread_url,
          verdict: input.verdict,
          confidence: input.confidence || entry.confidence,
          recommended_score: entry.recommended_score,
        }
      : undefined,
    backend: (input.backend || "ai-harness").trim(),
    roast_level: (input.roastLevel || "medium").trim(),
    roast_flavour: (input.roastFlavour || "default").trim(),
    ...(Object.keys(extraModels).length > 0 ? { models: extraModels, models_json: JSON.stringify(extraModels) } : {}),
    verdict: input.verdict.trim(),
    confidence: input.confidence || "medium",
    summary: resolvedSummary,
  };

  // Check prose/entry with full confidentiality gate; validate backend tag separately so
  // public backend names (claude, codex, gemini, grok, dual) work while internal codenames remain blocked.
  const INTERNAL_BACKEND_RE = /\b(?:mythos|fable|neon|astra|antigravity|sol|daybreak)\b|\/(?:Users|home)\//i;
  if (INTERNAL_BACKEND_RE.test(payload.backend)) {
    const msg = `Internal model codename or local path detected in backend ("${payload.backend}")`;
    await db.logAudit("hub_publish_opinion", `cf:${input.cfId}`, { blocked: true, msgs: msg }, "blocked");
    throw new Error(`Public-Confidentiality HARD BLOCK: ${msg}`);
  }
  const gate = publicConfidentialityCheck(
    JSON.stringify({
      entry: payload.entry,
      roast_level: payload.roast_level,
      roast_flavour: payload.roast_flavour,
      verdict: payload.verdict,
      summary: payload.summary,
    }),
  );
  if (gate.blocking) {
    const msgs = gate.issues.map((i) => i.message).join(" | ");
    await db.logAudit("hub_publish_opinion", `cf:${input.cfId}`, { blocked: true, msgs }, "blocked");
    throw new Error(`Public-Confidentiality HARD BLOCK: ${msgs}`);
  }

  const cfHeaders = await buildHubCfAccessHeaders(db);
  const res = await fetch(`${hubBase}/api/v1/publish/opinion`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...cfHeaders,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(HUB_FETCH_TIMEOUT_MS),
  });
  const data = await readSafeJson<{ opinion?: unknown }>(res);
  if (!res.ok) {
    await db.logAudit("hub_publish_opinion", `cf:${input.cfId}`, { error: data.error || res.status }, "error");
    throw new Error(data.error || `Public companion returned HTTP ${res.status}`);
  }

  await db.logAudit("hub_publish_opinion", `cf:${input.cfId}`, { hubBase, verdict: input.verdict });
  return { ok: true, opinion: data.opinion, hubUrl: hubBase };
}

export async function pullOpinionsFromHub(
  db: AppDatabase,
  settings: AppSettings,
  cfId: number,
): Promise<{ imported: number; totalRemote: number; hubUrl: string }> {
  const hubBase = resolveHubBase(settings);
  const cfHeaders = await buildHubCfAccessHeaders(db);
  const res = await fetch(`${hubBase}/api/v1/entries/${cfId}/opinions`, {
    headers: { Accept: "application/json", ...cfHeaders },
    signal: AbortSignal.timeout(HUB_FETCH_TIMEOUT_MS),
  });
  const data = await readSafeJson<{
    opinions?: Array<{
      contributor_name: string;
      contributor_handle: string;
      contributor_provider: "github" | "google" | "local";
      contributor_avatar?: string;
      backend: string;
      roast_level?: string;
      roast_flavour?: string;
      models_json?: string;
      verdict: string;
      confidence?: string;
      summary?: string;
      created_at?: string;
    }>;
  }>(res);
  if (!res.ok) {
    throw new Error(data.error || `Public companion returned HTTP ${res.status}`);
  }

  const remote = data.opinions ?? [];
  const existing = await db.listRoastRuns(cfId);
  const sig = (
    r: Pick<
      RoastRunRecord,
      "contributor_handle" | "verdict" | "backend" | "roast_level" | "roast_flavour" | "created_at"
    >,
  ) =>
    `${r.contributor_handle}|${r.verdict}|${r.backend}|${r.roast_level || "medium"}|${r.roast_flavour || "default"}|${(r.created_at || "").slice(0, 16)}`;
  const existingSet = new Set(existing.map(sig));

  let imported = 0;
  for (const r of remote) {
    const level = r.roast_level || "medium";
    const flavour = r.roast_flavour || "default";
    const key = `${r.contributor_handle}|${r.verdict}|${r.backend}|${level}|${flavour}|${(r.created_at || "").slice(0, 16)}`;
    if (existingSet.has(key)) continue;
    await db.addExternalOpinion({
      cfId,
      backend: r.backend || "external",
      roastLevel: level,
      roastFlavour: flavour,
      models: r.models_json || "{}",
      verdict: r.verdict,
      confidence: r.confidence || "medium",
      summaryTxt: r.summary || "",
      contributorName: r.contributor_name || r.contributor_handle,
      contributorHandle: r.contributor_handle,
      contributorProvider: r.contributor_provider === "google" ? "google" : r.contributor_provider === "github" ? "github" : "local",
      contributorAvatar: r.contributor_avatar || "",
      createdAt: r.created_at,
    });
    existingSet.add(key);
    imported++;
  }

  await db.logAudit("hub_pull_opinions", `cf:${cfId}`, { hubBase, imported, totalRemote: remote.length });
  return { imported, totalRemote: remote.length, hubUrl: hubBase };
}

export async function publishBriefToHub(
  db: AppDatabase,
  settings: AppSettings,
  input: {
    slug?: string;
    title?: string;
    commitfestLabel?: string;
    topN?: number;
    rejectN?: number;
    confirm: boolean;
  },
): Promise<{ ok: true; brief: Record<string, unknown>; hubUrl: string }> {
  if (!input.confirm) {
    await db.logAudit("hub_publish_brief", input.slug || "brief", { reason: "confirm=true required" }, "blocked");
    throw new Error("Explicit confirmation (confirm: true) is required before publishing a CommitFest brief.");
  }
  const hubBase = resolveHubBase(settings);
  const token = await db.getHubTokenDecrypted();
  if (!token) {
    throw new Error("No publish-only token configured. Set it in Settings -> Public Companion Hub.");
  }

  const [sl, stats, allEntries] = await Promise.all([
    buildShortlistAndTop50(db, { topN: input.topN ?? 40, rejectN: input.rejectN ?? 50, includeExperts: true }),
    buildStatsReport(db),
    db.getAllEntriesForStats(),
  ]);

  // Sanitize entries strictly — NEVER include private notes, tags, or raw local fields!
  const cleanEntries = allEntries.map((e) => {
    let roast: RoastJson | null = null;
    if (e.roast_json) {
      try { roast = JSON.parse(e.roast_json) as RoastJson; } catch { roast = null; }
    }
    const kind = classifyEntryKind(e.title, roast);
    const prod = detectProductionSignal(e.title, roast);
    const wa = extractWorkaroundFinding(roast);
    return {
      cf_id: e.cf_id,
      title: e.title,
      status: e.status,
      topic: e.topic,
      authors: e.authors,
      reviewers: e.reviewers,
      committer: e.committer,
      thread_url: e.thread_url,
      verdict: e.verdict || "UNROASTED",
      confidence: e.confidence,
      kind,
      seen_in_production: prod.seen,
      workaround: wa,
      recommended_score: e.recommended_score,
    };
  });

  // Strip local-only triage counts from published stats
  const publicStats = {
    generatedAt: stats.generatedAt,
    totals: stats.totals,
    verdicts: stats.verdicts,
    statusMatrix: stats.statusMatrix,
    novelty: stats.novelty,
    cfbot: stats.cfbot,
    topTopics: stats.topTopics,
    leaderboards: stats.leaderboards,
    rfcNoCommitter: stats.rfcNoCommitter,
  };

  const payload = {
    slug: input.slug?.trim() || `commitfest-${new Date().toISOString().slice(0, 10)}`,
    title: input.title?.trim() || `PostgreSQL CommitFest Triage Brief (${new Date().toISOString().slice(0, 10)})`,
    commitfestLabel: input.commitfestLabel?.trim() || "PG20-3 (#62)",
    stats: publicStats,
    shortlist: sl.shortlist,
    closing: sl.top50Closing,
    entries: cleanEntries,
  };

  const gate = publicConfidentialityCheck(JSON.stringify(payload));
  if (gate.blocking) {
    const msgs = gate.issues.map((i) => i.message).join(" | ");
    await db.logAudit("hub_publish_brief", payload.slug, { blocked: true, msgs }, "blocked");
    throw new Error(`Public-Confidentiality HARD BLOCK: ${msgs}`);
  }

  const cfHeaders = await buildHubCfAccessHeaders(db);
  const res = await fetch(`${hubBase}/api/v1/publish/brief`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...cfHeaders,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await readSafeJson<{ brief?: Record<string, unknown> }>(res);
  if (!res.ok) {
    await db.logAudit("hub_publish_brief", payload.slug, { error: data.error || res.status }, "error");
    throw new Error(data.error || `Public companion returned HTTP ${res.status}`);
  }

  await db.logAudit("hub_publish_brief", payload.slug, { hubBase, entriesCount: cleanEntries.length });
  return { ok: true, brief: data.brief ?? {}, hubUrl: hubBase };
}
