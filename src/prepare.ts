// pgroast prepare <cf-id|url> [--out DIR] [--level light|medium] [--flavour NAME] [--focus TEXT]
//
// Zero-CLI IDE Roast Pack builder: fetches the CommitFest patch, -hackers thread,
// latest patch diff, and matching historical Postgres precedents locally (zero LLM calls),
// and writes a single self-contained PROMPT.md so Cursor IDE, Windsurf, Claude Desktop,
// or any AI chat can produce roast.json without installing/authenticating a separate CLI.
// Then publish with `npx pgroast@latest publish <out-dir>`.

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadProposal } from "./thread/load.ts";
import { DEFAULT_OUT_ROOT } from "./thread/fetch.ts";
import {
  buildRoastProfilePrompt,
  isValidRoastFlavour,
  isValidRoastLevel,
  normalizeRoastFlavour,
  normalizeRoastLevel,
  ROAST_FLAVOUR_META,
  type RoastFlavour,
  type RoastLevel,
} from "./roast/flavours.ts";
import { renderMaterial } from "./roast/material.ts";
import { closePrecedents, renderPrecedentsForPrompt, retrievePrecedents } from "./roast/precedents.ts";
import { slugFor } from "./roast/pipeline.ts";
import { DEFAULT_HUB_URL } from "./publish.ts";

const PREPARE_USAGE = `Usage: pgroast prepare <patch> [options]

  Prepares a self-contained roast packet (PROMPT.md + proposal.json) locally with zero LLM calls,
  so Cursor IDE, Windsurf, or any AI chat can roast the patch directly and write roast.json.
  Publish the finished roast with \`npx pgroast@latest publish <out-dir>\`.

Options:
  --out DIR          Output directory (default: out/<slug>)
  --level L          light (default) or medium (includes C/H/SQL diff hunks)
  --flavour NAME     Reviewer archetype (default: House Blend)
  --model NAME       Optional model name to stamp in the JSON template (otherwise IDE fills in its real model)
  --backend NAME     Optional backend label for the JSON template (default: ide)
  --focus TEXT       Optional steering focus prompt
  --offline          Use cached archive pages only
  -h, --help         Show this help`;

function extractHeuristicQueries(subject: string, files: string[]): string[] {
  const stop = new Set([
    "the", "and", "for", "with", "from", "that", "this", "into", "when", "allow",
    "support", "add", "fix", "use", "make", "patch", "rfc", "wip", "postgres", "postgresql",
  ]);
  const words = subject
    .replace(/[^a-zA-Z0-9_]+/g, " ")
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 3 && !stop.has(w.toLowerCase()));
  const queries: string[] = [];
  if (words.length >= 2) queries.push(words.slice(0, 6).join(" "));
  if (words.length >= 4) queries.push(words.slice(2, 7).join(" "));
  const fileStems = [...new Set(files.map((f) => f.split("/").pop()?.replace(/\.[^.]+$/, "") || "").filter((s) => s.length >= 4))].slice(0, 3);
  if (fileStems.length > 0) queries.push(fileStems.join(" "));
  return queries.length > 0 ? queries : [subject.slice(0, 80) || "postgres patch"];
}

export function buildIdeRoastPrompt(opts: {
  cfId: number | null;
  subject: string;
  threadUrl: string;
  level: RoastLevel;
  flavour: RoastFlavour;
  focusPrompt?: string;
  materialText: string;
  precedentsText: string;
  outDirRel: string;
  backendLabel?: string;
  modelLabel?: string;
}): string {
  const flavSpec = ROAST_FLAVOUR_META[opts.flavour];
  const profileOverlay = buildRoastProfilePrompt(opts.level, opts.flavour, opts.focusPrompt);
  const nowIso = new Date().toISOString();
  const modelVal = opts.modelLabel?.trim() || "<your-actual-model-id>";
  const backendVal = opts.backendLabel?.trim() || "cursor";
  const cfBlock = opts.cfId
    ? `      "cf": { "id": ${opts.cfId}, "title": ${JSON.stringify(opts.subject)} },`
    : "";
  return [
    `# PgRoast IDE Review Packet — ${opts.cfId ? `CF #${opts.cfId}: ` : ""}${opts.subject}`,
    "",
    "## Your Task (Read Carefully)",
    "",
    `You are acting as a veteran PostgreSQL committer running a **${opts.level}** roast using the **${flavSpec.label}** lens (${flavSpec.shortLabel}).`,
    "Read the proposal, mailing-list thread, patch hunks, and historical Postgres precedents below.",
    `Write a single valid JSON file to \`${opts.outDirRel}/roast.json\` matching the exact schema at the bottom of this file.`,
    "",
    "## Review Rules",
    "- Focus on material engineering blockers: design flaws, concurrency/locking bugs, WAL/crash-safety hazards, pg_upgrade/catalog/ABI breaks, spec/compat issues, and unresolved objections from prior Postgres attempts.",
    "- Do NOT invent URLs or commit SHAs. Only cite URLs that appear verbatim in the thread or precedents below.",
    "- Do NOT include any local filesystem paths (`/Users/...`, `/home/...`), API keys, tokens, or cookies in `roast.json`.",
    ...(!opts.modelLabel?.trim()
      ? [
          '- In `"models"`, replace `"<your-actual-model-id>"` with the actual model you are running as (for example `"claude-opus-4-6"`, `"grok-4.7-high"`, `"gpt-5.4"`, `"gemini-2.5-pro"`), and set `"backend"` to your editor/tool (`"cursor"`, `"windsurf"`, `"claude-desktop"`, etc.).',
        ]
      : []),
    "- Pick ONE verdict from:",
    "  - `NO-FUNDAMENTAL-OBJECTION` (sound design, ready or minor nits only)",
    "  - `NEEDS-COMMITTER-EYES` (worth committing soon, specific open points to verify)",
    "  - `NEEDS-DESIGN-DISCUSSION` (real unresolved design/architecture questions)",
    "  - `LIKELY-REJECT` (fundamental flaw, duplicate of rejected precedent, or high maintenance cost vs value)",
    ...(opts.focusPrompt?.trim() ? ["", `## Extra Steering Focus`, opts.focusPrompt.trim()] : []),
    "",
    "## Reviewer Archetype Lens",
    profileOverlay || flavSpec.description,
    "",
    "## Proposal, Thread & Patch Material",
    "",
    opts.materialText,
    "",
    "## Historical Postgres Precedents (2,547-row corpus)",
    "",
    opts.precedentsText || "(No close historical precedents matched.)",
    "",
    "## Required Output: Write Valid JSON to `roast.json`",
    "",
    "Write ONLY valid JSON (no markdown fences) to `roast.json` with this exact structure:",
    "```json",
    "{",
    '  "schema_version": 2,',
    `  "generated_at": "${nowIso}",`,
    `  "backend": ${JSON.stringify(backendVal)},`,
    `  "roast_level": "${opts.level}",`,
    `  "roast_flavour": "${opts.flavour}",`,
    `  "models": { "roaster": ${JSON.stringify(modelVal)}, "critic": ${JSON.stringify(modelVal)}, "synth": ${JSON.stringify(modelVal)}, "brief": ${JSON.stringify(modelVal)} },`,
    '  "input": {',
    cfBlock,
    `    "subject": ${JSON.stringify(opts.subject)},`,
    `    "thread_url": ${JSON.stringify(opts.threadUrl)}`,
    "  },",
    '  "verdict": "NEEDS-DESIGN-DISCUSSION",',
    '  "confidence": "medium",',
    '  "verdict_reasoning": "2-4 sentence executive verdict explaining the main reason.",',
    '  "brief": {',
    `    "title": ${JSON.stringify(opts.subject)},`,
    '    "one_liner": "One sentence summarizing what the patch does.",',
    '    "problem": "Problem statement and why it matters.",',
    '    "proposed_design": "How the patch implements the change."',
    "  },",
    '  "objections": [',
    "    {",
    '      "title": "Short specific objection title",',
    '      "severity": "fatal | serious | moderate | minor",',
    '      "novelty": "new | open_in_thread | revisits_precedent",',
    '      "failure_scenario": "Concrete SQL/concurrency/crash scenario where it breaks",',
    '      "argument": "Technical explanation grounded in Postgres internals",',
    '      "author_must_show": "What proof, benchmark, or fix resolves this"',
    "    }",
    "  ],",
    '  "questions": ["Specific technical question for the patch author"],',
    '  "prior_attempts": [],',
    '  "provisional_note": "What was not locally compiled or stress-tested in this pass."',
    "}",
    "```",
    "",
    `After writing \`${opts.outDirRel}/roast.json\`, publish it to ${DEFAULT_HUB_URL} with:`,
    "```bash",
    `npx pgroast@latest publish ${opts.outDirRel}`,
    "```",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export async function prepareMain(argv: string[]): Promise<number> {
  let inputRef = "";
  let outOverride = "";
  let level: RoastLevel = "light";
  let flavour: RoastFlavour = "default";
  let focusPrompt = "";
  let modelLabel = "";
  let backendLabel = "";
  let offline = false;

  const rest = [...argv];
  while (rest.length) {
    const tok = rest.shift()!;
    if (tok === "-h" || tok === "--help") {
      console.log(PREPARE_USAGE);
      return 0;
    } else if (tok === "--out") {
      outOverride = rest.shift() || "";
    } else if (tok === "--level" || tok === "--roast-level") {
      const lv = (rest.shift() || "").toLowerCase();
      if (!isValidRoastLevel(lv)) {
        console.error(`pgroast prepare: invalid --level "${lv}" (use light or medium)`);
        return 2;
      }
      level = normalizeRoastLevel(lv);
    } else if (tok === "--flavour" || tok === "--flavor") {
      const fl = (rest.shift() || "").toLowerCase();
      if (!isValidRoastFlavour(fl)) {
        console.error(`pgroast prepare: invalid --flavour "${fl}"`);
        return 2;
      }
      flavour = normalizeRoastFlavour(fl);
    } else if (tok === "--model") {
      modelLabel = (rest.shift() || "").trim();
    } else if (tok === "--backend") {
      backendLabel = (rest.shift() || "").trim();
    } else if (tok === "--focus" || tok === "--steer") {
      focusPrompt = rest.shift() || "";
    } else if (tok === "--offline") {
      offline = true;
    } else if (tok.startsWith("-")) {
      console.error(`pgroast prepare: unknown option ${tok}`);
      return 2;
    } else if (!inputRef) {
      inputRef = tok;
    } else {
      console.error(`pgroast prepare: unexpected argument "${tok}"`);
      return 2;
    }
  }

  if (!inputRef) {
    console.error("pgroast prepare: missing CommitFest ID, URL, or message-id");
    console.error("Run 'pgroast prepare --help' for usage.");
    return 2;
  }

  try {
    console.log(`Preparing IDE roast packet for ${inputRef} (${level} / ${flavour})...`);
    const proposal = await loadProposal(inputRef, { offline, includeCode: level !== "light" });
    const outDir = resolve(outOverride || join(DEFAULT_OUT_ROOT, slugFor(proposal)));
    mkdirSync(outDir, { recursive: true });

    const mat = renderMaterial(proposal, { maxThreadChars: level === "light" ? 45_000 : 80_000 });
    const touchedFiles = [...new Set(proposal.patchProse.flatMap((pp) => pp.files))];
    const subjectText = proposal.cf?.title || proposal.thread.subject || inputRef;
    const queries = extractHeuristicQueries(subjectText, touchedFiles);
    const cutoff = new Date().toISOString().slice(0, 10);
    const prec = await retrievePrecedents({
      queries,
      before: cutoff,
      includeUndated: true,
      self: { cfId: proposal.cf?.id ?? null, messageIds: proposal.thread.messages.map((m) => m.messageId) },
      limit: 10,
      perQuery: 6,
    });
    const precedentsText = renderPrecedentsForPrompt(prec.precedents);

    const promptMd = buildIdeRoastPrompt({
      cfId: proposal.cf?.id ?? null,
      subject: subjectText,
      threadUrl: proposal.thread.threadUrl || "",
      level,
      flavour,
      focusPrompt,
      materialText: mat.text,
      precedentsText,
      outDirRel: outDir,
      ...(backendLabel ? { backendLabel } : {}),
      ...(modelLabel ? { modelLabel } : {}),
    });

    const promptPath = join(outDir, "PROMPT.md");
    const metaPath = join(outDir, "proposal.json");
    writeFileSync(promptPath, promptMd, "utf8");
    writeFileSync(
      metaPath,
      JSON.stringify(
        {
          cf: proposal.cf ?? null,
          subject: proposal.thread.subject,
          thread_url: proposal.thread.threadUrl,
          level,
          flavour,
          prepared_at: new Date().toISOString(),
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    console.log("");
    console.log(`Prepared IDE roast packet:`);
    console.log(`  Prompt:   ${promptPath}`);
    console.log(`  Metadata: ${metaPath}`);
    console.log(`  Precedents matched: ${prec.precedents.length} (${prec.backend})`);
    console.log("");
    console.log("Next steps (works in Cursor IDE, Windsurf, or any AI chat — zero extra CLI login needed):");
    console.log(`  1. Ask your IDE agent: "Read ${promptPath} and write the JSON result to ${join(outDir, "roast.json")}"`);
    console.log(`  2. Publish to ${DEFAULT_HUB_URL}:`);
    console.log(`     npx pgroast@latest publish "${outDir}"`);
    return 0;
  } finally {
    await closePrecedents();
  }
}
