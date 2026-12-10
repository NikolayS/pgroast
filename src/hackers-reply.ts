// pgroast hackers-reply <cf-id...> [--hub URL] [--out FILE]
//
// Builds a plain-text, 72-column wrapped summary of published PgRoast results
// ready to paste into a pgsql-hackers reply (zero Markdown, zero em-dashes,
// numbered [1], [2] links at the bottom).

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_HUB_URL } from "./publish.ts";

export interface HackersReplyItem {
  cfId: number;
  title: string;
  status: string;
  verdict: string;
  level: string;
  evidence: string;
  url: string;
}

const USAGE = `Usage: pgroast hackers-reply <cf-id...> [options]

  Fetches published roasts from https://pgroast.dev for the listed CommitFest
  patch IDs and formats a plain-text, 72-column pgsql-hackers reply with
  numbered [1], [2] links (no Markdown, no model names).

Options:
  --hub URL    Public hub URL (default: ${DEFAULT_HUB_URL})
  --out FILE   Write the plain-text reply to FILE instead of stdout
  -h, --help   Show this help`;

function shortVerdict(v: string): string {
  switch ((v || "").toUpperCase()) {
    case "NO-FUNDAMENTAL-OBJECTION":
      return "no fundamental objection";
    case "NEEDS-COMMITTER-EYES":
      return "needs committer eyes";
    case "NEEDS-DESIGN-DISCUSSION":
      return "needs design discussion";
    case "LIKELY-REJECT":
      return "likely reject";
    default:
      return "not roasted yet";
  }
}

function wrap72(text: string, indent = ""): string {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "";
  const lines: string[] = [];
  let cur = indent;
  for (const w of words) {
    if (cur.length > indent.length && cur.length + 1 + w.length > 72) {
      lines.push(cur);
      cur = indent + w;
    } else {
      cur = cur.length > indent.length ? `${cur} ${w}` : indent + w;
    }
  }
  if (cur.trim()) lines.push(cur);
  return lines.join("\n");
}

function sanitizeEvidenceForEmail(raw: string): string {
  return (raw || "")
    .replace(/✓/g, "pass")
    .replace(/✗/g, "fail")
    .replace(/⚠/g, "warn")
    .replace(/·/g, ",")
    .replace(/tests\s+fail\s+\(0 failed\)/gi, "tests fail (suite error)")
    .replace(/\s+/g, " ")
    .trim();
}

export function formatHackersReply(items: HackersReplyItem[]): string {
  const lines: string[] = [];
  const count = items.length;
  lines.push(
    wrap72(
      `Here are the requested PgRoast results (${count} CommitFest ${count === 1 ? "patch" : "patches"}). All runs are off-list and for human verification:`,
    ),
  );
  lines.push("");

  const refs: string[] = [];
  items.forEach((item, idx) => {
    const n = idx + 1;
    const shortTitle = item.title.length > 64 ? `${item.title.slice(0, 61)}...` : item.title;
    const metaParts: string[] = [];
    if (item.level) metaParts.push(`${item.level} roast`);
    metaParts.push(shortVerdict(item.verdict));
    if (item.evidence) metaParts.push(sanitizeEvidenceForEmail(item.evidence));
    lines.push(wrap72(`- CF ${item.cfId} [${n}]: ${shortTitle}`, "  ").replace(/^  - /, "- "));
    lines.push(wrap72(metaParts.join("; "), "  "));
    refs.push(`[${n}] ${item.url}`);
  });

  lines.push("");
  lines.push(
    wrap72(
      "If any finding looks wrong or outdated on a newer patch revision, reply here or use the Flag false positive button on the page so we can calibrate it.",
    ),
  );
  lines.push("");
  lines.push(...refs);
  return lines.join("\n") + "\n";
}

export async function hackersReplyMain(argv: string[], fetchFn: typeof fetch = fetch): Promise<number> {
  let hubUrl = DEFAULT_HUB_URL;
  let outFile = "";
  const cfIds: number[] = [];

  const rest = [...argv];
  while (rest.length) {
    const tok = rest.shift()!;
    if (tok === "-h" || tok === "--help") {
      console.log(USAGE);
      return 0;
    } else if (tok === "--hub") {
      hubUrl = (rest.shift() || DEFAULT_HUB_URL).trim().replace(/\/$/, "");
    } else if (tok === "--out") {
      outFile = (rest.shift() || "").trim();
    } else if (tok.startsWith("-")) {
      console.error(`pgroast hackers-reply: unknown option ${tok}`);
      return 2;
    } else {
      const m = tok.match(/(?:patch\/|cf\/|#)?(\d{3,7})\b/i);
      if (!m) {
        console.error(`pgroast hackers-reply: invalid CommitFest ID "${tok}"`);
        return 2;
      }
      const id = Number(m[1]);
      if (!cfIds.includes(id)) cfIds.push(id);
    }
  }

  if (cfIds.length === 0) {
    console.error("pgroast hackers-reply: pass one or more CommitFest patch IDs (e.g. 6303 5879 6898)");
    return 2;
  }

  const items: HackersReplyItem[] = [];
  for (const cfId of cfIds) {
    const res = await fetchFn(`${hubUrl}/api/v1/entries/${cfId}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`Could not fetch CF ${cfId} from ${hubUrl} (HTTP ${res.status})`);
    }
    const data = (await res.json()) as {
      entry?: { title?: string; status?: string; verdict?: string } | null;
      opinions?: Array<{ roast_level?: string; verdict?: string; models_json?: string; created_at?: string }>;
    };
    const ops = data.opinions || [];
    const rank: Record<string, number> = { dark: 3, medium: 2, light: 1 };
    const best = [...ops].sort(
      (a, b) =>
        (rank[(b.roast_level || "").toLowerCase()] || 0) - (rank[(a.roast_level || "").toLowerCase()] || 0) ||
        String(b.created_at || "").localeCompare(String(a.created_at || "")),
    )[0];
    let evidence = "";
    if (best?.models_json) {
      try {
        const parsed = JSON.parse(best.models_json) as { evidence?: string };
        if (typeof parsed.evidence === "string") evidence = parsed.evidence;
      } catch {
        // ignore
      }
    }
    items.push({
      cfId,
      title: data.entry?.title || `CF ${cfId}`,
      status: data.entry?.status || "",
      verdict: best?.verdict || data.entry?.verdict || "UNROASTED",
      level: best?.roast_level || "",
      evidence,
      url: `${hubUrl}/patch/${cfId}`,
    });
  }

  const text = formatHackersReply(items);
  if (outFile) {
    writeFileSync(resolve(outFile), text, "utf8");
    console.log(`Wrote plain-text pgsql-hackers reply (${items.length} patches) to ${resolve(outFile)}`);
  } else {
    process.stdout.write(text);
  }
  return 0;
}
