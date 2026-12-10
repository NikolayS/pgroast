import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseBatchArgs } from "../src/batch.ts";
import {
  analyzeBugSignals,
  BUG_TRIAGE_SCHEMA,
  heuristicClassification,
  parseBugsArchiveMonth,
  parseBugsArgs,
  rankBugReports,
  runBugsTriage,
  type BugClassification,
} from "../src/bugs.ts";
import { parseArgs } from "../src/cli.ts";
import { findSubsystemExperts, inferFilesFromRoast, parseGitLogExperts } from "../src/experts.ts";
import { renderDoctor, type DoctorResult } from "../src/roast/doctor.ts";
import {
  agyArgs,
  agyDriver,
  agyPrompt,
  API_KEY_VARS,
  childEnv,
  CliBackend,
  DEFAULT_AGY_CRITIC_MODEL,
  DEFAULT_AGY_MODEL,
  DryRunBackend,
  DualBackend,
  modelsFromEnv,
  parseAgyJson,
  pickBackend,
  resolveClaudeEnv,
  routeDualStage,
  type CompleteArgs,
  type LlmBackend,
} from "../src/roast/llm.ts";
import { renderMaterial } from "../src/roast/material.ts";
import { runRoast } from "../src/roast/pipeline.ts";
import { renderCompactMarkdown, renderMarkdown, stripInternalIds } from "../src/roast/render.ts";
import {
  ANGLES,
  CRITIC_SCHEMA,
  SCHEMA_VERSION,
  TOUCH_POINT_IDS,
  validate,
  type Brief,
  type CriticOutput,
  type RawObjection,
  type Roast,
  type RoasterOutput,
  type SynthOutput,
} from "../src/roast/schema.ts";
import {
  buildShortlist,
  parseShortlistArgs,
  renderRejectMarkdown,
  renderShortlistMarkdown,
  runShortlist,
  scoreEntry,
} from "../src/shortlist.ts";
import { cachePath } from "../src/thread/fetch.ts";
import {
  inferPatchVersion,
  isNocfbotAttachment,
  loadProposal,
  mergeProposalThreads,
  pickProposalMessages,
} from "../src/thread/load.ts";
import { flatThreadUrl } from "../src/thread/parse.ts";
import type { ProposalInput, Thread, ThreadMessage } from "../src/thread/types.ts";

// -----------------------------------------------------------------------------
// 1. agy backend, dual cross-family backend, CLAUDE_CONFIG_DIR auto-detect

describe("v2 llm backends (agy, dual, CLAUDE_CONFIG_DIR)", () => {
  test("API_KEY_VARS strips GEMINI_API_KEY and GOOGLE_API_KEY", () => {
    expect(API_KEY_VARS).toContain("GEMINI_API_KEY");
    expect(API_KEY_VARS).toContain("GOOGLE_API_KEY");
    const env = childEnv({
      PATH: "/usr/bin",
      HOME: "/tmp/h",
      GEMINI_API_KEY: "secret-g",
      GOOGLE_API_KEY: "secret-gg",
      ANTHROPIC_API_KEY: "secret-a",
    });
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/tmp/h" });
  });

  test("resolveClaudeEnv auto-detects ~/.claude when .claude.json exists and CLAUDE_CONFIG_DIR is unset", () => {
    const auto = resolveClaudeEnv(
      { HOME: "/Users/test", ANTHROPIC_API_KEY: "drop" },
      (p) => p === "/Users/test/.claude/.claude.json",
    );
    expect(auto).toEqual({ HOME: "/Users/test", CLAUDE_CONFIG_DIR: "/Users/test/.claude" });

    const explicit = resolveClaudeEnv(
      { HOME: "/Users/test", CLAUDE_CONFIG_DIR: "/custom/dir" },
      () => true,
    );
    expect(explicit.CLAUDE_CONFIG_DIR).toBe("/custom/dir");

    const absent = resolveClaudeEnv({ HOME: "/Users/test" }, () => false);
    expect(absent.CLAUDE_CONFIG_DIR).toBeUndefined();
  });

  test("pickBackend supports agy, dual, and fallback claude > codex > agy", () => {
    const onlyAgy = (b: string) => (b === "agy" ? "/bin/agy" : null);
    const all = (b: string) => `/bin/${b}`;
    expect(pickBackend("agy", {}, all)).toBe("agy");
    expect(pickBackend("dual", {}, all)).toBe("dual");
    expect(pickBackend(undefined, { PGROAST_BACKEND: "dual" }, all)).toBe("dual");
    expect(pickBackend(undefined, {}, onlyAgy)).toBe("agy");
  });

  test("agy flags, combined prompt, and parseAgyJson validation", () => {
    const combined = agyPrompt("SYS", "USR");
    expect(combined).toContain("SYS");
    expect(combined).toContain("You have no tools");
    expect(combined.endsWith("USR")).toBe(true);

    const argv = agyArgs("gemini-4-neon-high", combined);
    expect(argv).toEqual([
      "--model",
      "gemini-4-neon-high",
      "--disable-slash-commands",
      "--output-format",
      "json",
      "-p",
      combined,
    ]);

    const ok = parseAgyJson(
      JSON.stringify({
        status: "SUCCESS",
        response: '{"verdicts":[]}',
        duration_seconds: 2.5,
        num_turns: 1,
        usage: { input_tokens: 100, output_tokens: 20 },
      }),
    );
    expect(ok.text).toBe('{"verdicts":[]}');
    expect(ok.durationMs).toBe(2500);
    expect(ok.costUsd).toBeNull();

    // Rejects non-SUCCESS, multi-turn (tool calls!), and empty response.
    expect(() => parseAgyJson(JSON.stringify({ status: "ERROR", error: "quota" }))).toThrow(/ERROR/);
    expect(() => parseAgyJson(JSON.stringify({ status: "SUCCESS", response: "{}", num_turns: 2 }))).toThrow(/2 turns/);
    expect(() => parseAgyJson(JSON.stringify({ status: "SUCCESS", response: "   ", num_turns: 1 }))).toThrow(/empty response/);
    expect(() => parseAgyJson("not json")).toThrow(/no JSON object/);

    const drv = agyDriver("/tmp/empty");
    const repairArgv = drv.argv(
      { label: "x", model: "gemini-4-neon-high", system: "S", prompt: "ORIG", schema: CRITIC_SCHEMA },
      "REPAIRED",
    );
    expect(repairArgv[repairArgv.length - 1]).toContain("REPAIRED");
    expect(drv.stdin({ label: "x", model: "gemini-4-neon-high", system: "S", prompt: "ORIG", schema: CRITIC_SCHEMA }, "REPAIRED")).toBe("");
  });

  test("CliBackend with agy driver runs cleanly with injected runner", async () => {
    const b = new CliBackend({
      backend: "agy",
      transcriptDir: mkdtempSync(join(tmpdir(), "pgroast-agy-")),
      log: () => undefined,
      runner: async (args) => ({
        text: '{"verdicts":[]}',
        costUsd: null,
        model: args.model,
        durationMs: 12,
        usage: null,
      }),
    });
    const out = await b.complete<CriticOutput>({
      label: "critic",
      model: DEFAULT_AGY_MODEL,
      system: "SYS",
      prompt: "USR",
      schema: CRITIC_SCHEMA,
    });
    expect(out).toEqual({ verdicts: [] });
    expect(b.driver.name).toBe("agy");
  });

  test("DualBackend splits roasters across Claude and agy and puts Critic/Synth on opposite families", async () => {
    expect(modelsFromEnv({}, "agy")).toEqual({
      roaster: DEFAULT_AGY_MODEL,
      critic: DEFAULT_AGY_MODEL,
      synth: DEFAULT_AGY_MODEL,
      brief: DEFAULT_AGY_MODEL,
    });
    const dm = modelsFromEnv({ PGROAST_CRITIC_MODEL: "claude-fable-5-2" }, "dual");
    expect(dm.roaster).toBe(`opus+${DEFAULT_AGY_MODEL}`);
    expect(dm.critic).toBe(DEFAULT_AGY_CRITIC_MODEL);
    expect(dm.synth).toBe("claude-fable-5-2");

    // Flip critic to claude via PGROAST_DUAL_CRITIC_BACKEND=claude.
    const flipped = modelsFromEnv({ PGROAST_DUAL_CRITIC_BACKEND: "claude" }, "dual");
    expect(flipped.critic).toBe("opus");
    expect(flipped.synth).toBe(DEFAULT_AGY_CRITIC_MODEL);

    const seen: { family: string; label: string; model: string }[] = [];
    const dual = new DualBackend({
      transcriptDir: mkdtempSync(join(tmpdir(), "pgroast-dual-")),
      log: () => undefined,
      env: { PGROAST_CRITIC_MODEL: "claude-fable-5-2" },
      runner: async (family, args) => {
        seen.push({ family, label: args.label, model: args.model });
        return { text: '{"verdicts":[]}', costUsd: null, model: args.model, durationMs: 1, usage: null };
      },
    });
    for (const angle of ANGLES) {
      await dual.complete({ label: `roaster-${angle}`, model: "ignored", system: "S", prompt: "P", schema: CRITIC_SCHEMA });
    }
    await dual.complete({ label: "critic", model: "ignored", system: "S", prompt: "P", schema: CRITIC_SCHEMA });
    await dual.complete({ label: "synth", model: "ignored", system: "S", prompt: "P", schema: CRITIC_SCHEMA });

    const roasterFamilies = seen.filter((s) => s.label.startsWith("roaster-")).map((s) => s.family);
    expect(roasterFamilies).toContain("claude");
    expect(roasterFamilies).toContain("agy");
    expect(seen.find((s) => s.label === "critic")).toEqual({
      family: "agy",
      label: "critic",
      model: DEFAULT_AGY_CRITIC_MODEL,
    });
    expect(seen.find((s) => s.label === "synth")).toEqual({
      family: "claude",
      label: "synth",
      model: "claude-fable-5-2",
    });
    expect(dual.stats().calls).toBe(ANGLES.length + 2);
    expect(routeDualStage("critic", "claude")).toEqual({ backend: "claude", role: "critic" });
    expect(routeDualStage("synth", "claude")).toEqual({ backend: "agy", role: "synth" });
  });

  test("renderDoctor reports agy and dual availability when both claude and agy are ok", () => {
    const results: DoctorResult[] = [
      { backend: "claude", found: true, path: "/bin/claude", version: "2.0", model: "opus", completion: "ok", error: null, hint: null, wallMs: 1000 },
      { backend: "codex", found: false, path: null, version: null, model: "", completion: "skipped", error: null, hint: "install codex", wallMs: 0 },
      { backend: "agy", found: true, path: "/bin/agy", version: "1.0", model: DEFAULT_AGY_MODEL, completion: "ok", error: null, hint: null, wallMs: 1200 },
    ];
    const txt = renderDoctor(results, { HOME: "/nonexistent" });
    expect(txt).toContain("agy:");
    expect(txt).toContain("Usable backends: claude, agy, dual (claude + agy cross-family).");
  });

  test("CLI and batch accept --backend agy and --backend dual", () => {
    expect(parseArgs(["5879", "--backend", "agy"])).toMatchObject({ backend: "agy" });
    expect(parseArgs(["5879", "--backend", "dual"])).toMatchObject({ backend: "dual" });
    expect(parseBatchArgs(["62", "--out", "/tmp/o", "--backend", "dual"])).toMatchObject({ backend: "dual" });
    expect(parseBatchArgs(["62", "--out", "/tmp/o", "--backend", "agy"])).toMatchObject({ backend: "agy" });
  });
});

// -----------------------------------------------------------------------------
// 2. Thread & patch loading: latest patch across ALL senders, nocfbot skip, multi-thread CF

function makeMsg(over: Partial<ThreadMessage>): ThreadMessage {
  return {
    index: 1,
    messageId: "m1@example.org",
    url: "https://www.postgresql.org/message-id/m1%40example.org",
    from: "Original Author <orig@example.org>",
    date: "2015-05-01T10:00:00Z",
    subject: "archive_mode = shared",
    body: "Initial patch.",
    attachments: [],
    ...over,
  };
}

describe("v2 thread and patch loading", () => {
  test("pickProposalMessages picks latest patch from ANY sender and skips nocfbot attachments", () => {
    const msgs: ThreadMessage[] = [
      makeMsg({
        index: 1,
        from: "Original Starter <orig@example.org>",
        date: "2015-05-01T10:00:00Z",
        attachments: [{ name: "v1-0001-archive-shared.patch", url: "https://www.postgresql.org/a/1", contentType: "text/x-patch", sizeText: "10 KB", sizeBytes: 10240 }],
      }),
      makeMsg({
        index: 2,
        from: "Kirill Reshke <kirill@example.org>",
        date: "2026-10-15T12:00:00Z",
        attachments: [{ name: "v8-0001-archive-shared.patch", url: "https://www.postgresql.org/a/2", contentType: "text/x-patch", sizeText: "18 KB", sizeBytes: 18432 }],
      }),
      makeMsg({
        index: 3,
        from: "Nikolay Samokhvalov <nik@example.org>",
        date: "2026-11-01T12:00:00Z",
        attachments: [{ name: "nocfbot-repro-test.diff", url: "https://www.postgresql.org/a/3", contentType: "text/x-patch", sizeText: "2 KB", sizeBytes: 2048 }],
      }),
    ];
    expect(isNocfbotAttachment("nocfbot-repro-test.diff")).toBe(true);
    expect(isNocfbotAttachment("foo.nocfbot")).toBe(true);
    expect(isNocfbotAttachment("v8-0001-archive-shared.patch")).toBe(false);

    const picked = pickProposalMessages(msgs);
    expect(picked.map((m) => m.index)).toEqual([2, 1]);
    expect(picked[0]!.from).toContain("Kirill Reshke");
    expect(inferPatchVersion(["nocfbot-x.diff", "v8-0001-archive-shared.patch"])).toBe("v8");
    expect(inferPatchVersion(["v13-0001-foo.patch"])).toBe("v13");
    expect(inferPatchVersion(["v20251216-0001-Move.patch"])).toBe("v20251216");
    expect(inferPatchVersion(["fix-typo.patch"])).toBeNull();
  });

  test("mergeProposalThreads merges chronologically, deduplicates by messageId, preserves threadUrl", () => {
    const t1: Thread = {
      threadUrl: flatThreadUrl("root1@example.org"),
      rootMessageId: "root1@example.org",
      subject: "Thread 1",
      lists: ["pgsql-hackers"],
      messages: [
        makeMsg({ index: 1, messageId: "root1@example.org", date: "2025-01-01T10:00:00Z" }),
        makeMsg({ index: 2, messageId: "mid@example.org", date: "2025-03-01T10:00:00Z" }),
      ],
    };
    const t2: Thread = {
      threadUrl: flatThreadUrl("root2@example.org"),
      rootMessageId: "root2@example.org",
      subject: "Thread 2",
      lists: ["pgsql-hackers", "pgsql-bugs"],
      messages: [
        makeMsg({ index: 1, messageId: "mid@example.org", date: "2025-03-01T10:00:00Z" }),
        makeMsg({ index: 2, messageId: "late@example.org", date: "2026-06-01T10:00:00Z" }),
      ],
    };
    const merged = mergeProposalThreads([t1, t2]);
    expect(merged.messages.map((m) => [m.index, m.messageId])).toEqual([
      [1, "root1@example.org"],
      [2, "mid@example.org"],
      [3, "late@example.org"],
    ]);
    expect(merged.messages[2]!.threadUrl).toBe(t2.threadUrl);
    expect(merged.lists).toEqual(["pgsql-hackers", "pgsql-bugs"]);
  });

  test("loadProposal reads all threads on multi-thread CF entry, except in --blind mode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pgroast-multi-"));
    const put = (url: string, body: string) => {
      const p = cachePath(url, dir);
      mkdirSync(join(p, ".."), { recursive: true });
      writeFileSync(p, body);
    };
    const cfHtml = `
      <table class="table table-bordered">
        <tr><th>Title</th><td>Multi thread patch</td></tr>
        <tr><th>Status</th><td><a href="/62/">2026-11</a> <span class="badge bg-info">Needs review</span></td></tr>
        <tr><th>Authors</th><td>Alice</td></tr>
        <tr><th>Emails</th><td>
          <dt><a href="https://www.postgresql.org/message-id/flat/t1%40ex.org">Old thread</a></dt>
          <dd>First at <a href="#">2024-01-01 10:00:00</a> by Alice<br>Latest at <a href="#">2024-02-01 10:00:00</a></dd>
          <dt><a href="https://www.postgresql.org/message-id/flat/t2%40ex.org">Revived thread</a></dt>
          <dd>First at <a href="#">2026-01-01 10:00:00</a> by Bob<br>Latest at <a href="#">2026-02-01 10:00:00</a></dd>
        </td></tr>
      </table>`;
    const threadPage = (msgid: string, from: string, date: string, att: string) => `
      <h1 id="flatMsgSubject">Patch subject</h1>
      <span class="listname"><a href="#">pgsql-hackers</a></span>
      <table class="message-header">
        <tr><th>From:</th><td>${from}</td></tr>
        <tr><th>Date:</th><td>${date}</td></tr>
        <tr><th>Subject:</th><td>Patch subject</td></tr>
        <tr><th>Message-ID:</th><td><a href="#">${msgid}</a></td></tr>
      </table>
      <div class="message-content"><p>Hello patch.</p></div>
      <table class="message-attachments">
        <tr><th><a href="/message-id/attachment/1/${att}">${att}</a></th><td>text/x-patch</td><td>1 KB</td></tr>
      </table>`;
    const diff = "From 0000000000000000000000000000000000000000 Mon Sep 17 00:00:00 2001\nSubject: [PATCH] Work\n\nBody.\n---\ndiff --git a/src/a.c b/src/a.c\n+x\n";

    put("https://commitfest.postgresql.org/patch/9999/", cfHtml);
    put(flatThreadUrl("t1@ex.org"), threadPage("t1@ex.org", "Alice", "2024-01-01 10:00:00", "v1-0001-work.patch"));
    put(flatThreadUrl("t2@ex.org"), threadPage("t2@ex.org", "Bob", "2026-01-01 10:00:00", "v8-0001-work.patch"));
    put("https://www.postgresql.org/message-id/attachment/1/v1-0001-work.patch", diff);
    put("https://www.postgresql.org/message-id/attachment/1/v8-0001-work.patch", diff);

    const full = await loadProposal("9999", { offline: true, cacheDir: dir });
    expect(full.thread.messages.length).toBe(2);
    expect(full.threadsRead?.length).toBe(2);
    expect(full.latestPatchFrom).toBe("Bob");
    expect(full.latestPatchVersion).toBe("v8");
    expect(full.latestPatchDate).toBe("2026-01-01T10:00:00Z");
    expect(full.patchProse[0]!.isLatest).toBe(true);
    expect(full.patchProse[0]!.attachment.name).toBe("v8-0001-work.patch");
    const mat = renderMaterial(full).text;
    expect(mat).toContain("Merged across 2 attached threads");
    expect(mat).toContain("Latest patch set being evaluated: version v8, from Bob, on 2026-01-01");

    // In --blind mode, only earliest thread is read.
    const blind = await loadProposal("9999", { blind: 1, offline: true, cacheDir: dir });
    expect(blind.thread.messages.length).toBe(1);
    expect(blind.threadsRead?.length).toBe(1);
    expect(blind.latestPatchVersion).toBe("v1");
  });
});

// -----------------------------------------------------------------------------
// 3. Novelty separation, Critic v2 (duplicate + upgrade to fatal), clean prose

class FakeBackend implements LlmBackend {
  readonly dryRun = false;
  calls: CompleteArgs[] = [];
  constructor(private readonly fn: (a: CompleteArgs) => unknown) {}
  stats() {
    return { calls: this.calls.length, costUsd: 0 };
  }
  async complete<T>(a: CompleteArgs): Promise<T> {
    this.calls.push(a);
    const v = this.fn(a);
    const errs = validate(v, a.schema);
    if (errs.length) throw new Error(`invalid ${a.label}: ${errs.join("; ")}`);
    return v as T;
  }
}

describe("v2 pipeline: novelty, critic duplicate + upgrade, clean lead prose", () => {
  test("stripInternalIds removes [P3] and angle-id references from lead prose", () => {
    expect(stripInternalIds("One objection, prior-attempts-1: lock level from [P3] is unanswered.")).toBe(
      "One objection: lock level from an earlier attempt is unanswered.",
    );
    expect(stripInternalIds("See standards-compat-2 and already-exists-1 ([P1]).")).toBe(
      "See the main objection and the main objection.",
    );
  });

  test("duplicate verdict stays separate from refuted; severity upgrade to fatal works; compact MD groups by novelty", async () => {
    const prop: ProposalInput = {
      input: "5879",
      ref: { kind: "cf", id: 5879 },
      cf: {
        id: 5879,
        url: "https://commitfest.postgresql.org/patch/5879/",
        title: "amcheck: support for GiST",
        status: "Ready for Committer",
        statuses: [],
        authors: "Andrey Borodin",
        reviewers: "",
        committer: "",
        tags: [],
        topic: "",
        targetVersion: "",
        created: "2025-06-30T11:34:22Z",
        threads: [],
        history: [],
        links: [],
        redacted: false,
      },
      thread: {
        threadUrl: "https://www.postgresql.org/message-id/flat/abc@example.org",
        rootMessageId: "abc@example.org",
        subject: "amcheck: support for GiST",
        lists: ["pgsql-hackers"],
        messages: [makeMsg({ index: 1, date: "2025-06-30T11:34:22Z" })],
      },
      totalMessages: 1,
      filters: { blind: null, before: null },
      threadStart: "2025-06-30T11:34:22Z",
      patchProse: [],
      latestPatchFrom: "Kirill Reshke <k@example.org>",
      latestPatchDate: "2026-09-25T10:00:00Z",
      latestPatchVersion: "v8",
      warnings: [],
    };

    const mkObj = (over: Partial<RawObjection>): RawObjection => ({
      title: "Default title",
      level: "2",
      rubric_item: 7,
      category: "design",
      touch_points: [],
      severity: "fixable",
      novelty: "new",
      failure_scenario: "Concurrent VACUUM deletes a page during index check.",
      argument: "The proposal does not explain lock ordering under concurrent page deletion.",
      precedent_ids: [],
      thread_message_refs: [1],
      author_must_show: "Which lock level prevents concurrent page deletion?",
      ...over,
    });

    const backend = new FakeBackend((a) => {
      if (a.label === "brief") {
        return {
          title: "amcheck: support for GiST",
          problem: "No amcheck for GiST.",
          proposed_design: "Walk GiST tree depth-first.",
          user_visible_surface: ["gist_index_check()"],
          author_claims: ["Works on 9 opclasses."],
          thread_state: "Active.",
          unclear: ["Lock strength."],
          search_queries: ["q1", "q2", "q3", "q4", "q5"],
        } satisfies Brief;
      }
      if (a.label === "roaster-prior-attempts") {
        return {
          objections: [
            mkObj({
              title: "Lock strength from 2019 attempt unanswered",
              novelty: "revisits_precedent",
              severity: "fixable",
              argument: "In [P1] a reviewer asked about lock strength and page deletion.",
            }),
          ],
          prior_attempts: [],
          no_objection_note: "",
        } satisfies RoasterOutput;
      }
      if (a.label === "roaster-maintenance-fit") {
        return {
          objections: [
            mkObj({
              title: "Same lock-strength concern from maintenance angle",
              novelty: "new",
              severity: "fixable",
            }),
            mkObj({
              title: "Open thread debate on pg_amcheck scope",
              novelty: "open_in_thread",
              severity: "fixable",
              author_must_show: "Will pg_amcheck support ship separately?",
            }),
          ],
          prior_attempts: [],
          no_objection_note: "",
        } satisfies RoasterOutput;
      }
      if (a.label.startsWith("roaster-")) return { objections: [], prior_attempts: [], no_objection_note: "" };
      if (a.label === "critic") {
        return {
          verdicts: [
            {
              objection_id: "prior-attempts-1",
              verdict: "survived",
              refutation_kind: "none",
              duplicate_of: null,
              reasoning: "Blocks concurrent safety unless lock ordering is proven.",
              adjusted_severity: "fatal", // upgraded from fixable -> fatal!
            },
            {
              objection_id: "maintenance-fit-1",
              verdict: "duplicate",
              refutation_kind: "none",
              duplicate_of: "prior-attempts-1",
              reasoning: "Same lock strength issue.",
              adjusted_severity: null,
            },
            {
              objection_id: "maintenance-fit-2",
              verdict: "survived",
              refutation_kind: "none",
              duplicate_of: null,
              reasoning: "Open in thread.",
              adjusted_severity: null,
            },
          ],
        } satisfies CriticOutput;
      }
      if (a.label === "synth") {
        return {
          verdict: "LIKELY-REJECT",
          confidence: "high",
          verdict_reasoning: "prior-attempts-1 blocks concurrent safety based on [P1].",
          failing_level: "2",
          ranked_objection_ids: ["maintenance-fit-2", "prior-attempts-1"],
          touch_points: TOUCH_POINT_IDS.map((id) => ({ id, hit: false, reason: "" })),
          questions: ["Which lock prevents concurrent page deletion?"],
          prior_attempts: [],
          committability: { owner: "silent", owner_note: "GiST committer", liability: "amcheck", author_follow_up: "active" },
          not_now: { applies: false, evidence_that_would_change_it: "" },
          priority: { audience: "a sizeable minority", maintenance_burden: "medium", review_cost: "medium", recommended_action: "fix design first", reason: "Need lock proof." },
          provisional_note: "No code read.",
        } satisfies SynthOutput;
      }
      throw new Error(`unexpected ${a.label}`);
    });

    const r = await runRoast(prop, {
      backend,
      models: modelsFromEnv({}),
      enrich: false,
      search: async () => [],
      log: () => undefined,
    });

    expect(r.schema_version).toBe(SCHEMA_VERSION);
    expect(r.schema_version).toBe(2);
    expect(r.refuted).toEqual([]);
    expect(r.duplicates?.map((d) => d.id)).toEqual(["maintenance-fit-1"]);
    expect(r.duplicates?.[0]!.critic.duplicate_of).toBe("prior-attempts-1");
    const upgraded = r.objections.find((o) => o.id === "prior-attempts-1")!;
    expect(upgraded.severity).toBe("fatal");
    expect(upgraded.critic.original_severity).toBe("fixable");
    expect(upgraded.novelty).toBe("revisits_precedent");

    const short = renderCompactMarkdown(r);
    expect(short).toContain("## New & unraised objections");
    expect(short).toContain("## Already open in thread");
    expect(short).toContain("patch v8, from Kirill Reshke, 2026-09-25");
    // Lead prose strips internal IDs; metadata/appendix keeps them.
    const verdictSection = short.split("## New & unraised objections")[0]!;
    expect(verdictSection).not.toContain("prior-attempts-1");
    expect(verdictSection).not.toContain("[P1]");
    expect(short).toContain("1 duplicate(s)");

    const full = renderMarkdown(r);
    expect(full).toContain("### Duplicates merged in the counter-check");
    expect(full).toContain("Duplicate of `prior-attempts-1`");
    expect(full).toContain("Medium roast · House Blend");
  });

  test("roast level (light/medium/dark) and reviewer archetype flags parse, inject prompts, and appear in reports", async () => {
    const cliParsed = parseArgs(["--roast-level", "dark", "--flavour", "edge-case-hunter", "5879"]);
    expect(typeof cliParsed === "object" && cliParsed.roastLevel).toBe("dark");
    expect(typeof cliParsed === "object" && cliParsed.roastFlavour).toBe("edge-case-hunter");

    const aliasParsed = parseArgs(["--level", "light", "--flavor", "spec", "5879"]);
    expect(typeof aliasParsed === "object" && aliasParsed.roastLevel).toBe("light");
    expect(typeof aliasParsed === "object" && aliasParsed.roastFlavour).toBe("spec-lawyer");

    const batchParsed = parseBatchArgs(["62", "--out", "/tmp/out", "--roast-level", "dark", "--flavour", "systems-architect"]);
    expect(batchParsed.roastLevel).toBe("dark");
    expect(batchParsed.roastFlavour).toBe("systems-architect");

    const seenSystems: string[] = [];
    const prop: ProposalInput = {
      input: "5879",
      ref: { kind: "cf", id: 5879 },
      cf: null,
      thread: {
        threadUrl: "https://www.postgresql.org/message-id/flat/abc@example.org",
        rootMessageId: "abc@example.org",
        subject: "amcheck: support for GiST",
        lists: ["pgsql-hackers"],
        messages: [makeMsg({ index: 1, date: "2025-06-30T11:34:22Z" })],
      },
      totalMessages: 1,
      filters: { blind: null, before: null },
      threadStart: "2025-06-30T11:34:22Z",
      patchProse: [],
      warnings: [],
    };
    const r = await runRoast(prop, {
      backend: new DryRunBackend({ print: (s: string) => seenSystems.push(s) }),
      models: modelsFromEnv({}),
      roastLevel: "dark",
      roastFlavour: "edge-case-hunter",
      enrich: false,
      search: async () => [],
      log: () => undefined,
    });
    expect(r.roast_level).toBe("dark");
    expect(r.roast_flavour).toBe("edge-case-hunter");
    expect(seenSystems.some((s) => s.includes("Roast level: DARK") && s.includes("THE EDGE-CASE HUNTER"))).toBe(true);
    expect(renderCompactMarkdown(r)).toContain("Dark roast · The Edge-Case Hunter (AI persona)");
    expect(renderCompactMarkdown(r)).toContain("AI makes mistakes all the time");
    expect(renderMarkdown(r)).toContain("Roast profile: Dark roast · The Edge-Case Hunter (AI persona)");
    expect(renderMarkdown(r)).toContain("fictional AI review archetype");
  });
});

// -----------------------------------------------------------------------------
// 4. Experts + Shortlist

describe("v2 experts and shortlist", () => {
  test("parseGitLogExperts weights recency, commits, and Reviewed-by trailers", () => {
    const log = [
      "2026-11-20T10:00:00Z|Andrey Borodin|x4m@yandex-team.ru",
      "Fix GiST split.",
      "",
      "Reviewed-by: Peter Geoghegan <pg@bowt.ie>, Kirill Reshke <k@example.org>",
      "---END---",
      "2024-01-01T10:00:00Z|Old Committer|old@example.org",
      "Old change.",
      "---END---",
    ].join("\n");
    const experts = parseGitLogExperts(log, new Date("2026-11-25T00:00:00Z"));
    expect(experts[0]!.name).toBe("Andrey Borodin");
    expect(experts[0]!.commits).toBe(1);
    expect(experts.map((e) => e.name)).toContain("Peter Geoghegan");
    expect(experts.find((e) => e.name === "Peter Geoghegan")!.reviews).toBe(1);
    // Recent reviewer beats 2.9-year-old single commit due to recency decay.
    expect(experts.find((e) => e.name === "Peter Geoghegan")!.score).toBeGreaterThan(
      experts.find((e) => e.name === "Old Committer")!.score,
    );
  });

  test("findSubsystemExperts queries a real temp git repo and degrades gracefully on missing repo", () => {
    expect(findSubsystemExperts("/nonexistent/repo", ["src/a.c"])).toEqual([]);
    const repo = mkdtempSync(join(tmpdir(), "pgroast-git-"));
    const run = (argv: string[]) => spawnSync("git", ["-C", repo, ...argv], { encoding: "utf8" });
    run(["init"]);
    run(["config", "user.name", "Heikki Linnakangas"]);
    run(["config", "user.email", "heikki@example.org"]);
    mkdirSync(join(repo, "contrib", "amcheck"), { recursive: true });
    writeFileSync(join(repo, "contrib", "amcheck", "verify_nbtree.c"), "/* test */\n");
    run(["add", "."]);
    run(["commit", "-m", "Add check\n\nReviewed-by: Andrey Borodin <x4m@example.org>"]);

    // Even a new file in contrib/amcheck resolves to parent directory contrib/amcheck!
    const found = findSubsystemExperts(repo, ["contrib/amcheck/verify_gist.c"]);
    expect(found.map((e) => e.name)).toEqual(["Heikki Linnakangas", "Andrey Borodin"]);
  });

  test("shortlist scores, separates shortlist vs top-reject, includes author next steps, works on v1 JSON", () => {
    const mkRoast = (id: number, over: Partial<Roast>): Roast => ({
      schema_version: 1,
      tool: "pgroast/0.1",
      generated_at: "2026-11-12T00:00:00Z",
      input: {
        arg: String(id),
        cf: { id, url: `https://commitfest.postgresql.org/patch/${id}/`, title: `Patch ${id}`, status: "Needs review", authors: "Author A", redacted: false },
        thread_url: `https://www.postgresql.org/message-id/flat/p${id}@ex.org`,
        subject: `Patch ${id}`,
        thread_start: "2026-01-01T00:00:00Z",
        messages_read: 10,
        messages_total: 10,
        blind: null,
        before: null,
        hint: null,
        attachments_read: [],
      },
      mode: "review",
      backend: "claude",
      models: { roaster: "opus", critic: "claude-mythos-5-2", synth: "claude-mythos-5-2", brief: "opus" },
      verdict: "NEEDS-COMMITTER-EYES",
      confidence: "high",
      verdict_reasoning: "Solid idea.",
      failing_level: null,
      levels: [],
      brief: { title: `Patch ${id}`, problem: "p", proposed_design: "d", user_visible_surface: [], author_claims: [], thread_state: "", unclear: [], search_queries: [] },
      prior_attempts: [],
      objections: [],
      other_surviving: [],
      refuted: [],
      withdrawn: [],
      touch_points: [],
      questions: ["Does it handle pg_upgrade?"],
      committability: { owner: "silent", owner_note: "GiST committer", liability: "low", author_follow_up: "active" },
      not_now: { applies: false, evidence_that_would_change_it: "" },
      priority: { audience: "most users", maintenance_burden: "low", review_cost: "medium", recommended_action: "proceed", reason: "Broad benefit." },
      self_advice: [],
      provisional_note: "",
      disclosure: "Prepared by an AI harness; treat as a devil's advocate, not a verdict.",
      precedents_retrieved: [],
      precedent_cutoff: "2026-01-01",
      precedent_backend: "pg",
      enrichment: null,
      roaster_notes: [],
      rounds_requested: 0,
      rounds: [],
      invariants_loaded: [],
      warnings: [],
      tone_lint: { fields_checked: 0, hits_found: 0, sentences_rewritten: 0, repair_call: "not needed", remaining: [] },
      sanitizer: { urls_removed: [], precedent_ids_dropped: [], thread_refs_dropped: [], quotes_dropped: [] },
      stats: { llm_calls: 10, wall_ms: 1000, cost_usd: null, dry_run: false },
      ...over,
    });

    const strong = mkRoast(101, {
      verdict: "NO-FUNDAMENTAL-OBJECTION",
      priority: { audience: "most users", maintenance_burden: "low", review_cost: "low", recommended_action: "proceed", reason: "High impact speedup for contrib/amcheck." },
    });
    const dead = mkRoast(202, {
      verdict: "LIKELY-REJECT",
      not_now: { applies: true, evidence_that_would_change_it: "Real production workload showing 20% gain." },
      priority: { audience: "niche", maintenance_burden: "high", review_cost: "high", recommended_action: "close: dead or superseded", reason: "Superseded by core feature." },
    });

    expect(inferFilesFromRoast(strong)).toContain("contrib/amcheck");
    expect(scoreEntry(strong, "a", "101").attentionScore).toBeGreaterThan(scoreEntry(dead, "b", "202").attentionScore);
    expect(scoreEntry(dead, "b", "202").rejectScore).toBeGreaterThan(scoreEntry(strong, "a", "101").rejectScore);

    const built = buildShortlist(
      [
        { slug: "101", path: "cf/101/roast.json", roast: strong },
        { slug: "202", path: "cf/202/roast.json", roast: dead },
      ],
      { top: 10, reject: 10 },
    );
    expect(built.shortlist.map((e) => e.cfId)).toEqual([101]);
    expect(built.reject_list.map((e) => e.cfId)).toEqual([202]);
    expect(built.reject_list[0]!.nextStepForAuthor).toContain("Real production workload");

    const smd = renderShortlistMarkdown(built);
    const rmd = renderRejectMarkdown(built);
    expect(smd).toContain("CommitFest Shortlist");
    expect(smd).toContain("CF 101");
    expect(rmd).toContain("Next step for author");
    expect(rmd).toContain("CF 202");

    // End-to-end runShortlist on disk
    const batchDir = mkdtempSync(join(tmpdir(), "pgroast-shortlist-"));
    mkdirSync(join(batchDir, "cf", "101"), { recursive: true });
    mkdirSync(join(batchDir, "cf", "202"), { recursive: true });
    writeFileSync(join(batchDir, "cf", "101", "roast.json"), JSON.stringify(strong));
    writeFileSync(join(batchDir, "cf", "202", "roast.json"), JSON.stringify(dead));
    const outDir = join(batchDir, "digest");
    const run = runShortlist({ batchDir, outDir, top: 5, reject: 5, log: () => undefined });
    expect(existsSync(join(outDir, "shortlist.md"))).toBe(true);
    expect(existsSync(join(outDir, "top-reject.md"))).toBe(true);
    expect(existsSync(join(outDir, "shortlist.json"))).toBe(true);
    expect(run.result.total_entries).toBe(2);

    expect(parseShortlistArgs(["/tmp/b", "--top", "15", "--reject=40", "--pg-repo", "/pg"])).toEqual({
      batchDir: "/tmp/b",
      top: 15,
      reject: 40,
      pgRepo: "/pg",
    });
  });
});

// -----------------------------------------------------------------------------
// 5. pgsql-bugs production-impact triage

describe("v2 pgsql-bugs triage", () => {
  const archiveHtml = `
    <table>
      <tr>
        <td><a href="/message-id/prod1%40ex.org">BUG #19001: Data corruption after pg_upgrade in production</a></td>
        <td>Jane Ops</td>
        <td>2026-11-22 14:10:00</td>
      </tr>
      <tr>
        <td><a href="/message-id/prod1-re%40ex.org">Re: BUG #19001: Data corruption after pg_upgrade in production</a></td>
        <td>Tom Lane</td>
        <td>2026-11-23 09:00:00</td>
      </tr>
      <tr>
        <td><a href="/message-id/fuzz1%40ex.org">BUG #19002: TRAP: failedAssertion in 19devel found by sqlsmith</a></td>
        <td>Fuzz Bot</td>
        <td>2026-11-24 08:00:00</td>
      </tr>
    </table>`;

  test("parseBugsArchiveMonth deduplicates BUG threads and parses dates/authors", () => {
    const items = parseBugsArchiveMonth(archiveHtml, "2026-11");
    expect(items.length).toBe(2);
    expect(items.map((i) => i.messageId)).toEqual(["fuzz1@ex.org", "prod1@ex.org"]);
    expect(items[1]!.author).toBe("Jane Ops");
  });

  test("analyzeBugSignals and heuristicClassification separate production hits from synthetic hunts", () => {
    const prodThread: Thread = {
      threadUrl: flatThreadUrl("prod1@ex.org"),
      rootMessageId: "prod1@ex.org",
      subject: "BUG #19001: Data corruption after pg_upgrade",
      lists: ["pgsql-bugs"],
      messages: [
        makeMsg({
          index: 1,
          messageId: "prod1@ex.org",
          date: "2026-11-22T14:10:00Z",
          body: "We hit data corruption in production on PostgreSQL 17.2 right after upgrading from PG 16.4.\nSELECT * FROM orders fails with invalid page.",
        }),
      ],
    };
    const fuzzThread: Thread = {
      threadUrl: flatThreadUrl("fuzz1@ex.org"),
      rootMessageId: "fuzz1@ex.org",
      subject: "BUG #19002: assertion failure",
      lists: ["pgsql-bugs"],
      messages: [
        makeMsg({
          index: 1,
          messageId: "fuzz1@ex.org",
          date: "2026-11-24T08:00:00Z",
          body: "Found while fuzzing with sqlsmith on 19devel built from master with --enable-cassert: TRAP: failedAssertion.",
        }),
      ],
    };

    const ps = analyzeBugSignals(prodThread);
    const pc = heuristicClassification(prodThread, ps);
    expect(pc.origin).toBe("production_hit");
    expect(pc.impact).toBe("data_loss_or_corruption");
    expect(pc.pg_versions).toEqual(["17.2", "16.4"]);
    expect(pc.has_reproducer).toBe(true);

    const fs = analyzeBugSignals(fuzzThread);
    const fc = heuristicClassification(fuzzThread, fs);
    expect(fc.origin).toBe("synthetic_ai_hunt");
  });

  test("runBugsTriage ranks production hits first, verifies quotes, and writes markdown + JSON", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "pgroast-bugs-"));
    const threads: Record<string, Thread> = {
      "prod1@ex.org": {
        threadUrl: flatThreadUrl("prod1@ex.org"),
        rootMessageId: "prod1@ex.org",
        subject: "BUG #19001: Missing rows in production",
        lists: ["pgsql-bugs"],
        messages: [
          makeMsg({
            index: 1,
            messageId: "prod1@ex.org",
            date: "2026-11-22T14:10:00Z",
            from: "Jane Ops <jane@ex.org>",
            body: "Our production cluster on PostgreSQL 17.2 returns missing rows after index scan.",
          }),
        ],
      },
      "fuzz1@ex.org": {
        threadUrl: flatThreadUrl("fuzz1@ex.org"),
        rootMessageId: "fuzz1@ex.org",
        subject: "BUG #19002: sqlsmith crash on 19devel",
        lists: ["pgsql-bugs"],
        messages: [
          makeMsg({
            index: 1,
            messageId: "fuzz1@ex.org",
            date: "2026-11-24T08:00:00Z",
            from: "Fuzz Bot <fuzz@ex.org>",
            body: "sqlsmith generated query hits assertion failure on 19devel.",
          }),
        ],
      },
    };
    const llm = new FakeBackend((a) => {
      if (a.prompt.includes("Jane Ops")) {
        return {
          origin: "production_hit",
          impact: "wrong_results",
          pg_versions: ["17.2"],
          has_reproducer: false,
          summary: "Production PG 17.2 returns missing rows on index scan.",
          evidence_quote: "Our production cluster on PostgreSQL 17.2 returns missing rows after index scan.",
        } satisfies BugClassification;
      }
      return {
        origin: "synthetic_ai_hunt",
        impact: "crash_or_oom",
        pg_versions: ["19devel"],
        has_reproducer: true,
        summary: "Synthetic sqlsmith assertion failure on devel.",
        evidence_quote: "invented quote that is not in the thread at all",
      } satisfies BugClassification;
    });

    const { report } = await runBugsTriage({
      days: 14,
      limit: 10,
      outDir,
      now: new Date("2026-11-25T00:00:00Z"),
      log: () => undefined,
      fetchArchive: async () => archiveHtml,
      loadThreadFn: async (id) => threads[id]!,
      llmBackend: llm,
    });

    expect(report.bugs.length).toBe(2);
    // Production hit MUST rank above synthetic hunt even though synthetic is newer!
    expect(report.bugs[0]!.message_id).toBe("prod1@ex.org");
    expect(report.bugs[0]!.origin).toBe("production_hit");
    expect(report.bugs[0]!.quote_verified).toBe(true);
    expect(report.bugs[1]!.message_id).toBe("fuzz1@ex.org");
    expect(report.bugs[1]!.quote_verified).toBe(false);
    expect(report.warnings.some((w) => w.includes("unverified evidence_quote"))).toBe(true);

    const md = readFileSync(join(outDir, "bugs-triage.md"), "utf8");
    expect(md).toContain("## Production Hits (Highest Priority) (1)");
    expect(md).toContain("## Synthetic / Fuzzer / AI Bug Hunts (1)");
    expect(md.indexOf("Production Hits")).toBeLessThan(md.indexOf("Synthetic / Fuzzer"));
    expect(existsSync(join(outDir, "bugs-triage.json"))).toBe(true);

    expect(parseBugsArgs(["--days", "7", "--limit=20", "--backend", "agy", "--dry-run"])).toEqual({
      days: 7,
      limit: 20,
      backend: "agy",
      dryRun: true,
    });
    expect(validate(report.bugs[0]!, BUG_TRIAGE_SCHEMA)).toEqual([]);
    expect(rankBugReports([...report.bugs].reverse())[0]!.message_id).toBe("prod1@ex.org");
  });
});

describe("v2 embedded basic skills and custom override", () => {
  test("loads built-in default skills and allows custom directory override", async () => {
    const { loadSkill, loadSkills } = await import("../src/skills.ts");
    const builtins = loadSkills("");
    const names = builtins.map((s) => s.name);
    expect(names).toContain("hackers-review");
    expect(names).toContain("patch-verify");
    expect(names).toContain("bug-triage");
    expect(builtins.every((s) => s.source === "builtin")).toBe(true);

    const customDir = mkdtempSync(join(tmpdir(), "pgroast-skills-"));
    try {
      mkdirSync(join(customDir, "custom-extra"), { recursive: true });
      writeFileSync(join(customDir, "hackers-review.md"), "# Custom review rules\n");
      writeFileSync(join(customDir, "custom-extra", "SKILL.md"), "# Extra skill\n");

      const merged = loadSkills(customDir);
      const review = merged.find((s) => s.name === "hackers-review");
      const verify = merged.find((s) => s.name === "patch-verify");
      const extra = loadSkill("custom-extra", customDir);

      expect(review?.source).toBe("custom");
      expect(review?.content).toContain("Custom review rules");
      expect(verify?.source).toBe("builtin");
      expect(extra?.source).toBe("custom");
      expect(extra?.content).toContain("Extra skill");
    } finally {
      rmSync(customDir, { recursive: true, force: true });
    }
  });
});

describe("v2 CLI publish & weekly quota auto-contribute", () => {
  test("checkPublishConfidentiality blocks tokens, cookies, local paths, and internal codenames", async () => {
    const { checkPublishConfidentiality, buildOpinionPayloadFromRoast, publishRoastOpinion } = await import("../src/publish.ts");
    expect(checkPublishConfidentiality("Clean review of WAL buffer allocation.").ok).toBe(true);
    expect(checkPublishConfidentiality("Oops pgroast_pub_abcdef1234567890 leaked").ok).toBe(false);
    expect(checkPublishConfidentiality("See /Users/nik/work/pgroast/secret.txt").ok).toBe(false);
    expect(checkPublishConfidentiality("cookie sessionid=abcdef1234567890").ok).toBe(false);

    const mockRoast = {
      schema_version: 2,
      tool: "pgroast",
      generated_at: "2026-11-26T00:00:00Z",
      input: {
        arg: "5879",
        cf: { id: 5879, url: "https://commitfest.postgresql.org/patch/5879/", title: "Fix WAL flush", status: "Needs review", authors: "Alice", reviewers: "", committer: "" },
        thread_url: "https://postgr.es/m/test",
        subject: "Fix WAL flush",
        messages_read: 5,
        messages_total: 5,
        attachments_read: [],
      },
      backend: "claude",
      roast_level: "dark",
      roast_flavour: "storage-skeptic",
      models: { roaster: "opus", critic: "opus" },
      verdict: "NEEDS-COMMITTER-EYES",
      confidence: "high",
      verdict_reasoning: "Needs WAL durability sign-off from a storage committer.",
      objections: [{ title: "Crash recovery torn page window", severity: "fixable" }],
    } as unknown as Parameters<typeof buildOpinionPayloadFromRoast>[0];

    const payload = buildOpinionPayloadFromRoast(mockRoast);
    expect(payload.cf_id).toBe(5879);
    expect(payload.roast_level).toBe("dark");
    expect(payload.roast_flavour).toBe("storage-skeptic");
    expect(payload.summary).toContain("WAL durability");

    const dryRes = await publishRoastOpinion({
      roast: mockRoast,
      hubUrl: "https://pgroast.postgres.ai",
      token: "",
      dryRun: true,
    });
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.patchUrl).toBe("https://pgroast.postgres.ai/patch/5879");
  });

  test("computeResetWindowStatus and runContributeCycle respect weekly reset windows, caps, opt-in publish, and usage limits", async () => {
    const { computeResetWindowStatus, defaultContributeConfig, runContributeCycle } = await import("../src/contribute.ts");

    // Sunday 2026-11-29 12:00 UTC is 12h before Monday 00:00 UTC -> INSIDE 18h window
    const sunNoon = new Date("2026-11-29T12:00:00Z");
    const winInside = computeResetWindowStatus(
      { enabled: true, resetDayUtc: "Mon", resetHourUtc: 0, windowHoursBeforeReset: 18, maxPatchesPerWindow: 3 },
      sunNoon,
    );
    expect(winInside.inWindow).toBe(true);
    expect(winInside.hoursUntilReset).toBe(12);
    expect(winInside.windowKey).toBe("2026-11-30T00Z");

    // Wednesday 2026-11-25 12:00 UTC is 108h before Monday 00:00 UTC -> OUTSIDE 18h window
    const wedNoon = new Date("2026-11-25T12:00:00Z");
    const winOutside = computeResetWindowStatus(
      { enabled: true, resetDayUtc: "Mon", resetHourUtc: 0, windowHoursBeforeReset: 18, maxPatchesPerWindow: 3 },
      wedNoon,
    );
    expect(winOutside.inWindow).toBe(false);
    expect(winOutside.hoursUntilReset).toBe(108);

    const cfg = defaultContributeConfig("https://pgroast.postgres.ai");
    expect(cfg.enabled).toBe(false);
    expect(cfg.autoPublish).toBe(false);
    cfg.enabled = true;
    cfg.outDir = mkdtempSync(join(tmpdir(), "pgroast-contrib-"));
    cfg.autoPublish = true;
    cfg.backends.claude = { enabled: true, resetDayUtc: "Mon", resetHourUtc: 0, windowHoursBeforeReset: 18, maxPatchesPerWindow: 2 };

    let publishedPayloads = 0;
    let nextCall = 0;
    const fakeFetch = (async (input: string | URL | Request) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (u.includes("/api/v1/contribute/next")) {
        nextCall++;
        const cfId = 8000 + nextCall;
        return new Response(
          JSON.stringify({
            patch: { cf_id: cfId, title: `Patch ${cfId}`, status: "Needs review", topic: "WAL", authors: "Dev", verdict: "UNROASTED" },
            suggestedFlavour: "storage-skeptic",
            suggestedLevel: "medium",
            reason: "Unroasted open patch",
            leaseExpiresAt: "2026-11-29T12:45:00Z",
          }),
          { status: 200 },
        );
      }
      if (u.includes("/api/v1/publish/opinion")) {
        publishedPayloads++;
        return new Response(JSON.stringify({ ok: true }), { status: 201 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      // 1. Outside window: --auto skips cleanly without roasting
      const stOutside = { windows: {}, history: [] };
      const resOut = await runContributeCycle({
        config: cfg,
        state: stOutside,
        mode: "auto",
        now: wedNoon,
        token: "pgroast_pub_test_token_12345678",
        log: () => {},
        fetchFn: fakeFetch,
      });
      expect(resOut.skippedWindow).toBe(1);
      expect(resOut.processed).toBe(0);

      // 2. Inside window: roasts patch 1 + publishes, then patch 2 hits usage limit and stops cleanly!
      const stInside: { windows: Record<string, Record<string, number>>; history: Array<never> } = { windows: {}, history: [] };
      let roastCalls = 0;
      const resIn = await runContributeCycle({
        config: cfg,
        state: stInside,
        mode: "auto",
        now: sunNoon,
        token: "pgroast_pub_test_token_12345678",
        log: () => {},
        fetchFn: fakeFetch,
        roastFn: async ({ cfId }) => {
          roastCalls++;
          if (roastCalls === 2) throw new Error("You have hit your weekly usage limit");
          return {
            roast: {
              verdict: "NO-FUNDAMENTAL-OBJECTION",
              confidence: "high",
              verdict_reasoning: "Clean WAL patch.",
              backend: "claude",
              roast_level: "medium",
              roast_flavour: "storage-skeptic",
              objections: [],
              input: { cf: { id: cfId, title: `Patch ${cfId}`, status: "Needs review", authors: "Dev" } },
            } as unknown as Parameters<typeof import("../src/publish.ts").buildOpinionPayloadFromRoast>[0],
            summaryTxt: "Clean WAL patch summary.",
          };
        },
      });
      expect(resIn.processed).toBe(1);
      expect(resIn.published).toBe(1);
      expect(publishedPayloads).toBe(1);
      expect(resIn.stoppedByLimit).toEqual(["claude"]);
      expect(stInside.windows.claude?.["2026-11-30T00Z"]).toBe(1);
    } finally {
      rmSync(cfg.outDir, { recursive: true, force: true });
    }
  });

  test("verification depth: code hunk extraction, meson suite mapping, and rich opinion markdown", async () => {
    const { extractPatchCodeHunks } = await import("../src/thread/patchprose.ts");
    const { selectTargetedMesonSuites, renderVerificationForPrompt } = await import("../src/roast/verify.ts");
    const { buildRichOpinionMarkdown, buildOpinionPayloadFromRoast } = await import("../src/publish.ts");

    const sampleDiff = [
      "diff --git a/src/test/regress/expected/foo.out b/src/test/regress/expected/foo.out",
      "--- a/src/test/regress/expected/foo.out",
      "+++ b/src/test/regress/expected/foo.out",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "diff --git a/src/backend/access/nbtree/nbtsearch.c b/src/backend/access/nbtree/nbtsearch.c",
      "--- a/src/backend/access/nbtree/nbtsearch.c",
      "+++ b/src/backend/access/nbtree/nbtsearch.c",
      "@@ -10,3 +10,5 @@ _bt_first()",
      "+  if (so->skipScan)",
      "+    return false;",
      "diff --git a/contrib/pg_stat_statements/pg_stat_statements.c b/contrib/pg_stat_statements/pg_stat_statements.c",
      "--- a/contrib/pg_stat_statements/pg_stat_statements.c",
      "+++ b/contrib/pg_stat_statements/pg_stat_statements.c",
      "@@ -1,2 +1,3 @@",
      "+  int x = 1;",
    ].join("\n");

    const { codeHunks: hunks } = extractPatchCodeHunks(sampleDiff, 20_000);
    // Backend C code is prioritized ahead of expected outputs
    expect(hunks[0]!.path).toBe("src/backend/access/nbtree/nbtsearch.c");
    expect(hunks.some((h) => h.path === "contrib/pg_stat_statements/pg_stat_statements.c")).toBe(true);

    const suites = selectTargetedMesonSuites([
      "contrib/pg_stat_statements/pg_stat_statements.c",
      "src/backend/access/nbtree/nbtsearch.c",
    ]);
    expect(suites.some((s) => s.includes("pg_stat_statements"))).toBe(true);

    const vReport = {
      level: "dark" as const,
      codeRead: true,
      codeFilesCount: 2,
      codeHunksChars: 512,
      pgRepoUsed: "upstream/master",
      baseRef: "upstream/master",
      gitApply: "clean" as const,
      applyDetail: "Applied 1 patch cleanly",
      mesonCompile: "pass" as const,
      compileDurationMs: 14000,
      compileDetail: "0 warnings, -Dcassert=true",
      testsStatus: "pass" as const,
      testsRun: 1,
      testsPassed: 1,
      testsFailed: 0,
      testSuites: ["regress/regress"],
      testDetail: "1/1 ok",
      liveReproStatus: "pass" as const,
      liveReproCases: [
        {
          name: "NULL boundary scan",
          category: "edge-case",
          sql: "SELECT 1;",
          status: "pass" as const,
          durationMs: 12,
          outputExcerpt: "1",
          errorExcerpt: "",
        },
      ],
      surroundingContext: "",
      evidenceBadges: ["Code Diff (2 files)", "git apply: clean", "meson compile (-Dcassert): pass", "tests: 1/1 pass", "live PG SQL: 1/1 ok"],
    };
    const promptTxt = renderVerificationForPrompt(vReport);
    expect(promptTxt).toContain("git apply: clean");
    expect(promptTxt).toContain("NULL boundary scan");

    const fakeRoast = {
      schema_version: SCHEMA_VERSION,
      generated_at: "2026-11-26T00:00:00Z",
      backend: "codex",
      roast_level: "dark",
      roast_flavour: "default",
      models: { roaster: "gpt-6.2-astra:xhigh", critic: "gpt-6.2-astra:xhigh", synth: "gpt-6.2-astra:xhigh" },
      verdict: "NEEDS-COMMITTER-EYES",
      confidence: "high",
      verdict_reasoning: "Compiles cleanly with assertions enabled and passes live SQL checks, but skip-scan lock ordering needs review.",
      objections: [
        {
          id: "o1",
          title: "Missing page lock release on early return",
          severity: "important",
          novelty: "new",
          failure_scenario: "Concurrent VACUUM waits indefinitely when _bt_first returns early.",
          argument: "The early return skips _bt_relbuf(rel, buf).",
          author_must_show: "Add _bt_relbuf or isolation test covering concurrent VACUUM.",
          precedent_ids: [],
          angles: ["correctness"],
        },
      ],
      questions: ["Does _bt_first release the buffer pin on skipScan?"],
      prior_attempts: [],
      provisional_note: "",
      verification: vReport,
      input: { cf: { id: 7777, title: "Skip scan fix", status: "Needs review", authors: "Alice", reviewers: "", committer: "" } },
    } as unknown as Roast;

    const md = buildRichOpinionMarkdown(fakeRoast);
    expect(md).toContain("### Verdict Reasoning");
    expect(md).toContain("### Build, Test & Live Verification");
    expect(md).toContain("### Key Objections (1)");
    expect(md).toContain("Missing page lock release on early return");
    expect(md).toContain("NULL boundary scan");

    const payload = buildOpinionPayloadFromRoast(fakeRoast, { summaryTxt: "tiny stub" });
    expect(payload.summary).toContain("Missing page lock release on early return");
    expect(payload.models.spec).toBe("openai/gpt-6.2-astra:xhigh");
    expect(payload.models.evidence).toContain("live PG SQL: 1/1 ok");
  });

  test("CLI polish: -V/--version, clean stdout help, and concise 2-line stderr on bad flags", async () => {
    const { spawnSync } = await import("node:child_process");
    const { getCliVersion } = await import("../src/cli.ts");
    const ver = getCliVersion();

    expect(parseArgs(["-V"])).toBe("version");
    expect(parseArgs(["-v"])).toBe("version");
    expect(parseArgs(["--version"])).toBe("version");
    expect(parseArgs(["version"])).toBe("version");
    expect(() => parseArgs(["-Z"])).toThrow(/unknown option/);

    const repoRoot = join(import.meta.dir, "..");
    const vNode = spawnSync("node", [join(repoRoot, "bin", "pgroast.mjs"), "--version"], { encoding: "utf8" });
    expect(vNode.status).toBe(0);
    expect(vNode.stdout.trim()).toBe(`pgroast ${ver}`);
    expect(vNode.stderr).toBe("");

    const vShort = spawnSync("node", [join(repoRoot, "bin", "pgroast.mjs"), "-V"], { encoding: "utf8" });
    expect(vShort.status).toBe(0);
    expect(vShort.stdout.trim()).toBe(`pgroast ${ver}`);
    expect(vShort.stderr).toBe("");

    const helpRes = spawnSync(process.execPath, ["run", join(repoRoot, "src", "cli.ts"), "--help"], {
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1" },
    });
    expect(helpRes.status).toBe(0);
    expect(helpRes.stderr).toBe("");
    expect(helpRes.stdout).toContain(`pgroast v${ver}`);
    expect(helpRes.stdout).toContain("-V, --version");
    expect(helpRes.stdout).not.toContain("bun run src/cli.ts");

    const noArgs = spawnSync(process.execPath, ["run", join(repoRoot, "src", "cli.ts")], {
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1" },
    });
    expect(noArgs.status).toBe(0);
    expect(noArgs.stderr).toBe("");
    expect(noArgs.stdout).toContain("Quick Start:");

    const badFlag = spawnSync(process.execPath, ["run", join(repoRoot, "src", "cli.ts"), "--bogus"], { encoding: "utf8" });
    expect(badFlag.status).toBe(2);
    expect(badFlag.stdout).toBe("");
    expect(badFlag.stderr.trim().split("\n").length).toBe(2);
    expect(badFlag.stderr).toContain("unknown option --bogus");
    expect(badFlag.stderr).toContain("Run 'pgroast --help' for usage.");

    const fullFlags = parseArgs([
      "7388",
      "--level",
      "dark",
      "--backend",
      "codex",
      "--model",
      "gpt-6.2-astra",
      "--effort",
      "xhigh",
      "--pg-repo",
      "/tmp/postgres",
      "--skip-verify",
      "--publish",
      "--hub",
      "https://pgroast.postgres.ai",
    ]);
    expect(typeof fullFlags === "object" && fullFlags).toMatchObject({
      input: "7388",
      roastLevel: "dark",
      backend: "codex",
      model: "gpt-6.2-astra",
      effort: "xhigh",
      pgRepo: "/tmp/postgres",
      skipVerify: true,
      publish: true,
      hubUrl: "https://pgroast.postgres.ai",
    });
  });

  test("bundled zero-DB precedent search parses all 2,547 rows from data/precedents.sql.gz with cutoff & no DB", async () => {
    const { createBundledSearch, loadBundledPrecedents, retrievePrecedents } = await import("../src/roast/precedents.ts");
    const dumpPath = join(import.meta.dir, "..", "data", "precedents.sql.gz");
    const loaded = loadBundledPrecedents(dumpPath);
    expect(loaded.rows.length).toBeGreaterThanOrEqual(2500);

    const search = createBundledSearch(dumpPath);
    const res = await retrievePrecedents({
      queries: ["unicode normalization ascii", "int64 guc"],
      before: "2026-09-14",
      includeUndated: true,
      search,
    });
    expect(res.warnings).toEqual([]);
    expect(res.precedents.length).toBeGreaterThan(0);
    // Strict before-date leak guard
    for (const p of res.precedents) {
      if (p.date) expect(p.date.slice(0, 10) < "2026-09-14").toBe(true);
    }
  });

  test("Codex audit regressions: --only validation, self-mode includeCode, and dryRun auth omission", async () => {
    expect(() => parseBatchArgs(["62", "--out", "/tmp/o", "--only", "abc"])).toThrow(/positive integer/);
    expect(() => parseBatchArgs(["62", "--out", "/tmp/o", "--only", "7388,foo"])).toThrow(/positive integer/);
    expect(parseBatchArgs(["62", "--out", "/tmp/o", "--only", "7388,7389"]).only).toEqual([7388, 7389]);

    const { loadLocalProposal } = await import("../src/thread/local.ts");
    const tmpDir = mkdtempSync(join(tmpdir(), "pgroast-self-code-"));
    const propPath = join(tmpDir, "proposal.txt");
    const patchPath = join(tmpDir, "fix.patch");
    writeFileSync(propPath, "Subject: Test local draft\n\nFixes a boundary check.\n");
    writeFileSync(
      patchPath,
      [
        "diff --git a/src/backend/access/nbtree/nbtsearch.c b/src/backend/access/nbtree/nbtsearch.c",
        "--- a/src/backend/access/nbtree/nbtsearch.c",
        "+++ b/src/backend/access/nbtree/nbtsearch.c",
        "@@ -1,3 +1,4 @@",
        " int x = 1;",
        "+int y = 2;",
      ].join("\n"),
    );
    const localMed = loadLocalProposal(propPath, [patchPath], new Date(), { includeCode: true });
    expect(localMed.patchProse.length).toBe(1);
    expect(localMed.patchProse[0]!.rawText).toContain("+int y = 2;");
    expect(localMed.patchProse[0]!.codeHunks?.length).toBeGreaterThan(0);

    const { fetchNextPatchFromHub } = await import("../src/contribute.ts");
    let seenAuth: string | null = null;
    await fetchNextPatchFromHub({
      hubUrl: "https://pgroast.postgres.ai",
      backend: "codex",
      strategy: "unroasted-first",
      flavour: "auto-by-subsystem",
      level: "dark",
      dryRun: true,
      token: "pgroast_pub_secret_should_not_send",
      fetchFn: (async (_u: string, init?: RequestInit) => {
        seenAuth = new Headers(init?.headers).get("authorization");
        return new Response(JSON.stringify({ patch: null, suggestedFlavour: "default", suggestedLevel: "dark", reason: "ok", leaseExpiresAt: null }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(seenAuth).toBeNull();
  });

  test("ensurePublishAuth auto-registers with suffix retry on 409, saves token, and enforces hub origin", async () => {
    const { ensurePublishAuth, loadSavedAuth } = await import("../src/publish.ts");
    const tmpDir = mkdtempSync(join(tmpdir(), "pgroast-auth-test-"));
    const authFile = join(tmpDir, "auth.json");
    const seenHandles: string[] = [];
    let regCalls = 0;

    const mockFetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith("/api/v1/health")) {
        return new Response(JSON.stringify({ ok: true, oauth: { githubConfigured: false, googleConfigured: false } }), { status: 200 });
      }
      if (u.endsWith("/api/v1/auth/cli-register")) {
        regCalls++;
        const body = JSON.parse(String(init?.body || "{}")) as { handle: string; name: string };
        seenHandles.push(body.handle);
        if (regCalls === 1) {
          return new Response(JSON.stringify({ error: "Handle already claimed" }), { status: 409 });
        }
        return new Response(
          JSON.stringify({
            token: "pgroast_pub_auto1234567890abcdef",
            contributor: { handle: body.handle, name: body.name, provider: "cli" },
          }),
          { status: 201 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    // First call: gets 409 on base handle, retries with hex suffix, saves to temp authFile
    const a1 = await ensurePublishAuth({
      hubUrl: "https://hub-a.example",
      authFilePath: authFile,
      fetchFn: mockFetch,
      log: () => undefined,
    });
    expect(a1.newlyLoggedIn).toBe(true);
    expect(a1.token).toBe("pgroast_pub_auto1234567890abcdef");
    expect(seenHandles.length).toBe(2);
    expect(seenHandles[1]).not.toBe(seenHandles[0]);
    expect(loadSavedAuth(authFile)?.token).toBe("pgroast_pub_auto1234567890abcdef");

    // Second call for the same hub reuses saved token with zero network calls
    const beforeCalls = regCalls;
    const a2 = await ensurePublishAuth({
      hubUrl: "https://hub-a.example",
      authFilePath: authFile,
      fetchFn: mockFetch,
      log: () => undefined,
    });
    expect(a2.newlyLoggedIn).toBe(false);
    expect(a2.token).toBe("pgroast_pub_auto1234567890abcdef");
    expect(regCalls).toBe(beforeCalls);

    // Explicit --handle override must NOT silently append a suffix on 409
    await expect(
      ensurePublishAuth({
        hubUrl: "https://hub-b.example",
        handleOverride: "taken_name",
        authFilePath: authFile,
        fetchFn: (async (url: string | URL) => {
          if (String(url).endsWith("/api/v1/health")) {
            return new Response(JSON.stringify({ ok: true, oauth: { githubConfigured: false, googleConfigured: false } }), { status: 200 });
          }
          return new Response(JSON.stringify({ error: "Handle already claimed" }), { status: 409 });
        }) as unknown as typeof fetch,
        log: () => undefined,
      }),
    ).rejects.toThrow(/HTTP 409/);
  });

  test("FileEnrichmentStore persists precedent summaries without Postgres (zero-DB fallback)", async () => {
    const { FileEnrichmentStore, openEnrichmentStore } = await import("../src/roast/enrich.ts");
    const tmpDir = mkdtempSync(join(tmpdir(), "pgroast-enrich-cache-"));
    const cacheFile = join(tmpDir, "enrichment.json");

    const store = await openEnrichmentStore(join(tmpDir, "missing-root"), cacheFile);
    expect(store).not.toBeNull();
    await store!.put({
      thread_url: "https://www.postgresql.org/message-id/test-123@example.org",
      raw_ref: "cf:123",
      kind: "cf",
      as_of: "2026-01-01",
      summary: "Test proposal summary",
      objection: "Rejected due to WAL overhead",
      objectors: ["Tom Lane"],
      key_quote: "This adds WAL overhead.",
      quote_message_url: "https://www.postgresql.org/message-id/test-123@example.org",
      model: "claude-opus",
      created_at: "2026-11-27T00:00:00Z",
    });

    // Reload from disk in a new store instance
    const reloaded = new FileEnrichmentStore(cacheFile);
    const hit = await reloaded.get("https://www.postgresql.org/message-id/test-123@example.org", "2026-01-01");
    expect(hit?.objection).toBe("Rejected due to WAL overhead");
    expect(hit?.objectors).toEqual(["Tom Lane"]);
  });

  test("Claude backend passes --effort and records exact resolved model version + effort", async () => {
    const { claudeArgs, formatResolvedModelSpec } = await import("../src/roast/llm.ts");
    const { formatCanonicalModelSpec } = await import("../src/publish.ts");

    const argv = claudeArgs("opus:high", "SYS", "");
    expect(argv.slice(0, 5)).toEqual(["-p", "--model", "opus", "--effort", "high"]);

    const envModels = modelsFromEnv({ PGROAST_CLAUDE_EFFORT: "xhigh" }, "claude");
    expect(envModels).toEqual({
      roaster: "opus:xhigh",
      critic: "opus:xhigh",
      synth: "opus:xhigh",
      brief: "opus:xhigh",
    });

    expect(formatResolvedModelSpec("opus:high", "claude-opus-5-5[1m]")).toBe("claude-opus-5-5:high");

    const tmpDir = mkdtempSync(join(tmpdir(), "pgroast-resolved-model-"));
    const backend = new CliBackend({
      backend: "claude",
      transcriptDir: tmpDir,
      log: () => undefined,
      runner: async () => ({
        text: JSON.stringify({ verdicts: [] }),
        costUsd: 0.01,
        model: "claude-opus-5-5",
        durationMs: 10,
        usage: null,
      }),
    });
    await backend.complete({
      label: "critic",
      model: "opus:high",
      system: "SYS",
      prompt: "P",
      schema: { type: "object", properties: { verdicts: { type: "array", items: { type: "string" } } } },
    });
    expect(backend.resolvedModels().critic).toBe("claude-opus-5-5:high");
    expect(formatCanonicalModelSpec("claude", { critic: backend.resolvedModels().critic! })).toBe(
      "anthropic/claude-opus-5-5:high",
    );
  });

  test("--focus / --steer / --focus-file parses in CLI & batch and injects into roast profile prompt", async () => {
    const { buildRoastProfilePrompt } = await import("../src/roast/flavours.ts");
    const parsed = parseArgs([
      "6558",
      "--level",
      "dark",
      "--focus",
      "Check WAL logging and crash safety",
      "--steer",
      "Verify pg_upgrade catalog migration",
      "--focus-file",
      "/tmp/custom-focus.md",
    ]);
    expect(typeof parsed).toBe("object");
    if (typeof parsed === "string") throw new Error(`unexpected string result: ${parsed}`);
    expect(parsed.focusPrompt).toBe("Check WAL logging and crash safety\n\nVerify pg_upgrade catalog migration");
    expect(parsed.focusFile).toBe("/tmp/custom-focus.md");

    const batchParsed = parseBatchArgs([
      "62",
      "--out",
      "/tmp/out",
      "--focus",
      "Focus on lock ordering under concurrent DDL",
    ]);
    expect(batchParsed.focusPrompt).toBe("Focus on lock ordering under concurrent DDL");

    const promptBlock = buildRoastProfilePrompt("dark", "storage-skeptic", "Check torn-page safety during crash recovery");
    expect(promptBlock).toContain("## Reviewer Steering & Extra Focus");
    expect(promptBlock).toContain("Check torn-page safety during crash recovery");
    expect(buildRoastProfilePrompt("medium", "default", "")).not.toContain("## Reviewer Steering & Extra Focus");
  });

  test("init/quickstart: parses flags, filters real Postgres containers, and persists config.json", async () => {
    const {
      parseInitArgs,
      parsePostgresContainersOutput,
      saveUserConfig,
      loadUserConfig,
      buildAgentOnboardingPrompt,
    } = await import("../src/setup.ts");
    const { resolveEffectiveDsn } = await import("../src/corpus/db.ts");

    const parsed = parseInitArgs(["--yes", "--zero-db", "--backend", "agy", "--json"]);
    expect(parsed.yes).toBe(true);
    expect(parsed.zeroDb).toBe(true);
    expect(parsed.backend).toBe("agy");
    expect(parsed.json).toBe(true);

    const dockerOut = [
      "pg18\tpostgres:18\t127.0.0.1:5439->5432/tcp",
      "pgvec\tpgvector/pgvector:pg17\t0.0.0.0:5433->5432/tcp, [::]:5433->5432/tcp",
      "pg-internal\tpostgres:17\t5432/tcp",
      "api\tpostgrest/postgrest:v12\t0.0.0.0:3000->3000/tcp",
      "exp\tprometheuscommunity/postgres-exporter:v0.19\t9187/tcp",
      "watch\tregistry.gitlab.com/postgres-ai/postgresai/pgwatch:latest\t8080/tcp",
      "extpg\tpostgresai/extended-postgres:17\t127.0.0.1:5440->5432/tcp",
    ].join("\n");
    const ctrs = parsePostgresContainersOutput(dockerOut, "docker");
    expect(ctrs.map((c) => [c.name, c.hostPort])).toEqual([
      ["pg18", 5439],
      ["pgvec", 5433],
      ["pg-internal", null],
      ["extpg", 5440],
    ]);

    const dir = mkdtempSync(join(tmpdir(), "pgroast-cfg-test-"));
    const cfgPath = join(dir, "config.json");
    const savedEnv = { PGROAST_CONFIG_PATH: process.env.PGROAST_CONFIG_PATH, PGROAST_DSN: process.env.PGROAST_DSN };
    try {
      process.env.PGROAST_CONFIG_PATH = cfgPath;
      delete process.env.PGROAST_DSN;
      saveUserConfig({
        version: 1,
        updatedAt: "2026-11-30T00:00:00.000Z",
        postgresMode: "custom",
        dsn: "postgres://postgres@127.0.0.1:5440/pgroast",
        backend: "agy",
      });
      const loaded = loadUserConfig();
      expect(loaded?.postgresMode).toBe("custom");
      expect(loaded?.dsn).toBe("postgres://postgres@127.0.0.1:5440/pgroast");
      expect(loaded?.backend).toBe("agy");
      expect(resolveEffectiveDsn()).toBe("postgres://postgres@127.0.0.1:5440/pgroast");

      saveUserConfig({
        version: 1,
        updatedAt: "2026-11-30T00:00:00.000Z",
        postgresMode: "zero-db",
      });
      expect(loadUserConfig()?.postgresMode).toBe("zero-db");
      expect(resolveEffectiveDsn()).not.toContain("5440");

      const agentPrompt = buildAgentOnboardingPrompt();
      expect(agentPrompt).toContain("npx pgroast@latest init --json");
      expect(agentPrompt).toContain("zero-DB");
    } finally {
      if (savedEnv.PGROAST_CONFIG_PATH === undefined) delete process.env.PGROAST_CONFIG_PATH;
      else process.env.PGROAST_CONFIG_PATH = savedEnv.PGROAST_CONFIG_PATH;
      if (savedEnv.PGROAST_DSN === undefined) delete process.env.PGROAST_DSN;
      else process.env.PGROAST_DSN = savedEnv.PGROAST_DSN;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Cloudflare Access headers, auth.json persistence & 302 login gate detection", async () => {
    const { getCfAccessHeaders, isCloudflareAccessResponse, formatCloudflareAccessError, saveAuth, loadSavedAuth } =
      await import("../src/publish.ts");
    const tmpDir = mkdtempSync(join(tmpdir(), "pgroast-cfauth-"));
    const authFile = join(tmpDir, "auth.json");
    try {
      saveAuth(
        {
          hubUrl: "https://pgroast.postgres.ai",
          token: "pgroast_pub_test1234567890",
          cfAccessClientId: "saved-cid.access",
          cfAccessClientSecret: "saved-csec",
        },
        authFile,
      );
      expect(loadSavedAuth(authFile)?.cfAccessClientId).toBe("saved-cid.access");
      expect(getCfAccessHeaders({}, authFile)).toEqual({
        "CF-Access-Client-Id": "saved-cid.access",
        "CF-Access-Client-Secret": "saved-csec",
      });
      expect(
        getCfAccessHeaders(
          {
            CF_ACCESS_CLIENT_ID: "cid-123",
            CF_ACCESS_CLIENT_SECRET: "csec-456",
            CF_ACCESS_JWT: "jwt-789",
          },
          authFile,
        ),
      ).toEqual({
        "CF-Access-Client-Id": "cid-123",
        "CF-Access-Client-Secret": "csec-456",
        "cf-access-jwt-assertion": "jwt-789",
      });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }

    const cfRedirect = new Response("<html><title>Sign in · Cloudflare Access</title></html>", {
      status: 302,
      headers: {
        location: "https://postgres-ai.cloudflareaccess.com/cdn-cgi/access/login/pgroast.postgres.ai",
        "www-authenticate": 'Cloudflare-Access resource_metadata="https://pgroast.postgres.ai/.well-known/..."',
      },
    });
    expect(isCloudflareAccessResponse(cfRedirect)).toBe(true);
    expect(isCloudflareAccessResponse(new Response('{"ok":true}', { status: 200 }))).toBe(false);
    expect(formatCloudflareAccessError("https://pgroast.postgres.ai")).toContain("--cf-client-id");
  });

  test("Cursor CLI backend driver, JSON parser, backend auto-detection, and pgroast.dev default hub", async () => {
    const {
      CURSOR_DEFAULT,
      OPENCODE_DEFAULT,
      cursorArgs,
      opencodeArgs,
      parseCursorJson,
      parseOpenCodeStream,
      pickBackend,
      modelsFromEnv,
    } = await import("../src/roast/llm.ts");
    const { DEFAULT_HUB_URL, ensurePublishAuth } = await import("../src/publish.ts");

    expect(DEFAULT_HUB_URL).toBe("https://pgroast.dev");
    expect(modelsFromEnv({}, "cursor").roaster).toBe(CURSOR_DEFAULT);
    expect(modelsFromEnv({ PGROAST_CURSOR_MODEL: "claude-4-opus" }, "cursor").roaster).toBe("claude-4-opus");
    expect(modelsFromEnv({}, "opencode").roaster).toBe(OPENCODE_DEFAULT);
    expect(modelsFromEnv({ PGROAST_OPENCODE_MODEL: "anthropic/claude-opus-4-5" }, "opencode").roaster).toBe("anthropic/claude-opus-4-5");

    // Auto-picks opencode or cursor when installed on PATH, and prefers cursor inside Cursor IDE even if claude is also installed
    expect(pickBackend(undefined, {}, (b) => (b === "opencode" ? "/usr/local/bin/opencode" : null))).toBe("opencode");
    expect(pickBackend("opencode", {}, () => null)).toBe("opencode");
    expect(pickBackend(undefined, {}, (b) => (b === "agent" ? "/usr/local/bin/agent" : null))).toBe("cursor");
    expect(pickBackend(undefined, {}, (b) => (b === "cursor-agent" ? "/usr/local/bin/cursor-agent" : null))).toBe("cursor");
    expect(
      pickBackend(undefined, { CURSOR_TRACE_ID: "trace-1" }, (b) =>
        b === "claude" ? "/usr/local/bin/claude" : b === "agent" ? "/usr/local/bin/agent" : null,
      ),
    ).toBe("cursor");
    expect(() => pickBackend(undefined, { CURSOR_TRACE_ID: "trace-1" }, () => null)).toThrow(/pgroast@latest prepare/);
    expect(pickBackend("cursor", {}, () => null)).toBe("cursor");

    // OpenCode args + JSONL stream parser + no-tools guard
    expect(opencodeArgs(OPENCODE_DEFAULT, "hi")).toEqual(["run", "--format", "json", "hi"]);
    expect(opencodeArgs("anthropic/claude-opus-4-5", "hi")).toEqual(["run", "--format", "json", "--model", "anthropic/claude-opus-4-5", "hi"]);
    const ocOk = parseOpenCodeStream(
      [
        JSON.stringify({ type: "step_start", timestamp: 1000, part: { type: "step-start" } }),
        JSON.stringify({ type: "text", timestamp: 1200, part: { type: "text", text: '{"ok":true}' } }),
        JSON.stringify({ type: "step_finish", timestamp: 1500, part: { type: "step-finish", cost: 0.01, tokens: { input: 50, output: 5 } } }),
      ].join("\n"),
    );
    expect(ocOk.text).toBe('{"ok":true}');
    expect(ocOk.durationMs).toBe(500);
    expect(ocOk.costUsd).toBe(0.01);
    expect(() =>
      parseOpenCodeStream(JSON.stringify({ type: "tool_use", timestamp: 1000, part: { type: "tool", tool: "bash" } })),
    ).toThrow(/used a tool/);

    // Large prompts (>60 KB) switch to stdin stub to prevent Linux E2BIG argv errors
    const bigPrompt = "x".repeat(70_000);
    const bigCursorArgs = cursorArgs(CURSOR_DEFAULT, "/tmp/empty", bigPrompt);
    expect(bigCursorArgs[bigCursorArgs.length - 1]!.length).toBeLessThan(200);
    const bigOcArgs = opencodeArgs(OPENCODE_DEFAULT, bigPrompt);
    expect(bigOcArgs[bigOcArgs.length - 1]!.length).toBeLessThan(200);

    // Zero-CLI IDE prepare prompt generator
    const { buildIdeRoastPrompt } = await import("../src/prepare.ts");
    const idePrompt = buildIdeRoastPrompt({
      cfId: 7800,
      subject: "Test CF 7800 patch",
      threadUrl: "https://www.postgresql.org/message-id/test@example.org",
      level: "light",
      flavour: "default",
      materialText: "Sample thread text",
      precedentsText: "- Prior attempt #1",
      outDirRel: "./out/cf-7800",
    });
    expect(idePrompt).toContain("CF #7800");
    expect(idePrompt).toContain('"schema_version": 2');
    expect(idePrompt).toContain("<your-actual-model-id>");
    expect(idePrompt).toContain("npx pgroast@latest publish ./out/cf-7800");
    expect(idePrompt).not.toContain("--hub https://pgroast.dev");
    const stampedPrompt = buildIdeRoastPrompt({
      cfId: 7800,
      subject: "Test CF 7800 patch",
      threadUrl: "https://www.postgresql.org/message-id/test@example.org",
      level: "light",
      flavour: "default",
      materialText: "Sample thread text",
      precedentsText: "- Prior attempt #1",
      outDirRel: "./out/cf-7800",
      modelLabel: "grok-4.7-high",
    });
    expect(stampedPrompt).toContain('"roaster": "grok-4.7-high"');
    expect(stampedPrompt).not.toContain("<your-actual-model-id>");

    // loadUserConfig auto-migrates retired pgroast.postgres.ai in ~/.pgroast/config.json to https://pgroast.dev
    const { loadUserConfig } = await import("../src/setup.ts");
    const cfgDir = mkdtempSync(join(tmpdir(), "pgroast-cfg-"));
    try {
      const cfgPath = join(cfgDir, "config.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({ version: 1, updatedAt: "2026-11-28T00:00:00Z", postgresMode: "zero-db", hubUrl: "https://pgroast.postgres.ai" }),
      );
      const loaded = loadUserConfig({ PGROAST_CONFIG_PATH: cfgPath });
      expect(loaded?.hubUrl).toBe("https://pgroast.dev");
      const rewritten = JSON.parse(readFileSync(cfgPath, "utf8")) as { hubUrl?: string };
      expect(rewritten.hubUrl).toBe("https://pgroast.dev");
    } finally {
      rmSync(cfgDir, { recursive: true, force: true });
    }

    // Args use read-only ask mode + JSON output + workspace isolation
    const defArgs = cursorArgs(CURSOR_DEFAULT, "/tmp/empty", "hello");
    expect(defArgs).toContain("--mode");
    expect(defArgs).toContain("ask");
    expect(defArgs).toContain("--output-format");
    expect(defArgs).toContain("json");
    expect(defArgs).not.toContain("--model");
    expect(cursorArgs("claude-4-opus", "/tmp/empty", "hello")).toContain("--model");

    // JSON parser handles single JSON result and rejects error payloads
    const ok = parseCursorJson(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 420,
        result: '{"ok":true}',
        usage: { inputTokens: 10, outputTokens: 5 },
      }),
    );
    expect(ok.text).toBe('{"ok":true}');
    expect(ok.durationMs).toBe(420);
    expect(() =>
      parseCursorJson(JSON.stringify({ type: "result", subtype: "error", is_error: true, result: "not logged in" })),
    ).toThrow(/cursor agent returned error/);

    // Invite code flows through header + body on cli-register
    const tmpDir = mkdtempSync(join(tmpdir(), "pgroast-inv-"));
    try {
      let seenInviteHeader = "";
      let seenInviteBody = "";
      const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        if (u.endsWith("/api/v1/health")) {
          return new Response(JSON.stringify({ ok: true, oauth: { githubConfigured: false, googleConfigured: false } }), { status: 200 });
        }
        const hdrs = (init?.headers || {}) as Record<string, string>;
        seenInviteHeader = hdrs["x-invite-secret"] || "";
        const body = JSON.parse(String(init?.body || "{}")) as { inviteCode?: string };
        seenInviteBody = body.inviteCode || "";
        return new Response(
          JSON.stringify({ token: "pgroast_pub_invite_test_123456", contributor: { handle: "kirk", name: "Kirk" } }),
          { status: 201 },
        );
      }) as typeof fetch;
      const res = await ensurePublishAuth({
        hubUrl: "https://pgroast.dev",
        handleOverride: "kirk",
        inviteCode: "team-secret-42",
        authFilePath: join(tmpDir, "auth.json"),
        fetchFn: fakeFetch,
        log: () => undefined,
      });
      expect(res.token).toBe("pgroast_pub_invite_test_123456");
      expect(seenInviteHeader).toBe("team-secret-42");
      expect(seenInviteBody).toBe("team-secret-42");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("unpublished patch banner, contradictory provisional_note suppression, and plain-text hackers-reply formatter", async () => {
    const { buildOpinionPayloadFromRoast } = await import("../src/publish.ts");
    const { formatHackersReply } = await import("../src/hackers-reply.ts");
    const fakeRoast = {
      schema_version: 2,
      generated_at: "2026-12-09T20:00:00Z",
      backend: "claude",
      roast_level: "dark",
      roast_flavour: "default",
      models: { roaster: "opus", critic: "opus", synth: "opus", brief: "opus" },
      input: { cf: { id: 5879, title: "amcheck: support for GiST", status: "Ready for Committer" }, subject: "amcheck: support for GiST", thread_url: "https://postgr.es/m/test" },
      verdict: "NEEDS-DESIGN-DISCUSSION",
      confidence: "high",
      verdict_reasoning: "Concurrent VACUUM can race with check_index_page.",
      objections: [],
      other_surviving: [],
      refuted: [],
      questions: [],
      prior_attempts: [],
      provisional_note: "The material contains no build, test or live SQL output.",
      verification: {
        gitApply: "clean",
        baseRef: "master",
        applyDetail: "clean",
        mesonCompile: "pass",
        compileDurationMs: 9000,
        compileDetail: "ok",
        testsStatus: "pass",
        testSuites: ["amcheck"],
        testsRun: 11,
        testsPassed: 11,
        testsFailed: 0,
        testDetail: "",
        liveReproStatus: "pass",
        liveReproCases: [],
        evidenceBadges: ["git apply ✓", "meson compile ✓ (9s)"],
      },
      warnings: [],
      rounds: [],
      stats: { llm_calls: 14, wall_ms: 1000 },
    } as unknown as Parameters<typeof buildOpinionPayloadFromRoast>[0];

    const payload = buildOpinionPayloadFromRoast(fakeRoast, { unpublished: true, patchRef: "salma/gist-v4" });
    expect(payload.models.unpublished).toBe("true");
    expect(payload.models.patch_ref).toBe("salma/gist-v4");
    expect(payload.summary).toContain("**[UNPUBLISHED PATCH]** (salma/gist-v4)");
    expect(payload.summary).not.toContain("*Not checked:*");

    const reply = formatHackersReply([
      {
        cfId: 6303,
        title: "refactor handling optional argument in system functions",
        status: "Ready for Committer",
        verdict: "LIKELY-REJECT",
        level: "dark",
        evidence: "git apply ✓ · meson compile ✓ (9s) · tests ✗ (0 failed)",
        url: "https://pgroast.dev/patch/6303",
      },
    ]);
    expect(reply).toContain("CF 6303 [1]:");
    expect(reply).toContain("[1] https://pgroast.dev/patch/6303");
    expect(reply).toContain("tests fail (suite error)");
    expect(reply).not.toContain("```");
    expect(reply).not.toContain("—");
    for (const ln of reply.split("\n")) {
      if (!ln.startsWith("[")) expect(ln.length).toBeLessThanOrEqual(75);
    }
  });
});
