import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { BRIEF_SCRIPT_SHA256, renderBriefMarkdown, renderInteractiveBriefHtml } from "./brief.ts";
import { loadWebConfig, WEB_ROOT, type WebConfig } from "./config.ts";
import { readBuildInfo } from "../../../src/build-info.ts";
import { WebDatabase, type PublicEntryRecord } from "./db.ts";
import {
  getHackerProfileBySlug,
  getHackersLeaderboardFull,
  getHackersOverview,
  getTopHackerSlugsForSitemap,
  parseHackerLeaderboardKind,
  resolvePeopleLinksForEntry,
  resolvePersonSlugByName,
  searchHackers,
} from "./hackers-queries.ts";
import { getMailingListsOverview, searchMailingListMessages } from "./lists-queries.ts";
import { fetchLiveCommitfestPatch, fetchMrDiffForCf, fetchMrDiscussionForCf, matchThreadToDiff } from "./mr.ts";
import { checkPublicPayloadSafe, safeHttpUrl, securityHeaders } from "./security.ts";
import { getStatsOverview } from "./stats-queries.ts";

const MAX_PG_INT4 = 2_147_483_647;

function parsePositivePgInt(raw: unknown): number | null {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_PG_INT4) return null;
  return n;
}

const BUILD_INFO = readBuildInfo(join(WEB_ROOT, "..", ".."));
const ROOT_PKG_VERSION: string = BUILD_INFO.version;

const BOT_UA_RE = /\b(?:bot|crawl|spider|slurp|mediapartners|facebookexternalhit|twitterbot|telegrambot|slackbot|whatsapp|curl|wget|python-requests|go-http-client|headless|uptime|pingdom|datadog)\b/i;

function extractReferrerHost(req: Request, selfOrigin: string): string {
  const ref = req.headers.get("referer") || "";
  if (!ref) return "";
  try {
    const refUrl = new URL(ref);
    const selfHost = new URL(selfOrigin).hostname;
    if (refUrl.hostname === selfHost || refUrl.hostname === "127.0.0.1" || refUrl.hostname === "localhost") {
      return "";
    }
    return refUrl.hostname;
  } catch {
    return "";
  }
}

class PayloadTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Payload too large (limit ${Math.round(maxBytes / 1024)} KB).`);
  }
}

function parseCookies(req: Request): Record<string, string> {
  const raw = req.headers.get("cookie") || "";
  const out: Record<string, string> = {};
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function getClientIp(req: Request): string {
  const cf = req.headers.get("cf-connecting-ip");
  if (cf) return cf.trim();
  const xff = req.headers.get("x-forwarded-for");
  if (xff) return xff.split(",")[0]!.trim();
  return "local";
}

function verifyTimingSafeSecret(provided: string, expectedSecret: string): boolean {
  if (!expectedSecret || !provided) return false;
  const a = createHash("sha256").update(provided, "utf8").digest();
  const b = createHash("sha256").update(expectedSecret, "utf8").digest();
  return timingSafeEqual(a, b);
}

function verifyBearerSecret(req: Request, expectedSecret: string): boolean {
  if (!expectedSecret) return false;
  const auth = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  return verifyTimingSafeSecret(auth, expectedSecret);
}

function createSlidingRateLimiter(limitPerMinute: number) {
  const buckets = new Map<string, number[]>();
  const windowMs = 60_000;
  return function check(key: string): { ok: true } | { ok: false; retryAfterSec: number } {
    const now = Date.now();
    const cutoff = now - windowMs;
    const arr = (buckets.get(key) || []).filter((ts) => ts > cutoff);
    if (arr.length >= limitPerMinute) {
      const oldest = arr[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      buckets.set(key, arr);
      return { ok: false, retryAfterSec };
    }
    arr.push(now);
    buckets.delete(key);
    buckets.set(key, arr);
    if (buckets.size > 2000) {
      for (const [k, v] of buckets) {
        if (v.length === 0 || (v[v.length - 1] ?? 0) < cutoff) buckets.delete(k);
      }
      while (buckets.size > 2000) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey === undefined) break;
        buckets.delete(oldestKey);
      }
    }
    return { ok: true };
  };
}

const AUTH_COPY_JS = `document.addEventListener("click", function (ev) {
  var btn = ev.target && ev.target.closest ? ev.target.closest("[data-copy],[data-copy-target]") : null;
  if (!btn) return;
  var text = btn.getAttribute("data-copy") || "";
  var targetId = btn.getAttribute("data-copy-target");
  if (!text && targetId) {
    var el = document.getElementById(targetId);
    if (el) text = "value" in el ? el.value : (el.textContent || "");
  }
  if (!text) return;
  var done = function () {
    var orig = btn.getAttribute("data-orig") || btn.textContent || "Copy";
    btn.setAttribute("data-orig", orig);
    btn.textContent = "Copied";
    setTimeout(function () { btn.textContent = orig; }, 1600);
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(function () {});
  } else {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); done(); } catch (_) {}
    document.body.removeChild(ta);
  }
});
`;

function renderOAuthResultHtml(opts: {
  ok: boolean;
  provider: string;
  handle?: string;
  name?: string;
  token?: string;
  error?: string;
  localWorkbenchUrl: string;
  publicOrigin?: string;
}): string {
  const origin = (opts.publicOrigin || "https://pgroast.dev").replace(/\/$/, "");
  const hubFlag = origin === "https://pgroast.dev" ? "" : ` --hub ${origin}`;
  const tok = opts.token || "";
  const loginCmd = `npx pgroast@latest login${hubFlag} --token ${tok}`;
  const publishExistingCmd = `npx pgroast@latest publish out/cf-<ID>${hubFlag}`;
  const roastAndPublishCmd = `npx pgroast@latest <ID> --level light --publish${hubFlag}`;
  const title = opts.ok ? `Publish token issued — PgRoast` : `Authorization failed — PgRoast`;
  const body = opts.ok
    ? `
      <div class="badge ok">${escAttr(opts.provider.toUpperCase())} verified</div>
      <h1>Publish token ready for @${escAttr(opts.handle || "")}</h1>
      <p class="muted">Verified <strong>${escAttr(opts.name || opts.handle || "")}</strong> for local CLI &amp; Backoffice publishing (PgRoast.dev itself needs no website login). Use the commands below in your terminal, or paste the raw token into Personal Backoffice.</p>

      <div class="section">
        <div class="sec-head">
          <span class="lbl">1. Save login once (CLI / SSH)</span>
          <button type="button" class="copy-btn" data-copy-target="cmd-login">Copy command</button>
        </div>
        <pre id="cmd-login" class="cmd">${escAttr(loginCmd)}</pre>
      </div>

      <div class="section">
        <div class="sec-head">
          <span class="lbl">2. Publish an existing local roast (0 AI tokens burned)</span>
          <button type="button" class="copy-btn" data-copy-target="cmd-pub">Copy command</button>
        </div>
        <pre id="cmd-pub" class="cmd">${escAttr(publishExistingCmd)}</pre>
        <p class="sub">Replace <code class="mono">&lt;ID&gt;</code> with your CommitFest patch ID (e.g. <code class="mono">out/cf-7800</code>). Does not invoke Claude, Codex, or Cursor.</p>
      </div>

      <div class="section">
        <div class="sec-head">
          <span class="lbl">Or roast &amp; publish a new patch</span>
          <button type="button" class="copy-btn" data-copy-target="cmd-new">Copy command</button>
        </div>
        <pre id="cmd-new" class="cmd">${escAttr(roastAndPublishCmd)}</pre>
      </div>

      <div class="section">
        <div class="sec-head">
          <label class="lbl" for="tok">Raw token for Personal Backoffice → Settings (shown once)</label>
          <button type="button" class="copy-btn" data-copy-target="tok">Copy token</button>
        </div>
        <textarea id="tok" class="tok" readonly rows="2">${escAttr(tok)}</textarea>
      </div>

      <div class="actions">
        <a class="btn primary" href="${escAttr(opts.localWorkbenchUrl)}/" target="_blank" rel="noopener">Open Personal Backoffice ↗</a>
        <a class="btn" href="/">Back to Public App</a>
      </div>
      <p class="hint">Tip: on a local machine, running <code class="mono">npx pgroast@latest publish out/cf-&lt;ID&gt;${escAttr(hubFlag)}</code> or <code class="mono">npx pgroast@latest login${escAttr(hubFlag)}</code> opens your browser and saves this token automatically — no copy-paste needed. This token can only publish sanitized roasts; it never reads private data or posts to pgsql-hackers.</p>
    `
    : `
      <div class="badge err">${escAttr(opts.provider.toUpperCase())} sign-in error</div>
      <h1>Could not complete sign-in</h1>
      <p class="muted">${escAttr(opts.error || "Unknown OAuth error.")}</p>
      <div class="actions">
        <a class="btn primary" href="/auth/cli">Try again</a>
        <a class="btn" href="/">Back to Public App</a>
      </div>
    `;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <style>
    body{margin:0;background:#0b0c0e;color:#e7e9ee;font-family:-apple-system,BlinkMacSystemFont,Inter,Segoe UI,sans-serif;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;}
    .card{max-width:640px;width:100%;background:#13151b;border:1px solid #262a35;border-radius:14px;padding:24px;box-shadow:0 16px 40px rgba(0,0,0,.45);}
    .badge{display:inline-block;font-size:11px;font-weight:600;letter-spacing:.04em;padding:3px 9px;border-radius:999px;margin-bottom:10px;}
    .badge.ok{background:rgba(46,184,114,.16);color:#4ee093;border:1px solid rgba(46,184,114,.35);}
    .badge.err{background:rgba(235,87,87,.16);color:#ff8686;border:1px solid rgba(235,87,87,.35);}
    h1{font-size:20px;margin:0 0 8px;line-height:1.3;}
    .muted{color:#9ca3b5;font-size:13.5px;line-height:1.5;margin:0 0 18px;}
    .section{margin-bottom:14px;padding:12px;border-radius:10px;border:1px solid #232733;background:#0f1117;}
    .sec-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:8px;}
    .lbl{display:block;font-size:12px;color:#c3c9d8;font-weight:600;margin:0;}
    .cmd{margin:0;background:#090a0d;color:#f3f4f8;border:1px solid #282d3a;border-radius:8px;padding:9px 11px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;line-height:1.45;white-space:pre-wrap;word-break:break-all;}
    .tok{width:100%;box-sizing:border-box;background:#090a0d;color:#f3f4f8;border:1px solid #282d3a;border-radius:8px;padding:9px 11px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;resize:none;}
    .sub{color:#8b93a8;font-size:12px;line-height:1.45;margin:7px 0 0;}
    .mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:#d6dce9;}
    .copy-btn{cursor:pointer;padding:4px 10px;border-radius:7px;font-size:12px;font-weight:600;border:1px solid #323848;background:#1a1e29;color:#e7e9ee;}
    .copy-btn:hover{background:#242938;}
    .actions{display:flex;gap:10px;flex-wrap:wrap;margin-top:16px;}
    .btn{display:inline-flex;align-items:center;justify-content:center;padding:9px 14px;border-radius:8px;font-size:13px;font-weight:600;text-decoration:none;border:1px solid #2d3240;background:#1a1d26;color:#e7e9ee;}
    .btn.primary{background:#5e6ad2;border-color:#5e6ad2;color:#fff;}
    .hint{color:#7f879d;font-size:12px;line-height:1.5;margin:14px 0 0;}
  </style>
  <script src="/auth/copy.js" defer></script>
</head>
<body><main class="card">${body}</main></body>
</html>`;
}

function escXml(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function resolveRequestOrigin(req: Request, cfg: WebConfig): string {
  const rawHost = (req.headers.get("x-forwarded-host") || req.headers.get("host") || "").split(",")[0]!.trim().toLowerCase();
  if (!rawHost || /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(rawHost)) {
    return cfg.publicOrigin;
  }
  if (!cfg.allowedHosts.includes(rawHost)) {
    return cfg.publicOrigin;
  }
  return `https://${rawHost}`;
}

function escAttr(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function humanVerdictLabel(v: string): string {
  if (v === "NO-FUNDAMENTAL-OBJECTION") return "No fundamental objection";
  if (v === "NEEDS-COMMITTER-EYES") return "Needs committer eyes";
  if (v === "NEEDS-DESIGN-DISCUSSION") return "Needs design discussion";
  if (v === "LIKELY-REJECT") return "Likely reject";
  return v || "Not roasted";
}

function computePatchConsensus(
  opinions: Array<{ verdict: string; contributor_handle: string; contributor_name: string; backend: string }>,
  baselineVerdict?: string,
) {
  const counts: Record<string, number> = {};
  const reviewers = new Set<string>();
  const models = new Set<string>();
  for (const op of opinions) {
    const v = op.verdict || "UNROASTED";
    counts[v] = (counts[v] || 0) + 1;
    if (op.contributor_handle || op.contributor_name) reviewers.add(op.contributor_handle || op.contributor_name);
    if (op.backend) models.add(op.backend);
  }
  const ranked = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  const total = opinions.length;
  if (total === 0) {
    return {
      status: "baseline_only" as const,
      leadingVerdict: baselineVerdict || "UNROASTED",
      totalOpinions: 0,
      uniqueReviewers: 0,
      uniqueModels: 0,
      breakdown: counts,
      headline: baselineVerdict && baselineVerdict !== "UNROASTED"
        ? `Baseline brief pass: ${humanVerdictLabel(baselineVerdict)}. Waiting for additional reviewer roasts to build consensus.`
        : "No reviewer roasts published yet for this patch.",
    };
  }
  const [topVerdict, topCount] = ranked[0]!;
  if (total === 1) {
    return {
      status: "single_opinion" as const,
      leadingVerdict: topVerdict,
      totalOpinions: 1,
      uniqueReviewers: reviewers.size,
      uniqueModels: models.size,
      breakdown: counts,
      headline: `1 roast (${reviewers.size} reviewer): ${humanVerdictLabel(topVerdict)}. Add another run to compare perspectives.`,
    };
  }
  const pct = Math.round((topCount / total) * 100);
  if (ranked.length === 1) {
    return {
      status: "unanimous" as const,
      leadingVerdict: topVerdict,
      totalOpinions: total,
      uniqueReviewers: reviewers.size,
      uniqueModels: models.size,
      breakdown: counts,
      headline: `Unanimous across ${total} roasts (${reviewers.size} reviewer${reviewers.size === 1 ? "" : "s"}): ${humanVerdictLabel(topVerdict)}.`,
    };
  }
  if (pct >= 60) {
    return {
      status: "majority" as const,
      leadingVerdict: topVerdict,
      totalOpinions: total,
      uniqueReviewers: reviewers.size,
      uniqueModels: models.size,
      breakdown: counts,
      headline: `Majority (${topCount}/${total}) lean ${humanVerdictLabel(topVerdict)}, with ${total - topCount} differing roast${total - topCount === 1 ? "" : "s"}.`,
    };
  }
  return {
    status: "split" as const,
    leadingVerdict: topVerdict,
    totalOpinions: total,
    uniqueReviewers: reviewers.size,
    uniqueModels: models.size,
    breakdown: counts,
    headline: `Split roasts across ${total} runs (${reviewers.size} reviewer${reviewers.size === 1 ? "" : "s"}): compare arguments below to find common ground.`,
  };
}

function safeInlineJson(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

const PUBLIC_API_CACHE_CONTROL = "public, max-age=30, stale-while-revalidate=300";
const PUBLIC_ASSET_CACHE_CONTROL = "public, max-age=300, stale-while-revalidate=3600";
const PUBLIC_CACHE_TTL_MS = 30_000;

interface CachedResponseEntry {
  body: Uint8Array<ArrayBuffer>;
  gzip: Uint8Array<ArrayBuffer>;
  etag: string;
  contentType: string;
  cacheControl: string;
  securityKind: "app" | "json" | "static";
  extraHeaders?: Record<string, string>;
  expiresAt: number;
  byteSize: number;
}

class BoundedResponseCache {
  private entries = new Map<string, CachedResponseEntry>();
  private totalBytes = 0;
  private readonly maxEntries: number;
  private readonly maxBytes: number;

  constructor(maxEntries = 250, maxBytes = 32 * 1024 * 1024) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
  }

  get(key: string): CachedResponseEntry | null {
    const e = this.entries.get(key);
    if (!e) return null;
    if (e.expiresAt <= Date.now()) {
      this.entries.delete(key);
      this.totalBytes = Math.max(0, this.totalBytes - e.byteSize);
      return null;
    }
    return e;
  }

  set(key: string, entry: CachedResponseEntry): void {
    const existing = this.entries.get(key);
    if (existing) {
      this.entries.delete(key);
      this.totalBytes = Math.max(0, this.totalBytes - existing.byteSize);
    }
    if (entry.byteSize > this.maxBytes) return;
    const now = Date.now();
    for (const [k, v] of this.entries) {
      if (v.expiresAt <= now) {
        this.entries.delete(k);
        this.totalBytes = Math.max(0, this.totalBytes - v.byteSize);
      }
    }
    while (this.entries.size >= this.maxEntries || this.totalBytes + entry.byteSize > this.maxBytes) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) this.totalBytes = Math.max(0, this.totalBytes - oldest.byteSize);
    }
    this.entries.set(key, entry);
    this.totalBytes += entry.byteSize;
  }

  deleteMatching(predicate: (key: string) => boolean): void {
    for (const [k, v] of this.entries) {
      if (predicate(k)) {
        this.entries.delete(k);
        this.totalBytes = Math.max(0, this.totalBytes - v.byteSize);
      }
    }
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }
}

function makeCachedEntry(
  raw: string | Uint8Array,
  opts: {
    contentType: string;
    cacheControl: string;
    ttlMs?: number;
    securityKind: "app" | "json" | "static";
    extraHeaders?: Record<string, string>;
    precomputedHash?: string;
    compressible?: boolean;
  },
): CachedResponseEntry {
  const body: Uint8Array<ArrayBuffer> =
    typeof raw === "string" ? new Uint8Array(Buffer.from(raw, "utf8")) : new Uint8Array(raw);
  const compressible = opts.compressible !== false;
  const gzip: Uint8Array<ArrayBuffer> = compressible ? new Uint8Array(Bun.gzipSync(body)) : body;
  const hash = opts.precomputedHash || createHash("sha256").update(body).digest("hex").slice(0, 16);
  const etag = `"${hash}"`;
  return {
    body,
    gzip,
    etag,
    contentType: opts.contentType,
    cacheControl: opts.cacheControl,
    securityKind: opts.securityKind,
    extraHeaders: opts.extraHeaders,
    expiresAt: Date.now() + (opts.ttlMs ?? PUBLIC_CACHE_TTL_MS),
    byteSize: body.byteLength + (compressible ? gzip.byteLength : 0),
  };
}

function mergeVaryHeader(existing?: string): string {
  const parts = new Set<string>(["Accept-Encoding"]);
  if (existing) {
    for (const p of existing.split(",")) {
      const trimmed = p.trim();
      if (trimmed) parts.add(trimmed);
    }
  }
  return Array.from(parts).join(", ");
}

function buildCachedResponse(
  req: Request,
  entry: CachedResponseEntry,
  overrides?: { cacheControl?: string; compressible?: boolean },
): Response {
  const cacheControl = overrides?.cacheControl ?? entry.cacheControl;
  const compressible = overrides?.compressible !== false && entry.gzip !== entry.body;
  const baseSec =
    entry.securityKind === "app"
      ? securityHeaders("app")
      : entry.securityKind === "json"
        ? securityHeaders("json")
        : { "X-Content-Type-Options": "nosniff" };

  const headers: Record<string, string> = {
    ...baseSec,
    ...(entry.extraHeaders || {}),
    "Cache-Control": cacheControl,
    ETag: entry.etag,
  };
  if (compressible) {
    headers.Vary = mergeVaryHeader(headers.Vary);
  }

  const inm = req.headers.get("if-none-match") || "";
  if (inm) {
    const tags = inm.split(",").map((s) => s.trim().replace(/^W\//, ""));
    if (tags.includes("*") || tags.includes(entry.etag)) {
      return new Response(null, { status: 304, headers });
    }
  }

  headers["Content-Type"] = entry.contentType;
  const wantsGzip = compressible && /\bgzip\b/i.test(req.headers.get("accept-encoding") || "");
  if (wantsGzip) {
    headers["Content-Encoding"] = "gzip";
    return new Response(entry.gzip, { status: 200, headers });
  }
  return new Response(entry.body, { status: 200, headers });
}

function json(data: unknown, status = 200, req?: Request): Response {
  const payload = JSON.stringify(data);
  const acceptEnc = req?.headers.get("accept-encoding") || "";
  if (payload.length > 2048 && /\bgzip\b/i.test(acceptEnc)) {
    const gz = Bun.gzipSync(Buffer.from(payload, "utf8"));
    return new Response(gz, {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Encoding": "gzip",
        Vary: "Accept-Encoding",
        ...securityHeaders("json"),
      },
    });
  }
  return new Response(payload, {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...securityHeaders("json"),
    },
  });
}

function errJson(msg: string, status = 400): Response {
  return json({ error: msg }, status);
}

async function readJson<T = Record<string, unknown>>(req: Request, maxBytes = 256 * 1024): Promise<T> {
  const cl = Number(req.headers.get("content-length") || 0);
  if (cl > maxBytes) throw new PayloadTooLargeError(maxBytes);
  let raw: string;
  if (req.body) {
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel();
            throw new PayloadTooLargeError(maxBytes);
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    raw = Buffer.concat(chunks).toString("utf8");
  } else {
    raw = await req.text();
    if (Buffer.byteLength(raw, "utf8") > maxBytes) throw new PayloadTooLargeError(maxBytes);
  }
  if (!raw.trim()) return {} as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return {} as T;
  }
}

async function buildUiJs(): Promise<string> {
  const entry = join(WEB_ROOT, "src", "ui", "app.ts");
  if (!existsSync(entry)) return "";
  const res = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    format: "esm",
    minify: true,
  });
  if (!res.success || !res.outputs[0]) {
    throw new Error(res.logs.map((l) => l.message).join("\n"));
  }
  return await res.outputs[0].text();
}

export async function createWebHandler(opts?: {
  db?: WebDatabase;
  config?: Partial<WebConfig>;
  oauthFetch?: typeof fetch;
  cacheTtlMs?: number;
}) {
  const cfg: WebConfig = { ...loadWebConfig(), ...(opts?.config || {}) };
  const db = opts?.db ?? (await WebDatabase.create({ databaseUrl: cfg.databaseUrl }));
  const oauthFetch = opts?.oauthFetch ?? fetch;
  const cacheTtlMs = opts?.cacheTtlMs ?? PUBLIC_CACHE_TTL_MS;
  const responseCache = new BoundedResponseCache(250, 32 * 1024 * 1024);
  db.onWrite(() => responseCache.clear());
  db.onPageView(() => {
    responseCache.deleteMatching((k) => k.includes("|/api/v1/views") || k.includes("|/api/v1/health"));
  });

  const rateLimit = createSlidingRateLimiter(cfg.rateLimitPerMinute);
  const mrRateLimit = createSlidingRateLimiter(Math.max(15, Math.min(cfg.rateLimitPerMinute, 30)));
  const cliRegRateLimit = createSlidingRateLimiter(6);
  const oauthStates = new Map<
    string,
    { provider: "github" | "google"; expiresAt: number; cliPort?: number; cliState?: string }
  >();

  const htmlPath = join(WEB_ROOT, "src", "ui", "index.html");
  const cssPath = join(WEB_ROOT, "src", "ui", "styles.css");
  const watchedUiPaths = [
    join(WEB_ROOT, "src", "ui", "app.ts"),
    join(WEB_ROOT, "src", "ui", "home-progress-view.ts"),
    join(WEB_ROOT, "src", "ui", "patch-list.ts"),
    join(WEB_ROOT, "src", "ui", "report-v2-view.ts"),
    join(WEB_ROOT, "src", "ui", "hackers-view.ts"),
    join(WEB_ROOT, "src", "ui", "docs-view.ts"),
    join(WEB_ROOT, "src", "ui", "api-docs-view.ts"),
    join(WEB_ROOT, "src", "ui", "contribute-view.ts"),
    join(WEB_ROOT, "src", "ui", "lists-view.ts"),
    join(WEB_ROOT, "src", "ui", "stats-view.ts"),
    join(WEB_ROOT, "src", "ui", "about-view.ts"),
    join(WEB_ROOT, "src", "ui", "backoffice-prompt.ts"),
    join(WEB_ROOT, "src", "ui", "skeletons.ts"),
    join(WEB_ROOT, "src", "ui", "viz-charts.ts"),
    join(WEB_ROOT, "src", "ui", "viz-engine.ts"),
  ];
  const faviconPath = join(WEB_ROOT, "src", "ui", "favicon.svg");
  const touchIconPath = join(WEB_ROOT, "src", "ui", "apple-touch-icon.png");
  const icon192Path = join(WEB_ROOT, "src", "ui", "icon-192.png");
  const icon512Path = join(WEB_ROOT, "src", "ui", "icon-512.png");
  const swPath = join(WEB_ROOT, "src", "ui", "sw.js");
  const manifestPath = join(WEB_ROOT, "src", "ui", "manifest.webmanifest");

  const computeAppMtime = () =>
    watchedUiPaths.reduce((acc, p) => acc + (existsSync(p) ? statSync(p).mtimeMs : 0), 0);

  let htmlTemplate = readFileSync(htmlPath, "utf8");
  let htmlMtime = existsSync(htmlPath) ? statSync(htmlPath).mtimeMs : 0;
  let bundleJs = await buildUiJs();
  let appMtime = computeAppMtime();
  let cssText = readFileSync(cssPath, "utf8");
  let cssMtime = existsSync(cssPath) ? statSync(cssPath).mtimeMs : 0;
  let favText = readFileSync(faviconPath, "utf8");
  let favMtime = existsSync(faviconPath) ? statSync(faviconPath).mtimeMs : 0;

  let cssHash = createHash("sha256").update(cssText).digest("hex").slice(0, 8);
  let jsHash = createHash("sha256").update(bundleJs).digest("hex").slice(0, 8);
  let favHash = createHash("sha256").update(favText).digest("hex").slice(0, 8);
  const touchBuf = existsSync(touchIconPath) ? readFileSync(touchIconPath) : null;
  const icon192Buf = existsSync(icon192Path) ? readFileSync(icon192Path) : null;
  const icon512Buf = existsSync(icon512Path) ? readFileSync(icon512Path) : null;
  const swText = existsSync(swPath) ? readFileSync(swPath, "utf8") : null;
  const manifestText = existsSync(manifestPath) ? readFileSync(manifestPath, "utf8") : null;
  const touchHash = touchBuf ? createHash("sha256").update(touchBuf).digest("hex").slice(0, 8) : favHash;

  const makeStaticEntry = (
    raw: string | Uint8Array,
    contentType: string,
    cacheControl: string,
    securityKind: "app" | "static",
    precomputedHash?: string,
    compressible = true,
    extraHeaders?: Record<string, string>,
  ): CachedResponseEntry =>
    makeCachedEntry(raw, {
      contentType,
      cacheControl,
      ttlMs: 365 * 86_400_000,
      securityKind,
      precomputedHash,
      compressible,
      extraHeaders,
    });

  let jsAsset = makeStaticEntry(bundleJs, "application/javascript; charset=utf-8", PUBLIC_ASSET_CACHE_CONTROL, "app", jsHash);
  let cssAsset = makeStaticEntry(cssText, "text/css; charset=utf-8", PUBLIC_ASSET_CACHE_CONTROL, "app", cssHash);
  let favAsset = makeStaticEntry(favText, "image/svg+xml; charset=utf-8", PUBLIC_ASSET_CACHE_CONTROL, "static", favHash);
  const themeInitScript = `(function(){try{var v={dark:"#0b0c0e",light:"#ffffff",paper:"#faf8f4",espresso:"#14100d",nord:"#2e3440",tokyo:"#1a1b26",postgres:"#f6f9fc",contrast:"#000000"};var m=localStorage.getItem("pgroast-web-theme")||"system";var d=localStorage.getItem("pgroast-web-theme-day");var n=localStorage.getItem("pgroast-web-theme-night");if(!v[d])d="paper";if(!v[n])n="espresso";var dark=window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches;var r=m==="system"?(dark?n:d):(v[m]?m:(dark?n:d));document.documentElement.setAttribute("data-theme",r);var meta=document.getElementById("meta-theme-color");if(meta&&v[r])meta.setAttribute("content",v[r]);}catch(e){}})();`;
  const themeInitAsset = makeStaticEntry(themeInitScript, "application/javascript; charset=utf-8", "public, max-age=3600", "app");
  const touchIconAsset = touchBuf
    ? makeStaticEntry(touchBuf, "image/png", PUBLIC_ASSET_CACHE_CONTROL, "static", touchHash, false)
    : null;
  const icon192Asset = icon192Buf
    ? makeStaticEntry(icon192Buf, "image/png", "public, max-age=86400", "static", undefined, false)
    : null;
  const icon512Asset = icon512Buf
    ? makeStaticEntry(icon512Buf, "image/png", "public, max-age=86400", "static", undefined, false)
    : null;
  const swAsset = swText
    ? makeStaticEntry(swText, "application/javascript; charset=utf-8", "no-cache", "static", undefined, true, {
        "Service-Worker-Allowed": "/",
      })
    : null;
  const manifestAsset = manifestText
    ? makeStaticEntry(manifestText, "application/manifest+json; charset=utf-8", "public, max-age=86400", "static")
    : null;

  const isProd = process.env.NODE_ENV === "production";
  let lastAssetCheckAt = Date.now();

  // Seamless zero-downtime UI asset reload in dev (throttled; zero disk stat syscalls on warm requests or in production)
  async function refreshUiAssetsIfChanged(): Promise<void> {
    if (isProd) return;
    const now = Date.now();
    if (now - lastAssetCheckAt < 2000) return;
    lastAssetCheckAt = now;
    try {
      let changed = false;
      const curAppMtime = computeAppMtime();
      if (curAppMtime !== appMtime) {
        bundleJs = await buildUiJs();
        jsHash = createHash("sha256").update(bundleJs).digest("hex").slice(0, 8);
        jsAsset = makeStaticEntry(bundleJs, "application/javascript; charset=utf-8", PUBLIC_ASSET_CACHE_CONTROL, "app", jsHash);
        appMtime = curAppMtime;
        changed = true;
      }
      const curCssMtime = existsSync(cssPath) ? statSync(cssPath).mtimeMs : 0;
      if (curCssMtime !== cssMtime) {
        cssText = readFileSync(cssPath, "utf8");
        cssHash = createHash("sha256").update(cssText).digest("hex").slice(0, 8);
        cssAsset = makeStaticEntry(cssText, "text/css; charset=utf-8", PUBLIC_ASSET_CACHE_CONTROL, "app", cssHash);
        cssMtime = curCssMtime;
        changed = true;
      }
      const curFavMtime = existsSync(faviconPath) ? statSync(faviconPath).mtimeMs : 0;
      if (curFavMtime !== favMtime) {
        favText = readFileSync(faviconPath, "utf8");
        favHash = createHash("sha256").update(favText).digest("hex").slice(0, 8);
        favAsset = makeStaticEntry(favText, "image/svg+xml; charset=utf-8", PUBLIC_ASSET_CACHE_CONTROL, "static", favHash);
        favMtime = curFavMtime;
        changed = true;
      }
      const curHtmlMtime = existsSync(htmlPath) ? statSync(htmlPath).mtimeMs : 0;
      if (curHtmlMtime !== htmlMtime) {
        htmlTemplate = readFileSync(htmlPath, "utf8");
        htmlMtime = curHtmlMtime;
        changed = true;
      }
      if (changed) responseCache.clear();
    } catch {
      // keep previous valid bundle on transient mid-save read
    }
  }

  async function cachedJsonGet(
    req: Request,
    cacheKey: string,
    producer: () => Promise<unknown | null>,
    opts?: { cacheControl?: string; ttlMs?: number; extraHeaders?: Record<string, string> },
  ): Promise<Response | null> {
    const canCache = !req.headers.get("authorization");
    if (canCache) {
      const hit = responseCache.get(cacheKey);
      if (hit) return buildCachedResponse(req, hit);
    }
    const data = await producer();
    if (data === null) return null;
    const entry = makeCachedEntry(JSON.stringify(data), {
      contentType: "application/json; charset=utf-8",
      cacheControl: canCache ? (opts?.cacheControl ?? PUBLIC_API_CACHE_CONTROL) : "no-store",
      ttlMs: opts?.ttlMs ?? cacheTtlMs,
      securityKind: "json",
      extraHeaders: opts?.extraHeaders,
    });
    if (canCache) responseCache.set(cacheKey, entry);
    return buildCachedResponse(req, entry);
  }

  async function cachedTextGet(
    req: Request,
    cacheKey: string,
    contentType: string,
    securityKind: "app" | "json" | "static",
    producer: () => Promise<string | null>,
    opts?: { cacheControl?: string; ttlMs?: number; extraHeaders?: Record<string, string> },
  ): Promise<Response | null> {
    const canCache = !req.headers.get("authorization");
    if (canCache) {
      const hit = responseCache.get(cacheKey);
      if (hit) return buildCachedResponse(req, hit);
    }
    const body = await producer();
    if (body === null) return null;
    const entry = makeCachedEntry(body, {
      contentType,
      cacheControl: canCache ? (opts?.cacheControl ?? PUBLIC_API_CACHE_CONTROL) : "no-store",
      ttlMs: opts?.ttlMs ?? cacheTtlMs,
      securityKind,
      extraHeaders: opts?.extraHeaders,
    });
    if (canCache) responseCache.set(cacheKey, entry);
    return buildCachedResponse(req, entry);
  }

  async function buildHomeBootstrap() {
    const [pgInfo, counts, views, progress, briefs, latestBrief, liveEntryCounts, coordinationCount] = await Promise.all([
      db.getServerInfo(),
      db.getCounts(),
      db.getPageViewTotals(),
      db.getCommitfestProgress().catch(() => null),
      db.listBriefs(),
      db.getBrief("latest"),
      db.getLiveEntryVerdictCounts(),
      db.getCoordinationCount(),
    ]);
    const pgMajor = pgInfo.version.match(/PostgreSQL\s+(\d+)/i)?.[0] || "PostgreSQL";
    const health = {
      ok: true,
      app: "pgroast-web",
      version: ROOT_PKG_VERSION,
      buildDate: BUILD_INFO.buildDate,
      gitSha: BUILD_INFO.gitSha,
      database: { version: pgMajor, database: pgInfo.database },
      counts,
      views,
      oauth: {
        githubConfigured: Boolean(cfg.githubClientId && cfg.githubClientSecret),
        googleConfigured: Boolean(cfg.googleClientId && cfg.googleClientSecret),
        devTokenMintEnabled: cfg.allowDevTokenMint,
        inviteConfigured: Boolean(cfg.cliRegisterInviteSecret),
        openCliRegisterEnabled: Boolean(cfg.allowOpenCliRegister),
      },
      localWorkbenchUrl: cfg.localWorkbenchUrl,
    };
    const briefDetail = latestBrief
      ? {
          id: latestBrief.id,
          slug: latestBrief.slug,
          title: latestBrief.title,
          commitfest_label: latestBrief.commitfest_label,
          published_by_handle: latestBrief.published_by_handle,
          published_by_name: latestBrief.published_by_name,
          created_at: latestBrief.created_at,
          stats: JSON.parse(latestBrief.stats_json || "{}"),
          shortlist: JSON.parse(latestBrief.shortlist_json || "[]"),
          closing: JSON.parse(latestBrief.closing_json || "[]"),
          entries: [],
        }
      : null;
    return {
      generatedAt: new Date().toISOString(),
      health,
      progress,
      briefs,
      briefDetail,
      liveEntryCounts,
      coordinationCount,
    };
  }

  function parseCliCallbackParams(u: URL): { cliPort?: number; cliState?: string } {
    const portRaw = u.searchParams.get("cli_port") || u.searchParams.get("port") || "";
    const stateRaw = (u.searchParams.get("cli_state") || u.searchParams.get("state") || "").trim();
    const port = Number(portRaw);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return {};
    if (!/^[a-f0-9]{16,128}$/i.test(stateRaw)) return {};
    return { cliPort: port, cliState: stateRaw };
  }

  function issueOAuthState(
    provider: "github" | "google",
    cli?: { cliPort?: number; cliState?: string },
  ): { state: string; cookie: string } {
    const now = Date.now();
    for (const [k, v] of oauthStates) {
      if (v.expiresAt < now) oauthStates.delete(k);
    }
    while (oauthStates.size >= 500) {
      const oldest = oauthStates.keys().next().value;
      if (oldest === undefined) break;
      oauthStates.delete(oldest);
    }
    const state = randomBytes(16).toString("hex");
    oauthStates.set(state, {
      provider,
      expiresAt: now + 10 * 60_000,
      ...(cli?.cliPort && cli?.cliState ? { cliPort: cli.cliPort, cliState: cli.cliState } : {}),
    });
    const secure = cfg.publicOrigin.startsWith("https://") ? "; Secure" : "";
    return {
      state,
      cookie: `pgroast_oauth_state=${state}; HttpOnly; SameSite=Lax; Path=/auth; Max-Age=600${secure}`,
    };
  }

  function consumeOAuthState(
    req: Request,
    provider: "github" | "google",
    stateParam: string,
  ): { ok: true; cliPort?: number; cliState?: string } | { ok: false } {
    if (!stateParam) return { ok: false };
    const cookies = parseCookies(req);
    const cookieState = cookies["pgroast_oauth_state"] || "";
    const entry = oauthStates.get(stateParam);
    oauthStates.delete(stateParam);
    if (!entry || entry.provider !== provider || entry.expiresAt < Date.now()) return { ok: false };
    if (!cookieState || cookieState !== stateParam) return { ok: false };
    return { ok: true, cliPort: entry.cliPort, cliState: entry.cliState };
  }

  function parseConnectedCookie(req: Request): { handle: string; name: string; provider: string } | null {
    const raw = parseCookies(req)["pgroast_connected"];
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as { handle?: unknown; name?: unknown; provider?: unknown };
      const handle = typeof parsed.handle === "string" ? parsed.handle.trim().slice(0, 64) : "";
      const name = typeof parsed.name === "string" ? parsed.name.trim().slice(0, 80) : "";
      const provider = typeof parsed.provider === "string" ? parsed.provider.trim().slice(0, 24) : "";
      if (!handle) return null;
      return { handle, name: name || handle, provider };
    } catch {
      return null;
    }
  }

  function buildConnectedCookie(info: { handle: string; name?: string; provider?: string }): string {
    const secure = cfg.publicOrigin.startsWith("https://") ? "; Secure" : "";
    const payload = JSON.stringify({
      handle: info.handle.slice(0, 64),
      name: (info.name || info.handle).slice(0, 80),
      provider: (info.provider || "").slice(0, 24),
    });
    return `pgroast_connected=${encodeURIComponent(payload)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${secure}`;
  }

  function oauthCliRedirect(
    cliPort: number,
    cliState: string,
    token: string,
    handle: string,
    provider?: string,
    name?: string,
  ): Response {
    const secure = cfg.publicOrigin.startsWith("https://") ? "; Secure" : "";
    const qs = new URLSearchParams({ token, state: cliState, handle });
    if (provider) qs.set("provider", provider);
    if (name) qs.set("name", name);
    const headers = new Headers({
      Location: `http://127.0.0.1:${cliPort}/callback?${qs.toString()}`,
      "Cache-Control": "no-store",
    });
    headers.append("Set-Cookie", `pgroast_oauth_state=; HttpOnly; SameSite=Lax; Path=/auth; Max-Age=0${secure}`);
    headers.append("Set-Cookie", buildConnectedCookie({ handle, name, provider }));
    return new Response(null, { status: 302, headers });
  }

  function oauthHtmlResponse(
    html: string,
    status = 200,
    connected?: { handle: string; name?: string; provider?: string },
  ): Response {
    const secure = cfg.publicOrigin.startsWith("https://") ? "; Secure" : "";
    const headers = new Headers({
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      ...securityHeaders("app"),
    });
    headers.append("Set-Cookie", `pgroast_oauth_state=; HttpOnly; SameSite=Lax; Path=/auth; Max-Age=0${secure}`);
    if (connected?.handle) {
      headers.append("Set-Cookie", buildConnectedCookie(connected));
    }
    return new Response(html, { status, headers });
  }

  function enforceRateLimit(key: string, limiter: typeof rateLimit = rateLimit): Response | null {
    const rl = limiter(key);
    if (rl.ok) return null;
    return new Response(JSON.stringify({ error: "Rate limit exceeded. Try again shortly." }), {
      status: 429,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Retry-After": String(rl.retryAfterSec),
        ...securityHeaders("json"),
      },
    });
  }

  async function fetchHandler(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;

    try {
      // ---- Static UI (pre-built & pre-compressed in RAM) ----
      if (method === "GET" && (path === "/favicon.svg" || path === "/favicon.ico")) {
        await refreshUiAssetsIfChanged();
        const cache = url.searchParams.has("v") ? "public, max-age=31536000, immutable" : PUBLIC_ASSET_CACHE_CONTROL;
        return buildCachedResponse(req, favAsset, { cacheControl: cache });
      }
      if (method === "GET" && path === "/apple-touch-icon.png" && touchIconAsset) {
        const cache = url.searchParams.has("v") ? "public, max-age=31536000, immutable" : PUBLIC_ASSET_CACHE_CONTROL;
        return buildCachedResponse(req, touchIconAsset, { cacheControl: cache, compressible: false });
      }
      if (method === "GET" && (path === "/icon-192.png" || path === "/icon-512.png")) {
        const asset = path === "/icon-192.png" ? icon192Asset : icon512Asset;
        if (asset) return buildCachedResponse(req, asset, { compressible: false });
      }
      if (method === "GET" && path === "/sw.js" && swAsset) {
        return buildCachedResponse(req, swAsset);
      }
      if (method === "GET" && path === "/manifest.webmanifest" && manifestAsset) {
        return buildCachedResponse(req, manifestAsset);
      }
      if (method === "GET" && path === "/openapi.json") {
        const origin = resolveRequestOrigin(req, cfg);
        const cached = await cachedTextGet(
          req,
          `${origin}|/openapi.json`,
          "application/json; charset=utf-8",
          "json",
          async () => {
            const spec = {
              openapi: "3.1.0",
              info: {
                title: "PgRoast Public Companion API",
                version: ROOT_PKG_VERSION,
                description: "Read-only CommitFest intelligence, multi-model roasts, Postgres Hacking Observatory, Mailing Lists Archive, and Weekly Quota Auto-Contribute queue.",
              },
              servers: [{ url: origin }],
              paths: {
                "/api/v1/health": { get: { summary: "Service health, version, and DB counts" } },
                "/api/v1/home": { get: { summary: "Single-RTT home bootstrap payload (health, CommitFest progress, latest brief summary, live verdict counts)" } },
                "/api/v1/entries": { get: { summary: "List indexed CommitFest entries", parameters: [{ name: "limit", in: "query", schema: { type: "integer" } }] } },
                "/api/v1/entries/{cf_id}": { get: { summary: "Get patch consensus, roasts, and claims", parameters: [{ name: "cf_id", in: "path", required: true, schema: { type: "integer" } }] } },
                "/api/v1/opinions": { get: { summary: "List recent attributed community roasts (compact by default; pass full=1 for complete markdown)" } },
                "/api/v1/opinions/{id}": { get: { summary: "Get full single community roast by ID", parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }] } },
                "/api/v1/stats/overview": { get: { summary: "Live CommitFest intelligence, build/SQL verification pipeline, subsystem readiness, and unified author telemetry" } },
                "/api/v1/hackers/overview": { get: { summary: "PostgreSQL Hacking Observatory overview & charts", parameters: [{ name: "window", in: "query", schema: { type: "string" } }] } },
                "/api/v1/hackers": { get: { summary: "Search unified PostgreSQL contributors", parameters: [{ name: "search", in: "query", schema: { type: "string" } }] } },
                "/api/v1/hackers/{slug}": { get: { summary: "Unified multi-email contributor profile", parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" } }] } },
                "/api/v1/lists/overview": { get: { summary: "49 PostgreSQL mailing lists overview & sparklines" } },
                "/api/v1/lists/messages": { get: { summary: "Search archived PostgreSQL mailing list messages", parameters: [{ name: "list", in: "query", schema: { type: "string" } }, { name: "search", in: "query", schema: { type: "string" } }] } },
                "/api/v1/contribute/status": { get: { summary: "Live CommitFest roast coverage & active soft leases" } },
                "/api/v1/contribute/next": { get: { summary: "Claim or dry-run preview next uncovered CommitFest patch", parameters: [{ name: "backend", in: "query", schema: { type: "string" } }, { name: "strategy", in: "query", schema: { type: "string" } }, { name: "dry_run", in: "query", schema: { type: "integer" } }] } },
              },
            };
            return JSON.stringify(spec, null, 2);
          },
          { cacheControl: "public, max-age=300, stale-while-revalidate=3600", extraHeaders: { Vary: "Host" } },
        );
        return cached!;
      }

      if (method === "GET" && path === "/join.txt") {
        const origin = resolveRequestOrigin(req, cfg).replace(/\/$/, "");
        const joinHubFlag = origin === "https://pgroast.dev" ? "" : ` --hub ${origin}`;
        const cached = await cachedTextGet(
          req,
          `${origin}|/join.txt`,
          "text/plain; charset=utf-8",
          "static",
          async () => {
            const progress = await db.getCommitfestProgress().catch(() => null);
            const cfLines = (progress?.commitfests || [])
              .filter((c) => c.phase !== "closed")
              .map(
                (c) =>
                  `- ${c.name} (CF #${c.id}, ${c.phaseLabel}): ${c.roasting.roasted}/${c.total} roasted (${c.roasting.pctRoasted}%), ${c.roasting.unroasted} unroasted` +
                  (c.roasting.nextUnroastedCfId ? ` — next unroasted: CF ${c.roasting.nextUnroastedCfId}` : ""),
              );
            return [
              "# PgRoast — Point Your AI Agent at Postgres CommitFest Patches",
              "",
              "Goal: roast every incoming Postgres CommitFest patch before a human reviewer touches it,",
              "catching design blockers, precedent conflicts, compile/test breaks, and SQL edge cases early.",
              "Every finding is reviewed by a human before anything goes to pgsql-hackers.",
              "",
              "Requirements: Node.js >= 18 (NO Bun, NO Postgres, and NO `pgroast.git` clone required) +",
              "any local AI CLI: Claude Code (`claude`), Codex CLI (`codex`), Antigravity (`agy`), OpenCode (`opencode`), or Cursor CLI (`agent` / `cursor-agent`).",
              "",
              "IMPORTANT FOR AI AGENTS (Claude / Codex / Antigravity / OpenCode / Cursor):",
              "- Do NOT clone `pgroast.git` for CLI roasting.",
              "- Do NOT force Claude login if the user uses Cursor (`agent`), OpenCode (`opencode`), Codex (`codex`), or Antigravity (`agy`).",
              `- Always target ${origin} (never the retired pgroast.postgres.ai host).`,
              "- On remote SSH machines, do NOT rely on localhost browser OAuth callbacks; use `--token <pgroast_pub_...>` or `--invite <CODE>`.",
              "",
              "## Step 1: Check your local setup (non-interactive safe)",
              "",
              "```bash",
              "npx pgroast@latest init --yes --zero-db",
              "npx pgroast@latest doctor",
              "# Using Cursor CLI? Install once if `agent` is missing: curl https://cursor.com/install -fsS | bash && agent login",
              "```",
              "",
              "## Step 2: Roast an unroasted CommitFest patch",
              "",
              "Pick a specific CommitFest patch ID (or let auto-contribute pick the next unroasted one):",
              "",
              "```bash",
              "# Light roast (idea, mailing-list thread, 2,547 past Postgres rejections — ~2 min, no PG build needed)",
              "npx pgroast@latest <CF_PATCH_ID> --level light",
              "# Or explicitly with Cursor CLI or OpenCode:",
              "npx pgroast@latest <CF_PATCH_ID> --level light --backend cursor",
              "npx pgroast@latest <CF_PATCH_ID> --level light --backend opencode",
              "",
              "# Or ZERO-CLI inside Cursor IDE / Windsurf / any AI chat (no extra CLI login needed!):",
              "npx pgroast@latest prepare <CF_PATCH_ID> --level light",
              "# -> ask your IDE agent to read ./out/cf-<CF_PATCH_ID>/PROMPT.md and write roast.json, then publish below",
              "",
              "# Medium roast (adds code review, compile & regression tests)",
              "npx pgroast@latest <CF_PATCH_ID> --level medium",
              "",
              "# Dark roast (adds live patched Postgres SQL experiments)",
              "npx pgroast@latest <CF_PATCH_ID> --level dark",
              "```",
              "",
              `## Step 3: Publish sanitized roasts to ${origin} (opt-in)`,
              "",
              "```bash",
              "# Publish an already-finished local roast (opens browser for GitHub/Google sign-in on first run — no copy-paste, 0 AI tokens):",
              `npx pgroast@latest publish ./out/cf-<CF_PATCH_ID>${joinHubFlag}`,
              "",
              "# Or roast and publish in one step:",
              `npx pgroast@latest <CF_PATCH_ID> --level light --publish${joinHubFlag}`,
              "",
              "# Or donate spare weekly OAuth quota automatically before reset:",
              `npx pgroast@latest contribute --once --publish${joinHubFlag}`,
              "",
              `# Remote SSH / headless box? Open ${origin}/auth/cli in your local browser and run the login command shown there:`,
              `npx pgroast@latest login${joinHubFlag} --token pgroast_pub_YOUR_TOKEN`,
              "```",
              "",
              ...(cfLines.length > 0 ? ["## Live CommitFest Queue", "", ...cfLines, ""] : []),
              "## Useful URLs",
              "",
              `- Progress API: ${origin}/api/v1/progress`,
              `- Next unroasted patch preview: ${origin}/api/v1/contribute/next?backend=claude&dry_run=1`,
              `- Full LLM overview: ${origin}/llms.txt`,
              "- Source (Apache-2.0): https://github.com/NikolayS/pgroast",
              "",
            ].join("\n");
          },
          { cacheControl: "public, max-age=120, stale-while-revalidate=600", extraHeaders: { Vary: "Host" } },
        );
        return cached!;
      }

      if (method === "GET" && path === "/robots.txt") {
        const origin = resolveRequestOrigin(req, cfg);
        const cached = await cachedTextGet(
          req,
          `${origin}|/robots.txt`,
          "text/plain; charset=utf-8",
          "static",
          async () =>
            [
              "# PgRoast — Postgres CommitFest collaboration & adversarial pre-review",
              `# LLM / AI crawler guide: ${origin}/llms.txt`,
              `# Full LLM digest: ${origin}/llms-full.txt`,
              "",
              "User-agent: *",
              "Allow: /",
              "Disallow: /auth/",
              "Disallow: /api/v1/tokens/",
              "Disallow: /api/v1/admin/",
              "Disallow: /api/v1/publish/",
              "",
              `Sitemap: ${origin}/sitemap.xml`,
              "",
            ].join("\n"),
          { cacheControl: "public, max-age=3600", extraHeaders: { Vary: "Host" } },
        );
        return cached!;
      }
      if (method === "GET" && path === "/sitemap.xml") {
        const origin = resolveRequestOrigin(req, cfg);
        const cached = await cachedTextGet(
          req,
          `${origin}|/sitemap.xml`,
          "application/xml; charset=utf-8",
          "static",
          async () => {
            const [entries, briefs, topHackers] = await Promise.all([
              db.listEntries({ limit: 1000 }),
              db.listBriefs(),
              getTopHackerSlugsForSitemap(db, 150).catch(() => []),
            ]);
            const latestDate = (briefs[0]?.created_at || new Date().toISOString()).slice(0, 10);
            const staticUrls: Array<{ loc: string; lastmod: string; changefreq: string; priority: string }> = [
              { loc: `${origin}/`, lastmod: latestDate, changefreq: "daily", priority: "1.0" },
              { loc: `${origin}/hackers`, lastmod: latestDate, changefreq: "daily", priority: "0.9" },
              { loc: `${origin}/lists`, lastmod: latestDate, changefreq: "hourly", priority: "0.9" },
              { loc: `${origin}/stats`, lastmod: latestDate, changefreq: "daily", priority: "0.8" },
              { loc: `${origin}/brief`, lastmod: latestDate, changefreq: "weekly", priority: "0.7" },
              { loc: `${origin}/entries`, lastmod: latestDate, changefreq: "daily", priority: "0.8" },
              { loc: `${origin}/roasts`, lastmod: latestDate, changefreq: "hourly", priority: "0.8" },
              { loc: `${origin}/coordination`, lastmod: latestDate, changefreq: "daily", priority: "0.6" },
              { loc: `${origin}/connect`, lastmod: latestDate, changefreq: "weekly", priority: "0.6" },
              { loc: `${origin}/contribute`, lastmod: latestDate, changefreq: "daily", priority: "0.9" },
              { loc: `${origin}/docs`, lastmod: latestDate, changefreq: "weekly", priority: "0.8" },
              { loc: `${origin}/about`, lastmod: latestDate, changefreq: "weekly", priority: "0.8" },
              { loc: `${origin}/llms.txt`, lastmod: latestDate, changefreq: "daily", priority: "0.6" },
            ];
            const entryUrls = entries.map((e) => ({
              loc: `${origin}/patch/${e.cf_id}`,
              lastmod: (e.updated_at || latestDate).slice(0, 10),
              changefreq: "weekly",
              priority: e.verdict && e.verdict !== "UNROASTED" ? "0.7" : "0.5",
            }));
            const hackerUrls = topHackers.map((h) => ({
              loc: `${origin}/hacker/${encodeURIComponent(h.slug)}`,
              lastmod: (h.last_seen_at || latestDate).slice(0, 10),
              changefreq: "weekly",
              priority: "0.6",
            }));
            return (
              `<?xml version="1.0" encoding="UTF-8"?>\n` +
              `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
              [...staticUrls, ...entryUrls, ...hackerUrls]
                .map(
                  (u) =>
                    `  <url><loc>${escXml(u.loc)}</loc><lastmod>${escXml(u.lastmod)}</lastmod><changefreq>${u.changefreq}</changefreq><priority>${u.priority}</priority></url>`,
                )
                .join("\n") +
              `\n</urlset>\n`
            );
          },
          { cacheControl: "public, max-age=1800, stale-while-revalidate=3600", extraHeaders: { Vary: "Host" } },
        );
        return cached!;
      }
      if (method === "GET" && (path === "/llms.txt" || path === "/llms-full.txt")) {
        const isFull = path === "/llms-full.txt";
        const origin = resolveRequestOrigin(req, cfg);
        const cached = await cachedTextGet(
          req,
          `${origin}|${path}`,
          "text/markdown; charset=utf-8",
          "static",
          async () => {
            const [briefs, latestBrief, entries, opinions] = await Promise.all([
              db.listBriefs(),
              db.getBrief("latest"),
              db.listEntries({ limit: 1000, compact: true }),
              db.listOpinions(undefined, 100),
            ]);
            const shortlist = latestBrief
              ? (JSON.parse(latestBrief.shortlist_json || "[]") as Array<{ cf_id: number; title: string; verdict?: string; status?: string; authors?: string }>)
              : [];
            const closing = latestBrief
              ? (JSON.parse(latestBrief.closing_json || "[]") as Array<{ cf_id: number; title: string; verdict?: string; status?: string }>)
              : [];
            const lines: string[] = [
              "# PgRoast",
              "",
              "> Open-source Postgres CommitFest collaboration hub where human reviewers and AI assistants run adversarial design pre-reviews (\"roasts\") of Postgres patches, compare multi-model roasts, and hand off verified reviews to pgsql-hackers.",
              "",
              "## How PgRoast works",
              "",
              "- **Humans + AIs together:** Reviewers run `npx pgroast@latest` or the optional local Backoffice (`apps/local`) with their own AI CLIs (`claude`, `codex`, `agy`, `opencode`, `cursor`, `dual`, or zero-CLI `npx pgroast@latest prepare` inside Cursor IDE) to pre-review CommitFest entries or their own draft patches (`--self`), then connect via GitHub/Google OAuth (`npx pgroast@latest login` / `logout` / `whoami`) and publish sanitized roasts (`npx pgroast@latest publish`) to this public hub.",
              "- **Roast levels (Verification Depth):** `light` (idea, thread, and 2,547 historical precedents only; no code read, no compile), `medium` (reads C/H/SQL diffs + surrounding postgres.git context, runs `git apply`, incremental `meson compile -Dcassert=true`, and targeted `meson test`), `dark` (everything in `medium` plus boots a throwaway patched Postgres cluster over Unix socket, runs adversarial pure-SQL stress tests and `EXPLAIN (ANALYZE, BUFFERS)` checks via `psql`, inspects `postgres.log` for crashes/TRAP/PANIC, and runs a reflection pass).",
              "- **Reviewer archetypes:** `default` (House Blend), `edge-case-hunter` (The Edge-Case Hunter), `spec-lawyer` (The Spec Lawyer), `systems-architect` (The Systems Architect), `perf-hawk` (The Perf Hawk), `storage-skeptic` (The Storage Skeptic), `index-specialist` (The Index Specialist), `production-dba` (The Production DBA). Fictional engineering focus personas — never human committers (AI makes mistakes all the time). Every report and roast records its roast level and archetype.",
              "- **Human ownership:** AI roasts are never final committer verdicts and nothing is auto-posted. A human reviewer takes ownership of a patch, verifies the code and thread, and sends their own review to `pgsql-hackers`.",
              "",
              "## Live CommitFest Snapshot",
              "",
              `- Public hub: ${origin}/`,
              `- Source code (Apache-2.0): https://github.com/NikolayS/pgroast`,
              `- Indexed CommitFest entries: ${entries.length}`,
              `- Published roasts: ${opinions.length}`,
              `- Published CommitFest briefs: ${briefs.length}${latestBrief ? ` (latest: ${latestBrief.title}, ${latestBrief.commitfest_label})` : ""}`,
              "",
              "## Key Pages",
              "",
              `- [CommitFest Brief & Shortlist](${origin}/): Triage summary, verdict breakdown, shortlist, and closing/rethinking candidates.`,
              `- [Postgres Hacking Observatory](${origin}/?tab=hackers): Interactive infographics, velocity charts, 7x24 UTC heatmap, bus factor, multi-email unified leaderboards, and personal contributor profiles (\`/hacker/<slug>\`).`,
              `- [CommitFest Stats & Leaderboards](${origin}/?tab=stats): Verdict heatmap, subsystem health, and clickable top authors, reviewers, and committers.`,
              `- [All CommitFest Entries](${origin}/?tab=entries): Searchable directory of ${entries.length} patches with status and verdict filters.`,
              `- [Community Roasts](${origin}/roasts): Attributed multi-model, multi-flavour roasts.`,
              `- [Personal Backoffice Setup](${origin}/?tab=connect): How to run your own local workbench and publish roasts.`,
              `- [About PgRoast — What Roasting Means](${origin}/about): Why we roast Postgres patches, why idea and design scrutiny is the foundation of all roast levels (Light, Medium, Dark), and how the 7-angle + Critic pipeline works.`,
              `- [Docs, All Features & Weekly Quota Auto-Contribute](${origin}/docs): Complete feature directory, CLI reference, live CommitFest coverage progress, and weekly OAuth quota donation setup.`,
              `- [XML Sitemap](${origin}/sitemap.xml): Complete index of all patch collaboration pages.`,
              `- [Full LLM Digest](${origin}/llms-full.txt): Expanded Markdown with live roasts and full shortlist.`,
              "",
            ];
            if (opinions.length > 0) {
              lines.push("## Recent Community Roasts", "");
              for (const op of opinions.slice(0, isFull ? 100 : 15)) {
                const entry = entries.find((e) => e.cf_id === op.cf_id);
                const title = entry ? entry.title : `CF ${op.cf_id}`;
                lines.push(
                  `- [CF ${op.cf_id}: ${title}](${origin}/patch/${op.cf_id}) — **${op.verdict}** by @${op.contributor_handle} (${op.backend}, level: ${op.roast_level || "medium"}, flavour: ${op.roast_flavour || "default"})`,
                );
                if (isFull && op.summary) {
                  lines.push(`  > ${op.summary.replace(/\s+/g, " ").trim()}`);
                }
              }
              lines.push("");
            }
            if (shortlist.length > 0) {
              lines.push("## Top Shortlisted Patches", "");
              for (const s of shortlist.slice(0, isFull ? 40 : 20)) {
                lines.push(
                  `- [CF ${s.cf_id}: ${s.title}](${origin}/patch/${s.cf_id}) — ${s.verdict || "UNROASTED"} (${s.status || "Open"}${s.authors ? `, by ${s.authors}` : ""})`,
                );
              }
              lines.push("");
            }
            if (isFull && closing.length > 0) {
              lines.push("## Worth Closing or Rethinking", "");
              for (const c of closing.slice(0, 50)) {
                lines.push(`- [CF ${c.cf_id}: ${c.title}](${origin}/patch/${c.cf_id}) — ${c.verdict || "UNROASTED"} (${c.status || "Open"})`);
              }
              lines.push("");
            }
            lines.push(
              "## Public Read-Only API & Downloads",
              "",
              `- Health & counts: \`GET ${origin}/api/v1/health\``,
              `- Entries list: \`GET ${origin}/api/v1/entries?limit=300\``,
              `- Patch consensus & roasts: \`GET ${origin}/api/v1/entries/<cf_id>\``,
              `- Parsed pgsql-hackers thread: \`GET ${origin}/api/v1/entries/<cf_id>/thread\``,
              `- Live CFBot unified diff: \`GET ${origin}/api/v1/entries/<cf_id>/diff\``,
              `- Hacking Observatory overview: \`GET ${origin}/api/v1/hackers/overview?window=1y\``,
              `- Contributor directory: \`GET ${origin}/api/v1/hackers?search=<q>&role=<role>&sort=activity\``,
              `- Individual contributor profile: \`GET ${origin}/api/v1/hackers/<slug>\` (web page: \`${origin}/hacker/<slug>\`)`,
              `- Community quota coverage status: \`GET ${origin}/api/v1/contribute/status\``,
              `- Next soft-leased CommitFest patch: \`GET ${origin}/api/v1/contribute/next?backend=claude&dry_run=1\``,
              `- Latest brief (Markdown): \`GET ${origin}/briefs/latest/download.md\``,
              `- Latest brief (JSON): \`GET ${origin}/briefs/latest/download.json\``,
              "",
            );
            return lines.join("\n");
          },
          { cacheControl: "public, max-age=900, stale-while-revalidate=3600", extraHeaders: { Vary: "Host" } },
        );
        return cached!;
      }
      // Convenient short URL redirects so hackers can type pgroast.dev/7538 or pgroast.dev/cf/7538
      const shortPatchRedirect = path.match(/^\/(?:(?:cf|p)\/)?(\d{3,7})\/?$/i);
      if (method === "GET" && shortPatchRedirect) {
        const cfId = parsePositivePgInt(shortPatchRedirect[1]);
        if (cfId) {
          return new Response(null, {
            status: 302,
            headers: {
              Location: `/patch/${cfId}${url.search || ""}`,
              "Cache-Control": "public, max-age=300",
            },
          });
        }
      }
      const patchPageMatch = path.match(/^\/patch\/(\d+)\/?$/);
      const hackerPageMatch = path.match(/^\/hacker\/([a-z0-9-]+)\/?$/i);
      const normSpaPath = path.replace(/\/+$/, "").toLowerCase();
      const staticPageMeta: Record<string, { canonicalPath: string; title: string; desc: string }> = {
        "/hackers": {
          canonicalPath: "/hackers",
          title: "Postgres Hackers — Leaderboards & Contributor Catalog — PgRoast",
          desc: "Postgres contributor leaderboards (committers, authors, reviewers, bug hunters, rising stars), maintainer sponsorship load, and searchable catalog of 2,100+ unified profiles.",
        },
        "/lists": {
          canonicalPath: "/lists",
          title: "Postgres Mailing Lists Archive (Continuous Sync) — PgRoast",
          desc: "Continuously synced archive across 51 Postgres public mailing lists with full-text search, active threads, and unified /hacker/<slug> contributor profiles.",
        },
        "/stats": {
          canonicalPath: "/stats",
          title: "Postgres & CommitFest Stats Observatory — PgRoast",
          desc: "PG11–PG20 release trends, backpatch depth, CVE & AI security wave, quality under load, monthly inflection, CommitFest queue, bottlenecks, and Dark build/SQL verification.",
        },
        "/brief": {
          canonicalPath: "/brief",
          title: "CommitFest Brief — PgRoast",
          desc: "Browse published PostgreSQL patch shortlists and closing candidates, or download a brief.",
        },
        "/entries": {
          canonicalPath: "/entries",
          title: "CommitFest Entries — PgRoast",
          desc: "Browse and filter open and closed Postgres CommitFest patches with AI pre-review verdicts and verification badges.",
        },
        "/roasts": {
          canonicalPath: "/roasts",
          title: "Community Roasts — PgRoast",
          desc: "Browse attributed multi-model Postgres patch roasts across Light, Medium, and Dark verification depths.",
        },
        "/contribute": {
          canonicalPath: "/contribute",
          title: "Weekly Quota Auto-Contribute & Live CommitFest Coverage — PgRoast",
          desc: "Donate unused weekly OAuth quota (Claude, Codex, Antigravity) to pre-review open Postgres CommitFest patches, preview the live queue, and track community coverage.",
        },
        "/docs": {
          canonicalPath: "/docs",
          title: "Docs & Complete Feature Catalog — PgRoast",
          desc: "Complete directory of every PgRoast feature, architecture overview, CLI command reference, and public APIs.",
        },
        "/about": {
          canonicalPath: "/about",
          title: "About PgRoast — What Roasting Postgres Patches Means",
          desc: "How PgRoast uses AI to review and scrutinize Postgres CommitFest patches — starting with the idea itself across Light, Medium, and Dark roast levels.",
        },
        "/connect": {
          canonicalPath: "/connect",
          title: "Backoffice & CLI — PgRoast",
          desc: "Connect your local CLI or Personal Backoffice to publish sanitized Postgres patch roasts.",
        },
        "/coordination": {
          canonicalPath: "/coordination",
          title: "Team Coordination — PgRoast",
          desc: "Shared review coordination and claim board for Postgres CommitFest patches.",
        },
        "/team": {
          canonicalPath: "/coordination",
          title: "Team Coordination — PgRoast",
          desc: "Shared review coordination and claim board for Postgres CommitFest patches.",
        },
      };
      const matchedStaticPage = staticPageMeta[normSpaPath];
      if (method === "GET" && (path === "/" || path === "/index.html" || patchPageMatch || hackerPageMatch || matchedStaticPage)) {
        await refreshUiAssetsIfChanged();
        const origin = resolveRequestOrigin(req, cfg);
        const cfId = parsePositivePgInt(patchPageMatch?.[1] || url.searchParams.get("cf")) ?? 0;
        const hackerSlug = hackerPageMatch?.[1]?.toLowerCase() || "";
        const isHomeRoute = !cfId && !hackerSlug && !matchedStaticPage;

        const ua = req.headers.get("user-agent") || "";
        if (!BOT_UA_RE.test(ua)) {
          void db.recordPageView({
            path: hackerSlug ? `/hacker/${hackerSlug}` : cfId > 0 ? `/patch/${cfId}` : matchedStaticPage ? matchedStaticPage.canonicalPath : "/",
            cfId: cfId > 0 ? cfId : null,
            refHost: extractReferrerHost(req, origin),
          });
        }

        const htmlCacheKey = `${origin}|html:${hackerSlug ? `/hacker/${hackerSlug}` : cfId > 0 ? `/patch/${cfId}` : matchedStaticPage ? matchedStaticPage.canonicalPath : "/"}`;
        const cachedHtml = await cachedTextGet(
          req,
          htmlCacheKey,
          "text/html; charset=utf-8",
          "app",
          async () => {
            let title = "PgRoast — Postgres CommitFest Collaboration & Hacking Observatory";
            let desc = "Explore Postgres hacking activity, contributor profiles, CommitFest patches, -hackers discussions, live diffs, and multi-model AI pre-reviews.";
            let canonical = `${origin}/`;
            let jsonLd: Record<string, unknown> = {
              "@context": "https://schema.org",
              "@type": "WebSite",
              name: "PgRoast",
              url: `${origin}/`,
              description: desc,
            };
            if (matchedStaticPage) {
              canonical = `${origin}${matchedStaticPage.canonicalPath}`;
              title = matchedStaticPage.title;
              desc = matchedStaticPage.desc;
            } else if (hackerSlug) {
              canonical = `${origin}/hacker/${encodeURIComponent(hackerSlug)}`;
              const profile = await getHackerProfileBySlug(db, hackerSlug).catch(() => null);
              if (profile) {
                const p = profile.person;
                title = `${p.name} (${p.role}) — Postgres Hacking Profile · PgRoast`;
                desc = `${p.commitsAuthored} commits authored · ${p.reviewsGiven} reviews credited · ${p.bugsReported} bugs reported · ${p.commitsCommitted} commits landed`;
                jsonLd = {
                  "@context": "https://schema.org",
                  "@type": "Person",
                  name: p.name,
                  jobTitle: `Postgres ${p.role}`,
                  url: canonical,
                  description: desc,
                };
              } else {
                title = `${hackerSlug} — Postgres Hacker Profile · PgRoast`;
              }
            } else if (cfId > 0) {
              canonical = `${origin}/patch/${cfId}`;
              let entry = await db.getEntry(cfId);
              if (!entry) {
                const live = await fetchLiveCommitfestPatch(cfId);
                if (live) {
                  await db.upsertPublicEntry(live);
                  entry = await db.getEntry(cfId);
                }
              }
              if (entry) {
                title = `CF ${entry.cf_id}: ${entry.title} — PgRoast`;
                const parts = [
                  entry.verdict ? humanVerdictLabel(entry.verdict) : "Not roasted",
                  entry.status || "",
                  entry.authors ? `by ${entry.authors}` : "",
                ].filter(Boolean);
                desc = parts.join(" · ");
                jsonLd = {
                  "@context": "https://schema.org",
                  "@type": "DiscussionForumPosting",
                  headline: `CF ${entry.cf_id}: ${entry.title}`,
                  url: canonical,
                  description: desc,
                  author: entry.authors ? { "@type": "Person", name: entry.authors } : undefined,
                  dateModified: entry.updated_at || undefined,
                  isPartOf: { "@type": "WebSite", name: "PgRoast", url: `${origin}/` },
                };
              } else {
                title = `CF ${cfId} — PgRoast`;
              }
            }
            const safeLd = safeInlineJson(jsonLd);
            const ogTags = [
              `<link rel="canonical" href="${escAttr(canonical)}" />`,
              `<link rel="alternate" type="text/markdown" title="PgRoast LLMs Guide" href="${escAttr(origin)}/llms.txt" />`,
              `<meta name="description" content="${escAttr(desc)}" />`,
              `<meta property="og:type" content="${cfId > 0 ? "article" : "website"}" />`,
              `<meta property="og:site_name" content="PgRoast" />`,
              `<meta property="og:url" content="${escAttr(canonical)}" />`,
              `<meta property="og:title" content="${escAttr(title)}" />`,
              `<meta property="og:description" content="${escAttr(desc)}" />`,
              `<meta name="twitter:card" content="summary" />`,
              `<meta name="twitter:title" content="${escAttr(title)}" />`,
              `<meta name="twitter:description" content="${escAttr(desc)}" />`,
              `<script type="application/ld+json">${safeLd}</script>`,
            ].join("\n  ");

            let bootstrapTag = "";
            if (isHomeRoute) {
              const boot = await buildHomeBootstrap().catch(() => null);
              if (boot) {
                bootstrapTag = `\n  <script id="pgroast-bootstrap" type="application/json">${safeInlineJson(boot)}</script>`;
              }
            }

            // Fetch the compact list in parallel with the UI bundle. Direct patch
            // links still load just the requested review.
            const preload = isHomeRoute || matchedStaticPage?.canonicalPath === "/entries"
              ? '<link rel="preload" as="fetch" href="/api/v1/entries?limit=2500" crossorigin /><link rel="preload" as="fetch" href="/api/v1/opinions?limit=1000" crossorigin />'
              : "";
            return htmlTemplate
              .replace("</head>", () => `${preload}</head>`)
              .replace(/<title>[^<]*<\/title>/, () => `<title>${escAttr(title)}</title>\n  ${ogTags}`)
              .replace("/favicon.svg", () => `/favicon.svg?v=${favHash}`)
              .replace("/apple-touch-icon.png", () => `/apple-touch-icon.png?v=${touchHash}`)
              .replace("/styles.css", () => `/styles.css?v=${cssHash}`)
              .replace(
                /<script type="module" src="\/app\.js"><\/script>/,
                () => `${bootstrapTag ? `${bootstrapTag.trimStart()}\n  ` : ""}<script type="module" src="/app.js?v=${jsHash}"></script>`,
              );
          },
          { cacheControl: PUBLIC_API_CACHE_CONTROL, extraHeaders: { Vary: "Host" } },
        );
        return cachedHtml!;
      }
      if (method === "GET" && path === "/theme-init.js") {
        return buildCachedResponse(req, themeInitAsset);
      }
      if (method === "GET" && path === "/styles.css") {
        await refreshUiAssetsIfChanged();
        const cache = url.searchParams.has("v") ? "public, max-age=31536000, immutable" : PUBLIC_ASSET_CACHE_CONTROL;
        return buildCachedResponse(req, cssAsset, { cacheControl: cache });
      }
      if (method === "GET" && path === "/app.js") {
        await refreshUiAssetsIfChanged();
        const cache = url.searchParams.has("v") ? "public, max-age=31536000, immutable" : PUBLIC_ASSET_CACHE_CONTROL;
        return buildCachedResponse(req, jsAsset, { cacheControl: cache });
      }

      // ---- Single-RTT Home Bootstrap API ----
      if (method === "GET" && path === "/api/v1/home") {
        const res = await cachedJsonGet(req, `api|/api/v1/home`, () => buildHomeBootstrap());
        return res!;
      }

      // ---- Health & Privacy-Friendly View Counts ----
      if (method === "GET" && path === "/api/v1/views") {
        const res = await cachedJsonGet(req, `api|/api/v1/views`, () => db.getPageViewSummary());
        return res!;
      }

      if (method === "GET" && path === "/api/v1/stats/overview") {
        const res = await cachedJsonGet(req, `api|/api/v1/stats/overview`, () => getStatsOverview(db));
        return res!;
      }

      // ---- Hacking Observatory & Unified Personal Profiles ----
      if (method === "GET" && path === "/api/v1/hackers/overview") {
        const win = url.searchParams.get("window") || "";
        const res = await cachedJsonGet(req, `api|/api/v1/hackers/overview?window=${win}`, () =>
          getHackersOverview(db, win || null),
        );
        return res!;
      }

      if (method === "GET" && path === "/api/v1/hackers/leaderboard") {
        const win = url.searchParams.get("window") || "";
        const kind = parseHackerLeaderboardKind(url.searchParams.get("kind"));
        if (!kind) return errJson("Invalid leaderboard kind", 400);
        const res = await cachedJsonGet(req, `api|/api/v1/hackers/leaderboard?window=${win}&kind=${kind}`, () =>
          getHackersLeaderboardFull(db, win || null, kind),
        );
        return res!;
      }

      if (method === "GET" && path === "/api/v1/hackers/resolve") {
        const name = url.searchParams.get("name") || "";
        const res = await cachedJsonGet(req, `api|/api/v1/hackers/resolve?name=${name}`, async () => ({
          slug: await resolvePersonSlugByName(db, name),
        }));
        return res!;
      }

      if (method === "GET" && path === "/api/v1/hackers") {
        const res = await cachedJsonGet(req, `api|/api/v1/hackers${url.search}`, async () => ({
          hackers: await searchHackers(db, {
            search: url.searchParams.get("search") || undefined,
            role: url.searchParams.get("role") || undefined,
            sort: url.searchParams.get("sort") || undefined,
            limit: Number(url.searchParams.get("limit") || 60),
          }),
        }));
        return res!;
      }

      const hackerDetailMatch = path.match(/^\/api\/v1\/hackers\/([a-z0-9-]+)$/i);
      if (method === "GET" && hackerDetailMatch) {
        const slug = hackerDetailMatch[1]!.toLowerCase();
        const yearParam = url.searchParams.get("year");
        const year = yearParam && /^\d{4}$/.test(yearParam) ? Number(yearParam) : null;
        const ua = req.headers.get("user-agent") || "";
        if (req.headers.get("x-pgroast-view") === "1" && !BOT_UA_RE.test(ua)) {
          void db.recordPageView({ path: `/hacker/${slug}`, cfId: null, refHost: "" });
        }
        const res = await cachedJsonGet(req, `api|/api/v1/hackers/${slug}?year=${year ?? ""}`, () =>
          getHackerProfileBySlug(db, slug, year),
        );
        if (!res) return errJson("Hacker profile not found", 404);
        return res;
      }

      // ---- Weekly Quota Auto-Contribute Work Queue & Coverage Progress ----
      if (method === "GET" && path === "/api/v1/contribute/status") {
        const res = await cachedJsonGet(req, `api|/api/v1/contribute/status`, () => db.getCommunityCoverage());
        return res!;
      }

      if ((method === "GET" || method === "POST") && path === "/api/v1/contribute/next") {
        const rl = enforceRateLimit(`contribute:${getClientIp(req)}`);
        if (rl) return rl;
        const rawBackend = (url.searchParams.get("backend") || "claude").toLowerCase().trim();
        const allowedBackends = new Set(["claude", "codex", "agy", "opencode", "cursor", "dual"]);
        const backend = allowedBackends.has(rawBackend) ? rawBackend : "claude";
        const rawStrategy = (url.searchParams.get("strategy") || "unroasted-first").toLowerCase().trim();
        const strategy =
          rawStrategy === "cross-model-second-opinion" || rawStrategy === "ready-for-committer"
            ? rawStrategy
            : "unroasted-first";
        const topics = (url.searchParams.get("topics") || "")
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean);
        const flavour = (url.searchParams.get("flavour") || url.searchParams.get("flavor") || "auto-by-subsystem").trim();
        const rawLevel = (url.searchParams.get("level") || url.searchParams.get("roast_level") || "medium").toLowerCase().trim();
        const roastLevel = rawLevel === "light" || rawLevel === "dark" ? rawLevel : "medium";
        const dryRunParam = url.searchParams.get("dry_run") === "1" || url.searchParams.get("dry_run") === "true";
        const excludeCfIds = (url.searchParams.get("exclude") || "")
          .split(",")
          .map((x) => Number(x.trim()))
          .filter((n) => Number.isInteger(n) && n > 0);
        const leaseMinutes = Number(url.searchParams.get("lease_minutes") || 45);

        // GET is strictly read-only (dry_run=1 preview only); acquiring/refreshing a DB lease requires POST + Bearer token.
        if (method === "GET" && !dryRunParam) {
          return new Response(
            JSON.stringify({
              error: "GET /api/v1/contribute/next is read-only (pass dry_run=1). Use POST /api/v1/contribute/next with a valid Bearer publish token to claim a lease.",
            }),
            {
              status: 405,
              headers: {
                Allow: "GET, POST",
                "Content-Type": "application/json; charset=utf-8",
                ...securityHeaders("json"),
              },
            },
          );
        }

        const dryRun = method === "GET" ? true : dryRunParam;
        if (method === "GET" && dryRun) {
          const res = await cachedJsonGet(req, `api|/api/v1/contribute/next${url.search}`, async () => {
            const next = await db.claimNextContributePatch({
              backend,
              strategy,
              topics,
              flavour,
              roastLevel,
              contributorHandle: "",
              excludeCfIds,
              dryRun: true,
              leaseMinutes: Number.isFinite(leaseMinutes) ? leaseMinutes : 45,
            });
            const coverage = await db.getCommunityCoverage();
            return { ...next, coverage };
          });
          return res!;
        }

        let contributorHandle = "";
        if (!dryRun) {
          const authHeader = req.headers.get("authorization") || "";
          const contributor = await db.verifyPublishToken(authHeader);
          if (!contributor) {
            return errJson("Valid publish-only Bearer token required to claim a contribute lease.", 401);
          }
          contributorHandle = contributor.handle;
        }

        const next = await db.claimNextContributePatch({
          backend,
          strategy,
          topics,
          flavour,
          roastLevel,
          contributorHandle,
          excludeCfIds,
          dryRun,
          leaseMinutes: Number.isFinite(leaseMinutes) ? leaseMinutes : 45,
        });
        const coverage = await db.getCommunityCoverage();
        return json({ ...next, coverage }, 200, req);
      }

      // ---- Full PostgreSQL Mailing Lists Archive ----
      if (method === "GET" && path === "/api/v1/lists/overview") {
        const res = await cachedJsonGet(req, `api|/api/v1/lists/overview`, () => getMailingListsOverview(db));
        return res!;
      }

      if (method === "GET" && path === "/api/v1/lists/messages") {
        const res = await cachedJsonGet(req, `api|/api/v1/lists/messages${url.search}`, async () => ({
          messages: await searchMailingListMessages(db, {
            list: url.searchParams.get("list") || undefined,
            search: url.searchParams.get("search") || undefined,
            hasAttachment: url.searchParams.get("attachments") === "1",
            personSlug: url.searchParams.get("hacker") || undefined,
            limit: Number(url.searchParams.get("limit") || 60),
          }),
        }));
        return res!;
      }

      if (method === "GET" && path === "/api/v1/health") {
        const res = await cachedJsonGet(req, `api|/api/v1/health`, async () => {
          const [pgInfo, counts, views] = await Promise.all([
            db.getServerInfo(),
            db.getCounts(),
            db.getPageViewTotals(),
          ]);
          const pgMajor = pgInfo.version.match(/PostgreSQL\s+(\d+)/i)?.[0] || "PostgreSQL";
          return {
            ok: true,
            app: "pgroast-web",
            version: ROOT_PKG_VERSION,
            buildDate: BUILD_INFO.buildDate,
            gitSha: BUILD_INFO.gitSha,
            database: { version: pgMajor, database: pgInfo.database },
            counts,
            views,
            oauth: {
              githubConfigured: Boolean(cfg.githubClientId && cfg.githubClientSecret),
              googleConfigured: Boolean(cfg.googleClientId && cfg.googleClientSecret),
              devTokenMintEnabled: cfg.allowDevTokenMint,
              inviteConfigured: Boolean(cfg.cliRegisterInviteSecret),
              openCliRegisterEnabled: Boolean(cfg.allowOpenCliRegister),
            },
            localWorkbenchUrl: cfg.localWorkbenchUrl,
          };
        });
        return res!;
      }

      // ---- 1-command CLI browser login & zero-friction CLI registration ----
      if (method === "GET" && path === "/auth/copy.js") {
        return new Response(AUTH_COPY_JS, {
          headers: {
            "Content-Type": "application/javascript; charset=utf-8",
            "Cache-Control": "public, max-age=3600",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }

      if (method === "GET" && path === "/auth/cli") {
        const cli = parseCliCallbackParams(url);
        const ghOk = Boolean(cfg.githubClientId && cfg.githubClientSecret);
        const goOk = Boolean(cfg.googleClientId && cfg.googleClientSecret);
        const origin = resolveRequestOrigin(req, cfg).replace(/\/$/, "");
        const hubFlag = origin === "https://pgroast.dev" ? "" : ` --hub ${origin}`;
        const fromCli = Boolean(cli.cliPort && cli.cliState);
        const qs = fromCli ? `?cli_port=${cli.cliPort}&cli_state=${encodeURIComponent(cli.cliState!)}` : "";
        const autoLoginCmd = `npx pgroast@latest login${hubFlag}`;
        const autoPubCmd = `npx pgroast@latest publish out/cf-<ID>${hubFlag}`;
        const connected = parseConnectedCookie(req);
        const connectedProviderLabel = connected?.provider === "github" ? "GitHub" : connected?.provider === "google" ? "Google" : connected?.provider || "";
        const connectedBanner = connected
          ? `<div class="connected-banner"><div class="connected-row"><span class="badge ok">Connected in this browser</span><span class="connected-who"><strong>@${escAttr(connected.handle)}</strong>${connectedProviderLabel ? ` via ${escAttr(connectedProviderLabel)}` : ""}</span></div><p class="connected-sub">Your local CLI keeps its own token in <code class="mono">~/.pgroast/auth.json</code> (check with <code class="mono">npx pgroast@latest whoami</code>). Authorize again below only to issue a new publish token or switch accounts.</p></div>`
          : "";
        const subtitle = fromCli
          ? "Your local terminal is waiting for a publish-only token. Choose GitHub or Google below — the token returns to your terminal automatically (no copy-paste needed). Nothing is ever posted to pgsql-hackers or CommitFest."
          : "PgRoast.dev is 100% public and needs no website account. This page only verifies your contributor handle to issue a publish-only token for your local CLI or Personal Backoffice (~/.pgroast/auth.json).";
        const zeroCopyBox = !fromCli && (ghOk || goOk)
          ? `<div class="section"><div class="sec-head"><span class="lbl">Using a local terminal? Run directly (zero copy-paste)</span><button type="button" class="copy-btn" data-copy-target="cli-auto-pub">Copy</button></div><pre id="cli-auto-pub" class="cmd">${escAttr(autoPubCmd)}</pre><div class="sec-head" style="margin-top:10px;"><span class="lbl">Or authorize CLI once (opens this page automatically)</span><button type="button" class="copy-btn" data-copy-target="cli-auto-login">Copy</button></div><pre id="cli-auto-login" class="cmd">${escAttr(autoLoginCmd)}</pre></div><div class="divider">Or issue a publish token manually (for Backoffice Settings or remote SSH)</div>`
          : "";
        const ghIcon = `<svg class="prov-ic" width="17" height="17" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 .5C5.65.5.5 5.65.5 12c0 5.09 3.3 9.4 7.88 10.92.58.11.79-.25.79-.56 0-.28-.01-1.02-.02-2-3.2.7-3.88-1.54-3.88-1.54-.52-1.33-1.28-1.68-1.28-1.68-1.05-.72.08-.71.08-.71 1.16.08 1.77 1.19 1.77 1.19 1.03 1.76 2.7 1.25 3.36.96.1-.75.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.68 0-1.25.45-2.28 1.18-3.08-.12-.29-.51-1.46.11-3.04 0 0 .97-.31 3.17 1.18a11.03 11.03 0 0 1 5.78 0c2.2-1.49 3.17-1.18 3.17-1.18.62 1.58.23 2.75.11 3.04.74.8 1.18 1.83 1.18 3.08 0 4.41-2.69 5.38-5.26 5.67.41.36.78 1.06.78 2.14 0 1.55-.01 2.8-.01 3.18 0 .31.21.68.8.56A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z"/></svg>`;
        const goIcon = `<svg class="prov-ic" width="17" height="17" viewBox="0 0 24 24" aria-hidden="true"><path fill="#EA4335" d="M12 10.2v3.9h5.4c-.24 1.25-.96 2.31-2.04 3.02l3.3 2.56c1.92-1.77 3.04-4.38 3.04-7.48 0-.72-.06-1.41-.18-2.08H12z"/><path fill="#34A853" d="M12 22c2.7 0 4.96-.9 6.62-2.42l-3.3-2.56c-.9.61-2.05.98-3.32.98-2.55 0-4.72-1.72-5.49-4.04l-3.41 2.63C4.76 19.86 8.12 22 12 22z"/><path fill="#4A90E2" d="M6.51 13.96A5.99 5.99 0 0 1 6.2 12c0-.68.11-1.34.31-1.96L3.1 7.41A9.97 9.97 0 0 0 2 12c0 1.61.39 3.14 1.1 4.59l3.41-2.63z"/><path fill="#FBBC05" d="M12 6c1.47 0 2.79.5 3.83 1.5l2.87-2.87C16.95 2.99 14.7 2 12 2 8.12 2 4.76 4.14 3.1 7.41l3.41 2.63C7.28 7.72 9.45 6 12 6z"/></svg>`;
        const html = `<!doctype html><html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><title>Connect PgRoast CLI &amp; Backoffice</title><link rel="icon" type="image/svg+xml" href="/favicon.svg" /><style>body{margin:0;background:#0b0c0e;color:#e7e9ee;font-family:-apple-system,BlinkMacSystemFont,Inter,Segoe UI,sans-serif;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;}.card{max-width:520px;width:100%;background:#13151b;border:1px solid #262a35;border-radius:14px;padding:24px;box-shadow:0 16px 40px rgba(0,0,0,.45);}.kicker{font-size:11px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:#9ca3b5;margin-bottom:6px;}h1{font-size:20px;margin:0 0 8px;}p{color:#9ca3b5;font-size:13.5px;line-height:1.5;margin:0 0 18px;}.connected-banner{margin:0 0 16px;padding:12px;border-radius:10px;border:1px solid rgba(78,224,147,.28);background:rgba(46,184,114,.08);}.connected-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px;}.badge.ok{display:inline-block;font-size:11px;font-weight:600;padding:2px 8px;border-radius:999px;background:rgba(46,184,114,.18);color:#5be59d;border:1px solid rgba(46,184,114,.32);}.connected-who{font-size:13px;color:#e7e9ee;}.connected-sub{margin:0;font-size:12px;color:#aeb7c8;line-height:1.45;}.section{margin-bottom:14px;padding:12px;border-radius:10px;border:1px solid #232733;background:#0f1117;}.sec-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:7px;}.lbl{font-size:12px;color:#c3c9d8;font-weight:600;}.cmd{margin:0;background:#090a0d;color:#f3f4f8;border:1px solid #282d3a;border-radius:8px;padding:8px 10px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:1.45;white-space:pre-wrap;word-break:break-all;}.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;color:#dce1ec;}.copy-btn{cursor:pointer;padding:4px 10px;border-radius:7px;font-size:12px;font-weight:600;border:1px solid #323848;background:#1a1e29;color:#e7e9ee;}.copy-btn:hover{background:#242938;}.divider{font-size:12px;color:#8b93a8;margin:14px 0 10px;text-align:center;}.btns{display:flex;flex-direction:column;gap:10px;}.btn{display:flex;align-items:center;justify-content:center;gap:10px;padding:11px 16px;border-radius:9px;font-size:14px;font-weight:600;text-decoration:none;border:1px solid #343948;background:#1c202b;color:#f1f3f8;transition:background .15s,border-color .15s;}.btn:hover{background:#242938;border-color:#4b5267;}.prov-ic{flex-shrink:0;}.foot-link{display:inline-block;margin-top:16px;font-size:12.5px;color:#9ca3b5;text-decoration:none;}.foot-link:hover{color:#e7e9ee;}</style><script src="/auth/copy.js" defer></script></head><body><main class="card"><div class="kicker">Local CLI &amp; Backoffice Publishing</div><h1>Connect PgRoast CLI / Backoffice</h1><p>${subtitle}</p>${connectedBanner}${zeroCopyBox}<div class="btns">${ghOk ? `<a class="btn" href="/auth/github${qs}">${ghIcon}<span>Continue with GitHub</span></a>` : ""}${goOk ? `<a class="btn" href="/auth/google${qs}">${goIcon}<span>Continue with Google</span></a>` : ""}${!ghOk && !goOk ? `<p>OAuth is not configured on this server. Run <code>npx pgroast@latest login</code> in your terminal for automatic CLI registration.</p>` : ""}</div><a class="foot-link" href="/">← Back to pgroast.dev</a></main></body></html>`;
        return new Response(html, {
          headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...securityHeaders("app") },
        });
      }

      if (method === "GET" && path === "/api/v1/auth/browser-status") {
        const connected = parseConnectedCookie(req);
        return new Response(JSON.stringify({ connected }), {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            ...securityHeaders("json"),
          },
        });
      }

      if (method === "POST" && path === "/api/v1/auth/forget") {
        const secure = cfg.publicOrigin.startsWith("https://") ? "; Secure" : "";
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "Set-Cookie": `pgroast_connected=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`,
            ...securityHeaders("json"),
          },
        });
      }

      if (method === "GET" && path === "/api/v1/auth/me") {
        const rl = enforceRateLimit(`auth-me:${getClientIp(req)}`);
        if (rl) return rl;
        const auth = req.headers.get("authorization") || "";
        const contributor = auth ? await db.verifyPublishToken(auth) : null;
        if (!contributor) {
          return errJson("Invalid or revoked publish token.", 401);
        }
        return new Response(
          JSON.stringify({
            authenticated: true,
            contributor: {
              handle: contributor.handle,
              name: contributor.name,
              provider: contributor.provider,
            },
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store",
              ...securityHeaders("json"),
            },
          },
        );
      }

      if (method === "POST" && path === "/api/v1/auth/cli-register") {
        const rl = enforceRateLimit(`cli-reg:${getClientIp(req)}`, cliRegRateLimit);
        if (rl) return rl;
        const body = await readJson<{ handle?: string; name?: string; avatarUrl?: string; inviteCode?: string }>(req, 16 * 1024);
        const adminOk =
          verifyBearerSecret(req, cfg.adminSecret) ||
          verifyTimingSafeSecret((req.headers.get("x-admin-secret") || "").trim(), cfg.adminSecret);
        const inviteOk =
          verifyTimingSafeSecret((req.headers.get("x-invite-secret") || "").trim(), cfg.cliRegisterInviteSecret) ||
          verifyTimingSafeSecret(String(body.inviteCode || "").trim(), cfg.cliRegisterInviteSecret);
        if (!cfg.allowOpenCliRegister && !adminOk && !inviteOk) {
          return errJson(
            "Unauthenticated CLI registration is disabled. Sign in via GitHub/Google OAuth (/auth/cli) or supply a valid invite/admin secret.",
            403,
          );
        }
        const handle = String(body.handle || "").trim();
        const name = String(body.name || handle).trim().slice(0, 80);
        const avatarUrl = String(body.avatarUrl || "").trim();
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,38}$/.test(handle)) {
          return errJson("Handle must be 2–39 characters (letters, digits, '.', '_', '-').", 400);
        }
        const gate = checkPublicPayloadSafe(`${handle} ${name}`);
        if (!gate.safe) {
          return errJson(`Blocked by Public-Confidentiality Gate: ${gate.reasons.join("; ")}`, 422);
        }
        const registered = await db.registerCliContributor({ handle, name, avatarUrl });
        if ("conflict" in registered) {
          return errJson(`Handle "@${handle}" is already claimed. Pick another handle with --handle.`, 409);
        }
        return new Response(
          JSON.stringify({
            contributor: {
              handle: registered.contributor.handle,
              name: registered.contributor.name,
              provider: registered.contributor.provider,
            },
            prefix: registered.prefix,
            token: registered.token,
          }),
          {
            status: 201,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store",
              ...securityHeaders("json"),
            },
          },
        );
      }

      // ---- Identity-only OAuth entrypoints & callbacks (GitHub / Google) ----
      if (method === "GET" && path === "/auth/github") {
        const rl = enforceRateLimit(`oauth:${getClientIp(req)}`);
        if (rl) return rl;
        if (!cfg.githubClientId || !cfg.githubClientSecret) {
          return errJson("GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET are not configured on this server. Set GitHub OAuth env vars or issue a team token via `bun run web:mint-token`.", 501);
        }
        const cli = parseCliCallbackParams(url);
        const { state, cookie } = issueOAuthState("github", cli);
        const redirectUri = `${cfg.publicOrigin}/auth/github/callback`;
        const ghUrl = `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(cfg.githubClientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent("read:user user:email")}&state=${encodeURIComponent(state)}`;
        return new Response(null, {
          status: 302,
          headers: {
            Location: ghUrl,
            "Set-Cookie": cookie,
            "Cache-Control": "no-store",
          },
        });
      }

      if (method === "GET" && path === "/auth/github/callback") {
        if (!cfg.githubClientId || !cfg.githubClientSecret) {
          return oauthHtmlResponse(
            renderOAuthResultHtml({
              ok: false,
              provider: "github",
              error: "GitHub OAuth is not configured on this server.",
              localWorkbenchUrl: cfg.localWorkbenchUrl,
            }),
            501,
          );
        }
        const errParam = url.searchParams.get("error");
        if (errParam) {
          return oauthHtmlResponse(
            renderOAuthResultHtml({
              ok: false,
              provider: "github",
              error: url.searchParams.get("error_description") || errParam,
              localWorkbenchUrl: cfg.localWorkbenchUrl,
            }),
            400,
          );
        }
        const code = (url.searchParams.get("code") || "").trim();
        const stateParam = (url.searchParams.get("state") || "").trim();
        const stateCheck = consumeOAuthState(req, "github", stateParam);
        if (!code || !stateCheck.ok) {
          return oauthHtmlResponse(
            renderOAuthResultHtml({
              ok: false,
              provider: "github",
              error: "Invalid or expired OAuth state. Please start sign-in again.",
              localWorkbenchUrl: cfg.localWorkbenchUrl,
            }),
            400,
          );
        }
        const redirectUri = `${cfg.publicOrigin}/auth/github/callback`;
        const tokenRes = await oauthFetch("https://github.com/login/oauth/access_token", {
          method: "POST",
          headers: { Accept: "application/json", "Content-Type": "application/json" },
          body: JSON.stringify({
            client_id: cfg.githubClientId,
            client_secret: cfg.githubClientSecret,
            code,
            redirect_uri: redirectUri,
          }),
          signal: AbortSignal.timeout(10_000),
        });
        const tokenJson = (await tokenRes.json().catch(() => ({}))) as { access_token?: string; error_description?: string; error?: string };
        if (!tokenRes.ok || !tokenJson.access_token) {
          return oauthHtmlResponse(
            renderOAuthResultHtml({
              ok: false,
              provider: "github",
              error: tokenJson.error_description || tokenJson.error || "GitHub token exchange failed.",
              localWorkbenchUrl: cfg.localWorkbenchUrl,
            }),
            502,
          );
        }
        const userRes = await oauthFetch("https://api.github.com/user", {
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${tokenJson.access_token}`,
            "User-Agent": "pgroast-web",
          },
          signal: AbortSignal.timeout(10_000),
        });
        const userJson = (await userRes.json().catch(() => ({}))) as { id?: number | string; login?: string; name?: string; avatar_url?: string; email?: string };
        if (!userRes.ok || !userJson.login) {
          return oauthHtmlResponse(
            renderOAuthResultHtml({
              ok: false,
              provider: "github",
              error: "Could not read GitHub user profile.",
              localWorkbenchUrl: cfg.localWorkbenchUrl,
            }),
            502,
          );
        }
        let ghEmailHash = "";
        try {
          const emailsRes = await oauthFetch("https://api.github.com/user/emails", {
            headers: {
              Accept: "application/vnd.github+json",
              Authorization: `Bearer ${tokenJson.access_token}`,
              "User-Agent": "pgroast-web",
            },
            signal: AbortSignal.timeout(5_000),
          });
          if (emailsRes.ok) {
            const emails = (await emailsRes.json().catch(() => [])) as Array<{ email?: string; verified?: boolean; primary?: boolean }>;
            const best = emails.find((e) => e.verified && e.primary && e.email) || emails.find((e) => e.verified && e.email);
            if (best?.email) {
              ghEmailHash = createHash("sha256").update(best.email.trim().toLowerCase(), "utf8").digest("hex");
            }
          }
        } catch {
          // non-fatal; proceed without email hash
        }
        const contributor = await db.upsertContributor({
          provider: "github",
          providerUserId: userJson.id != null ? String(userJson.id) : undefined,
          handle: userJson.login,
          name: userJson.name || userJson.login,
          avatarUrl: userJson.avatar_url || "",
          emailHash: ghEmailHash,
        });
        const minted = await db.mintPublishToken(contributor.id, "github-oauth");
        if (stateCheck.cliPort && stateCheck.cliState) {
          return oauthCliRedirect(
            stateCheck.cliPort,
            stateCheck.cliState,
            minted.token,
            contributor.handle,
            "github",
            contributor.name,
          );
        }
        return oauthHtmlResponse(
          renderOAuthResultHtml({
            ok: true,
            provider: "github",
            handle: contributor.handle,
            name: contributor.name,
            token: minted.token,
            localWorkbenchUrl: cfg.localWorkbenchUrl,
            publicOrigin: resolveRequestOrigin(req, cfg),
          }),
          200,
          { handle: contributor.handle, name: contributor.name, provider: "github" },
        );
      }

      if (method === "GET" && path === "/auth/google") {
        const rl = enforceRateLimit(`oauth:${getClientIp(req)}`);
        if (rl) return rl;
        if (!cfg.googleClientId || !cfg.googleClientSecret) {
          return errJson("GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are not configured on this server. Set Google OAuth env vars or issue a team token via `bun run web:mint-token`.", 501);
        }
        const cli = parseCliCallbackParams(url);
        const { state, cookie } = issueOAuthState("google", cli);
        const redirectUri = `${cfg.publicOrigin}/auth/google/callback`;
        const gUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${encodeURIComponent(cfg.googleClientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=${encodeURIComponent("openid profile email")}&state=${encodeURIComponent(state)}`;
        return new Response(null, {
          status: 302,
          headers: {
            Location: gUrl,
            "Set-Cookie": cookie,
            "Cache-Control": "no-store",
          },
        });
      }

      if (method === "GET" && path === "/auth/google/callback") {
        if (!cfg.googleClientId || !cfg.googleClientSecret) {
          return oauthHtmlResponse(
            renderOAuthResultHtml({
              ok: false,
              provider: "google",
              error: "Google OAuth is not configured on this server.",
              localWorkbenchUrl: cfg.localWorkbenchUrl,
            }),
            501,
          );
        }
        const errParam = url.searchParams.get("error");
        if (errParam) {
          return oauthHtmlResponse(
            renderOAuthResultHtml({
              ok: false,
              provider: "google",
              error: errParam,
              localWorkbenchUrl: cfg.localWorkbenchUrl,
            }),
            400,
          );
        }
        const code = (url.searchParams.get("code") || "").trim();
        const stateParam = (url.searchParams.get("state") || "").trim();
        const stateCheck = consumeOAuthState(req, "google", stateParam);
        if (!code || !stateCheck.ok) {
          return oauthHtmlResponse(
            renderOAuthResultHtml({
              ok: false,
              provider: "google",
              error: "Invalid or expired OAuth state. Please start sign-in again.",
              localWorkbenchUrl: cfg.localWorkbenchUrl,
            }),
            400,
          );
        }
        const redirectUri = `${cfg.publicOrigin}/auth/google/callback`;
        const form = new URLSearchParams({
          client_id: cfg.googleClientId,
          client_secret: cfg.googleClientSecret,
          code,
          redirect_uri: redirectUri,
          grant_type: "authorization_code",
        });
        const tokenRes = await oauthFetch("https://oauth2.googleapis.com/token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
          body: form.toString(),
          signal: AbortSignal.timeout(10_000),
        });
        const tokenJson = (await tokenRes.json().catch(() => ({}))) as { access_token?: string; error_description?: string; error?: string };
        if (!tokenRes.ok || !tokenJson.access_token) {
          return oauthHtmlResponse(
            renderOAuthResultHtml({
              ok: false,
              provider: "google",
              error: tokenJson.error_description || tokenJson.error || "Google token exchange failed.",
              localWorkbenchUrl: cfg.localWorkbenchUrl,
            }),
            502,
          );
        }
        const userRes = await oauthFetch("https://openidconnect.googleapis.com/v1/userinfo", {
          headers: { Authorization: `Bearer ${tokenJson.access_token}`, Accept: "application/json" },
          signal: AbortSignal.timeout(10_000),
        });
        const userJson = (await userRes.json().catch(() => ({}))) as { sub?: string; email?: string; email_verified?: boolean; name?: string; picture?: string };
        const googleSub = (userJson.sub || "").trim();
        if (!userRes.ok || !googleSub) {
          return oauthHtmlResponse(
            renderOAuthResultHtml({
              ok: false,
              provider: "google",
              error: "Could not read Google user profile.",
              localWorkbenchUrl: cfg.localWorkbenchUrl,
            }),
            502,
          );
        }
        if (userJson.email && userJson.email_verified !== true) {
          return oauthHtmlResponse(
            renderOAuthResultHtml({
              ok: false,
              provider: "google",
              error: "Google account email must be verified before minting a publish token.",
              localWorkbenchUrl: cfg.localWorkbenchUrl,
            }),
            403,
          );
        }
        const derivedHandle = (userJson.email ? userJson.email.split("@")[0] : `google-${googleSub.slice(-8)}`).trim();
        const emailHash =
          userJson.email && userJson.email_verified === true
            ? createHash("sha256").update(userJson.email.trim().toLowerCase(), "utf8").digest("hex")
            : "";
        const contributor = await db.upsertContributor({
          provider: "google",
          providerUserId: googleSub,
          handle: derivedHandle,
          name: userJson.name || derivedHandle,
          avatarUrl: userJson.picture || "",
          emailHash,
        });
        const minted = await db.mintPublishToken(contributor.id, "google-oauth");
        if (stateCheck.cliPort && stateCheck.cliState) {
          return oauthCliRedirect(
            stateCheck.cliPort,
            stateCheck.cliState,
            minted.token,
            contributor.handle,
            "google",
            contributor.name,
          );
        }
        return oauthHtmlResponse(
          renderOAuthResultHtml({
            ok: true,
            provider: "google",
            handle: contributor.handle,
            name: contributor.name,
            token: minted.token,
            localWorkbenchUrl: cfg.localWorkbenchUrl,
            publicOrigin: resolveRequestOrigin(req, cfg),
          }),
          200,
          { handle: contributor.handle, name: contributor.name, provider: "google" },
        );
      }

      // Admin-authenticated manual contributor merge (links alias handle onto canonical handle)
      if (method === "POST" && path === "/api/v1/admin/contributors/merge") {
        const rl = enforceRateLimit(`admin:${getClientIp(req)}`);
        if (rl) return rl;
        if (!cfg.adminSecret) {
          return errJson("PGROAST_WEB_ADMIN_SECRET is not configured on this server.", 501);
        }
        if (!verifyBearerSecret(req, cfg.adminSecret)) {
          return errJson("Invalid admin bearer secret.", 401);
        }
        const body = await readJson<{ sourceHandle?: string; targetHandle?: string }>(req, 8 * 1024);
        const src = String(body.sourceHandle || "").trim();
        const dst = String(body.targetHandle || "").trim();
        if (!src || !dst) return errJson("sourceHandle and targetHandle are required", 400);
        const merged = await db.mergeContributorsByHandle(src, dst);
        if (!merged.ok) return errJson(merged.error || "Could not merge contributors", 400);
        responseCache.clear();
        return json({ ok: true, mergedFrom: src, canonical: dst });
      }

      // Admin-authenticated team token minting (works even when OAuth apps are not set up yet)
      if (method === "POST" && path === "/api/v1/admin/tokens") {
        const rl = enforceRateLimit(`admin:${getClientIp(req)}`);
        if (rl) return rl;
        if (!cfg.adminSecret) {
          return errJson("PGROAST_WEB_ADMIN_SECRET is not configured on this server.", 501);
        }
        if (!verifyBearerSecret(req, cfg.adminSecret)) {
          return errJson("Invalid admin bearer secret.", 401);
        }
        const body = await readJson<{ provider?: "github" | "google"; handle?: string; name?: string; avatarUrl?: string; label?: string }>(req, 16 * 1024);
        const handle = (body.handle || "").trim();
        if (!handle) return errJson("handle is required", 400);
        const provider = body.provider === "google" ? "google" : "github";
        const contributor = await db.upsertContributor({
          provider,
          handle,
          name: (body.name || handle).trim(),
          avatarUrl: body.avatarUrl || "",
        });
        const minted = await db.mintPublishToken(contributor.id, body.label || "team-invite");
        return json({ contributor, token: minted.token, prefix: minted.prefix }, 201);
      }

      // Local-dev token minting so Nik / Kirk can test local->public publishing immediately before setting OAuth apps
      if (method === "POST" && path === "/api/v1/tokens/dev") {
        const rl = enforceRateLimit(`dev:${getClientIp(req)}`);
        if (rl) return rl;
        if (!cfg.allowDevTokenMint) {
          return errJson("Dev token minting is disabled in production; sign in via GitHub or Google OAuth.", 403);
        }
        const body = await readJson<{ provider?: "github" | "google"; handle?: string; name?: string; avatarUrl?: string; label?: string }>(req, 16 * 1024);
        const handle = (body.handle || "").trim();
        if (!handle) return errJson("handle is required", 400);
        const provider = body.provider === "google" ? "google" : "github";
        const contributor = await db.upsertContributor({
          provider,
          handle,
          name: (body.name || handle).trim(),
          avatarUrl: body.avatarUrl || "",
        });
        const minted = await db.mintPublishToken(contributor.id, body.label || "local-workbench");
        return json({ contributor, token: minted.token, prefix: minted.prefix }, 201);
      }

      // ---- Briefs (Kirk's interactive & downloadable reports) ----
      if (method === "GET" && path === "/api/v1/briefs") {
        const res = await cachedJsonGet(req, `api|/api/v1/briefs`, async () => ({
          briefs: await db.listBriefs(),
        }));
        return res!;
      }

      const briefJsonMatch = path.match(/^\/api\/v1\/briefs\/([^/]+)$/);
      if (method === "GET" && briefJsonMatch) {
        const slug = briefJsonMatch[1]!;
        const compact = url.searchParams.get("compact") === "1" || url.searchParams.get("include_entries") === "0";
        const res = await cachedJsonGet(req, `api|/api/v1/briefs/${slug}?compact=${compact ? 1 : 0}`, async () => {
          const brief = await db.getBrief(slug);
          if (!brief) return null;
          return {
            id: brief.id,
            slug: brief.slug,
            title: brief.title,
            commitfest_label: brief.commitfest_label,
            published_by_handle: brief.published_by_handle,
            published_by_name: brief.published_by_name,
            created_at: brief.created_at,
            stats: JSON.parse(brief.stats_json || "{}"),
            shortlist: JSON.parse(brief.shortlist_json || "[]"),
            closing: JSON.parse(brief.closing_json || "[]"),
            entries: compact ? [] : JSON.parse(brief.entries_json || "[]"),
          };
        });
        if (!res) return errJson("No brief published yet", 404);
        return res;
      }

      const briefEmbedMatch = path.match(/^\/briefs\/([^/]+)\/(embed|download\.html|download\.md|download\.json)$/);
      if (method === "GET" && briefEmbedMatch) {
        const slug = briefEmbedMatch[1]!;
        const kind = briefEmbedMatch[2]!;
        const brief = await db.getBrief(slug);
        if (!brief) return errJson("Brief not found", 404);

        const briefOrigin = resolveRequestOrigin(req, cfg);
        if (kind === "download.md") {
          return new Response(renderBriefMarkdown(brief, briefOrigin), {
            headers: {
              "Content-Type": "text/markdown; charset=utf-8",
              "Content-Disposition": `attachment; filename="${brief.slug}.md"`,
              ...securityHeaders("json"),
            },
          });
        }
        if (kind === "download.json") {
          const payload = {
            slug: brief.slug,
            title: brief.title,
            commitfest_label: brief.commitfest_label,
            published_by_handle: brief.published_by_handle,
            created_at: brief.created_at,
            stats: JSON.parse(brief.stats_json || "{}"),
            shortlist: JSON.parse(brief.shortlist_json || "[]"),
            closing: JSON.parse(brief.closing_json || "[]"),
            entries: JSON.parse(brief.entries_json || "[]"),
          };
          return new Response(JSON.stringify(payload, null, 2), {
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Content-Disposition": `attachment; filename="${brief.slug}.json"`,
              ...securityHeaders("json"),
            },
          });
        }
        const html = renderInteractiveBriefHtml(brief, cfg.localWorkbenchUrl, briefOrigin);
        const ua = req.headers.get("user-agent") || "";
        if (!BOT_UA_RE.test(ua)) {
          void db.recordPageView({
            path: `/briefs/${brief.slug}/${kind}`,
            cfId: null,
            refHost: extractReferrerHost(req, briefOrigin),
          });
        }
        return new Response(html, {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            ...(kind === "download.html" ? { "Content-Disposition": `attachment; filename="${brief.slug}.html"` } : {}),
            ...securityHeaders("sandbox_brief", { briefScriptHash: BRIEF_SCRIPT_SHA256 }),
          },
        });
      }

      // ---- Multi-CommitFest Progress (Official Processing vs AI Roasting) ----
      if (method === "GET" && path === "/api/v1/progress") {
        const res = await cachedJsonGet(req, `api|/api/v1/progress`, () => db.getCommitfestProgress());
        return res!;
      }

      // ---- Public Entries & Attributed Opinions ----
      if (method === "GET" && path === "/api/v1/entries") {
        const rawLimit = Number(url.searchParams.get("limit") || 300);
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(2500, Math.trunc(rawLimit))) : 300;
        const cfParam = url.searchParams.get("commitfest");
        const commitfest = cfParam ? parsePositivePgInt(cfParam) ?? undefined : undefined;
        const isFull = url.searchParams.get("full") === "1" || url.searchParams.get("full") === "true";
        const res = await cachedJsonGet(req, `api|/api/v1/entries${url.search}`, async () => ({
          entries: await db.listEntries({
            search: url.searchParams.get("search") || undefined,
            verdict: url.searchParams.get("verdict") || undefined,
            commitfest,
            limit,
            compact: !isFull,
          }),
        }));
        return res!;
      }

      const entryDetailMatch = path.match(/^\/api\/v1\/entries\/(\d+)$/);
      if (method === "GET" && entryDetailMatch) {
        const cfId = parsePositivePgInt(entryDetailMatch[1]);
        if (!cfId) return errJson("Invalid cf_id", 400);
        const ua = req.headers.get("user-agent") || "";
        if (req.headers.get("x-pgroast-view") === "1" && !BOT_UA_RE.test(ua)) {
          void db.recordPageView({ path: `/patch/${cfId}`, cfId, refHost: "" });
        }
        const res = await cachedJsonGet(req, `api|/api/v1/entries/${cfId}`, async () => {
          let [entry, opinions, coordination] = await Promise.all([
            db.getEntry(cfId),
            db.listOpinions(cfId, 100),
            db.listCoordination(cfId),
          ]);
          if (!entry) {
            const liveRl = enforceRateLimit(`cfmiss:${getClientIp(req)}`);
            if (!liveRl) {
              const live = await fetchLiveCommitfestPatch(cfId);
              if (live) {
                await db.upsertPublicEntry(live);
                entry = await db.getEntry(cfId);
              }
            }
          }
          const [peopleLinks, feedbackMap] = await Promise.all([
            resolvePeopleLinksForEntry(db, entry).catch(() => ({
              authors: [],
              reviewers: [],
              committer: [],
            })),
            db.getOpinionFeedbackCounts(opinions.map((o) => Number(o.id))).catch(() => new Map()),
          ]);
          const opinionsWithFeedback = opinions.map((o) => ({
            ...o,
            feedback: feedbackMap.get(Number(o.id)) ?? { useful: 0, falsePositive: 0 },
          }));
          const consensus = computePatchConsensus(opinions, entry?.verdict);
          return { cf_id: cfId, entry, opinions: opinionsWithFeedback, coordination, consensus, peopleLinks };
        });
        return res!;
      }

      const opFeedbackMatch = path.match(/^\/api\/v1\/opinions\/(\d+)\/feedback$/);
      if (method === "POST" && opFeedbackMatch) {
        const rl = enforceRateLimit(`fb:${getClientIp(req)}`, rateLimit);
        if (rl) return rl;
        const opinionId = parsePositivePgInt(opFeedbackMatch[1]);
        if (!opinionId) return errJson("Invalid opinion id", 400);
        let body: { vote?: string; note?: string };
        try {
          body = await readJson<{ vote?: string; note?: string }>(req, 4_096);
        } catch {
          return errJson("Invalid JSON body", 400);
        }
        const vote = body.vote === "useful" || body.vote === "false_positive" ? body.vote : null;
        if (!vote) return errJson("vote must be 'useful' or 'false_positive'", 400);
        const note = typeof body.note === "string" ? body.note.trim().slice(0, 400) : "";
        if (note) {
          const safe = checkPublicPayloadSafe({ note });
          if (!safe.safe) return errJson(`Feedback note blocked by confidentiality gate: ${safe.reasons.join("; ")}`, 422);
        }
        const ipHash = createHash("sha256").update(`fb:${getClientIp(req)}`, "utf8").digest("hex").slice(0, 24);
        const saved = await db.recordOpinionFeedback({ opinionId, vote, note, ipHash });
        if (!saved) return errJson("Roast not found", 404);
        return json({ ok: true, ...saved }, 200, req);
      }

      const entryThreadMatch = path.match(/^\/api\/v1\/entries\/(\d+)\/thread$/);
      if (method === "GET" && entryThreadMatch) {
        const rl = enforceRateLimit(`mr:${getClientIp(req)}`, mrRateLimit);
        if (rl) return rl;
        const cfId = parsePositivePgInt(entryThreadMatch[1]);
        if (!cfId) return errJson("Invalid cf_id", 400);
        const entry = await db.getEntry(cfId);
        try {
          const discussion = await fetchMrDiscussionForCf(
            cfId,
            entry?.thread_url || undefined,
            entry?.authors || undefined,
          );
          return json(discussion, 200, req);
        } catch (err) {
          return errJson(err instanceof Error ? err.message : String(err), 404);
        }
      }

      const entryDiffMatch = path.match(/^\/api\/v1\/entries\/(\d+)\/diff$/);
      if (method === "GET" && entryDiffMatch) {
        const rl = enforceRateLimit(`mr:${getClientIp(req)}`, mrRateLimit);
        if (rl) return rl;
        const cfId = parsePositivePgInt(entryDiffMatch[1]);
        if (!cfId) return errJson("Invalid cf_id", 400);
        try {
          const entry = await db.getEntry(cfId);
          const [diff, discussion] = await Promise.all([
            fetchMrDiffForCf(cfId),
            fetchMrDiscussionForCf(cfId, entry?.thread_url || undefined, entry?.authors || undefined).catch(() => null),
          ]);
          return json(matchThreadToDiff(diff, discussion), 200, req);
        } catch (err) {
          return errJson(err instanceof Error ? err.message : String(err), 404);
        }
      }

      if (method === "GET" && path === "/api/v1/opinions") {
        const cfIdParam = url.searchParams.get("cfId") || url.searchParams.get("cf_id");
        const parsedCfId = cfIdParam ? parsePositivePgInt(cfIdParam) : undefined;
        if (cfIdParam && !parsedCfId) return errJson("Invalid cfId", 400);
        const limitParam = Math.min(Math.max(Number(url.searchParams.get("limit") || 100), 1), 1000);
        const offsetParam = Math.max(0, Math.trunc(Number(url.searchParams.get("offset") || 0)));
        const isFull = url.searchParams.get("full") === "1" || url.searchParams.get("full") === "true";
        const res = await cachedJsonGet(req, `api|/api/v1/opinions${url.search}`, async () => {
          if (isFull) {
            const [opinions, total] = await Promise.all([
              db.listOpinions(parsedCfId ?? undefined, limitParam),
              db.countOpinions(parsedCfId ?? undefined),
            ]);
            return { opinions, total, compact: false };
          }
          const { opinions, total } = await db.listOpinionsCompact({
            cfId: parsedCfId ?? undefined,
            limit: limitParam,
            offset: offsetParam,
          });
          return { opinions, total, compact: true };
        });
        return res!;
      }

      const opinionDetailMatch = path.match(/^\/api\/v1\/opinions\/(\d+)$/);
      if (method === "GET" && opinionDetailMatch) {
        const opId = parsePositivePgInt(opinionDetailMatch[1]);
        if (!opId) return errJson("Invalid opinion id", 400);
        const res = await cachedJsonGet(req, `api|/api/v1/opinions/${opId}`, async () => {
          const opinion = await db.getOpinionById(opId);
          return opinion ? { opinion } : null;
        });
        if (!res) return errJson("Opinion not found", 404);
        return res;
      }

      const entryOpMatch = path.match(/^\/api\/v1\/entries\/(\d+)\/opinions$/);
      if (method === "GET" && entryOpMatch) {
        const cfId = parsePositivePgInt(entryOpMatch[1]);
        if (!cfId) return errJson("Invalid cf_id", 400);
        const res = await cachedJsonGet(req, `api|/api/v1/entries/${cfId}/opinions`, async () => ({
          cf_id: cfId,
          opinions: await db.listOpinions(cfId, 50),
        }));
        return res!;
      }

      // ---- Explicit Publish API (Local -> Public ONLY, Publish-Only Bearer Token + Confidentiality Gate) ----
      if (method === "POST" && path === "/api/v1/publish/opinion") {
        const rlIp = enforceRateLimit(`pubip:${getClientIp(req)}`);
        if (rlIp) return rlIp;
        const auth = req.headers.get("authorization") || "";
        const contributor = await db.verifyPublishToken(auth);
        if (!contributor) return errJson("Valid publish-only Bearer token required.", 401);
        const rl = enforceRateLimit(`pub:${contributor.id}:${getClientIp(req)}`);
        if (rl) return rl;

        const rawBody = await readJson<unknown>(req, 256 * 1024);
        if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
          return errJson("JSON object body is required.", 400);
        }
        const body = rawBody as {
          cf_id?: unknown;
          entry?: unknown;
          backend?: unknown;
          roast_level?: unknown;
          roast_flavour?: unknown;
          focus_prompt?: unknown;
          models?: unknown;
          models_json?: unknown;
          verdict?: unknown;
          confidence?: unknown;
          summary?: unknown;
          revision_label?: unknown;
          report_json?: unknown;
        };
        const cfId = parsePositivePgInt(body.cf_id);
        if (!cfId || typeof body.verdict !== "string" || !body.verdict.trim()) {
          return errJson("Valid positive cf_id and string verdict are required.", 400);
        }
        const optStr = (v: unknown, name: string): string | Response => {
          if (v === undefined || v === null) return "";
          if (typeof v !== "string") return errJson(`Field "${name}" must be a string.`, 400);
          return v;
        };
        const backendStr = optStr(body.backend, "backend");
        if (backendStr instanceof Response) return backendStr;
        const levelStr = optStr(body.roast_level, "roast_level");
        if (levelStr instanceof Response) return levelStr;
        const flavourStr = optStr(body.roast_flavour, "roast_flavour");
        if (flavourStr instanceof Response) return flavourStr;
        const focusStr = optStr(body.focus_prompt, "focus_prompt");
        if (focusStr instanceof Response) return focusStr;
        const confStr = optStr(body.confidence, "confidence");
        if (confStr instanceof Response) return confStr;
        const summaryStr = optStr(body.summary, "summary");
        if (summaryStr instanceof Response) return summaryStr;
        const revLabelStr = optStr(body.revision_label, "revision_label");
        if (revLabelStr instanceof Response) return revLabelStr;
        if (revLabelStr.trim() && (revLabelStr.trim().length > 32 || /\d{10,}/.test(revLabelStr))) {
          return errJson("Invalid revision_label: must be <= 32 chars and contain no numbers over 9 digits.", 400);
        }
        const reportJsonStr = optStr(body.report_json, "report_json");
        if (reportJsonStr instanceof Response) return reportJsonStr;

        const safety = checkPublicPayloadSafe(body);
        if (!safety.safe) {
          return errJson(`Public-Confidentiality HARD BLOCK: ${safety.reasons.join("; ")}`, 422);
        }

        if (reportJsonStr.trim()) {
          if (Buffer.byteLength(reportJsonStr, "utf8") > 128 * 1024) {
            return errJson("report_json exceeds 128 KB maximum size; trim excerpts before publishing.", 413);
          }
          let parsedRep: unknown;
          try {
            parsedRep = JSON.parse(reportJsonStr);
          } catch {
            return errJson("Malformed report_json: must be valid JSON.", 400);
          }
          if (!parsedRep || typeof parsedRep !== "object" || Array.isArray(parsedRep)) {
            return errJson("Invalid report_json: top-level value must be a JSON object.", 400);
          }
          // Run confidentiality gate on decoded report_json as well (prevents JSON-escape bypasses!)
          const decodedSafety = checkPublicPayloadSafe(parsedRep);
          if (!decodedSafety.safe) {
            return errJson(`Public-Confidentiality HARD BLOCK (report_json): ${decodedSafety.reasons.join("; ")}`, 422);
          }
          const rep = parsedRep as Record<string, unknown>;
          if (rep.schema_version === 2) {
            const vObj =
              rep.verdicts && typeof rep.verdicts === "object" && !Array.isArray(rep.verdicts)
                ? (rep.verdicts as Record<string, unknown>)
                : null;
            const ideaStatus = (vObj?.idea as Record<string, unknown> | undefined)?.status;
            const designStatus = (vObj?.design as Record<string, unknown> | undefined)?.status;
            const readinessStatus = (vObj?.readiness as Record<string, unknown> | undefined)?.status;
            const repLegacyVerdict = typeof vObj?.legacy_verdict === "string" ? vObj.legacy_verdict.trim() : "";
            const validVerdicts =
              Boolean(vObj) &&
              typeof ideaStatus === "string" &&
              ["PLAUSIBLE", "NEEDS_EVIDENCE", "DOUBTFUL"].includes(ideaStatus) &&
              typeof designStatus === "string" &&
              ["SOUND", "OPEN_QUESTIONS", "FLAWED"].includes(designStatus) &&
              typeof readinessStatus === "string" &&
              ["READY", "NEEDS_WORK", "BLOCKED"].includes(readinessStatus) &&
              repLegacyVerdict.length > 0;
            const validFindings =
              Array.isArray(rep.findings) &&
              rep.findings.every((rawF) => {
                if (!rawF || typeof rawF !== "object" || Array.isArray(rawF)) return false;
                const f = rawF as Record<string, unknown>;
                if (typeof f.id !== "string" || !f.id.trim() || typeof f.title !== "string" || !f.title.trim()) {
                  return false;
                }
                if (f.evidence === "reproduced") {
                  const rr = f.repro_result as Record<string, unknown> | undefined;
                  const patched = rr?.patched as Record<string, unknown> | undefined;
                  if (f.state === "fixed") {
                    if (!patched || patched.status !== "OK") return false;
                  } else {
                    if (!patched || (patched.status !== "BUG" && patched.status !== "CRASH")) return false;
                  }
                }
                return true;
              });
            const validAgents =
              rep.agents === undefined ||
              (Boolean(rep.agents) &&
                typeof rep.agents === "object" &&
                !Array.isArray(rep.agents) &&
                Array.isArray((rep.agents as Record<string, unknown>).runs) &&
                ((rep.agents as Record<string, unknown>).runs as unknown[]).every(
                  (r) => Boolean(r) && typeof r === "object" && !Array.isArray(r) && typeof (r as Record<string, unknown>).status === "string",
                ));
            if (!validVerdicts || !validFindings || !validAgents) {
              return errJson("Invalid v2 report_json structure.", 400);
            }
            if (repLegacyVerdict !== body.verdict.trim()) {
              return errJson("Outer verdict does not match report_json.verdicts.legacy_verdict.", 400);
            }
            const revObj =
              rep.revision && typeof rep.revision === "object" && !Array.isArray(rep.revision)
                ? (rep.revision as Record<string, unknown>)
                : null;
            if (revObj && revObj.label !== undefined && typeof revObj.label !== "string") {
              return errJson("Invalid report_json.revision.label: must be a string.", 400);
            }
            const repRevLabel = typeof revObj?.label === "string" ? revObj.label.trim() : "";
            if (revLabelStr.trim() !== repRevLabel) {
              return errJson("Outer revision_label does not match report_json.revision.label.", 400);
            }
          }
        }
        const entryObj =
          body.entry && typeof body.entry === "object" && !Array.isArray(body.entry)
            ? (body.entry as Partial<PublicEntryRecord>)
            : undefined;
        const sanitizedEntry = entryObj
          ? {
              ...entryObj,
              thread_url: typeof entryObj.thread_url === "string" && entryObj.thread_url ? safeHttpUrl(entryObj.thread_url) : "",
            }
          : undefined;
        const saved = await db.publishOpinion({
          cf_id: cfId,
          entry: sanitizedEntry,
          contributor,
          backend: (backendStr || "ai-harness").slice(0, 60),
          roast_level: levelStr || "medium",
          roast_flavour: flavourStr || "default",
          focus_prompt: focusStr || "",
          models: (body.models ?? body.models_json) as Record<string, string> | string | undefined,
          verdict: body.verdict.trim(),
          confidence: confStr || "medium",
          summary: summaryStr || "",
          revision_label: revLabelStr || "",
          report_json: reportJsonStr || "",
        });
        return json({ opinion: saved }, 201);
      }

      if (method === "POST" && path === "/api/v1/publish/brief") {
        const rlIp = enforceRateLimit(`pubip:${getClientIp(req)}`);
        if (rlIp) return rlIp;
        const auth = req.headers.get("authorization") || "";
        const contributor = await db.verifyPublishToken(auth);
        if (!contributor) return errJson("Valid publish-only Bearer token required.", 401);
        const rl = enforceRateLimit(`pub:${contributor.id}:${getClientIp(req)}`);
        if (rl) return rl;

        const body = await readJson<{
          slug?: string;
          title?: string;
          commitfestLabel?: string;
          stats?: unknown;
          shortlist?: unknown[];
          closing?: unknown[];
          entries?: Array<Partial<PublicEntryRecord> & { cf_id: number }>;
        }>(req, cfg.maxPublishBytes);
        if (!body.title?.trim()) return errJson("title is required", 400);

        const rawSlug = body.slug || `cf-${new Date().toISOString().slice(0, 10)}`;
        const safeSlug = rawSlug.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "") || `brief-${Date.now()}`;
        const principal = `${contributor.provider.toLowerCase()}:${contributor.handle.trim().toLowerCase()}`;

        if (cfg.briefMaintainers.length > 0) {
          if (!cfg.briefMaintainers.includes(principal)) {
            return errJson("Only authorized hub brief maintainers may publish CommitFest briefs.", 403);
          }
        } else {
          const { slugOwners, allPublishers } = await db.getBriefOwners();
          const existingOwner = slugOwners.get(safeSlug);
          if (existingOwner && existingOwner !== principal) {
            return errJson("Only the brief owner or configured brief maintainers can overwrite this brief slug.", 403);
          }
          if (allPublishers.size > 0 && !allPublishers.has(principal)) {
            return errJson(
              "Brief publishing is restricted to existing hub brief maintainers. Set PGROAST_WEB_BRIEF_MAINTAINERS (e.g. github:handle) to authorize additional handles.",
              403,
            );
          }
        }

        const safety = checkPublicPayloadSafe(body);
        if (!safety.safe) {
          return errJson(`Public-Confidentiality HARD BLOCK: ${safety.reasons.join("; ")}`, 422);
        }
        const brief = await db.savePublishedBrief({
          slug: safeSlug,
          title: body.title.trim(),
          commitfestLabel: body.commitfestLabel || "CommitFest",
          contributor,
          stats: body.stats ?? {},
          shortlist: body.shortlist ?? [],
          closing: body.closing ?? [],
          entries: (body.entries ?? []).filter((e) => parsePositivePgInt(e.cf_id) !== null),
        });
        return json({
          brief: {
            id: brief.id,
            slug: brief.slug,
            title: brief.title,
            created_at: brief.created_at,
            htmlDownloadUrl: `${cfg.publicOrigin}/briefs/${brief.slug}/download.html`,
            markdownDownloadUrl: `${cfg.publicOrigin}/briefs/${brief.slug}/download.md`,
            jsonDownloadUrl: `${cfg.publicOrigin}/briefs/${brief.slug}/download.json`,
          },
        }, 201);
      }

      // ---- Shared Team Coordination (Anchored to CF # or bug ref) ----
      if (method === "GET" && path === "/api/v1/coordination") {
        const res = await cachedJsonGet(req, `api|/api/v1/coordination`, async () => ({
          items: await db.listCoordination(),
        }));
        return res!;
      }

      if (method === "POST" && path === "/api/v1/coordination") {
        const rlIp = enforceRateLimit(`pubip:${getClientIp(req)}`);
        if (rlIp) return rlIp;
        const auth = req.headers.get("authorization") || "";
        const contributor = await db.verifyPublishToken(auth);
        if (!contributor) return errJson("Valid publish-only Bearer token required.", 401);
        const rl = enforceRateLimit(`pub:${contributor.id}:${getClientIp(req)}`);
        if (rl) return rl;
        const body = await readJson<{ cf_id?: number | null; bug_ref?: string; title?: string; status?: "open" | "in_progress" | "done"; note?: string }>(req, 64 * 1024);
        if (!body.title?.trim()) return errJson("title is required", 400);
        const cfId = body.cf_id == null ? null : parsePositivePgInt(body.cf_id);
        if (body.cf_id != null && cfId === null) return errJson("Invalid cf_id", 400);
        const safety = checkPublicPayloadSafe(body);
        if (!safety.safe) {
          return errJson(`Public-Confidentiality HARD BLOCK: ${safety.reasons.join("; ")}`, 422);
        }
        const item = await db.upsertCoordination({
          cf_id: cfId,
          bug_ref: body.bug_ref || "",
          title: body.title.trim(),
          status: body.status || "in_progress",
          contributor,
          note: body.note || "",
        });
        return json({ item }, 201);
      }

      return errJson(`Not found: ${method} ${path}`, 404);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        return errJson(err.message, 413);
      }
      console.error("[pgroast-web] unhandled error:", err);
      return errJson("Internal server error.", 500);
    }
  }

  const accessLogSalt = randomBytes(16).toString("hex");
  async function loggedFetchHandler(req: Request): Promise<Response> {
    const startMs = Date.now();
    const res = await fetchHandler(req);
    if ((req.method === "POST" || req.method === "PUT" || req.method === "DELETE" || req.method === "PATCH") && res.status < 400) {
      responseCache.clear();
    }
    if (cfg.accessLog) {
      let reqPath = "/";
      try {
        reqPath = new URL(req.url).pathname;
      } catch {
        reqPath = "<invalid-url>";
      }
      const ipHash = createHash("sha256")
        .update(`${accessLogSalt}:${getClientIp(req)}`, "utf8")
        .digest("hex")
        .slice(0, 12);
      const entry = {
        type: "access",
        ts: new Date().toISOString(),
        method: req.method,
        path: reqPath,
        status: res.status,
        ms: Date.now() - startMs,
        ipHash,
        cfRay: req.headers.get("cf-ray") || "",
      };
      console.log(JSON.stringify(entry));
    }
    return res;
  }

  return { fetch: loggedFetchHandler, db, config: cfg, clearCache: () => responseCache.clear() };
}

export async function createWebServer(opts?: { db?: WebDatabase; config?: Partial<WebConfig> }) {
  const app = await createWebHandler(opts);
  const server = Bun.serve({
    hostname: app.config.host,
    port: app.config.port,
    maxRequestBodySize: Math.max(app.config.maxPublishBytes + 65536, 5 * 1024 * 1024),
    fetch: app.fetch,
  });
  return { server, db: app.db, config: app.config, fetch: app.fetch };
}

if (import.meta.main) {
  const { server, config } = await createWebServer();
  console.log(`pgroast-web running at http://${config.host}:${server.port} (public companion)`);
}
