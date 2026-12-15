import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { WebDatabase } from "../src/db.ts";
import {
  classifySubsystem,
  IdentityResolver,
  parseCommitTrailers,
  parseContributorsHtml,
  parsePersonRef,
  syncHackersToDb,
} from "../src/hackers.ts";
import {
  parseMailingListsCatalog,
  parseMboxText,
  parseSincePageHtml,
  upsertMailingListMessages,
} from "../src/lists.ts";
import { matchThreadToDiff, parseMrUnifiedDiff, splitBodyIntoBlocks } from "../src/mr.ts";
import { createWebHandler } from "../src/server.ts";

let db: WebDatabase;
let appFetch: (req: Request) => Promise<Response>;
let pubToken = "";

function req(path: string, init?: RequestInit): Promise<Response> {
  return appFetch(new Request(`http://127.0.0.1:3433${path}`, init));
}

beforeAll(async () => {
  const schema = `test_web_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  db = await WebDatabase.create({
    databaseUrl: process.env.PGROAST_WEB_DATABASE_URL || "postgres://localhost:5432/pgroast_web",
    schema,
  });
  const app = await createWebHandler({
    db,
    config: { allowDevTokenMint: true, cliRegisterInviteSecret: "test-invite-secret", accessLog: false },
  });
  appFetch = app.fetch;
});

afterAll(async () => {
  await db.dropSchemaAndClose();
});

describe("pgroast-web public companion API & security gates", () => {
  test("mints publish-only token, blocks confidential leaks, and publishes/downloads Kirk's brief", async () => {
    const mintRes = await req("/api/v1/tokens/dev", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "github", handle: "NikolayS", name: "Nikolay Samokhvalov" }),
    });
    expect(mintRes.status).toBe(201);
    const mintJson = (await mintRes.json()) as { token: string };
    expect(mintJson.token.startsWith("pgroast_pub_")).toBe(true);
    pubToken = mintJson.token;

    // Unauthenticated publish must fail 401
    const unauth = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cf_id: 5879, verdict: "NEEDS-COMMITTER-EYES" }),
    });
    expect(unauth.status).toBe(401);

    // Confidential payload (local path / internal model codename) MUST be hard-blocked 422
    const leak = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({
        cf_id: 5879,
        backend: "claude-fable",
        verdict: "NEEDS-COMMITTER-EYES",
        summary: "Tested in /Users/nik/work/postgres",
      }),
    });
    expect(leak.status).toBe(422);

    // Clean sanitized opinion succeeds
    const okOp = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({
        cf_id: 5879,
        entry: { cf_id: 5879, title: "amcheck: support for GiST", status: "Ready for Committer", authors: "Andrey Borodin" },
        backend: "ai-harness",
        verdict: "NEEDS-COMMITTER-EYES",
        confidence: "high",
        summary: "Verified lock behavior and concurrent vacuum handling.",
      }),
    });
    expect(okOp.status).toBe(201);

    // Publish interactive brief and verify sandboxed CSP + offline meta CSP download
    const briefRes = await req("/api/v1/publish/brief", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({
        slug: "pg20-3-brief",
        title: "PG20-3 CommitFest Triage Brief",
        commitfestLabel: "PG20-3 (#62)",
        stats: {
          totals: { total: 1, open: 1, closed: 0, roasted: 1, unroasted: 0 },
          verdicts: [{ verdict: "NEEDS-COMMITTER-EYES", all: 1, open: 1 }],
        },
        shortlist: [{ cf_id: 5879, title: "amcheck: support for GiST", status: "Ready for Committer", authors: "Andrey Borodin", verdict: "NEEDS-COMMITTER-EYES", kind: "feature" }],
        closing: [],
        entries: [{ cf_id: 5879, title: "amcheck: support for GiST", status: "Ready for Committer", authors: "Andrey Borodin", verdict: "NEEDS-COMMITTER-EYES" }],
      }),
    });
    expect(briefRes.status).toBe(201);

    const dlHtml = await req("/briefs/pg20-3-brief/download.html");
    expect(dlHtml.status).toBe(200);
    expect(dlHtml.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
    const htmlText = await dlHtml.text();
    expect(htmlText).toContain("default-src 'none'");
    expect(htmlText).toContain("PG20-3 CommitFest Triage Brief");
    expect(htmlText).toContain("amcheck: support for GiST");

    const dlMd = await req("/briefs/pg20-3-brief/download.md");
    expect(dlMd.status).toBe(200);
    expect(await dlMd.text()).toContain("CF 5879");

    // Patch collaboration endpoint returns entry, opinions, and single_opinion status for 1 run
    const patchRes = await req("/api/v1/entries/5879");
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as { consensus: { status: string; totalOpinions: number }; opinions: unknown[] };
    expect(patchJson.consensus.status).toBe("single_opinion");
    expect(patchJson.consensus.totalOpinions).toBe(1);
    expect(patchJson.opinions.length).toBe(1);

    // Patch HTML page renders dynamic title & OG tags + PWA icons
    const patchHtmlRes = await req("/patch/5879");
    expect(patchHtmlRes.status).toBe(200);
    const patchHtml = await patchHtmlRes.text();
    expect(patchHtml).toContain("CF 5879: amcheck: support for GiST");
    expect(patchHtml).toContain("og:title");
    expect(patchHtml).toContain("/apple-touch-icon.png");
    expect(patchHtml).toContain("/manifest.webmanifest");

    const touchRes = await req("/apple-touch-icon.png");
    expect(touchRes.status).toBe(200);
    expect(touchRes.headers.get("content-type")).toBe("image/png");
    const touchBytes = new Uint8Array(await touchRes.arrayBuffer());
    expect(touchBytes[0]).toBe(137);
    expect(touchBytes[1]).toBe(80);

    const manifestRes = await req("/manifest.webmanifest");
    expect(manifestRes.status).toBe(200);
    const manifestJson = (await manifestRes.json()) as { short_name: string };
    expect(manifestJson.short_name).toBe("PgRoast");

    // SEO & GEO endpoints: robots.txt, sitemap.xml, llms.txt, llms-full.txt
    const robotsRes = await req("/robots.txt");
    expect(robotsRes.status).toBe(200);
    const robotsText = await robotsRes.text();
    expect(robotsText).toContain("Sitemap:");
    expect(robotsText).toContain("/llms.txt");

    const sitemapRes = await req("/sitemap.xml");
    expect(sitemapRes.status).toBe(200);
    expect(sitemapRes.headers.get("content-type")).toContain("application/xml");
    const sitemapXml = await sitemapRes.text();
    expect(sitemapXml).toContain("<urlset");
    expect(sitemapXml).toContain("/patch/5879");

    const llmsRes = await req("/llms.txt");
    expect(llmsRes.status).toBe(200);
    const llmsText = await llmsRes.text();
    expect(llmsText).toContain("# PgRoast");
    expect(llmsText).toContain("Roast levels");
    expect(llmsText).toContain("/patch/5879");

    const llmsFullRes = await req("/llms-full.txt");
    expect(llmsFullRes.status).toBe(200);
    expect(await llmsFullRes.text()).toContain("Recent Community Roasts");

    expect(patchHtml).toContain('rel="canonical"');
    expect(patchHtml).toContain("application/ld+json");

    // Health reports package version and privacy-friendly page-view counter tracks hits
    const healthRes = await req("/api/v1/health");
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { version: string; views: { total: number } };
    expect(healthJson.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(healthJson.views.total).toBeGreaterThanOrEqual(1);

    const viewsRes = await req("/api/v1/views");
    expect(viewsRes.status).toBe(200);
    const viewsJson = (await viewsRes.json()) as { total: number; topPatches: Array<{ cf_id: number; hits: number }> };
    expect(viewsJson.total).toBeGreaterThanOrEqual(1);
    expect(viewsJson.topPatches.some((p) => p.cf_id === 5879)).toBe(true);

    // Roast level + archetype round-trip on published opinion
    const darkOp = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({
        cf_id: 5879,
        backend: "claude",
        roast_level: "dark",
        roast_flavour: "edge-case-hunter",
        verdict: "NEEDS-DESIGN-DISCUSSION",
        confidence: "high",
        summary: "Dark roast as The Edge-Case Hunter checking locking invariants.",
      }),
    });
    expect(darkOp.status).toBe(201);
    const darkJson = (await darkOp.json()) as { opinion: { roast_level: string; roast_flavour: string } };
    expect(darkJson.opinion.roast_level).toBe("dark");
    expect(darkJson.opinion.roast_flavour).toBe("edge-case-hunter");
  });

  test("GitHub & Google OAuth callbacks, admin invite tokens, size cap, and rate limiting", async () => {
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://github.com/login/oauth/access_token") {
        return new Response(JSON.stringify({ access_token: "gho_test_token" }), { status: 200 });
      }
      if (url === "https://api.github.com/user") {
        return new Response(JSON.stringify({ id: 4201, login: "kirk-pg", name: "Kirk Wolak", avatar_url: "https://avatars.githubusercontent.com/u/1" }), { status: 200 });
      }
      if (url === "https://oauth2.googleapis.com/token") {
        return new Response(JSON.stringify({ access_token: "ya29_test_token" }), { status: 200 });
      }
      if (url === "https://openidconnect.googleapis.com/v1/userinfo") {
        return new Response(JSON.stringify({ sub: "123", email: "andrey@example.com", email_verified: true, name: "Andrey Borodin", picture: "" }), { status: 200 });
      }
      return new Response("not mocked", { status: 404 });
    }) as typeof fetch;

    const oauthApp = await createWebHandler({
      db,
      config: {
        publicOrigin: "https://pgroast.postgres.ai",
        githubClientId: "gh_id",
        githubClientSecret: "gh_sec",
        googleClientId: "g_id",
        googleClientSecret: "g_sec",
        adminSecret: "super-secret-admin",
        rateLimitPerMinute: 5,
        allowDevTokenMint: false,
      },
      oauthFetch: mockFetch,
    });

    // 1. GitHub OAuth flow
    const ghStart = await oauthApp.fetch(new Request("http://127.0.0.1:3433/auth/github"));
    expect(ghStart.status).toBe(302);
    const ghLoc = new URL(ghStart.headers.get("location")!);
    const ghState = ghLoc.searchParams.get("state")!;
    const ghCookie = ghStart.headers.get("set-cookie")!.split(";")[0]!;

    // Bad state must fail 400
    const badCb = await oauthApp.fetch(
      new Request(`http://127.0.0.1:3433/auth/github/callback?code=abc&state=wrong`, {
        headers: { Cookie: ghCookie },
      }),
    );
    expect(badCb.status).toBe(400);

    // Valid state succeeds and issues working token
    const ghStart2 = await oauthApp.fetch(new Request("http://127.0.0.1:3433/auth/github"));
    const ghState2 = new URL(ghStart2.headers.get("location")!).searchParams.get("state")!;
    const ghCookie2 = ghStart2.headers.get("set-cookie")!.split(";")[0]!;
    const ghCb = await oauthApp.fetch(
      new Request(`http://127.0.0.1:3433/auth/github/callback?code=valid_code&state=${ghState2}`, {
        headers: { Cookie: ghCookie2 },
      }),
    );
    expect(ghCb.status).toBe(200);
    const ghHtml = await ghCb.text();
    expect(ghHtml).toContain("@kirk-pg");
    expect(ghHtml).toContain("npx pgroast@latest login --hub");
    expect(ghHtml).toContain("npx pgroast@latest publish out/cf-&lt;ID&gt;");
    expect(ghHtml).toContain("/auth/copy.js");
    const tokenMatch = ghHtml.match(/pgroast_pub_[A-Za-z0-9_-]+/);
    expect(tokenMatch).not.toBeNull();
    const meOk = await oauthApp.fetch(
      new Request("http://127.0.0.1:3433/api/v1/auth/me", {
        headers: { Authorization: `Bearer ${tokenMatch![0]}` },
      }),
    );
    expect(meOk.status).toBe(200);
    const meJson = (await meOk.json()) as { authenticated: boolean; contributor: { handle: string; provider: string } };
    expect(meJson.authenticated).toBe(true);
    expect(meJson.contributor.handle).toBe("kirk-pg");
    expect(meJson.contributor.provider).toBe("github");
    const meBad = await oauthApp.fetch(new Request("http://127.0.0.1:3433/api/v1/auth/me"));
    expect(meBad.status).toBe(401);
    const connectedCookie = (ghCb.headers.get("set-cookie") || "")
      .split(",")
      .map((s) => s.trim())
      .find((s) => s.startsWith("pgroast_connected="))
      ?.split(";")[0];
    expect(connectedCookie).toBeTruthy();
    const statusRes = await oauthApp.fetch(
      new Request("http://127.0.0.1:3433/api/v1/auth/browser-status", {
        headers: { Cookie: connectedCookie! },
      }),
    );
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as { connected: { handle: string; provider: string } | null };
    expect(statusJson.connected?.handle).toBe("kirk-pg");
    expect(statusJson.connected?.provider).toBe("github");
    const cliWithCookie = await oauthApp.fetch(
      new Request("http://127.0.0.1:3433/auth/cli", { headers: { Cookie: connectedCookie! } }),
    );
    const cliWithCookieHtml = await cliWithCookie.text();
    expect(cliWithCookieHtml).toContain("Connected in this browser");
    expect(cliWithCookieHtml).toContain("@kirk-pg");
    expect(cliWithCookieHtml).not.toContain('class="btn primary"');
    const copyJs = await oauthApp.fetch(new Request("http://127.0.0.1:3433/auth/copy.js"));
    expect(copyJs.status).toBe(200);
    expect(await copyJs.text()).toContain("data-copy-target");

    // 2. Google OAuth flow
    const gStart = await oauthApp.fetch(new Request("http://127.0.0.1:3433/auth/google"));
    expect(gStart.status).toBe(302);
    const gState = new URL(gStart.headers.get("location")!).searchParams.get("state")!;
    const gCookie = gStart.headers.get("set-cookie")!.split(";")[0]!;
    const gCb = await oauthApp.fetch(
      new Request(`http://127.0.0.1:3433/auth/google/callback?code=g_code&state=${gState}`, {
        headers: { Cookie: gCookie },
      }),
    );
    expect(gCb.status).toBe(200);
    const gHtml = await gCb.text();
    expect(gHtml).toContain("@andrey");
    expect(gHtml).toContain("pgroast_pub_");

    // 2b. Smart cross-provider contributor deduplication (verified email hash -> unified @NikolayS; unverified name alone NEVER auto-merges)
    const nikEmailHash = "a".repeat(64);
    const nikGh = await oauthApp.db.upsertContributor({
      provider: "github",
      providerUserId: "gh-nik-1",
      handle: "NikolayS",
      name: "Nikolay Samokhvalov",
      emailHash: nikEmailHash,
    });
    const nikGhTok = await oauthApp.db.mintPublishToken(nikGh.id, "test-gh");
    const nikGo = await oauthApp.db.upsertContributor({
      provider: "google",
      providerUserId: "go-nik-1",
      handle: "nik",
      name: "Nikolay Samokhvalov",
      emailHash: nikEmailHash,
    });
    expect(nikGo.handle).toBe("NikolayS");
    const nikGoTok = await oauthApp.db.mintPublishToken(nikGo.id, "test-go");
    const verifiedGo = await oauthApp.db.verifyPublishToken(nikGoTok.token);
    expect(verifiedGo?.handle).toBe("NikolayS");
    expect(nikGhTok.token.startsWith("pgroast_pub_")).toBe(true);

    // Spoofed display name without matching verified email MUST stay isolated
    const spoofGo = await oauthApp.db.upsertContributor({
      provider: "google",
      providerUserId: "go-spoof-1",
      handle: "spoof-nik",
      name: "Nikolay Samokhvalov",
    });
    expect(spoofGo.handle).toBe("spoof-nik");

    // 3. Admin invite token endpoint
    const badAdmin = await oauthApp.fetch(
      new Request("http://127.0.0.1:3433/api/v1/admin/tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer wrong" },
        body: JSON.stringify({ handle: "andrey" }),
      }),
    );
    expect(badAdmin.status).toBe(401);

    const okAdmin = await oauthApp.fetch(
      new Request("http://127.0.0.1:3433/api/v1/admin/tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer super-secret-admin" },
        body: JSON.stringify({ handle: "x4m", name: "Andrey Borodin" }),
      }),
    );
    expect(okAdmin.status).toBe(201);
    const adminToken = ((await okAdmin.json()) as { token: string }).token;
    expect(adminToken.startsWith("pgroast_pub_")).toBe(true);

    // 4. Payload size limit (>256 KB opinion) returns 413
    const hugeRes = await oauthApp.fetch(
      new Request("http://127.0.0.1:3433/api/v1/publish/opinion", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ cf_id: 5879, verdict: "NEEDS-COMMITTER-EYES", summary: "x".repeat(300_000) }),
      }),
    );
    expect(hugeRes.status).toBe(413);

    // 5. Rate limiter triggers 429 after 5 publishes/min
    let hit429 = false;
    for (let i = 0; i < 6; i++) {
      const r = await oauthApp.fetch(
        new Request("http://127.0.0.1:3433/api/v1/publish/opinion", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
          body: JSON.stringify({ cf_id: 5879, verdict: "NEEDS-COMMITTER-EYES", summary: `run ${i}` }),
        }),
      );
      if (r.status === 429) {
        hit429 = true;
        expect(Number(r.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
        break;
      }
    }
    expect(hit429).toBe(true);
  });

  test("MR helpers split quoted -hackers blocks and parse unified diffs cleanly", () => {
    const blocks = splitBodyIntoBlocks("Hi,\n\n> On Tue, Alice wrote:\n> > old quote\n\nLooks good to me!\n");
    expect(blocks.length).toBe(3);
    expect(blocks[0]?.kind).toBe("text");
    expect(blocks[1]?.kind).toBe("quote");
    expect(blocks[1]?.lineCount).toBe(2);
    expect(blocks[2]?.kind).toBe("text");
    expect(blocks[2]?.content).toContain("Looks good to me!");

    const diff = parseMrUnifiedDiff(
      "diff --git a/src/foo.c b/src/foo.c\n--- a/src/foo.c\n+++ b/src/foo.c\n@@ -10,2 +10,3 @@\n ctx\n-old\n+new1\n+new2\n",
    );
    expect(diff.files.length).toBe(1);
    expect(diff.totalAdditions).toBe(2);
    expect(diff.totalDeletions).toBe(1);
    expect(diff.files[0]?.hunks[0]?.lines.length).toBe(4);

    // Inline line + file mention matching from -hackers thread onto diff
    const richDiff = parseMrUnifiedDiff(
      "diff --git a/src/backend/replication/walsender.c b/src/backend/replication/walsender.c\n" +
        "--- a/src/backend/replication/walsender.c\n" +
        "+++ b/src/backend/replication/walsender.c\n" +
        "@@ -100,2 +100,3 @@\n" +
        " ctx\n" +
        "+if (MyReplicationSlot != NULL && slot_is_logical)\n" +
        "+    pgstat_report_stat_xact_commit(false);\n",
    );
    const matched = matchThreadToDiff(
      { cfId: 6992, source: "cf/6992", compareUrl: "https://example.com", ...richDiff, cachedAt: "2026-11-26T00:00:00Z" },
      {
        cfId: 6992,
        threadUrl: "https://example.com/t",
        subject: "Fix walsender stats",
        lists: ["pgsql-hackers"],
        messageCount: 2,
        participants: [],
        revisions: [],
        tldr: { pitch: "", latestSummary: "", latestBy: "", latestDate: "", startedDate: "", daysIdle: 0 },
        cachedAt: "2026-11-26T00:00:00Z",
        messages: [
          {
            index: 0,
            messageId: "m1",
            url: "https://example.com/m1",
            from: "Reviewer One",
            date: "2026-11-25T10:00:00Z",
            subject: "Re: Fix",
            isAuthor: false,
            patchRevision: null,
            patchCount: 0,
            attachments: [],
            blocks: [
              { kind: "quote", content: "> +if (MyReplicationSlot != NULL && slot_is_logical)", lineCount: 1 },
              { kind: "text", content: "Should we also guard against physical slots here?", lineCount: 1 },
            ],
          },
          {
            index: 1,
            messageId: "m2",
            url: "https://example.com/m2",
            from: "Reviewer Two",
            date: "2026-11-26T10:00:00Z",
            subject: "Re: Fix",
            isAuthor: false,
            patchRevision: null,
            patchCount: 0,
            attachments: [],
            blocks: [
              { kind: "text", content: "I checked walsender.c and the TAP test passes locally.", lineCount: 1 },
            ],
          },
        ],
      },
    );
    expect(matched.matchedLineComments).toBe(1);
    expect(matched.matchedFileMentions).toBe(1);
    expect(matched.files[0]?.hunks[0]?.lines[1]?.comments?.[0]?.excerpt).toContain("physical slots");
    expect(matched.files[0]?.mentions?.[0]?.from).toBe("Reviewer Two");
  });

  test("P0 security regressions: dev auth default-off, brief XSS & authorization, opinion non-wipe, Google sub isolation, Host allowlist, token leak", async () => {
    // 1. Dev token minting defaults OFF even on 127.0.0.1 unless PGROAST_WEB_DEV_AUTH=1 on loopback origin
    const savedDev = process.env.PGROAST_WEB_DEV_AUTH;
    const savedOrigin = process.env.PGROAST_WEB_ORIGIN;
    delete process.env.PGROAST_WEB_DEV_AUTH;
    process.env.PGROAST_WEB_ORIGIN = "https://pgroast.postgres.ai";
    const { loadWebConfig } = await import("../src/config.ts");
    expect(loadWebConfig().allowDevTokenMint).toBe(false);
    process.env.PGROAST_WEB_DEV_AUTH = "1";
    expect(loadWebConfig().allowDevTokenMint).toBe(false); // non-loopback publicOrigin blocks dev auth!
    process.env.PGROAST_WEB_ORIGIN = "http://127.0.0.1:3433";
    expect(loadWebConfig().allowDevTokenMint).toBe(true);
    if (savedDev === undefined) delete process.env.PGROAST_WEB_DEV_AUTH;
    else process.env.PGROAST_WEB_DEV_AUTH = savedDev;
    if (savedOrigin === undefined) delete process.env.PGROAST_WEB_ORIGIN;
    else process.env.PGROAST_WEB_ORIGIN = savedOrigin;

    // 2. Non-owner / non-maintainer CANNOT overwrite existing brief OR hijack latest brief (403)
    const attackerMint = await req("/api/v1/tokens/dev", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "github", handle: "random-attacker", name: "Attacker" }),
    });
    expect(attackerMint.status).toBe(201);
    const attackerToken = ((await attackerMint.json()) as { token: string }).token;

    const hijackSameSlug = await req("/api/v1/publish/brief", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${attackerToken}` },
      body: JSON.stringify({ slug: "pg20-3-brief", title: "Hijacked Brief" }),
    });
    expect(hijackSameSlug.status).toBe(403);

    const hijackNewSlug = await req("/api/v1/publish/brief", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${attackerToken}` },
      body: JSON.stringify({ slug: "attacker-latest", title: "Hijacked Latest" }),
    });
    expect(hijackNewSlug.status).toBe(403);

    // Cross-provider impersonation check: google:NikolayS CANNOT overwrite brief owned by github:NikolayS (403)
    const googleSameHandleMint = await req("/api/v1/tokens/dev", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "google", handle: "NikolayS", name: "Spoofed Google User" }),
    });
    expect(googleSameHandleMint.status).toBe(201);
    const googleSameHandleToken = ((await googleSameHandleMint.json()) as { token: string }).token;
    const crossProviderHijack = await req("/api/v1/publish/brief", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${googleSameHandleToken}` },
      body: JSON.stringify({ slug: "pg20-3-brief", title: "Cross-Provider Hijack" }),
    });
    expect(crossProviderHijack.status).toBe(403);

    // 3. Stored XSS & javascript: URL defense in briefs (hash-based CSP, no unsafe-inline script, coerced ints)
    const xssBriefRes = await req("/api/v1/publish/brief", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({
        slug: "xss-check-brief",
        title: "XSS Defense Brief",
        commitfestLabel: "PG20-3",
        stats: {
          totals: { total: "<script>alert(1)</script>", open: 1, closed: 0 },
          verdicts: [{ verdict: "NEEDS-COMMITTER-EYES", all: "<img src=x onerror=alert(1)>", open: 1 }],
        },
        shortlist: [
          {
            cf_id: 7777,
            title: "Safe $$' title test",
            status: "Needs review",
            authors: "Author",
            verdict: "NEEDS-COMMITTER-EYES",
            kind: "bugfix",
            seen_in_production: true,
            workaround: "Use EXPLAIN",
            thread_url: "javascript:alert(document.domain)",
          },
        ],
        closing: [],
        entries: [
          {
            cf_id: 7777,
            title: "Safe $$' title test",
            status: "Needs review",
            authors: "Author",
            verdict: "NEEDS-COMMITTER-EYES",
            kind: "bugfix",
            seen_in_production: true,
            workaround: "Use EXPLAIN",
            thread_url: "javascript:alert(1)",
          },
        ],
      }),
    });
    expect(xssBriefRes.status).toBe(201);
    const xssHtmlRes = await req("/briefs/xss-check-brief/embed");
    expect(xssHtmlRes.status).toBe(200);
    const xssCsp = xssHtmlRes.headers.get("content-security-policy") || "";
    expect(xssCsp).toContain("script-src 'sha256-");
    expect(xssCsp).not.toContain("script-src 'unsafe-inline'");
    const xssHtml = await xssHtmlRes.text();
    expect(xssHtml).not.toContain("javascript:alert");
    expect(xssHtml).not.toContain("<script>alert(1)</script>");
    expect(xssHtml).not.toContain("onerror=alert");

    // 4. Opinion publish MUST NOT wipe canonical public_entries fields (kind, seen_in_production, workaround)
    const opOn7777 = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${attackerToken}` },
      body: JSON.stringify({
        cf_id: 7777,
        entry: { cf_id: 7777, title: "Overwritten?", status: "Closed" },
        backend: "claude",
        verdict: "LIKELY-REJECT",
        summary: "Checking non-wipe invariant.",
      }),
    });
    expect(opOn7777.status).toBe(201);
    const entry7777 = await db.getEntry(7777);
    expect(entry7777?.kind).toBe("bugfix");
    expect(entry7777?.seen_in_production).toBe(true);
    expect(entry7777?.workaround).toBe("Use EXPLAIN");
    expect(entry7777?.title).toBe("Safe $$' title test");

    // 5. Title containing $$ / $' renders cleanly in SSR HTML without replacement corruption
    const ssr7777 = await (await req("/patch/7777")).text();
    expect(ssr7777).toContain("CF 7777: Safe $$' title test");

    // 6. X-Forwarded-Host cache-poisoning rejection + Vary: Host
    const poisonedRobots = await req("/robots.txt", {
      headers: { "X-Forwarded-Host": "evil.attacker.tld" },
    });
    expect(poisonedRobots.headers.get("vary")).toContain("Host");
    const poisonedText = await poisonedRobots.text();
    expect(poisonedText).not.toContain("evil.attacker.tld");

    // 7. Base64url pgroast_pub_ token leak with _ or - is blocked 422
    const leakPubTok = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({
        cf_id: 7777,
        verdict: "NEEDS-COMMITTER-EYES",
        summary: "Oops leaked pgroast_pub_abcDEF_123-45678901234567890",
      }),
    });
    expect(leakPubTok.status).toBe(422);

    // 8. Google OAuth sub separation: two accounts with same email local-part NEVER collide, and unverified email is rejected
    const googleCollisionFetch = (async (input: string | URL | Request) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (u === "https://oauth2.googleapis.com/token") {
        return new Response(JSON.stringify({ access_token: "tok" }), { status: 200 });
      }
      if (u === "https://openidconnect.googleapis.com/v1/userinfo") {
        const auth = input instanceof Request ? input.headers.get("authorization") : "";
        void auth;
        return new Response(
          JSON.stringify({ sub: "google-sub-different-999", email: "andrey@other-domain.org", email_verified: true, name: "Other Andrey" }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    const gApp = await createWebHandler({
      db,
      config: { publicOrigin: "https://pgroast.postgres.ai", googleClientId: "gid", googleClientSecret: "gsec" },
      oauthFetch: googleCollisionFetch,
    });
    const gs = await gApp.fetch(new Request("http://127.0.0.1:3433/auth/google"));
    const st = new URL(gs.headers.get("location")!).searchParams.get("state")!;
    const ck = gs.headers.get("set-cookie")!.split(";")[0]!;
    const gcb = await gApp.fetch(
      new Request(`http://127.0.0.1:3433/auth/google/callback?code=c&state=${st}`, { headers: { Cookie: ck } }),
    );
    expect(gcb.status).toBe(200);
    const gcbHtml = await gcb.text();
    expect(gcbHtml).toContain("@andrey-"); // distinct suffixed handle, NOT colliding with @andrey (sub=123)!

    // 9. Overflowing cf_id returns 400 (not 500 PG int4 overflow)
    const bigCf = await req("/api/v1/entries/99999999999999");
    expect(bigCf.status).toBe(400);

    // 10. SPA navigation header X-PgRoast-View: 1 increments page_views
    const beforeViews = ((await (await req("/api/v1/views")).json()) as { total: number }).total;
    await req("/api/v1/entries/7777", { headers: { "X-PgRoast-View": "1", "User-Agent": "Mozilla/5.0" } });
    // Give fire-and-forget insert a moment to flush
    await new Promise((r) => setTimeout(r, 80));
    const afterViews = ((await (await req("/api/v1/views")).json()) as { total: number }).total;
    expect(afterViews).toBeGreaterThan(beforeViews);
  });

  test("Hacking Observatory: multi-email identity resolution, git sync, APIs, SSR /hacker/:slug, and zero raw email exposure", async () => {
    // 1. Unit tests for IdentityResolver, trailers, subsystems, contributors HTML
    const resolver = new IdentityResolver();
    const r1 = parsePersonRef("David Rowley <drowley@postgresql.org>")!;
    const r2 = parsePersonRef("David Rowley <dgrowleyml@gmail.com>")!;
    const r3 = parsePersonRef("Hayato Kuroda (Fujitsu) <kuroda.hayato@fujitsu.com>")!;
    const r4 = parsePersonRef("Álvaro Herrera <alvherre@alvh.no-ip.org>")!;
    const r5 = parsePersonRef("Alvaro Herrera <alvherre@postgresql.org>")!;
    // Identity Resolution v2: obfuscated emails, transliteration variants, and reverse-initial handles
    const r6 = parsePersonRef("Andrey Borodin")!;
    const r7 = parsePersonRef("Andrew Borodin")!;
    const r8 = parsePersonRef("Andrey Borodin (x4mmm at yandex-team.ru)")!;
    const r9 = parsePersonRef("Kirk Wolak")!;
    const r10 = parsePersonRef("wolakk")!;
    const r11 = parsePersonRef("Nikolay Samokhvalov <nik@postgres.ai>")!;
    const r12 = parsePersonRef("Nik Samokhvalov")!;
    resolver.observe(r1, "git_committer");
    resolver.observe(r2, "git_author");
    resolver.observe(r3, "trailer");
    resolver.observe(r4, "git_author");
    resolver.observe(r5, "git_committer");
    resolver.observe(r6, "trailer");
    resolver.observe(r7, "trailer");
    resolver.observe(r8, "trailer");
    resolver.observe(r9, "trailer");
    resolver.observe(r10, "trailer");
    resolver.observe(r11, "contributors_page", true);
    resolver.observe(r12, "trailer");
    const mat = resolver.materialize();
    expect(mat.people.length).toBe(6);
    const samMatches = mat.people.filter((p) => p.canonicalName.toLowerCase().includes("samokhvalov"));
    expect(samMatches.length).toBe(1);
    expect(samMatches[0]?.slug).toBe("nikolay-samokhvalov");
    const david = mat.people.find((p) => p.slug === "david-rowley");
    expect(david?.emailCount).toBe(2);
    expect(david?.emailDomains).toContain("postgresql.org");
    expect(david?.emailDomains).toContain("gmail.com");
    const hayato = mat.people.find((p) => p.slug === "hayato-kuroda");
    expect(hayato?.affiliations).toContain("Fujitsu");
    const alvaro = mat.people.find((p) => p.slug === "alvaro-herrera");
    expect(alvaro?.emailCount).toBe(2);
    const borodinMatches = mat.people.filter((p) => p.canonicalName.toLowerCase().includes("borodin"));
    expect(borodinMatches.length).toBe(1);
    expect(borodinMatches[0]?.emailCount).toBeGreaterThanOrEqual(1);
    expect(borodinMatches[0]?.emailDomains).toContain("yandex-team.ru");
    const wolakMatches = mat.people.filter((p) => p.canonicalName.toLowerCase().includes("wolak") || p.slug.includes("wolak"));
    expect(wolakMatches.length).toBe(1);
    expect(wolakMatches[0]?.slug).toBe("kirk-wolak");

    const trailers = parseCommitTrailers(
      "Fix planner costing edge case.\n\nAuthor: Hayato Kuroda (Fujitsu) <kuroda.hayato@fujitsu.com>\nReviewed-by: David Rowley <dgrowleyml@gmail.com>, Álvaro Herrera <alvherre@alvh.no-ip.org>\nReported-by: Jane Tester <jane@example.org>\nDiscussion: https://postgr.es/m/test-123\nBackpatch-through: 17\n",
    );
    expect(trailers.isBackpatch).toBe(true);
    expect(trailers.discussionUrls).toEqual(["https://postgr.es/m/test-123"]);
    expect(trailers.trailers.filter((t) => t.kind === "reviewer").length).toBe(2);
    expect(trailers.trailers.find((t) => t.kind === "reporter")?.person.name).toBe("Jane Tester");

    expect(classifySubsystem("src/backend/optimizer/path/costsize.c")).toBe("Optimizer / Planner");
    expect(classifySubsystem("src/backend/storage/smgr/md.c")).toBe("Storage & WAL");
    expect(classifySubsystem("src/backend/replication/walsender.c")).toBe("Replication");

    const seeds = parseContributorsHtml(
      `<h2>Core Team</h2><table><thead><tr><th scope="col">Contributor</th><th scope="col">Contribution</th></tr></thead><tbody><tr><td><a href="/community/people/petere/">Peter Eisentraut</a> (peter.eisentraut at enterprisedb.com)<br/><a href="https://enterprisedb.com/">EDB</a><br/>Dresden, Germany</td><td>Build system and docs</td></tr></tbody></table>` +
        `<h2>Major Contributors</h2><table><tr><td>David Rowley</td><td>Microsoft</td><td>Planner</td></tr></table>` +
        `<h2>Significant Contributors</h2><table><tr><td><a href="/community/people/rybalkina/">Elena Rybalkina</a> (rybalkina at example.org)</td><td><a href="/community/people/nikolay/">Nikolay Samokhvalov</a> (nik at postgres.ai)</td></tr></table>` +
        `<h2>Past Contributors</h2><table><tr><td>Someone Old</td><td>Another Old</td></tr></table>`,
    );
    expect(seeds.length).toBe(4);
    expect(seeds[0]?.name).toBe("Peter Eisentraut");
    expect(seeds[0]?.role).toBe("Core Team");
    expect(seeds[0]?.company).toBe("EDB");
    expect(seeds[0]?.email).toBe("peter.eisentraut@enterprisedb.com");
    expect(seeds[1]?.role).toBe("Major Contributor");
    const rybalkina = seeds.find((s) => s.name === "Elena Rybalkina");
    expect(rybalkina?.role).toBe("Significant Contributor");
    expect(rybalkina?.company).toBe(""); // NEVER polluted by neighbor cell Nikolay Samokhvalov!
    const nikolay = seeds.find((s) => s.name === "Nikolay Samokhvalov");
    expect(nikolay?.role).toBe("Significant Contributor");
    expect(nikolay?.email).toBe("nik@postgres.ai");

    // 2. Real mini git repo sync + API + SSR + privacy check
    const tmpRepo = mkdtempSync(join(tmpdir(), "pgroast-git-test-"));
    try {
      const git = (args: string[], envExtra?: Record<string, string>) =>
        execFileSync("git", args, {
          cwd: tmpRepo,
          env: { ...process.env, ...envExtra },
          stdio: "pipe",
        });

      git(["init", "-b", "master"]);
      git(["config", "user.name", "David Rowley"]);
      git(["config", "user.email", "drowley@postgresql.org"]);

      mkdirSync(join(tmpRepo, "src/backend/optimizer/path"), { recursive: true });
      writeFileSync(join(tmpRepo, "src/backend/optimizer/path/costsize.c"), "/* v1 */\nint cost_seqscan(void) { return 1; }\n");
      git(["add", "."]);
      git(
        [
          "commit",
          "-m",
          "Optimize seqscan path costing\n\nAuthor: David Rowley <dgrowleyml@gmail.com>\nReviewed-by: Hayato Kuroda (Fujitsu) <kuroda.hayato@fujitsu.com>\nReported-by: Jane Tester <jane.secret@example.org>\nDiscussion: https://postgr.es/m/seqscan-1\n",
        ],
        {
          GIT_AUTHOR_NAME: "David Rowley",
          GIT_AUTHOR_EMAIL: "dgrowleyml@gmail.com",
          GIT_AUTHOR_DATE: "2026-10-15T14:00:00Z",
          GIT_COMMITTER_NAME: "David Rowley",
          GIT_COMMITTER_EMAIL: "drowley@postgresql.org",
          GIT_COMMITTER_DATE: "2026-10-15T14:00:00Z",
        },
      );

      mkdirSync(join(tmpRepo, "src/backend/replication"), { recursive: true });
      writeFileSync(join(tmpRepo, "src/backend/replication/walsender.c"), "/* v1 */\nvoid WalSndLoop(void) {}\n");
      git(["add", "."]);
      git(
        [
          "commit",
          "-m",
          "Fix logical walsender shutdown race\n\nAuthor: Hayato Kuroda (Fujitsu) <kuroda.hayato@fujitsu.com>\nReviewed-by: David Rowley <drowley@postgresql.org>\nBackpatch-through: 17\n",
        ],
        {
          GIT_AUTHOR_NAME: "Hayato Kuroda",
          GIT_AUTHOR_EMAIL: "kuroda.hayato@fujitsu.com",
          GIT_AUTHOR_DATE: "2026-11-10T09:30:00Z",
          GIT_COMMITTER_NAME: "David Rowley",
          GIT_COMMITTER_EMAIL: "drowley@postgresql.org",
          GIT_COMMITTER_DATE: "2026-11-10T09:30:00Z",
        },
      );

      const syncStats = await syncHackersToDb(db, {
        repoPath: tmpRepo,
        ref: "HEAD",
        fetchContributors: false,
        log: () => {},
      });
      expect(syncStats.commitsCount).toBe(2);
      expect(syncStats.multiEmailPeople).toBeGreaterThanOrEqual(1);

      // Overview API
      const ovRes = await req("/api/v1/hackers/overview?window=all");
      expect(ovRes.status).toBe(200);
      const ovText = await ovRes.text();
      expect(ovText).not.toContain("dgrowleyml@gmail.com");
      expect(ovText).not.toContain("kuroda.hayato@fujitsu.com");
      expect(ovText).not.toContain("jane.secret@example.org");
      const ov = JSON.parse(ovText) as {
        synced: boolean;
        totals: { commits: number; committedForOthers: number; reviewsGiven: number; bugsReported: number; backpatches: number };
        syncMeta: { multiEmailPeople: number };
        releaseCycles: Array<{ major: string; totalCommits: number }>;
        concentrationByYear: Array<{ year: string; total: number; busFactor50: number }>;
        subsystems: Array<{ name: string; busFactor: number; effectiveCommitters: number }>;
      };
      expect(ov.synced).toBe(true);
      expect(ov.totals.commits).toBe(2);
      expect(ov.totals.committedForOthers).toBe(1);
      expect(ov.totals.reviewsGiven).toBe(2);
      expect(ov.totals.bugsReported).toBe(1);
      expect(ov.totals.backpatches).toBe(1);
      expect(ov.syncMeta.multiEmailPeople).toBeGreaterThanOrEqual(1);
      expect(Array.isArray(ov.releaseCycles)).toBe(true);
      expect(Array.isArray(ov.concentrationByYear)).toBe(true);
      expect(ov.concentrationByYear.length).toBeGreaterThanOrEqual(1);
      expect(ov.subsystems[0]?.busFactor).toBeGreaterThanOrEqual(1);
      expect(ov.subsystems[0]?.effectiveCommitters).toBeGreaterThan(0);

      // Directory search by affiliation ("fujitsu")
      const dirRes = await req("/api/v1/hackers?search=fujitsu");
      expect(dirRes.status).toBe(200);
      const dirText = await dirRes.text();
      expect(dirText).not.toContain("kuroda.hayato@fujitsu.com");
      const dirJson = JSON.parse(dirText) as { hackers: Array<{ slug: string; affiliations: string[] }> };
      expect(dirJson.hackers.some((h) => h.slug === "hayato-kuroda")).toBe(true);

      // Resolve by name
      const resolveRes = await req("/api/v1/hackers/resolve?name=David%20Rowley");
      expect(resolveRes.status).toBe(200);
      expect(((await resolveRes.json()) as { slug: string | null }).slug).toBe("david-rowley");

      // Individual profile API + privacy check
      const profRes = await req("/api/v1/hackers/david-rowley");
      expect(profRes.status).toBe(200);
      const profText = await profRes.text();
      expect(profText).not.toContain("dgrowleyml@gmail.com");
      expect(profText).not.toContain("drowley@postgresql.org");
      const prof = JSON.parse(profText) as {
        person: { slug: string; emailCount: number; emailDomains: string[]; commitsCommitted: number; commitsCommittedForOthers: number; reviewsGiven: number };
        collaborators: { helpedAuthors: Array<{ slug: string }> };
      };
      expect(prof.person.slug).toBe("david-rowley");
      expect(prof.person.emailCount).toBe(2);
      expect(prof.person.emailDomains).toContain("gmail.com");
      expect(prof.person.emailDomains).toContain("postgresql.org");
      expect(prof.person.commitsCommitted).toBe(2);
      expect(prof.person.commitsCommittedForOthers).toBe(1);
      expect(prof.person.reviewsGiven).toBe(1);
      expect(prof.collaborators.helpedAuthors.some((c) => c.slug === "hayato-kuroda")).toBe(true);

      // SSR /hacker/:slug page metadata + JSON-LD + zero raw emails
      const ssrHacker = await (await req("/hacker/david-rowley")).text();
      expect(ssrHacker).toContain("David Rowley (Contributor) — Postgres Hacking Profile · PgRoast");
      expect(ssrHacker).toContain('"@type":"Person"');
      expect(ssrHacker).not.toContain("dgrowleyml@gmail.com");
    } finally {
      rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  test("Weekly Quota Auto-Contribute queue, soft-lease deduplication, auto-by-subsystem archetype routing, and /docs SSR", async () => {
    // Seed 2 unroasted open patches across distinct subsystems
    await db.upsertPublicEntry({
      cf_id: 9101,
      title: "Reduce WAL full-page writes during checkpoint",
      status: "Ready for Committer",
      topic: "Storage & WAL",
      authors: "Alice Dev",
      verdict: "UNROASTED",
    });
    await db.upsertPublicEntry({
      cf_id: 9102,
      title: "Add B-tree index deduplication metrics",
      status: "Needs review",
      topic: "Indexing",
      authors: "Bob Dev",
      verdict: "UNROASTED",
    });

    // 1. Dry-run preview does NOT acquire a lease
    const dryRes = await req("/api/v1/contribute/next?backend=claude&strategy=unroasted-first&flavour=auto-by-subsystem&dry_run=1");
    expect(dryRes.status).toBe(200);
    const dryJson = (await dryRes.json()) as {
      patch: { cf_id: number } | null;
      suggestedFlavour: string;
      leaseExpiresAt: string | null;
      coverage: { activeLeases: unknown[]; totalOpen: number };
    };
    expect(dryJson.patch?.cf_id).toBe(9101);
    expect(dryJson.suggestedFlavour).toBe("storage-skeptic");
    expect(dryJson.leaseExpiresAt).toBeNull();
    expect(dryJson.coverage.activeLeases.length).toBe(0);

    // 1b. GET without dry_run is rejected (405) and unauthenticated POST is rejected (401)
    const getMutate = await req("/api/v1/contribute/next?backend=claude&strategy=unroasted-first&flavour=auto-by-subsystem");
    expect(getMutate.status).toBe(405);
    const unauthPost = await req("/api/v1/contribute/next?backend=claude&strategy=unroasted-first&flavour=auto-by-subsystem", {
      method: "POST",
    });
    expect(unauthPost.status).toBe(401);

    // 2. Real claim via authenticated POST acquires a 45m soft lease for claude on 9101
    const claim1 = await (await req("/api/v1/contribute/next?backend=claude&strategy=unroasted-first&flavour=auto-by-subsystem", {
      method: "POST",
      headers: { Authorization: `Bearer ${pubToken}` },
    })).json() as {
      patch: { cf_id: number } | null;
      suggestedFlavour: string;
      leaseExpiresAt: string | null;
      coverage: { activeLeases: Array<{ cf_id: number; backend: string }> };
    };
    expect(claim1.patch?.cf_id).toBe(9101);
    expect(claim1.suggestedFlavour).toBe("storage-skeptic");
    expect(claim1.leaseExpiresAt).not.toBeNull();
    expect(claim1.coverage.activeLeases.some((l) => l.cf_id === 9101 && l.backend === "claude")).toBe(true);

    // 3. Second claude worker skips soft-leased 9101 and gets 9102 with index-specialist!
    const claim2 = await (await req("/api/v1/contribute/next?backend=claude&strategy=unroasted-first&flavour=auto-by-subsystem", {
      method: "POST",
      headers: { Authorization: `Bearer ${pubToken}` },
    })).json() as {
      patch: { cf_id: number } | null;
      suggestedFlavour: string;
    };
    expect(claim2.patch?.cf_id).toBe(9102);
    expect(claim2.suggestedFlavour).toBe("index-specialist");

    // 4. Coverage status endpoint reports live progress & active leases
    const statusRes = await req("/api/v1/contribute/status");
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as { totalOpen: number; activeLeases: unknown[] };
    expect(statusJson.totalOpen).toBeGreaterThanOrEqual(2);
    expect(statusJson.activeLeases.length).toBeGreaterThanOrEqual(2);

    // 5. SSR /docs, /contribute, and /about routes render separate titles and OG metadata
    const docsHtml = await (await req("/docs")).text();
    expect(docsHtml).toContain("Docs &amp; Complete Feature Catalog — PgRoast");
    const contributeHtml = await (await req("/contribute")).text();
    expect(contributeHtml).toContain("Weekly Quota Auto-Contribute &amp; Live CommitFest Coverage — PgRoast");
    const aboutHtml = await (await req("/about")).text();
    expect(aboutHtml).toContain("About PgRoast — What Roasting Postgres Patches Means");
    const roastsHtml = await (await req("/roasts")).text();
    expect(roastsHtml).toContain("Community Roasts — PgRoast");
    const hackersHtml = await (await req("/hackers")).text();
    expect(hackersHtml).toContain("Postgres Hackers — Leaderboards &amp; Contributor Catalog — PgRoast");
    const statsHtml = await (await req("/stats")).text();
    expect(statsHtml).toContain("Postgres &amp; CommitFest Stats Observatory — PgRoast");
    const briefHtml = await (await req("/brief")).text();
    expect(briefHtml).toContain("CommitFest Brief — PgRoast");
    expect(briefHtml).not.toContain('rel="preload" as="fetch"');
    const entriesHtml = await (await req("/entries")).text();
    expect(entriesHtml).toContain("CommitFest Entries — PgRoast");
    const connectHtml = await (await req("/connect")).text();
    expect(connectHtml).toContain("Backoffice &amp; CLI — PgRoast");
  });

  test("Mailing Lists Archive: catalog/since/mbox parsers, unified hacker linking, APIs, and /lists SSR", async () => {
    const lists = parseMailingListsCatalog(
      `<a href="/list/pgsql-hackers/">hackers</a><a href="/list/pgsql-bugs/">bugs</a><a href="/list/pgsql-general/">general</a>`,
    );
    expect(lists).toEqual(["pgsql-bugs", "pgsql-general", "pgsql-hackers"]);

    const sinceParsed = parseSincePageHtml(
      `<h1>pgsql-hackers 2026-11-26</h1><tbody><tr><th scope="row"><a href="/message-id/abc123%40example.org">Re: [PATCH] Optimize seqscan &#x1f4ce;</a></th><td>David Rowley</td><td>14:22</td></tr></tbody><a href="/list/pgsql-hackers/since/202611270000">Next</a>`,
      "pgsql-hackers",
      "2026-11-26",
    );
    expect(sinceParsed.messages.length).toBe(1);
    expect(sinceParsed.messages[0]?.messageId).toBe("abc123@example.org");
    expect(sinceParsed.messages[0]?.hasAttachment).toBe(true);
    expect(sinceParsed.messages[0]?.sentAt).toBe("2026-11-26T14:22:00Z");
    expect(sinceParsed.nextPath).toBe("/list/pgsql-hackers/since/202611270000");

    const mboxParsed = parseMboxText(
      `From dgrowleyml@gmail.com Thu Nov 26 15:00:00 2026\nMessage-ID: <mbox-999@gmail.com>\nDate: Thu, 26 Nov 2026 15:00:00 +0000\nFrom: David Rowley <dgrowleyml@gmail.com>\nSubject: Re: Optimize seqscan\n\n> quoted line ignored\nAttached is v2 with benchmark numbers.\n`,
      "pgsql-hackers",
    );
    expect(mboxParsed.length).toBe(1);
    expect(mboxParsed[0]?.messageId).toBe("mbox-999@gmail.com");
    expect(mboxParsed[0]?.bodyExcerpt).toContain("Attached is v2");
    expect(mboxParsed[0]?.bodyExcerpt).not.toContain("quoted line ignored");

    const up = await upsertMailingListMessages(db, "pgsql-hackers", [...sinceParsed.messages, ...mboxParsed]);
    expect(up.inserted).toBe(2);
    expect(up.linkedPeople).toBe(2); // both linked to David Rowley from earlier test!

    // Overview API
    const ov = (await (await req("/api/v1/lists/overview")).json()) as {
      totals: { totalMessages: number; linkedMessages: number };
      lists: Array<{ name: string; messageCount: number }>;
    };
    expect(ov.totals.totalMessages).toBeGreaterThanOrEqual(2);
    expect(ov.totals.linkedMessages).toBeGreaterThanOrEqual(2);
    expect(ov.lists.some((l) => l.name === "pgsql-hackers" && l.messageCount >= 2)).toBe(true);

    // Search API (with attachment filter)
    const msgRes = (await (await req("/api/v1/lists/messages?list=pgsql-hackers&attachments=1")).json()) as {
      messages: Array<{ messageId: string; personSlug: string }>;
    };
    expect(msgRes.messages.some((m) => m.messageId === "abc123@example.org" && m.personSlug === "david-rowley")).toBe(true);

    // Hacker profile now includes linked mailing list activity!
    const prof = (await (await req("/api/v1/hackers/david-rowley")).json()) as {
      mailingLists: { totalMessages: number; byList: Array<{ list: string; count: number }> };
    };
    expect(prof.mailingLists.totalMessages).toBeGreaterThanOrEqual(2);
    expect(prof.mailingLists.byList[0]?.list).toBe("pgsql-hackers");

    // SSR /lists route
    const listsHtml = await (await req("/lists")).text();
    expect(listsHtml).toContain("Postgres Mailing Lists Archive (Continuous Sync) — PgRoast");
  });

  test("CommitFest Stats Observatory API (/api/v1/stats/overview) computes live verification funnel, queue units & unified authors", async () => {
    const res = await req("/api/v1/stats/overview");
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      totals: {
        total: number;
        open: number;
        closed: number;
        roastedOpen: number;
        totalOpinions: number;
        closedBreakdown: { committed: number; moved: number; withdrawn: number; rejected: number; returned: number };
      };
      queueUnits: Array<{ cf_id: number; col: string; verdict: string }>;
      statusVsEvidence: { committerWarnings: unknown[]; cleanPickups: unknown[]; rfcNoCommitter: unknown[] };
      darkMatrix: Array<{ cf_id: number; breakRank: number }>;
      loadVsCapacity: Array<{ subsystem: string; openTotal: number; committers12m: number }>;
      authorBeeswarm: { dots: unknown[]; matchedCount: number; firstTimerCount: number };
      productionHits: unknown[];
      calibration: { rows: unknown[]; totalClosedWithVerdict: number; totalClosedWithoutVerdict: number };
      statusMatrix: unknown[];
      subsystems: unknown[];
      kindComparison: unknown[];
      verification: { byModel: unknown[]; radar: Record<string, unknown[]> };
      contributors: {
        authors: unknown[];
        roasters: unknown[];
        openLeaderboards: { authors: unknown[]; reviewers: unknown[]; committers: unknown[] };
      };
      traffic: { total: number; timeline: unknown[] };
    };
    expect(data.totals.total).toBeGreaterThanOrEqual(1);
    expect(data.totals.open + data.totals.closed).toBe(data.totals.total);
    expect(data.queueUnits.length).toBe(data.totals.total);
    expect(Array.isArray(data.statusVsEvidence.committerWarnings)).toBe(true);
    expect(Array.isArray(data.statusVsEvidence.cleanPickups)).toBe(true);
    expect(Array.isArray(data.statusVsEvidence.rfcNoCommitter)).toBe(true);
    expect(Array.isArray(data.contributors.openLeaderboards.authors)).toBe(true);
    expect(Array.isArray(data.contributors.openLeaderboards.reviewers)).toBe(true);
    expect(Array.isArray(data.contributors.openLeaderboards.committers)).toBe(true);
    expect(Array.isArray(data.darkMatrix)).toBe(true);
    expect(Array.isArray(data.loadVsCapacity)).toBe(true);
    expect(data.authorBeeswarm.dots.length).toBe(data.totals.open);
    expect(Array.isArray(data.productionHits)).toBe(true);
    expect(Array.isArray(data.calibration.rows)).toBe(true);
    expect(Array.isArray(data.statusMatrix)).toBe(true);
    expect(Array.isArray(data.subsystems)).toBe(true);
    expect(data.kindComparison.length).toBe(3);
    expect(Array.isArray(data.verification.byModel)).toBe(true);
    expect(Array.isArray(data.verification.radar.darkCleanRfc)).toBe(true);
    expect(Array.isArray(data.contributors.authors)).toBe(true);
    expect(typeof data.traffic.total).toBe("number");
  });

  test("1-command CLI registration (/api/v1/auth/cli-register & /auth/cli) mints tokens, blocks conflicts, and publishes", async () => {
    // 1. /auth/cli renders HTML sign-in helper
    const cliPage = await req("/auth/cli?port=54321&state=0123456789abcdef0123456789abcdef");
    expect(cliPage.status).toBe(200);
    expect(await cliPage.text()).toContain("Connect PgRoast CLI / Backoffice");

    // 1b. Unauthenticated cli-register is blocked with 403
    const unauthReg = await req("/api/v1/auth/cli-register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "10.0.0.10" },
      body: JSON.stringify({ handle: "unauth_user" }),
    });
    expect(unauthReg.status).toBe(403);

    // 2. Reject invalid handles (400) and secrets/paths (422)
    const badHandle = await req("/api/v1/auth/cli-register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "10.0.0.11", "X-Invite-Secret": "test-invite-secret" },
      body: JSON.stringify({ handle: "x" }),
    });
    expect(badHandle.status).toBe(400);

    const leakName = await req("/api/v1/auth/cli-register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "10.0.0.12", "X-Invite-Secret": "test-invite-secret" },
      body: JSON.stringify({ handle: "dmor_leak", name: "/Users/dmor/secret" }),
    });
    expect(leakName.status).toBe(422);

    // 3. Fresh handle registers with valid invite secret and mints a publish-only token with Cache-Control: no-store
    const reg = await req("/api/v1/auth/cli-register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "10.0.0.13", "X-Invite-Secret": "test-invite-secret" },
      body: JSON.stringify({ handle: "dmor_test", name: "Denis Morozov" }),
    });
    expect(reg.status).toBe(201);
    expect(reg.headers.get("cache-control")).toBe("no-store");
    const regJson = (await reg.json()) as {
      token: string;
      prefix: string;
      contributor: { handle: string; name: string; provider: string };
    };
    expect(regJson.token.startsWith("pgroast_pub_")).toBe(true);
    expect(regJson.contributor).toEqual({ handle: "dmor_test", name: "Denis Morozov", provider: "cli" });

    // 4. Re-claiming the same handle (even different case) is blocked with 409
    const dup = await req("/api/v1/auth/cli-register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "10.0.0.14", "X-Invite-Secret": "test-invite-secret" },
      body: JSON.stringify({ handle: "DMOR_TEST", name: "Impostor" }),
    });
    expect(dup.status).toBe(409);

    // 5. Claiming an already-existing GitHub contributor handle (case-insensitive) is blocked with 409
    await db.upsertContributor({ provider: "github", handle: "NikolayS", name: "Nikolay Samokhvalov" });
    const hijack = await req("/api/v1/auth/cli-register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "10.0.0.15", "X-Invite-Secret": "test-invite-secret" },
      body: JSON.stringify({ handle: "nikolays", name: "Impostor" }),
    });
    expect(hijack.status).toBe(409);

    // 6. Minted token works immediately to publish a sanitized roast
    const pub = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${regJson.token}`,
      },
      body: JSON.stringify({
        cf_id: 9101,
        backend: "claude",
        roast_level: "light",
        roast_flavour: "default",
        verdict: "NEEDS-DESIGN-DISCUSSION",
        confidence: "medium",
        summary: "Light idea roast from 1-command CLI registration test.",
      }),
    });
    expect(pub.status).toBe(201);
  });

  test("Multi-CommitFest progress (/api/v1/progress, /join.txt, ?commitfest= filter) separates Official vs AI Roasting tracks", async () => {
    await db.upsertPublicEntry({ cf_id: 9201, title: "Committed patch", status: "Committed", verdict: "NO-FUNDAMENTAL-OBJECTION" });
    await db.upsertPublicEntry({ cf_id: 9202, title: "Unreviewed incoming patch", status: "Needs review", verdict: "UNROASTED" });
    await db.upsertPublicEntry({ cf_id: 9203, title: "Intake roasted patch", status: "Needs review", verdict: "UNROASTED" });
    const contributor = await db.upsertContributor({ provider: "github", handle: "prog_tester", name: "Progress Tester" });
    await db.publishOpinion({
      cf_id: 9203,
      contributor,
      backend: "claude",
      roast_level: "dark",
      roast_flavour: "default",
      verdict: "NEEDS-COMMITTER-EYES",
      summary: "Dark roast before human review.",
    });

    await db.syncCommitfestSnapshot(
      { id: 62, name: "PG20-3", state: "In Progress", startDate: "2026-11-01", endDate: "2026-11-30" },
      [
        { cf_id: 9201, status: "Committed", hasHumanReviewers: true },
        { cf_id: 9202, status: "Needs review", hasHumanReviewers: false },
      ],
    );
    await db.syncCommitfestSnapshot(
      { id: 63, name: "PG20-4", state: "Open", startDate: "2027-01-01", endDate: "2027-01-31" },
      [
        { cf_id: 9202, status: "Needs review", hasHumanReviewers: false },
        { cf_id: 9203, status: "Needs review", hasHumanReviewers: false },
      ],
    );

    const progRes = await req("/api/v1/progress");
    expect(progRes.status).toBe(200);
    const prog = (await progRes.json()) as {
      overall: { activeCfCount: number; totalPatches: number; roastedPatches: number; unroastedPatches: number };
      commitfests: Array<{
        id: number;
        name: string;
        phase: string;
        total: number;
        official: { processed: number; committed: number; pctProcessed: number };
        roasting: { roasted: number; communityRoasted: number; darkRoasted: number; unroasted: number; beforeHumanTotal: number; beforeHumanRoasted: number; nextUnroastedCfId: number | null };
      }>;
    };
    // Deduplicated across CF 62 & 63: 3 distinct patches (9201, 9202, 9203), 2 roasted (9201 baseline + 9203 dark)
    expect(prog.overall.activeCfCount).toBe(2);
    expect(prog.overall.totalPatches).toBe(3);
    expect(prog.overall.roastedPatches).toBe(2);
    expect(prog.overall.unroastedPatches).toBe(1);

    const cf62 = prog.commitfests.find((c) => c.id === 62)!;
    const cf63 = prog.commitfests.find((c) => c.id === 63)!;
    expect(cf62.phase).toBe("processing");
    expect(cf62.official.committed).toBe(1);
    expect(cf62.official.pctProcessed).toBe(50);
    expect(cf62.roasting.roasted).toBe(1);
    expect(cf62.roasting.nextUnroastedCfId).toBe(9202);

    expect(cf63.phase).toBe("intake");
    expect(cf63.official.processed).toBe(0);
    expect(cf63.roasting.roasted).toBe(1);
    expect(cf63.roasting.darkRoasted).toBe(1);
    expect(cf63.roasting.beforeHumanTotal).toBe(2);
    expect(cf63.roasting.beforeHumanRoasted).toBe(1);

    // Filter /api/v1/entries by CommitFest ID
    const entRes = await req("/api/v1/entries?commitfest=63");
    expect(entRes.status).toBe(200);
    const entJson = (await entRes.json()) as { entries: Array<{ cf_id: number; commitfest_ids?: number[] }> };
    expect(entJson.entries.map((e) => e.cf_id).sort((a, b) => a - b)).toEqual([9202, 9203]);
    expect(entJson.entries.find((e) => e.cf_id === 9202)?.commitfest_ids).toEqual([63, 62]);

    // Plain-text /join.txt for AI agents
    const joinRes = await req("/join.txt");
    expect(joinRes.status).toBe(200);
    expect(joinRes.headers.get("content-type")).toContain("text/plain");
    const joinText = await joinRes.text();
    expect(joinText).toContain("npx pgroast@latest init --yes --zero-db");
    expect(joinText).toContain("PG20-4");
  });

  test("Performance & edge caching: compact /api/v1/opinions, detail endpoint, gzip+ETag+304, RAM cache invalidation, XSS-safe #pgroast-bootstrap, FK race safety, SafeSqlPool, and CSS border guard", async () => {
    // 1. Publish a large roast with 6 KB markdown summary + XSS-ish characters in entry title
    const giantBody =
      "**Verification:** Code Diff (4 files) · git apply ✓ · meson compile ✓\n\n### Verdict Reasoning\n\n" +
      "Clean locking invariant verified across concurrent vacuums. " +
      "Detailed SQL trace: " +
      "SELECT 1; ".repeat(650);
    const pubLarge = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({
        cf_id: 9301,
        entry: {
          cf_id: 9301,
          title: "Safe </script><img onerror=alert(1)> & patch test",
          status: "Needs review",
          authors: "Perf Tester",
          thread_url: "https://www.postgresql.org/message-id/perf-9301@example.org",
          workaround: "Long workaround text that belongs only on detail views",
        },
        backend: "claude",
        roast_level: "dark",
        roast_flavour: "storage-skeptic",
        models: {
          spec: "anthropic/claude-opus:high",
          roaster: "claude-opus-high",
          critic: "claude-opus-high",
          synth: "claude-opus-high",
          evidence: "Code Diff (4 files) | git apply ✓ | meson compile ✓",
        },
        verdict: "NO-FUNDAMENTAL-OBJECTION",
        confidence: "high",
        summary: giantBody,
      }),
    });
    expect(pubLarge.status).toBe(201);
    expect(pubLarge.headers.get("cache-control")).toBe("no-store");
    const savedOpId = ((await pubLarge.json()) as { opinion: { id: number } }).opinion.id;

    // 2. Compact /api/v1/opinions omits giant summary blob and keeps payload tiny
    const compactRes = await req("/api/v1/opinions");
    expect(compactRes.status).toBe(200);
    expect(compactRes.headers.get("cache-control")).toBe("public, max-age=30, stale-while-revalidate=300");
    const compactEtag = compactRes.headers.get("etag") || "";
    expect(compactEtag.length).toBeGreaterThan(4);
    const compactJson = (await compactRes.json()) as {
      compact: boolean;
      total: number;
      opinions: Array<{ id: number; cf_id: number; summary?: string; summary_preview?: string; models_json: string }>;
    };
    expect(compactJson.compact).toBe(true);
    expect(compactJson.total).toBeGreaterThanOrEqual(1);
    const compactRow = compactJson.opinions.find((o) => o.id === savedOpId);
    expect(compactRow).toBeDefined();
    expect(compactRow?.summary).toBeUndefined();
    expect(compactRow?.summary_preview).toContain("Clean locking invariant");
    expect((compactRow?.summary_preview || "").length).toBeLessThanOrEqual(180);

    // 2b. ?full=1 backwards-compat returns full summary
    const fullListRes = await req("/api/v1/opinions?full=1");
    expect(fullListRes.status).toBe(200);
    const fullListJson = (await fullListRes.json()) as { compact: boolean; opinions: Array<{ id: number; summary?: string }> };
    expect(fullListJson.compact).toBe(false);
    expect(fullListJson.opinions.find((o) => o.id === savedOpId)?.summary?.length).toBeGreaterThan(5000);

    // 2c. Detail endpoints GET /api/v1/opinions/:id AND GET /api/v1/entries/:cfId return full markdown
    const opDetailRes = await req(`/api/v1/opinions/${savedOpId}`);
    expect(opDetailRes.status).toBe(200);
    const opDetailJson = (await opDetailRes.json()) as { opinion: { id: number; summary: string } };
    expect(opDetailJson.opinion.id).toBe(savedOpId);
    expect(opDetailJson.opinion.summary.length).toBeGreaterThan(5000);

    const entryDetailRes = await req("/api/v1/entries/9301");
    expect(entryDetailRes.status).toBe(200);
    const entryDetailJson = (await entryDetailRes.json()) as {
      entry: { thread_url: string; workaround: string };
      opinions: Array<{ id: number; summary: string }>;
    };
    expect(entryDetailJson.entry.thread_url).toContain("perf-9301");
    expect(entryDetailJson.opinions.find((o) => o.id === savedOpId)?.summary.length).toBeGreaterThan(5000);

    // 2d. Compact /api/v1/entries omits thread_url & workaround by default, ?full=1 includes them
    const entriesCompact = (await (await req("/api/v1/entries?limit=100")).json()) as {
      entries: Array<{ cf_id: number; thread_url?: string; workaround?: string }>;
    };
    const e9301Compact = entriesCompact.entries.find((e) => e.cf_id === 9301);
    expect(e9301Compact).toBeDefined();
    expect(e9301Compact?.thread_url).toBeUndefined();
    expect(e9301Compact?.workaround).toBeUndefined();

    const entriesFull = (await (await req("/api/v1/entries?limit=100&full=1")).json()) as {
      entries: Array<{ cf_id: number; thread_url?: string }>;
    };
    expect(entriesFull.entries.find((e) => e.cf_id === 9301)?.thread_url).toContain("perf-9301");

    // 3. Gzip + Vary + ETag + 304 Not Modified on API, static assets, /docs, and /sitemap.xml
    const gzRes = await req("/api/v1/opinions", { headers: { "Accept-Encoding": "gzip" } });
    expect(gzRes.status).toBe(200);
    expect(gzRes.headers.get("content-encoding")).toBe("gzip");
    expect(gzRes.headers.get("vary")).toContain("Accept-Encoding");
    expect(gzRes.headers.get("etag")).toBe(compactEtag);
    const unzipped = JSON.parse(Buffer.from(Bun.gunzipSync(new Uint8Array(await gzRes.arrayBuffer()))).toString("utf8")) as {
      compact: boolean;
    };
    expect(unzipped.compact).toBe(true);

    const notModRes = await req("/api/v1/opinions", { headers: { "If-None-Match": compactEtag } });
    expect(notModRes.status).toBe(304);

    // Static /app.js & /styles.css pre-compressed in RAM with 300s/3600s Cache-Control + ETag + 304
    for (const assetPath of ["/app.js", "/styles.css"]) {
      const aRes = await req(assetPath, { headers: { "Accept-Encoding": "gzip" } });
      expect(aRes.status).toBe(200);
      expect(aRes.headers.get("content-encoding")).toBe("gzip");
      expect(aRes.headers.get("cache-control")).toBe("public, max-age=300, stale-while-revalidate=3600");
      const aEtag = aRes.headers.get("etag")!;
      expect(aEtag).toBeTruthy();
      const a304 = await req(assetPath, { headers: { "If-None-Match": aEtag } });
      expect(a304.status).toBe(304);
      const aImm = await req(`${assetPath}?v=abc123`);
      expect(aImm.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    }

    // /docs and /sitemap.xml cached with gzip + ETag + 304
    const docsGz = await req("/docs", { headers: { "Accept-Encoding": "gzip" } });
    expect(docsGz.status).toBe(200);
    expect(docsGz.headers.get("content-encoding")).toBe("gzip");
    expect(docsGz.headers.get("cache-control")).toBe("public, max-age=30, stale-while-revalidate=300");
    expect((await req("/docs", { headers: { "If-None-Match": docsGz.headers.get("etag")! } })).status).toBe(304);

    const smGz = await req("/sitemap.xml", { headers: { "Accept-Encoding": "gzip" } });
    expect(smGz.status).toBe(200);
    expect(smGz.headers.get("content-encoding")).toBe("gzip");
    expect((await req("/sitemap.xml", { headers: { "If-None-Match": smGz.headers.get("etag")! } })).status).toBe(304);

    // 4. RAM cache invalidates immediately on POST mutation
    const pubInvalidate = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({
        cf_id: 9301,
        backend: "codex",
        roast_level: "light",
        verdict: "NEEDS-COMMITTER-EYES",
        summary: "Second opinion to verify immediate RAM cache invalidation.",
      }),
    });
    expect(pubInvalidate.status).toBe(201);
    const afterMutRes = await req("/api/v1/opinions");
    expect(afterMutRes.headers.get("etag")).not.toBe(compactEtag);
    const afterMutJson = (await afterMutRes.json()) as { opinions: Array<{ backend: string; cf_id: number }> };
    expect(afterMutJson.opinions.some((o) => o.cf_id === 9301 && o.backend === "codex")).toBe(true);

    // 5. Home `/` HTML embeds XSS-safe #pgroast-bootstrap JSON & unified title
    const homeRes = await req("/");
    expect(homeRes.status).toBe(200);
    expect(homeRes.headers.get("cache-control")).toBe("public, max-age=30, stale-while-revalidate=300");
    expect(homeRes.headers.get("etag")).toBeTruthy();
    const homeHtml = await homeRes.text();
    expect(homeHtml).toContain("<title>PgRoast — Postgres CommitFest Collaboration &amp; Hacking Observatory</title>");
    expect(homeHtml).toContain('rel="preload" as="fetch" href="/api/v1/entries?limit=2500"');
    expect(homeHtml).toContain('data-tab="entries">Patches');
    const patchPage = await (await req("/patch/9301")).text();
    expect(patchPage).not.toContain('rel="preload" as="fetch"');
    const bootMatch = homeHtml.match(/<script id="pgroast-bootstrap" type="application\/json">([\s\S]*?)<\/script>/);
    expect(bootMatch).not.toBeNull();
    const rawBootScript = bootMatch![1]!;
    // Must never contain raw <, >, or & inside embedded JSON data block
    expect(rawBootScript).not.toContain("<");
    expect(rawBootScript).not.toContain(">");
    expect(rawBootScript).not.toContain("&");
    const parsedBoot = JSON.parse(rawBootScript) as {
      health: { ok: boolean; counts: { entries: number; opinions: number } };
      progress: { overall: { totalPatches: number } } | null;
      briefs: unknown[];
      briefDetail: { slug: string; entries: unknown[] } | null;
      liveEntryCounts: { total: number; verdicts: Record<string, number> };
      coordinationCount: number;
    };
    expect(parsedBoot.health.ok).toBe(true);
    expect(parsedBoot.liveEntryCounts.total).toBeGreaterThanOrEqual(1);
    expect(parsedBoot.briefDetail?.entries).toEqual([]); // compact brief omits duplicate entries blob!

    // 6. lists.ts FK race guard: stale/missing person_id in lookup succeeds with person_id = NULL (no 23503 crash)
    const staleLookup = {
      byEmail: new Map<string, number>([["ghost@example.org", 999_999_999]]),
      byNormName: new Map<string, number>([["ghost user", 999_999_999]]),
    };
    const fkSafe = await upsertMailingListMessages(
      db,
      "pgsql-hackers",
      [
        {
          listName: "pgsql-hackers",
          messageId: "fk-race-test-999@example.org",
          threadKey: "fk race test",
          subject: "FK race test message",
          senderName: "Ghost User",
          senderEmail: "ghost@example.org",
          sentAt: "2026-12-05T12:00:00Z",
          hasAttachment: false,
          bodyExcerpt: "Verifying concurrent sync-hackers rebuild safety.",
        },
      ],
      staleLookup,
    );
    expect(fkSafe.inserted).toBe(1);
    expect(fkSafe.linkedPeople).toBe(0);

    // 7. SafeSqlPool concurrent stress test: 60 parallel sql.unsafe() calls succeed with 0 protocol errors
    const stressResults = await Promise.all(
      Array.from({ length: 60 }, (_, idx) =>
        db.sql.unsafe(`SELECT $1::int AS n, COUNT(*)::int AS cnt FROM ${db.t("public_entries")}`, [idx]),
      ),
    );
    expect(stressResults.length).toBe(60);
    expect(Number((stressResults[59] as Array<{ n: number }>)[0]?.n)).toBe(59);

    // 8. Zero thick colored one-sided accent borders in styles.css
    const cssSource = readFileSync(join(import.meta.dir, "..", "src", "ui", "styles.css"), "utf8");
    const thickColoredOneSide = cssSource
      .split("\n")
      .filter((line) =>
        /border-(?:left|right|top|bottom)\s*:\s*(?:[2-9]|\d{2,})(?:\.\d+)?px\s+solid\s+(?:#|rgb|hsl|var\(--(?:accent|ok|warn|danger|info|brand|purple))/i.test(
          line,
        ),
      );
    expect(thickColoredOneSide).toEqual([]);

    // 9. getEntry derives effective verdict from latest published opinion even when public_entries.verdict is blank
    await db.sql.unsafe(`UPDATE ${db.t("public_entries")} SET verdict = '', confidence = '' WHERE cf_id = $1`, [9301]);
    const detailEntry = await db.getEntry(9301);
    expect(detailEntry?.verdict).toBe("NO-FUNDAMENTAL-OBJECTION");
    expect(detailEntry?.confidence).toBe("high");

    // 10. Full leaderboard endpoint (/api/v1/hackers/leaderboard) returns ranked list + rejects invalid kind
    const lbOk = await req("/api/v1/hackers/leaderboard?window=PG20&kind=authors");
    expect(lbOk.status).toBe(200);
    expect(lbOk.headers.get("etag")).toBeTruthy();
    const lbData = (await lbOk.json()) as { window: string; kind: string; total: number; rows: unknown[] };
    expect(lbData.window).toBe("PG20");
    expect(lbData.kind).toBe("authors");
    expect(Array.isArray(lbData.rows)).toBe(true);
    const lbMentions = await req("/api/v1/hackers/leaderboard?window=PG20&kind=mentions");
    expect(lbMentions.status).toBe(200);
    const lbBad = await req("/api/v1/hackers/leaderboard?window=PG20&kind=bogus");
    expect(lbBad.status).toBe(400);

    // 11. Short patch URL redirects (/cf/:id, /p/:id, /:id -> 302 /patch/:id)
    for (const shortPath of ["/cf/9301", "/p/9301", "/9301"]) {
      const r = await req(shortPath);
      expect(r.status).toBe(302);
      expect(r.headers.get("location")).toBe("/patch/9301");
    }

    // 12. Lightweight opinion feedback API (/api/v1/opinions/:id/feedback) + counts on /api/v1/entries/:id
    const ent9301Before = await req("/api/v1/entries/9301");
    expect(ent9301Before.status).toBe(200);
    const ent9301Data = (await ent9301Before.json()) as { opinions: Array<{ id: number; feedback?: { useful: number; falsePositive: number } }> };
    const opId = ent9301Data.opinions[0]!.id;
    expect(ent9301Data.opinions[0]!.feedback).toEqual({ useful: 0, falsePositive: 0 });

    const fbUseful = await req(`/api/v1/opinions/${opId}/feedback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ vote: "useful" }),
    });
    expect(fbUseful.status).toBe(200);
    const fbUsefulJson = (await fbUseful.json()) as { useful: number; falsePositive: number; myVote: string };
    expect(fbUsefulJson.useful).toBe(1);
    expect(fbUsefulJson.falsePositive).toBe(0);
    expect(fbUsefulJson.myVote).toBe("useful");

    // Same IP updating vote switches cleanly to false_positive + note
    const fbFp = await req(`/api/v1/opinions/${opId}/feedback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ vote: "false_positive", note: "Fixed in v5" }),
    });
    expect(fbFp.status).toBe(200);
    const fbFpJson = (await fbFp.json()) as { useful: number; falsePositive: number; myVote: string };
    expect(fbFpJson.useful).toBe(0);
    expect(fbFpJson.falsePositive).toBe(1);

    // Confidentiality gate still blocks leaked local paths in feedback notes
    const fbBad = await req(`/api/v1/opinions/${opId}/feedback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ vote: "false_positive", note: "see /Users/secret/file.sql" }),
    });
    expect(fbBad.status).toBe(422);

    // 13. Structured v2 report_json + revision_label round-trip via publish API -> compact list + detail API
    const v2Report = {
      schema_version: 2,
      cf_id: 9302,
      title: "Structured v2 review patch",
      revision: { label: "v4", date: "2026-12-15", attachments: ["v4-0001.patch"], base_ref: "master", base_sha: "abc1234", thread_url: "", thread_cutoff: "2026-12-15", message_count: 3 },
      verdicts: {
        idea: { status: "PLAUSIBLE", basis: "own", reason: "Good fix." },
        design: { status: "OPEN_QUESTIONS", reason: "Check assert." },
        readiness: { status: "NEEDS_WORK", summary: "Fix F001." },
        legacy_verdict: "NEEDS-DESIGN-DISCUSSION",
        confidence: "high",
      },
      assessment: "One reproduced bug found.",
      findings: [
        {
          id: "F001",
          severity: "BUG",
          origin: "pre-existing",
          evidence: "reproduced",
          state: "open",
          first_seen_rev: "v1",
          location: "src/test.c:10",
          title: "Sample bug",
          summary: "Breaks.",
          mechanism: "Trigger.",
          repro_result: {
            patched: { status: "BUG", exitCode: 1, reason: "Failed", durationMs: 250 },
            master: { status: "BUG", exitCode: 1, reason: "Failed", durationMs: 240 },
          },
          found_by: ["Gemini"],
          precedent_ids: [],
        },
      ],
      checks: { git_apply: "clean", apply_detail: "OK", meson_compile: "pass", compile_duration_ms: 5000, compile_detail: "OK", test_suites: ["regress"], tests_status: "pass", tests_run: 1, tests_passed: 1, tests_failed: 0, tests_skipped: 0, test_detail: "1/1", checked: ["Ran F001.sh"], not_checked: ["Back branches"] },
      prior_attempts: [],
      agents: { runs: [{ agent: "agy", display_name: "Gemini", status: "ok", duration_ms: 1000, findings_raw: 1 }], elapsed_ms: 1000 },
      created_at: "2026-12-15T20:00:00Z",
    };
    const pubV2 = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({
        cf_id: 9302,
        entry: { cf_id: 9302, title: "Structured v2 review patch", status: "Needs review", authors: "Alice" },
        backend: "multi-agent",
        roast_level: "dark",
        verdict: "NEEDS-DESIGN-DISCUSSION",
        confidence: "high",
        summary: "Structured v2 review summary.",
        revision_label: "v4",
        report_json: JSON.stringify(v2Report),
      }),
    });
    expect(pubV2.status).toBe(201);

    const listV2 = await req("/api/v1/opinions?cf_id=9302");
    expect(listV2.status).toBe(200);
    const listV2Data = (await listV2.json()) as {
      opinions: Array<{ revision_label?: string; finding_counts?: { open: number; bug: number; reproduced: number } }>;
    };
    expect(listV2Data.opinions[0]?.revision_label).toBe("v4");
    expect(listV2Data.opinions[0]?.finding_counts).toMatchObject({ open: 1, bug: 1, reproduced: 1 });

    const detV2 = await req("/api/v1/entries/9302");
    expect(detV2.status).toBe(200);
    const detV2Data = (await detV2.json()) as { opinions: Array<{ revision_label?: string; report_json?: string }> };
    expect(detV2Data.opinions[0]?.revision_label).toBe("v4");
    expect(detV2Data.opinions[0]?.report_json).toContain('"schema_version":2');

    // 14. Malformed report_json -> 400; oversized report_json (>128KB) -> 413 (no silent truncation)
    const badJsonV2 = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({
        cf_id: 9302,
        backend: "multi-agent",
        verdict: "NEEDS-DESIGN-DISCUSSION",
        summary: "Invalid report json.",
        report_json: "{not valid json",
      }),
    });
    expect(badJsonV2.status).toBe(400);

    const badSchemaV2 = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({
        cf_id: 9302,
        backend: "multi-agent",
        verdict: "NEEDS-DESIGN-DISCUSSION",
        summary: "Missing required v2 fields.",
        report_json: JSON.stringify({ schema_version: 2, cf_id: 9302 }),
      }),
    });
    expect(badSchemaV2.status).toBe(400);

    const oversizedV2 = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({
        cf_id: 9302,
        backend: "multi-agent",
        verdict: "NEEDS-DESIGN-DISCUSSION",
        summary: "Oversized report json.",
        report_json: JSON.stringify({ ...v2Report, assessment: "x".repeat(132_000) }),
      }),
    });
    expect(oversizedV2.status).toBe(413);

    // 15. Strict runtime validation: null body, numeric verdict, object/array report_json, verdicts:[], and JSON-escaped secret inside report_json
    const nullBody = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: "null",
    });
    expect(nullBody.status).toBe(400);

    const numVerdict = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({ cf_id: 9302, verdict: 123 }),
    });
    expect(numVerdict.status).toBe(400);

    const objReportJson = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({ cf_id: 9302, verdict: "NEEDS-COMMITTER-EYES", report_json: { schema_version: 2 } }),
    });
    expect(objReportJson.status).toBe(400);

    const arrReportJson = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({ cf_id: 9302, verdict: "NEEDS-COMMITTER-EYES", report_json: "[]" }),
    });
    expect(arrReportJson.status).toBe(400);

    const arrVerdictsV2 = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({
        cf_id: 9302,
        verdict: "NEEDS-COMMITTER-EYES",
        report_json: JSON.stringify({ schema_version: 2, verdicts: [], findings: [] }),
      }),
    });
    expect(arrVerdictsV2.status).toBe(400);

    const escapedLeakV2 = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({
        cf_id: 9302,
        verdict: "NEEDS-COMMITTER-EYES",
        summary: "Clean outer summary.",
        report_json: `{"schema_version":2,"verdicts":{},"findings":[],"assessment":"\\u002fUsers\\u002fnik\\u002fsecret"}`,
      }),
    });
    expect(escapedLeakV2.status).toBe(422);

    // Empty verdicts object, reproduced without repro_result, and outer verdict/revision mismatch -> 400
    const emptyVerdictsV2 = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({
        cf_id: 9302,
        verdict: "NEEDS-DESIGN-DISCUSSION",
        report_json: JSON.stringify({ ...v2Report, verdicts: {} }),
      }),
    });
    expect(emptyVerdictsV2.status).toBe(400);

    const reproWithoutResultV2 = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({
        cf_id: 9302,
        verdict: "NEEDS-DESIGN-DISCUSSION",
        report_json: JSON.stringify({
          ...v2Report,
          findings: [{ ...v2Report.findings[0], repro_result: undefined }],
        }),
      }),
    });
    expect(reproWithoutResultV2.status).toBe(400);

    const mismatchVerdictV2 = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({
        cf_id: 9302,
        verdict: "NO-FUNDAMENTAL-OBJECTION",
        revision_label: "v4",
        report_json: JSON.stringify(v2Report),
      }),
    });
    expect(mismatchVerdictV2.status).toBe(400);

    const mismatchRevV2 = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({
        cf_id: 9302,
        verdict: "NEEDS-DESIGN-DISCUSSION",
        revision_label: "v1",
        report_json: JSON.stringify(v2Report),
      }),
    });
    expect(mismatchRevV2.status).toBe(400);

    // Overflowing revision_label, reproduced with SKIP, missing inner legacy_verdict, missing outer revision_label -> 400
    const overflowRev = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({
        cf_id: 9302,
        verdict: "NEEDS-DESIGN-DISCUSSION",
        revision_label: "v99999999999",
      }),
    });
    expect(overflowRev.status).toBe(400);

    const reproSkipV2 = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({
        cf_id: 9302,
        verdict: "NEEDS-DESIGN-DISCUSSION",
        revision_label: "v4",
        report_json: JSON.stringify({
          ...v2Report,
          findings: [
            {
              ...v2Report.findings[0],
              repro_result: { patched: { status: "SKIP", exitCode: 77, reason: "skipped", durationMs: 10 } },
            },
          ],
        }),
      }),
    });
    expect(reproSkipV2.status).toBe(400);

    const missingOuterRevV2 = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({
        cf_id: 9302,
        verdict: "NEEDS-DESIGN-DISCUSSION",
        report_json: JSON.stringify(v2Report),
      }),
    });
    expect(missingOuterRevV2.status).toBe(400);

    // Minor revision ordering in SQL: v4.2 medium beats v4.1 dark
    const pubV41 = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({
        cf_id: 9303,
        entry: { cf_id: 9303, title: "Minor rev ordering test", status: "Needs review", authors: "Bob" },
        backend: "claude",
        roast_level: "dark",
        verdict: "LIKELY-REJECT",
        revision_label: "v4.1",
        summary: "Old v4.1 dark review.",
      }),
    });
    expect(pubV41.status).toBe(201);
    const pubV42 = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({
        cf_id: 9303,
        backend: "claude",
        roast_level: "medium",
        verdict: "NO-FUNDAMENTAL-OBJECTION",
        revision_label: "v4.2",
        summary: "New v4.2 medium review.",
      }),
    });
    expect(pubV42.status).toBe(201);
    const ent9303Res = await req("/api/v1/entries/9303");
    expect(ent9303Res.status).toBe(200);
    const ent9303Data = (await ent9303Res.json()) as { entry: { verdict: string } };
    expect(ent9303Data.entry.verdict).toBe("NO-FUNDAMENTAL-OBJECTION");

    // 16. Fixed finding round-trip (state=fixed, evidence=reproduced, patched=OK) -> 201; date revision v20240115 -> 201; numeric revision.label -> 400
    const fixedReport = {
      ...v2Report,
      revision: { ...v2Report.revision, label: "v20240115" },
      findings: [
        {
          ...v2Report.findings[0],
          state: "fixed",
          fixed_in_rev: "v20240115",
          repro_result: {
            patched: { status: "OK", exitCode: 0, reason: "Passes on v20240115", durationMs: 200 },
            master: { status: "BUG", exitCode: 1, reason: "Still fails on master", durationMs: 200 },
          },
        },
      ],
    };
    const pubFixed = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({
        cf_id: 9302,
        backend: "multi-agent",
        verdict: "NEEDS-DESIGN-DISCUSSION",
        revision_label: "v20240115",
        summary: "Carried fixed finding passes.",
        report_json: JSON.stringify(fixedReport),
      }),
    });
    expect(pubFixed.status).toBe(201);

    const numInnerRev = await req("/api/v1/publish/opinion", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubToken}` },
      body: JSON.stringify({
        cf_id: 9302,
        verdict: "NEEDS-DESIGN-DISCUSSION",
        revision_label: "4",
        report_json: JSON.stringify({ ...v2Report, revision: { ...v2Report.revision, label: 4 } }),
      }),
    });
    expect(numInnerRev.status).toBe(400);
  });
});
