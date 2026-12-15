// pgroast publish <roast.json|dir> [--hub URL] [--token TOK] [--dry-run]
//
// Publishes a sanitized opinion from a finished local roast.json to a pgroast Public App
// (e.g. https://pgroast.dev). Runs the Public-Confidentiality Hard Gate locally
// before sending anything over HTTP. Never posts to pgsql-hackers or CommitFest.

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { normalizeRoastFlavour, normalizeRoastLevel } from "./roast/flavours.ts";
import { renderCodeCheck } from "./roast/code-check.ts";
import { renderReportV2Markdown, summarizeFindingCounts, type ReviewReportV2 } from "./roast/report-v2.ts";
import type { Roast } from "./roast/schema.ts";

/** Optional Cloudflare Access authentication headers when the hub is behind a CF Access gate. */
export function getCfAccessHeaders(
  env: Record<string, string | undefined> = process.env,
  authFilePath: string = AUTH_FILE_PATH,
): Record<string, string> {
  const headers: Record<string, string> = {};
  let clientId = (env.PGROAST_CF_ACCESS_CLIENT_ID || env.CF_ACCESS_CLIENT_ID || "").trim();
  let clientSecret = (env.PGROAST_CF_ACCESS_CLIENT_SECRET || env.CF_ACCESS_CLIENT_SECRET || "").trim();
  if (!clientId || !clientSecret) {
    const saved = loadSavedAuth(authFilePath);
    if (!clientId && saved?.cfAccessClientId) clientId = saved.cfAccessClientId;
    if (!clientSecret && saved?.cfAccessClientSecret) clientSecret = saved.cfAccessClientSecret;
  }
  if (clientId && clientSecret) {
    headers["CF-Access-Client-Id"] = clientId;
    headers["CF-Access-Client-Secret"] = clientSecret;
  }
  const jwt = (env.PGROAST_CF_ACCESS_JWT || env.CF_ACCESS_JWT || "").trim();
  if (jwt) {
    headers["cf-access-jwt-assertion"] = jwt;
  }
  return headers;
}

/** Detect whether an HTTP response was intercepted by a Cloudflare Access login gate. */
export function isCloudflareAccessResponse(res: Response, bodyText = ""): boolean {
  const wwwAuth = (res.headers.get("www-authenticate") || "").toLowerCase();
  if (wwwAuth.includes("cloudflare-access")) return true;
  const loc = (res.headers.get("location") || "").toLowerCase();
  if (loc.includes("cloudflareaccess.com") || loc.includes("/cdn-cgi/access/login")) return true;
  const finalUrl = (res.url || "").toLowerCase();
  if (finalUrl.includes("cloudflareaccess.com") || finalUrl.includes("/cdn-cgi/access/login")) return true;
  if (/cloudflare\s*access/i.test(bodyText) && /<html|<!doctype/i.test(bodyText)) return true;
  return false;
}

export function formatCloudflareAccessError(hubBase: string): string {
  return [
    `Hub ${hubBase} is behind a Cloudflare Access gate, which blocked the CLI API request.`,
    `Save your Cloudflare Access Service Token once (stored mode 0600 in ~/.pgroast/auth.json):`,
    `  npx pgroast@latest login --cf-client-id <CLIENT_ID> --cf-client-secret <CLIENT_SECRET>`,
    `Or pass env vars per command:`,
    `  CF_ACCESS_CLIENT_ID=... CF_ACCESS_CLIENT_SECRET=... npx pgroast@latest ... --publish`,
    `  (or CF_ACCESS_JWT=$(cloudflared access token -app=${hubBase}))`,
  ].join("\n");
}

export const DEFAULT_HUB_URL = "https://pgroast.dev";
export const AUTH_FILE_PATH = join(homedir(), ".pgroast", "auth.json");

function normalizeHubUrl(raw?: string): string {
  const s = (raw || "").trim().replace(/\/$/, "");
  if (!s || /^https?:\/\/pgroast\.postgres\.ai(?:\/|$)/i.test(s)) return DEFAULT_HUB_URL;
  return s;
}

export interface SavedAuth {
  hubUrl: string;
  token: string;
  handle?: string;
  name?: string;
  provider?: string;
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
  savedAt: string;
}

function formatAuthMethod(provider?: string): string {
  const p = (provider || "").trim().toLowerCase();
  if (p === "github") return "GitHub OAuth";
  if (p === "google") return "Google OAuth";
  if (p === "cli" || p === "cli-register") return "CLI registration";
  if (p === "token") return "publish token";
  return p || "publish token";
}

async function verifySavedAuthOnHub(
  hubBase: string,
  token: string,
  fetchFn: typeof fetch = fetch,
): Promise<
  | { status: "valid"; handle: string; name: string; provider: string }
  | { status: "invalid" }
  | { status: "unknown" }
> {
  if (!token.trim()) return { status: "invalid" };
  try {
    const res = await fetchFn(`${hubBase.replace(/\/$/, "")}/api/v1/auth/me`, {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token.trim()}`,
        ...getCfAccessHeaders(),
      },
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 401) return { status: "invalid" };
    if (!res.ok) return { status: "unknown" };
    const body = (await res.json()) as {
      authenticated?: boolean;
      contributor?: { handle?: string; name?: string; provider?: string };
    };
    if (!body?.authenticated || !body.contributor) return { status: "unknown" };
    return {
      status: "valid",
      handle: String(body.contributor.handle || "").trim(),
      name: String(body.contributor.name || "").trim(),
      provider: String(body.contributor.provider || "").trim(),
    };
  } catch {
    return { status: "unknown" };
  }
}

export function loadSavedAuth(authFilePath: string = AUTH_FILE_PATH): SavedAuth | null {
  try {
    if (!existsSync(authFilePath)) return null;
    const raw = JSON.parse(readFileSync(authFilePath, "utf8")) as Partial<SavedAuth>;
    const token = typeof raw.token === "string" ? raw.token.trim() : "";
    const cfAccessClientId = typeof raw.cfAccessClientId === "string" ? raw.cfAccessClientId.trim() : "";
    const cfAccessClientSecret = typeof raw.cfAccessClientSecret === "string" ? raw.cfAccessClientSecret.trim() : "";
    if (!token && !(cfAccessClientId && cfAccessClientSecret)) return null;
    return {
      hubUrl: normalizeHubUrl(typeof raw.hubUrl === "string" ? raw.hubUrl : ""),
      token,
      handle: typeof raw.handle === "string" && raw.handle.trim() ? raw.handle.trim() : undefined,
      name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : undefined,
      provider: typeof raw.provider === "string" && raw.provider.trim() ? raw.provider.trim() : undefined,
      ...(cfAccessClientId ? { cfAccessClientId } : {}),
      ...(cfAccessClientSecret ? { cfAccessClientSecret } : {}),
      savedAt: typeof raw.savedAt === "string" ? raw.savedAt : "",
    };
  } catch {
    return null;
  }
}

export function saveAuth(
  auth: {
    hubUrl: string;
    token?: string;
    handle?: string;
    name?: string;
    provider?: string;
    cfAccessClientId?: string;
    cfAccessClientSecret?: string;
  },
  authFilePath: string = AUTH_FILE_PATH,
): void {
  const dir = dirname(authFilePath);
  mkdirSync(dir, { recursive: true });
  const existing = loadSavedAuth(authFilePath);
  const cfId = (auth.cfAccessClientId ?? existing?.cfAccessClientId ?? "").trim();
  const cfSec = (auth.cfAccessClientSecret ?? existing?.cfAccessClientSecret ?? "").trim();
  const tokenChanged = Boolean(auth.token && existing?.token && auth.token.trim() !== existing.token.trim());
  const nextHandle = (auth.handle ?? (tokenChanged ? undefined : existing?.handle))?.trim();
  const nextName = (auth.name ?? (tokenChanged ? undefined : existing?.name))?.trim();
  const nextProvider = (auth.provider ?? (tokenChanged ? undefined : existing?.provider))?.trim();
  const data: SavedAuth = {
    hubUrl: auth.hubUrl.trim().replace(/\/$/, "") || existing?.hubUrl || DEFAULT_HUB_URL,
    token: (auth.token ?? existing?.token ?? "").trim(),
    ...(nextHandle ? { handle: nextHandle } : {}),
    ...(nextName ? { name: nextName } : {}),
    ...(nextProvider ? { provider: nextProvider } : {}),
    ...(cfId ? { cfAccessClientId: cfId } : {}),
    ...(cfSec ? { cfAccessClientSecret: cfSec } : {}),
    savedAt: new Date().toISOString(),
  };
  writeFileSync(authFilePath, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  try {
    chmodSync(authFilePath, 0o600);
  } catch {
    // ignore on non-POSIX
  }
}

export function resolvePublishToken(
  explicitToken?: string,
  authFilePath: string = AUTH_FILE_PATH,
): { token: string; source: string; hubUrl?: string } {
  if (explicitToken && explicitToken.trim()) return { token: explicitToken.trim(), source: "--token" };
  if (authFilePath === AUTH_FILE_PATH && process.env.PGROAST_PUBLISH_TOKEN?.trim()) {
    return { token: process.env.PGROAST_PUBLISH_TOKEN.trim(), source: "PGROAST_PUBLISH_TOKEN" };
  }
  const saved = loadSavedAuth(authFilePath);
  if (saved?.token) return { token: saved.token, source: authFilePath, hubUrl: saved.hubUrl };
  if (authFilePath === AUTH_FILE_PATH) {
    // Fallback to contribute.json if user already configured it there
    try {
      const contribPath = join(homedir(), ".pgroast", "contribute.json");
      if (existsSync(contribPath)) {
        const cfg = JSON.parse(readFileSync(contribPath, "utf8")) as { publishToken?: string; hubUrl?: string };
        if (cfg.publishToken?.trim()) {
          return { token: cfg.publishToken.trim(), source: contribPath, hubUrl: normalizeHubUrl(cfg.hubUrl) };
        }
      }
    } catch {
      // ignore
    }
  }
  return { token: "", source: "none" };
}

const SECRET_AND_PATH_RULES: Array<{ name: string; re: RegExp }> = [
  { name: "pgroast publish token", re: /pgroast_pub_[A-Za-z0-9_-]{12,}/ },
  { name: "GitHub token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { name: "API key", re: /\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-proj-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,})\b/ },
  { name: "session/CSRF cookie", re: /\b(?:sessionid|csrftoken)\s*=\s*[^\s;]{8,}/i },
  { name: "private key header", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "local filesystem path", re: /(?:^|[\s"'`(])\/(?:Users|home)\/[A-Za-z0-9._-]+\// },
];

export function formatCanonicalModelSpec(backend: string, models?: Record<string, string>): string {
  const b = (backend || "claude").toLowerCase().trim();
  const primary = (models?.critic || models?.synth || models?.roaster || "").trim();
  if (!primary || primary === "codex-default" || primary === "opencode-default" || primary === "cursor-default") {
    return b === "codex"
      ? "openai/codex-default"
      : b === "agy"
        ? "google/gemini"
        : b === "opencode"
          ? "opencode/default"
          : b === "cursor"
            ? "cursor/default"
            : b;
  }
  const normalizeSingle = (raw: string, fallbackBackend: string): string => {
    const s = raw.trim();
    if (!s) return fallbackBackend;
    if (s.includes("/")) return s;
    const low = s.toLowerCase();
    // Convert trailing -xhigh/-high/-medium/-low on Gemini/agy slugs into standard :effort suffix
    const normalized = s.replace(/-(xhigh|high|medium|low|max|ultra)$/i, ":$1");
    if (low.startsWith("gpt-") || low.startsWith("o1") || low.startsWith("o3") || low.startsWith("o4") || low.includes("codex") || fallbackBackend === "codex") {
      return `openai/${normalized}`;
    }
    if (low.startsWith("claude") || low === "opus" || low.includes("fable") || low.includes("mythos") || fallbackBackend === "claude") {
      const mName = low === "opus" ? "claude-opus" : normalized;
      return `anthropic/${mName}`;
    }
    if (low.startsWith("gemini") || fallbackBackend === "agy") {
      return `google/${normalized}`;
    }
    return `${fallbackBackend}/${normalized}`;
  };
  if (b === "dual" && models?.roaster?.includes("+")) {
    const parts = models.roaster.split("+").map((p) => p.trim()).filter(Boolean);
    return parts.map((p) => normalizeSingle(p, p.toLowerCase().includes("gemini") ? "agy" : "claude")).join(" + ");
  }
  return normalizeSingle(primary, b);
}

export function checkPublishConfidentiality(text: string): { ok: true } | { ok: false; reasons: string[] } {
  const reasons: string[] = [];
  for (const r of SECRET_AND_PATH_RULES) {
    if (r.re.test(text)) reasons.push(r.name);
  }
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

export interface PublishOpinionPayload {
  cf_id: number;
  entry?: {
    cf_id: number;
    title: string;
    status: string;
    authors: string;
    reviewers: string;
    committer: string;
    thread_url: string;
    verdict: string;
    confidence: string;
  };
  backend: string;
  roast_level: string;
  roast_flavour: string;
  focus_prompt?: string;
  models: Record<string, string>;
  models_json: string;
  verdict: string;
  confidence: string;
  summary: string;
  revision_label?: string;
  report_json?: string;
}

export function buildRichOpinionMarkdown(roast: Roast): string {
  const parts: string[] = [];

  if (roast.verification?.evidenceBadges?.length) {
    parts.push(`**Verification:** ${roast.verification.evidenceBadges.join(" · ")}`);
  }

  if (roast.focus_prompt?.trim()) {
    parts.push(`**Steering focus:** ${roast.focus_prompt.trim()}`);
  }

  if (roast.verdict_reasoning?.trim()) {
    parts.push(`### Verdict Reasoning\n\n${roast.verdict_reasoning.trim()}`);
  }

  const patch = roast.input?.latest_patch;
  if (patch?.version && /^v[\d.-]+$/.test(patch.version)) {
    const date = patch.date?.match(/^\d{4}-\d{2}-\d{2}/)?.[0];
    parts.push("**Patch reviewed** " + patch.version + (date ? " · " + date : ""));
  }
  if (roast.verification?.codeCheck) parts.push(renderCodeCheck(roast.verification.codeCheck));
  const objs = roast.objections || [];
  if (objs.length > 0) {
    const oLines: string[] = [`### Key Objections (${objs.length})`];
    objs.slice(0, 8).forEach((o, idx) => {
      const nov = o.novelty === "open_in_thread" ? "open in thread" : o.novelty === "revisits_precedent" ? "revisits precedent" : "new";
      oLines.push(`**${idx + 1}. ${o.title}** \`[${o.severity} · ${nov}]\``);
      if (o.failure_scenario?.trim()) oLines.push(o.failure_scenario.trim());
      if (o.argument?.trim()) oLines.push(o.argument.trim());
      if (o.author_must_show?.trim()) oLines.push(`*Author must show:* ${o.author_must_show.trim()}`);
      oLines.push("");
    });
    parts.push(oLines.join("\n").trim());
  } else {
    parts.push("### Objections\n\nNo material objection survived the counter-check.");
  }

  const qs = (roast.questions || []).filter((q) => q && q.trim());
  if (qs.length > 0) {
    parts.push(`### Questions for the Author\n\n${qs.slice(0, 5).map((q, i) => `${i + 1}. ${q.trim()}`).join("\n")}`);
  }

  if (roast.verification && (roast.verification.gitApply !== "skipped" || roast.verification.liveReproCases.length > 0)) {
    const v = roast.verification;
    const vLines: string[] = ["### Build, Test & Live Verification"];
    if (v.gitApply !== "skipped") {
      vLines.push(`- **git apply (${v.baseRef || "master"}):** \`${v.gitApply}\` — ${v.applyDetail.replace(/\s+/g, " ").slice(0, 260)}`);
    }
    if (v.mesonCompile !== "skipped") {
      vLines.push(`- **meson compile (-Dcassert=true):** \`${v.mesonCompile}\` (${Math.max(1, Math.round(v.compileDurationMs / 1000))}s) — ${v.compileDetail.replace(/\s+/g, " ").slice(0, 260)}`);
    }
    if (v.testsStatus !== "skipped") {
      vLines.push(`- **meson test (${v.testSuites.join(", ")}):** \`${v.testsStatus}\` (${v.testsPassed}/${v.testsRun} passed${v.testsFailed ? `, ${v.testsFailed} failed` : ""})`);
    }
    if (v.liveReproCases.length > 0) {
      const cleanSqlSnippet = (raw: string, maxLen: number): string =>
        raw
          .replace(/(?:\/private)?\/var\/folders\/[^\s:"]+\/pgroast-darkpg-[^\s/":]+\//g, "")
          .replace(/\/tmp\/pgroast-darkpg-[^\s/":]+\//g, "")
          .replace(/\s*-{6,}(?:\+-{6,})*\s*/g, " | ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, maxLen);
      vLines.push(`- **Live patched Postgres SQL stress tests (\`${v.liveReproStatus}\`):**`);
      for (const c of v.liveReproCases) {
        const detail = c.errorExcerpt
          ? ` — Log: \`${cleanSqlSnippet(c.errorExcerpt, 220)}\``
          : c.outputExcerpt
            ? ` — Output: \`${cleanSqlSnippet(c.outputExcerpt, 180)}\``
            : "";
        vLines.push(`  - \`[${c.status}]\` **${c.name}** (${c.category}, ${c.durationMs}ms)${detail}`);
      }
    }
    for (const note of v.coverageNotes ?? []) vLines.push("- " + note);
    parts.push(vLines.join("\n"));
  }

  const priors = (roast.prior_attempts || []).slice(0, 4);
  if (priors.length > 0) {
    parts.push(
      `### Prior Attempts\n\n${priors
        .map((p) => `- [${p.title}](${p.url}) (${p.status || "outcome unknown"}${p.date ? `, ${p.date.slice(0, 10)}` : ""}): ${(p.what_is_different || p.reason || "").trim()}`)
        .join("\n")}`,
    );
  }

  if (roast.provisional_note?.trim()) {
    const note = roast.provisional_note.trim();
    const ranBuildOrSql = Boolean(
      roast.verification &&
        (roast.verification.mesonCompile === "pass" ||
          roast.verification.mesonCompile === "fail" ||
          roast.verification.liveReproCases.length > 0),
    );
    const contradictsVerification = ranBuildOrSql && /\bno\s+build(?:,\s*test)?(?:\s+or\s+live\s+sql)?\b/i.test(note);
    if (!contradictsVerification) {
      parts.push(`*Not checked:* ${note}`);
    }
  }

  return parts.join("\n\n").slice(0, 16_000).trim();
}

export function buildOpinionPayloadFromRoast(
  roast: Roast,
  opts?: { cfIdOverride?: number; summaryTxt?: string; backendOverride?: string; unpublished?: boolean; patchRef?: string },
): PublishOpinionPayload {
  const cfId = opts?.cfIdOverride ?? roast.input?.cf?.id ?? 0;
  if (!Number.isInteger(cfId) || cfId <= 0) {
    throw new Error("Could not determine CommitFest patch ID from roast.json (pass --cf-id <id>).");
  }
  const backend = (opts?.backendOverride || roast.backend || "claude").toLowerCase().trim();
  const level = normalizeRoastLevel(roast.roast_level);
  const flavour = normalizeRoastFlavour(roast.roast_flavour);
  const isUnpublished = Boolean(opts?.unpublished || opts?.patchRef?.trim());
  const cleanPatchRef = (opts?.patchRef || "").trim().slice(0, 160);

  const richMd = buildRichOpinionMarkdown(roast);
  const baseSummary = (richMd || opts?.summaryTxt?.trim() || roast.verdict_reasoning || "").slice(0, 15_600).trim();
  const summary = isUnpublished && !/^\s*(?:\*\*)?\[UNPUBLISHED PATCH\]/i.test(baseSummary)
    ? `**[UNPUBLISHED PATCH]**${cleanPatchRef ? ` (${cleanPatchRef})` : ""} This roast reviewed a local or fork branch rather than a patch version posted to CommitFest/pgsql-hackers.\n\n${baseSummary}`.slice(0, 16_000)
    : baseSummary;

  // Build structured models metadata including canonical provider/model:effort spec + verification badges
  const cleanModels: Record<string, string> = {};
  if (roast.models && typeof roast.models === "object") {
    for (const [k, v] of Object.entries(roast.models)) {
      if (typeof v === "string" && v.trim() && checkPublishConfidentiality(v).ok) {
        cleanModels[k] = v.trim();
      }
    }
  }
  const spec = formatCanonicalModelSpec(backend, cleanModels);
  if (spec) cleanModels.spec = spec;
  if (roast.verification?.evidenceBadges?.length) {
    cleanModels.evidence = roast.verification.evidenceBadges.join(" | ");
  }
  if (isUnpublished) {
    cleanModels.unpublished = "true";
    if (cleanPatchRef && checkPublishConfidentiality(cleanPatchRef).ok) {
      cleanModels.patch_ref = cleanPatchRef;
    }
  }

  const cf = roast.input?.cf as
    | { id: number; title?: string; status?: string | null; authors?: string; reviewers?: string; committer?: string }
    | undefined;
  return {
    cf_id: cfId,
    entry: cf
      ? {
          cf_id: cfId,
          title: cf.title || roast.brief?.title || roast.input?.subject || `CF ${cfId}`,
          status: cf.status || "",
          authors: cf.authors || "",
          reviewers: cf.reviewers || "",
          committer: cf.committer || "",
          thread_url: roast.input?.thread_url || "",
          verdict: roast.verdict || "",
          confidence: roast.confidence || "medium",
        }
      : undefined,
    backend,
    roast_level: level,
    roast_flavour: flavour,
    ...(roast.focus_prompt?.trim() ? { focus_prompt: roast.focus_prompt.trim().slice(0, 4000) } : {}),
    models: cleanModels,
    models_json: JSON.stringify(cleanModels),
    verdict: roast.verdict,
    confidence: roast.confidence || "medium",
    summary,
  };
}

function sanitizeStringsDeep<T>(value: T): T {
  if (typeof value === "string") {
    return value
      .replace(/\/Users\/[^\s"':;,)]+/g, "<local-path>")
      .replace(/\/home\/[^\s"':;,)]+/g, "<local-path>")
      .replace(/\/root\/[^\s"':;,)]+/g, "<local-path>")
      .replace(/[A-Za-z]:\\Users\\[^\s"':;,)]+/g, "<local-path>")
      .replace(/\/var\/folders\/[^\s"':;,)]+/g, "<tmp>") as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeStringsDeep(item)) as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeStringsDeep(v);
    }
    return out as T;
  }
  return value;
}

function sanitizeReportV2ForPublish(report: ReviewReportV2): ReviewReportV2 {
  return sanitizeStringsDeep({
    ...report,
    agents: {
      ...report.agents,
      runs: (report.agents?.runs ?? []).map((r) => ({
        agent: r.agent,
        display_name: r.display_name,
        status: r.status,
        duration_ms: r.duration_ms,
        findings_raw: r.findings_raw,
      })),
    },
  });
}

function truncateMarkdownSafely(md: string, maxChars: number): string {
  if (md.length <= maxChars) return md.trim();
  const lines = md.split("\n");
  const kept: string[] = [];
  let charCount = 0;
  let inFence = false;
  let fenceStartIdx = -1;
  let fenceChar = "`";
  let fenceLen = 3;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const addLen = line.length + (i > 0 ? 1 : 0);
    if (charCount + addLen > maxChars) break;
    kept.push(line);
    charCount += addLen;

    const trimmed = line.trimStart();
    if (!inFence) {
      const openM = /^(`{3,}|~{3,})/.exec(trimmed);
      if (openM) {
        inFence = true;
        fenceStartIdx = kept.length - 1;
        fenceChar = openM[1]![0]!;
        fenceLen = openM[1]!.length;
      }
    } else {
      const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(trimmed)) {
        inFence = false;
        fenceStartIdx = -1;
      }
    }
  }

  // Treat fenced code/script blocks as indivisible: if cut lands inside an open fence,
  // drop back to BEFORE the opening fence line so a partial script is never emitted!
  const finalLines = inFence && fenceStartIdx >= 0 ? kept.slice(0, fenceStartIdx) : kept;
  return `${finalLines.join("\n").trimEnd()}\n\n*(Summary truncated for compact display; full structured findings are in report_json.)*`;
}

function serializeBoundedReportV2(
  sanitizedReport: ReviewReportV2,
  maxBytes = 120_000,
): { boundedReport: ReviewReportV2; reportJson: string } {
  const clean: ReviewReportV2 = JSON.parse(JSON.stringify(sanitizedReport)) as ReviewReportV2;

  const fits = (obj: ReviewReportV2) => {
    const s = JSON.stringify(obj);
    return Buffer.byteLength(s, "utf8") <= maxBytes ? s : null;
  };
  let out = fits(clean);
  if (out) return { boundedReport: clean, reportJson: out };

  // Step 1: trim verbose execution log excerpts cleanly (whole fields, never mid-JSON!)
  for (const f of clean.findings) {
    if (f.repro_result?.patched?.outputExcerpt) {
      f.repro_result.patched.outputExcerpt = f.repro_result.patched.outputExcerpt.slice(0, 400);
    }
    if (f.repro_result?.master?.outputExcerpt) {
      f.repro_result.master.outputExcerpt = f.repro_result.master.outputExcerpt.slice(0, 400);
    }
  }
  for (const vf of clean.verified_fixes ?? []) {
    if (vf.patched?.outputExcerpt) vf.patched.outputExcerpt = vf.patched.outputExcerpt.slice(0, 400);
    if (vf.master?.outputExcerpt) vf.master.outputExcerpt = vf.master.outputExcerpt.slice(0, 400);
  }
  out = fits(clean);
  if (out) return { boundedReport: clean, reportJson: out };

  // Step 2: trim code excerpts and drop unverified scripts + raw log excerpts
  for (const f of clean.findings) {
    if (f.code_excerpt && f.code_excerpt.length > 600) f.code_excerpt = f.code_excerpt.slice(0, 600);
    if (f.repro_script && f.evidence !== "reproduced") {
      delete f.repro_script;
      delete f.repro_filename;
    }
    if (f.repro_result?.patched) f.repro_result.patched.outputExcerpt = "";
    if (f.repro_result?.master) f.repro_result.master.outputExcerpt = "";
  }
  for (const vf of clean.verified_fixes ?? []) {
    if (vf.patched) vf.patched.outputExcerpt = "";
    if (vf.master) vf.master.outputExcerpt = "";
  }
  out = fits(clean);
  if (out) return { boundedReport: clean, reportJson: out };

  // Step 3: NEVER truncate a bash script mid-file; omit oversized scripts intact and disclose omission!
  const omittedIds: string[] = [];
  const findingsByScriptSize = [...clean.findings]
    .filter((f) => f.repro_script)
    .sort((a, b) => (b.repro_script?.length || 0) - (a.repro_script?.length || 0));
  const baseNotChecked = [...(clean.checks.not_checked ?? [])];
  for (const f of findingsByScriptSize) {
    delete f.repro_script;
    delete f.repro_filename;
    omittedIds.push(f.id);
    clean.checks.not_checked = [
      ...baseNotChecked,
      `Inline reproducer script(s) for ${omittedIds.join(", ")} exceeded the 120 KB publish payload budget and were omitted intact from report_json.`,
    ];
    out = fits(clean);
    if (out) return { boundedReport: clean, reportJson: out };
  }
  if (!out && clean.verified_fixes?.length) {
    for (const vf of clean.verified_fixes) {
      delete vf.repro_script;
    }
    out = fits(clean);
  }
  if (out) return { boundedReport: clean, reportJson: out };

  throw new Error(`Structured v2 report exceeds ${maxBytes} bytes even after trimming excerpts and omitting scripts.`);
}

export function buildOpinionPayloadFromReportV2(
  report: ReviewReportV2,
  opts?: { cfIdOverride?: number; unpublished?: boolean; patchRef?: string },
): PublishOpinionPayload {
  const cleanReport = sanitizeReportV2ForPublish(report);
  const cfId = opts?.cfIdOverride ?? cleanReport.cf_id ?? 0;
  if (!Number.isInteger(cfId) || cfId <= 0) {
    throw new Error("Could not determine CommitFest patch ID from report.json (pass --cf-id <id>).");
  }
  const okAgents = (cleanReport.agents?.runs ?? []).filter((r) => r.status === "ok");
  if (okAgents.length === 0) {
    throw new Error("Refusing to publish a v2 review with 0 completed agents.");
  }
  const agentNames = [...new Set(okAgents.map((r) => r.display_name))];
  const backend =
    okAgents.length > 1 ? "multi-agent" : okAgents[0]?.agent || cleanReport.agents.runs[0]?.agent || "agentic";
  const counts = summarizeFindingCounts(cleanReport.findings);
  const evidenceParts: string[] = [];
  if (cleanReport.revision.label) evidenceParts.push(cleanReport.revision.label);
  if (cleanReport.checks.git_apply === "clean") evidenceParts.push("git apply ✓");
  if (cleanReport.checks.meson_compile === "pass") {
    evidenceParts.push(`meson compile ✓ (${Math.max(1, Math.round(cleanReport.checks.compile_duration_ms / 1000))}s)`);
  }
  if (cleanReport.checks.tests_run > 0) {
    evidenceParts.push(
      cleanReport.checks.tests_status === "pass"
        ? `tests ✓ (${cleanReport.checks.tests_passed}/${cleanReport.checks.tests_run})`
        : `tests ✗ (${cleanReport.checks.tests_failed} failed)`,
    );
  }
  if (counts.reproduced > 0) evidenceParts.push(`${counts.reproduced} reproduced`);

  const cleanModels: Record<string, string> = {
    spec: agentNames.length ? `${agentNames.join(" + ")} (agentic)` : "agentic",
    engine: "agentic-v2",
    ...(evidenceParts.length ? { evidence: evidenceParts.join(" | ") } : {}),
    ...(cleanReport.revision.label ? { revision: cleanReport.revision.label } : {}),
  };
  const isUnpublished = Boolean(opts?.unpublished || opts?.patchRef?.trim());
  const cleanPatchRef = (opts?.patchRef || "").trim().slice(0, 160);
  if (isUnpublished) {
    cleanModels.unpublished = "true";
    if (cleanPatchRef && checkPublishConfidentiality(cleanPatchRef).ok) {
      cleanModels.patch_ref = cleanPatchRef;
    }
  }

  // Render BOTH report_json and Markdown summary from the SAME bounded report so omitted scripts
  // never leak into Markdown!
  const { boundedReport, reportJson } = serializeBoundedReportV2(cleanReport, 120_000);
  const baseSummary = truncateMarkdownSafely(renderReportV2Markdown(boundedReport), 15_400);
  const summary = isUnpublished
    ? truncateMarkdownSafely(
        `**[UNPUBLISHED PATCH]**${cleanPatchRef ? ` (${cleanPatchRef})` : ""} This review evaluated a local or fork branch rather than a patch posted to CommitFest/pgsql-hackers.\n\n${baseSummary}`,
        16_000,
      )
    : baseSummary;

  return {
    cf_id: cfId,
    entry: {
      cf_id: cfId,
      title: cleanReport.title,
      status: "",
      authors: cleanReport.authors || "",
      reviewers: "",
      committer: "",
      thread_url: cleanReport.revision.thread_url || "",
      verdict: cleanReport.verdicts.legacy_verdict,
      confidence: cleanReport.verdicts.confidence,
    },
    backend,
    roast_level: "dark",
    roast_flavour: "default",
    models: cleanModels,
    models_json: JSON.stringify(cleanModels),
    verdict: cleanReport.verdicts.legacy_verdict,
    confidence: cleanReport.verdicts.confidence,
    summary,
    revision_label: cleanReport.revision.label || "",
    report_json: reportJson,
  };
}

export async function publishReportV2Opinion(opts: {
  report: ReviewReportV2;
  cfIdOverride?: number;
  unpublished?: boolean;
  patchRef?: string;
  hubUrl: string;
  token: string;
  dryRun?: boolean;
  fetchFn?: typeof fetch;
}): Promise<{ ok: true; cfId: number; patchUrl: string; payload: PublishOpinionPayload; dryRun: boolean }> {
  const hubBase = opts.hubUrl.trim().replace(/\/$/, "");
  if (!/^https?:\/\//i.test(hubBase)) {
    throw new Error(`Invalid hub URL "${hubBase}" (must start with http:// or https://).`);
  }
  const payload = buildOpinionPayloadFromReportV2(opts.report, {
    cfIdOverride: opts.cfIdOverride,
    unpublished: opts.unpublished,
    patchRef: opts.patchRef,
  });
  const gate = checkPublishConfidentiality(JSON.stringify(payload));
  if (!gate.ok) {
    throw new Error(`Public-Confidentiality HARD BLOCK: detected ${gate.reasons.join(", ")}. Refusing to publish.`);
  }
  const patchUrl = `${hubBase}/patch/${payload.cf_id}`;
  if (opts.dryRun) {
    return { ok: true, cfId: payload.cf_id, patchUrl, payload, dryRun: true };
  }
  if (!opts.token.trim()) {
    throw new Error(`Missing publish token for ${hubBase}. Run \`pgroast login\` first.`);
  }
  const fn = opts.fetchFn ?? fetch;
  const res = await fn(`${hubBase}/api/v1/publish/opinion`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${opts.token.trim()}`,
      ...getCfAccessHeaders(),
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (isCloudflareAccessResponse(res, text)) {
    throw new Error(formatCloudflareAccessError(hubBase));
  }
  let body: { error?: string; ok?: boolean } = {};
  try {
    body = JSON.parse(text) as { error?: string; ok?: boolean };
  } catch {
    // non-json error response
  }
  if (res.status === 401) {
    throw new Error(`Publish rejected (HTTP 401): ${body.error || "invalid or expired token"}. Run \`pgroast login --hub ${hubBase}\` to refresh.`);
  }
  if (!res.ok) {
    throw new Error(`Publish failed (HTTP ${res.status}): ${body.error || res.statusText}`);
  }
  return { ok: true, cfId: payload.cf_id, patchUrl, payload, dryRun: false };
}

export async function publishRoastOpinion(opts: {
  roast: Roast;
  summaryTxt?: string;
  cfIdOverride?: number;
  backendOverride?: string;
  unpublished?: boolean;
  patchRef?: string;
  hubUrl: string;
  token: string;
  dryRun?: boolean;
  fetchFn?: typeof fetch;
}): Promise<{ ok: true; cfId: number; patchUrl: string; payload: PublishOpinionPayload; dryRun: boolean }> {
  const hubBase = opts.hubUrl.trim().replace(/\/$/, "");
  if (!/^https?:\/\//i.test(hubBase)) {
    throw new Error(`Invalid hub URL "${hubBase}" (must start with http:// or https://).`);
  }
  const payload = buildOpinionPayloadFromRoast(opts.roast, {
    cfIdOverride: opts.cfIdOverride,
    summaryTxt: opts.summaryTxt,
    backendOverride: opts.backendOverride,
    unpublished: opts.unpublished,
    patchRef: opts.patchRef,
  });

  const gate = checkPublishConfidentiality(JSON.stringify(payload));
  if (!gate.ok) {
    throw new Error(`Public-Confidentiality HARD BLOCK: detected ${gate.reasons.join(", ")}. Refusing to publish.`);
  }

  const patchUrl = `${hubBase}/patch/${payload.cf_id}`;
  if (opts.dryRun) {
    return { ok: true, cfId: payload.cf_id, patchUrl, payload, dryRun: true };
  }
  if (!opts.token.trim()) {
    throw new Error(
      `Missing publish token for ${hubBase}. Run \`npx pgroast@latest login\` (or pass \`--publish\` directly) to sign in automatically.`,
    );
  }

  const fn = opts.fetchFn ?? fetch;
  const res = await fn(`${hubBase}/api/v1/publish/opinion`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${opts.token.trim()}`,
      ...getCfAccessHeaders(),
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (isCloudflareAccessResponse(res, text)) {
    throw new Error(formatCloudflareAccessError(hubBase));
  }
  let parsed: { error?: string } = {};
  try {
    parsed = JSON.parse(text) as { error?: string };
  } catch {
    // non-JSON
  }
  if (!res.ok) {
    const baseMsg = parsed.error || `Public App returned HTTP ${res.status}: ${text.slice(0, 160)}`;
    if (res.status === 401) {
      throw new Error(`${baseMsg} Run \`npx pgroast@latest login\` to sign in again.`);
    }
    throw new Error(baseMsg);
  }
  return { ok: true, cfId: payload.cf_id, patchUrl, payload, dryRun: false };
}

function sanitizeHandle(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^@+/, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[^a-zA-Z0-9]+/, "")
    .replace(/[-._]+$/, "")
    .slice(0, 39);
  if (cleaned.length >= 2) return cleaned;
  return `roaster-${randomBytes(2).toString("hex")}`;
}

/** Auto-detect the local developer's handle and display name (read-only; never reads or sends secrets). */
export function detectLocalIdentity(): { handle: string; name: string; avatarUrl: string } {
  // 1. Try authenticated GitHub CLI profile (public login/name/avatar only)
  try {
    const gh = spawnSync("gh", ["api", "user", "--jq", '.login + "\\t" + (.name // "") + "\\t" + (.avatar_url // "")'], {
      encoding: "utf8",
      timeout: 3000,
    });
    if (gh.status === 0 && gh.stdout.trim()) {
      const [login, name, avatar] = gh.stdout.trim().split("\t");
      if (login && /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,38}$/.test(login.trim())) {
        return {
          handle: login.trim(),
          name: (name || "").trim() || login.trim(),
          avatarUrl: (avatar || "").trim(),
        };
      }
    }
  } catch {
    // ignore if gh is absent
  }

  // 2. Fallback to git config user.name / email local-part / OS username (never sends raw email)
  let gitName = "";
  let gitEmailLocal = "";
  try {
    const gn = spawnSync("git", ["config", "--get", "user.name"], { encoding: "utf8", timeout: 1500 });
    if (gn.status === 0) gitName = gn.stdout.trim();
    const ge = spawnSync("git", ["config", "--get", "user.email"], { encoding: "utf8", timeout: 1500 });
    if (ge.status === 0 && ge.stdout.includes("@")) {
      gitEmailLocal = ge.stdout.trim().split("@")[0] || "";
    }
  } catch {
    // ignore
  }
  let osUser = "";
  try {
    osUser = userInfo().username || "";
  } catch {
    // ignore
  }

  const handle = sanitizeHandle(gitEmailLocal || osUser || gitName);
  const name = (gitName || handle).slice(0, 80);
  return { handle, name, avatarUrl: "" };
}

function openBrowserUrl(url: string): void {
  try {
    if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else if (process.platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch {
    // User can always click the printed URL
  }
}

async function runBrowserCliLogin(
  hubBase: string,
  log: (m: string) => void,
): Promise<{ token: string; handle: string; name: string; provider: string }> {
  const nonce = randomBytes(16).toString("hex");
  let resolveAuth!: (res: { token: string; handle: string; name: string; provider: string }) => void;
  let rejectAuth!: (err: Error) => void;
  const done = new Promise<{ token: string; handle: string; name: string; provider: string }>((res, rej) => {
    resolveAuth = res;
    rejectAuth = rej;
  });

  const server = createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname !== "/callback") {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    const st = (u.searchParams.get("state") || "").trim();
    const tok = (u.searchParams.get("token") || "").trim();
    const handle = (u.searchParams.get("handle") || "").trim();
    const name = (u.searchParams.get("name") || "").trim();
    const provider = (u.searchParams.get("provider") || "").trim();
    if (st !== nonce || !tok.startsWith("pgroast_pub_")) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Invalid login callback.");
      return;
    }
    setTimeout(() => resolveAuth({ token: tok, handle, name, provider }), 50);
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(
      `<!doctype html><html><body style="font-family:system-ui,sans-serif;background:#0b0c0e;color:#e7e9ee;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;"><div style="text-align:center;max-width:400px;padding:24px;"><h2>Signed in to PgRoast${handle ? ` as @${handle.replace(/[<>&"]/g, "")}` : ""}</h2><p style="color:#9ca3b5;">You can close this tab and return to your terminal.</p></div></body></html>`,
    );
  });

  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(0, "127.0.0.1", () => res());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  const timer = setTimeout(() => {
    rejectAuth(new Error("Browser sign-in timed out after 2 minutes."));
  }, 120_000);

  try {
    const authUrl = `${hubBase}/auth/cli?port=${port}&state=${encodeURIComponent(nonce)}`;
    log(`Opening browser to sign in (token returns automatically — no copy-paste needed):`);
    log(`  ${authUrl}`);
    openBrowserUrl(authUrl);
    return await done;
  } finally {
    clearTimeout(timer);
    server.close();
  }
}

/**
 * Guarantee a valid publish token for `hubUrl` with zero manual copy-pasting:
 *  1. Uses existing --token / $PGROAST_PUBLISH_TOKEN / ~/.pgroast/auth.json (origin-matched).
 *  2. If none is saved: uses 1-click browser OAuth when configured on the hub, otherwise
 *     auto-registers the developer's local handle via POST /api/v1/auth/cli-register.
 */
export async function ensurePublishAuth(opts: {
  hubUrl?: string;
  explicitToken?: string;
  handleOverride?: string;
  nameOverride?: string;
  inviteCode?: string;
  forceNew?: boolean;
  authFilePath?: string;
  log?: (m: string) => void;
  fetchFn?: typeof fetch;
} = {}): Promise<{ token: string; hubUrl: string; handle?: string; newlyLoggedIn: boolean }> {
  const log = opts.log ?? ((m: string) => console.log(m));
  const fn = opts.fetchFn ?? fetch;
  const authPath = opts.authFilePath ?? AUTH_FILE_PATH;
  const resolved = resolvePublishToken(opts.explicitToken, authPath);
  const envHub = authPath === AUTH_FILE_PATH ? process.env.PGROAST_PUBLIC_HUB_URL : "";
  const hubBase = normalizeHubUrl(opts.hubUrl || envHub || resolved.hubUrl || DEFAULT_HUB_URL);
  const inviteCode = (opts.inviteCode ?? (authPath === AUTH_FILE_PATH ? process.env.PGROAST_INVITE_CODE : "") ?? "").trim();

  if (!opts.forceNew && resolved.token) {
    let originOk = true;
    if (resolved.source === authPath) {
      try {
        originOk = new URL(resolved.hubUrl || DEFAULT_HUB_URL).origin === new URL(hubBase).origin;
      } catch {
        originOk = false;
      }
    }
    if (originOk) {
      const saved = loadSavedAuth(authPath);
      return { token: resolved.token, hubUrl: hubBase, handle: saved?.handle, newlyLoggedIn: false };
    }
  }

  // Probe hub health to check whether browser OAuth is configured.
  const cfHeaders = getCfAccessHeaders();
  let oauthAvailable = false;
  try {
    const hr = await fn(`${hubBase}/api/v1/health`, {
      headers: { Accept: "application/json", ...cfHeaders },
      signal: AbortSignal.timeout(5000),
    });
    const hText = await hr.text();
    if (isCloudflareAccessResponse(hr, hText)) {
      throw new Error(formatCloudflareAccessError(hubBase));
    }
    if (hr.ok) {
      const h = JSON.parse(hText) as { oauth?: { githubConfigured?: boolean; googleConfigured?: boolean } };
      oauthAvailable = Boolean(h.oauth?.githubConfigured || h.oauth?.googleConfigured);
    }
  } catch (e) {
    if (e instanceof Error && e.message.includes("Cloudflare Access")) throw e;
    // continue to cli-register attempt
  }

  const isRemoteSsh = Boolean(process.env.SSH_CONNECTION || process.env.SSH_CLIENT || process.env.SSH_TTY);
  const isCiOrNoBrowser = Boolean(process.env.CI || process.env.PGROAST_NO_BROWSER);
  const hasDesktopBrowser =
    process.platform === "darwin" ||
    process.platform === "win32" ||
    Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
  if (oauthAvailable && !isRemoteSsh && !isCiOrNoBrowser && hasDesktopBrowser && !opts.handleOverride && !inviteCode) {
    const res = await runBrowserCliLogin(hubBase, log);
    saveAuth(
      {
        hubUrl: hubBase,
        token: res.token,
        handle: res.handle,
        name: res.name || undefined,
        provider: res.provider || undefined,
      },
      authPath,
    );
    const namePart = res.name && res.name !== res.handle ? ` (${res.name})` : "";
    const viaPart = res.provider ? ` via ${formatAuthMethod(res.provider)}` : "";
    log(`Signed in as @${res.handle || "contributor"}${namePart}${viaPart} (saved in ${authPath}).`);
    return { token: res.token, hubUrl: hubBase, handle: res.handle, newlyLoggedIn: true };
  }
  if (oauthAvailable && (isRemoteSsh || !hasDesktopBrowser) && !opts.handleOverride && !inviteCode) {
    throw new Error(
      `Headless / remote SSH session detected — browser localhost callback cannot reach this machine.\n` +
        `Open ${hubBase}/auth/cli in your local browser, sign in with GitHub or Google, and copy the ready-to-run login command shown there:\n` +
        `  npx pgroast@latest login --hub ${hubBase} --token <pgroast_pub_...>`,
    );
  }

  // Zero-friction automatic CLI handle registration (no manual token copying!)
  const detected = detectLocalIdentity();
  const baseHandle = opts.handleOverride ? sanitizeHandle(opts.handleOverride) : detected.handle;
  const displayName = (opts.nameOverride || detected.name || baseHandle).trim().slice(0, 80);
  const avatarUrl = opts.handleOverride ? "" : detected.avatarUrl;

  const tryRegister = async (handle: string) =>
    fn(`${hubBase}/api/v1/auth/cli-register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ...(inviteCode ? { "x-invite-secret": inviteCode } : {}),
        ...cfHeaders,
      },
      body: JSON.stringify({ handle, name: displayName, avatarUrl, ...(inviteCode ? { inviteCode } : {}) }),
      signal: AbortSignal.timeout(15_000),
    });

  let regRes = await tryRegister(baseHandle);
  if (regRes.status === 409 && !opts.handleOverride) {
    const altHandle = sanitizeHandle(`${baseHandle.slice(0, 33)}-${randomBytes(2).toString("hex")}`);
    regRes = await tryRegister(altHandle);
  }
  const regText = await regRes.text();
  if (isCloudflareAccessResponse(regRes, regText)) {
    throw new Error(formatCloudflareAccessError(hubBase));
  }
  let regBody: { token?: string; contributor?: { handle?: string; name?: string }; error?: string } = {};
  try {
    regBody = JSON.parse(regText) as typeof regBody;
  } catch {
    // non-JSON
  }
  if (!regRes.ok || !regBody.token) {
    const hint =
      regRes.status === 403
        ? `Ask the ${hubBase} admin for a publish token (or invite code), then run:\n  npx pgroast@latest login --hub ${hubBase} --token <pgroast_pub_...>`
        : `Try: npx pgroast@latest login --hub ${hubBase} --handle <your-handle>`;
    throw new Error(
      `Could not sign in to ${hubBase} (HTTP ${regRes.status}): ${regBody.error || "registration failed"}. ${hint}`,
    );
  }
  const finalHandle = regBody.contributor?.handle || baseHandle;
  const finalName = regBody.contributor?.name || displayName;
  saveAuth({ hubUrl: hubBase, token: regBody.token, handle: finalHandle, name: finalName, provider: "cli" }, authPath);
  log(`Signed in as @${finalHandle} (${finalName}) via CLI registration — saved in ${authPath}`);
  return { token: regBody.token, hubUrl: hubBase, handle: finalHandle, newlyLoggedIn: true };
}

const PUBLISH_USAGE = `Usage: pgroast publish <roast.json|dir> [options]

  Publishes a sanitized roast from a local roast.json to the pgroast Public App.
  Runs the Public-Confidentiality Hard Gate locally before sending anything.

Options:
  --hub URL      Public App URL (default: PGROAST_PUBLIC_HUB_URL or ${DEFAULT_HUB_URL})
  --token TOK    Publish-only token (default: PGROAST_PUBLISH_TOKEN)
  --cf-id N      Override CommitFest patch ID if not embedded in roast.json
  --dry-run      Validate and print the sanitized payload without sending
  -h, --help     Show this help`;

export async function publishMain(argv: string[]): Promise<number> {
  let target = "";
  const resolved = resolvePublishToken();
  let hubUrl = normalizeHubUrl(process.env.PGROAST_PUBLIC_HUB_URL || resolved.hubUrl || DEFAULT_HUB_URL);
  let token = resolved.token;
  let cfIdOverride: number | undefined;
  let unpublished = false;
  let patchRef = "";
  let dryRun = false;

  const rest = [...argv];
  while (rest.length) {
    const tok = rest.shift()!;
    if (tok === "-h" || tok === "--help") {
      console.log(PUBLISH_USAGE);
      return 0;
    } else if (tok === "--hub") {
      hubUrl = rest.shift() || "";
    } else if (tok === "--token") {
      token = rest.shift() || "";
    } else if (tok === "--cf-id") {
      cfIdOverride = Number(rest.shift() || 0);
    } else if (tok === "--unpublished") {
      unpublished = true;
    } else if (tok === "--patch-ref") {
      patchRef = (rest.shift() || "").trim();
      if (patchRef) unpublished = true;
    } else if (tok === "--dry-run") {
      dryRun = true;
    } else if (tok.startsWith("-")) {
      console.error(`pgroast publish: unknown option ${tok}`);
      console.error("Run 'pgroast publish --help' for usage.");
      return 2;
    } else if (!target) {
      target = tok;
    } else {
      console.error(`pgroast publish: unexpected argument "${tok}"`);
      return 2;
    }
  }

  if (!target) {
    console.error("pgroast publish: missing path to roast.json or output directory");
    console.error("Run 'pgroast publish --help' for usage.");
    return 2;
  }

  const resolvedTarget = resolve(target);
  const jsonPath = existsSync(resolvedTarget) && statSync(resolvedTarget).isDirectory()
    ? existsSync(join(resolvedTarget, "report.json"))
      ? join(resolvedTarget, "report.json")
      : join(resolvedTarget, "roast.json")
    : resolvedTarget;
  if (!existsSync(jsonPath)) {
    console.error(`pgroast publish: file not found: ${jsonPath}`);
    return 1;
  }

  const parsedJson = JSON.parse(readFileSync(jsonPath, "utf8")) as Record<string, unknown>;
  if (parsedJson?.schema_version === 2) {
    let resolvedHub = hubUrl;
    let resolvedTok = token;
    if (!dryRun) {
      const auth = await ensurePublishAuth({ hubUrl: hubUrl || undefined, explicitToken: token || undefined });
      resolvedHub = auth.hubUrl;
      resolvedTok = auth.token;
    }
    const res = await publishReportV2Opinion({
      report: parsedJson as unknown as ReviewReportV2,
      cfIdOverride,
      unpublished,
      patchRef: patchRef || undefined,
      hubUrl: resolvedHub,
      token: resolvedTok,
      dryRun,
    });
    if (res.dryRun) {
      console.log("DRY RUN (confidentiality gate passed; nothing sent):");
      console.log(JSON.stringify(res.payload, null, 2));
      return 0;
    }
    console.log(`Published v2 review for CF ${res.cfId} (${res.payload.verdict}, rev ${res.payload.revision_label || "unversioned"})`);
    console.log(`View patch page: ${res.patchUrl}`);
    return 0;
  }

  const roast = parsedJson as unknown as Roast;
  // Auto-enrich IDE-generated roast.json from sibling proposal.json (created by `pgroast prepare`)
  const proposalMetaPath = join(dirname(jsonPath), "proposal.json");
  if (existsSync(proposalMetaPath)) {
    try {
      const meta = JSON.parse(readFileSync(proposalMetaPath, "utf8")) as {
        cf?: Roast["input"]["cf"];
        subject?: string;
        thread_url?: string;
      };
      if (!roast.input) (roast as unknown as { input: Record<string, unknown> }).input = {};
      if (!roast.input.cf && meta.cf) roast.input.cf = meta.cf;
      if (!roast.input.subject && meta.subject) roast.input.subject = meta.subject;
      if (!roast.input.thread_url && meta.thread_url) roast.input.thread_url = meta.thread_url;
    } catch {
      // ignore malformed sibling metadata
    }
  }
  const summaryPath = join(dirname(jsonPath), "roast-summary.txt");
  const summaryTxt = existsSync(summaryPath) ? readFileSync(summaryPath, "utf8") : undefined;

  let resolvedHub = hubUrl;
  let resolvedTok = token;
  if (!dryRun) {
    const auth = await ensurePublishAuth({ hubUrl: hubUrl || undefined, explicitToken: token || undefined });
    resolvedHub = auth.hubUrl;
    resolvedTok = auth.token;
  }

  const res = await publishRoastOpinion({
    roast,
    summaryTxt,
    cfIdOverride,
    unpublished,
    patchRef: patchRef || undefined,
    hubUrl: resolvedHub,
    token: resolvedTok,
    dryRun,
  });

  if (res.dryRun) {
    console.log("DRY RUN (confidentiality gate passed; nothing sent):");
    console.log(JSON.stringify(res.payload, null, 2));
    return 0;
  }
  console.log(`Published roast for CF ${res.cfId} (${res.payload.verdict}, ${res.payload.backend} / ${res.payload.roast_level} / ${res.payload.roast_flavour})`);
  console.log(`View patch page: ${res.patchUrl}`);
  return 0;
}

const LOGIN_USAGE = `Usage: pgroast login [--force] [--handle NAME] [--name "Full Name"] [--invite CODE] [--hub URL]
       pgroast login --token <pgroast_pub_...> [--hub URL]
       pgroast login --cf-client-id <ID> --cf-client-secret <SECRET> [--token <pgroast_pub_...>]
       pgroast logout
       pgroast whoami

  Signs in to ${DEFAULT_HUB_URL} (opens browser for GitHub/Google OAuth automatically,
  or accepts --token / --invite) and saves credentials in ~/.pgroast/auth.json (mode 0600).
  If already signed in, reports the current user & sign-in method (pass --force to switch accounts).
  On remote SSH machines, pass --token <pgroast_pub_...> or --invite <CODE> so no local
  browser callback is required.`;

export async function loginMain(argv: string[], mode: "login" | "logout" | "whoami" = "login"): Promise<number> {
  if (mode === "logout") {
    if (argv.includes("-h") || argv.includes("--help")) {
      console.log(`Usage: pgroast logout\n\n  Removes the saved publish token from ${AUTH_FILE_PATH}.`);
      return 0;
    }
    if (existsSync(AUTH_FILE_PATH)) {
      rmSync(AUTH_FILE_PATH, { force: true });
      console.log(`Signed out — removed saved publish token (${AUTH_FILE_PATH}).`);
    } else {
      console.log("Already signed out (no saved publish token found).");
    }
    return 0;
  }
  if (mode === "whoami") {
    const r = resolvePublishToken();
    const saved = loadSavedAuth();
    const cfHdrs = getCfAccessHeaders();
    const hasCf = Boolean(cfHdrs["CF-Access-Client-Id"] || cfHdrs["cf-access-jwt-assertion"]);
    if (!r.token) {
      console.log("Not logged in to a PgRoast Public App hub.");
      if (hasCf) console.log("CF Access: Service Token / JWT configured.");
      console.log("Run `npx pgroast@latest login` (or add `--publish` to any roast) to sign in automatically.");
      return 0;
    }
    const targetHub = normalizeHubUrl(process.env.PGROAST_PUBLIC_HUB_URL || r.hubUrl || DEFAULT_HUB_URL);
    const verified = await verifySavedAuthOnHub(targetHub, r.token);
    const handle = (verified.status === "valid" ? verified.handle : saved?.handle) || "";
    const name = (verified.status === "valid" ? verified.name : saved?.name) || "";
    const provider = (verified.status === "valid" ? verified.provider : saved?.provider) || "";
    if (
      verified.status === "valid" &&
      r.source === AUTH_FILE_PATH &&
      saved &&
      (saved.handle !== handle || saved.provider !== provider || saved.name !== name)
    ) {
      saveAuth({ hubUrl: targetHub, token: r.token, handle: handle || undefined, name: name || undefined, provider: provider || undefined });
    }
    const prefix = r.token.slice(0, 18);
    if (handle) {
      console.log(`Signed in as @${handle}${name && name !== handle ? ` (${name})` : ""}`);
    } else {
      console.log(`Signed in (token ${prefix}…)`);
    }
    console.log(`Method: ${formatAuthMethod(provider)}`);
    console.log(`Hub:    ${targetHub}`);
    console.log(`Source: ${r.source}${saved?.savedAt ? ` (saved ${saved.savedAt.slice(0, 10)})` : ""}`);
    if (verified.status === "valid") {
      console.log(`Status: verified`);
    } else if (verified.status === "invalid") {
      console.log(`Status: expired or revoked — run \`npx pgroast@latest login\` to sign in again`);
    }
    if (hasCf) console.log(`CF Access: ${cfHdrs["CF-Access-Client-Id"] ? "Service Token configured" : "JWT configured"}`);
    return 0;
  }

  let token = "";
  let hubUrl = process.env.PGROAST_PUBLIC_HUB_URL || DEFAULT_HUB_URL;
  let handleOverride = "";
  let nameOverride = "";
  let inviteCode = "";
  let cfClientId = "";
  let cfClientSecret = "";
  let logout = false;
  let force = false;
  const rest = [...argv];
  while (rest.length) {
    const tok = rest.shift()!;
    if (tok === "-h" || tok === "--help") {
      console.log(LOGIN_USAGE);
      return 0;
    } else if (tok === "--token") {
      token = rest.shift() || "";
    } else if (tok === "--hub") {
      hubUrl = rest.shift() || DEFAULT_HUB_URL;
    } else if (tok === "--handle") {
      handleOverride = rest.shift() || "";
    } else if (tok === "--name") {
      nameOverride = rest.shift() || "";
    } else if (tok === "--invite") {
      inviteCode = rest.shift() || "";
    } else if (tok === "--cf-client-id") {
      cfClientId = rest.shift() || "";
    } else if (tok === "--cf-client-secret") {
      cfClientSecret = rest.shift() || "";
    } else if (tok === "--logout") {
      logout = true;
    } else if (tok === "--force" || tok === "-f") {
      force = true;
    } else if (!token && tok.startsWith("pgroast_pub_")) {
      token = tok;
    } else {
      console.error(`pgroast login: unknown option ${tok}`);
      console.error("Run 'pgroast login --help' for usage.");
      return 2;
    }
  }

  if (logout) {
    if (existsSync(AUTH_FILE_PATH)) {
      rmSync(AUTH_FILE_PATH, { force: true });
      console.log(`Signed out — removed saved publish token (${AUTH_FILE_PATH}).`);
    } else {
      console.log("Already signed out (no saved publish token found).");
    }
    return 0;
  }

  if ((cfClientId && !cfClientSecret) || (!cfClientId && cfClientSecret)) {
    console.error("pgroast login: pass both --cf-client-id and --cf-client-secret together.");
    return 2;
  }
  if (cfClientId && cfClientSecret) {
    saveAuth({ hubUrl, cfAccessClientId: cfClientId, cfAccessClientSecret: cfClientSecret });
    console.log(`Saved Cloudflare Access Service Token to ${AUTH_FILE_PATH} (mode 0600).`);
  }

  if (!token.trim()) {
    try {
      const targetHub = normalizeHubUrl(hubUrl);
      const wantForce = Boolean(force || handleOverride || nameOverride || inviteCode);
      const resolved = resolvePublishToken();
      const saved = loadSavedAuth();
      let sameHub = false;
      if (resolved.token) {
        try {
          sameHub = new URL(normalizeHubUrl(resolved.hubUrl || DEFAULT_HUB_URL)).origin === new URL(targetHub).origin;
        } catch {
          sameHub = false;
        }
      }
      if (!wantForce && resolved.token && sameHub) {
        const verified = await verifySavedAuthOnHub(targetHub, resolved.token);
        if (verified.status === "invalid") {
          console.log(`Saved token for ${targetHub} is expired or invalid — starting fresh sign-in…`);
        } else {
          const handle = (verified.status === "valid" ? verified.handle : saved?.handle) || "";
          const name = (verified.status === "valid" ? verified.name : saved?.name) || "";
          const provider = (verified.status === "valid" ? verified.provider : saved?.provider) || "";
          if (
            verified.status === "valid" &&
            resolved.source === AUTH_FILE_PATH &&
            saved &&
            (!saved.handle || !saved.provider || !saved.name)
          ) {
            saveAuth({
              hubUrl: targetHub,
              token: resolved.token,
              handle: handle || undefined,
              name: name || undefined,
              provider: provider || undefined,
            });
          }
          const who = handle
            ? `@${handle}${name && name !== handle ? ` (${name})` : ""}`
            : `token ${resolved.token.slice(0, 18)}…`;
          console.log(`Already signed in to ${targetHub} as ${who} via ${formatAuthMethod(provider)}.`);
          console.log(
            `Credentials: ${resolved.source}${saved?.savedAt ? ` (saved ${saved.savedAt.slice(0, 10)})` : ""}`,
          );
          console.log("To switch accounts or sign in again, run `npx pgroast@latest logout` or `npx pgroast@latest login --force`.");
          return 0;
        }
      }
      await ensurePublishAuth({
        hubUrl: targetHub,
        handleOverride: handleOverride || undefined,
        nameOverride: nameOverride || undefined,
        inviteCode: inviteCode || undefined,
        forceNew: true,
      });
      return 0;
    } catch (err) {
      console.error(`pgroast login: ${(err as Error).message}`);
      return 1;
    }
  }

  if (!token.trim().startsWith("pgroast_pub_")) {
    console.error('pgroast login: expected a publish token starting with "pgroast_pub_".');
    return 2;
  }

  const targetHub = normalizeHubUrl(hubUrl);
  const verified = await verifySavedAuthOnHub(targetHub, token.trim());
  const handle = verified.status === "valid" ? verified.handle : undefined;
  const name = verified.status === "valid" ? verified.name : undefined;
  const provider = verified.status === "valid" ? verified.provider : "token";
  saveAuth({
    hubUrl: targetHub,
    token: token.trim(),
    ...(handle ? { handle } : {}),
    ...(name ? { name } : {}),
    ...(provider ? { provider } : {}),
    ...(cfClientId ? { cfAccessClientId: cfClientId, cfAccessClientSecret: cfClientSecret } : {}),
  });
  if (handle) {
    console.log(
      `Signed in as @${handle}${name && name !== handle ? ` (${name})` : ""} via ${formatAuthMethod(provider)} (saved in ${AUTH_FILE_PATH}, mode 0600).`,
    );
  } else {
    console.log(`Saved publish token (${token.trim().slice(0, 18)}…) to ${AUTH_FILE_PATH} (mode 0600).`);
  }
  console.log(`Hub: ${targetHub}`);
  console.log("Future `npx pgroast@latest --publish` and `npx pgroast@latest publish` runs will recognize you automatically.");
  return 0;
}
