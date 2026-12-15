import { describe, expect, test } from "bun:test";
import {
  attachReviews, filterPatches, findingSentence, patchIdFromSearch, patchListPath, readPatchFilters, roastLead, type EntryItem,
} from "../src/ui/patch-list.ts";

function read(path: string) {
  return readPatchFilters(new URL(path, "https://pgroast.dev"));
}

const base = {
  cf_id: 5879, title: "amcheck: support for GiST", authors: "Andrey Borodin (x4m)",
  status: "Ready for Committer", verdict: "NEEDS-DESIGN-DISCUSSION", commitfest_ids: [63, 62],
};
const entries: EntryItem[] = [
  base,
  { ...base, cf_id: 42, status: "Moved to different CF", committer: "Heikki Linnakangas", verdict: "" },
  { ...base, cf_id: 59, status: "Needs review", reviewers: "Heikki Linnakangas", verdict: "UNROASTED" },
  { ...base, cf_id: 25, status: "Committed", commitfest_ids: [62] },
];

describe("public patch list", () => {
  test("open by default, coverage reflects search and status without counting baseline verdicts", () => {
    const home = read("/");
    expect(home.festival).toBe("active");
    const result = filterPatches(entries, home, 63);
    expect(result).toMatchObject({ open: 2, closed: 1, total: 2, reviewed: 0, baseline: 1, concerns: 0 });
    expect(result.matches.map(e => e.cf_id)).toEqual([5879, 59]);
    expect(filterPatches(entries, read("/?q=heikki"), 63)).toMatchObject({ open: 1, closed: 1, total: 1, reviewed: 0, baseline: 0 });
    expect(filterPatches(entries, read("/entries"), 0).matches.length).toBe(4);
    expect(read("/?tab=entries")).toEqual(read("/entries"));
  });

  test("each patch counts once and the finding matches the effective verdict, depth and date", () => {
    const review = { cf_id: base.cf_id, verdict: base.verdict, roast_level: "dark", created_at: "2026-11-24" };
    const rows = attachReviews(entries, [
      { ...review, summary_preview: "Previous report." },
      { ...review, created_at: "2026-11-27", summary_preview: "A race in 19.1 can corrupt an index. See the report." },
      { ...review, created_at: "2026-11-29", roast_level: "light", summary_preview: "Thread only." },
      { ...review, created_at: "2026-12-01", verdict: "NEEDS-COMMITTER-EYES", summary_preview: "Different verdict." },
    ]);
    expect(rows[0]?.review).toEqual({ count: 4, split: true, finding: "A race in 19.1 can corrupt an index.", reviewedAt: "2026-11-27" });
    expect(entries[0]?.review).toBeUndefined();
    expect(filterPatches(rows, read("/?author=Andrey"), 63)).toMatchObject({ reviewed: 1, baseline: 0, concerns: 1, total: 2 });
    expect(findingSentence("SQL uses SELECT * FROM t. Next sentence.")).toBe("SQL uses SELECT * FROM t.");
    expect(findingSentence("The worker may read an unfinished rec…")).toBe("The worker may read an unfinished…");
  });

  test("the committer sees open concerns before closed history and can still change the order", () => {
    const author = { ...base, committer: "Heikki" };
    const objection = { ...author, cf_id: 101, verdict: "LIKELY-REJECT" };
    const samples = [
      { ...objection, cf_id: 9999, status: "Committed" },
      { ...author, cf_id: 97 }, // Baseline only.
      author, objection,
    ];
    const rows = attachReviews(samples, samples.filter(e => e.cf_id !== 97).map(e => ({ ...e, created_at: "2026-11-23" })));
    const defaultView = filterPatches(rows, read("/?committer=Heikki"), 0);
    expect(defaultView).toMatchObject({ status: "open", total: 3, reviewed: 2, closed: 1, concerns: 2 });
    expect(defaultView.matches.map(e => e.cf_id)).toEqual([101, 5879, 97]);
    const filtered = filterPatches(rows, read("/?committer=Heikki&status=all"), 0);
    expect(filtered.matches.map(e => e.cf_id)).toEqual([101, 5879, 97, 9999]);
    expect(filtered).toMatchObject({ reviewed: 3, total: 4, baseline: 1, open: 3, concerns: 2, closed: 1 });
    expect(filterPatches(rows, read("/entries?committer=Heikki&status=concerns"), 0).matches.map(e => e.cf_id)).toEqual([101, 5879]);
    expect(filterPatches(rows, read("/?committer=Heikki&status=all&order=newest"), 0).matches[0]?.cf_id).toBe(9999);
    expect(filterPatches(rows, read("/?q=notpresent"), 0)).toMatchObject({ total: 0, reviewed: 0, concerns: 0 });
  });

  test("shareable filters round-trip including selected roles, sort and prior CommitFests", () => {
    for (const path of ["/", "/entries", "/?q=a%2Bb%26c", "/?reviewer=Heikki&order=oldest",
      "/?committer=Heikki+Linnakangas", "/?committer=Heikki&status=open", "/?status=concerns", "/entries?committer=Heikki&status=all",
      "/entries?commitfest=62&author=x4m&status=Ready+for+Committer&verdict=NEEDS-DESIGN-DISCUSSION"]) {
      expect(read(patchListPath(read(path)))).toEqual(read(path));
    }
    const byCommitter = read("/?committer=Heikki+Linnakangas");
    expect(byCommitter.festival).toBe(0);
    expect(filterPatches(entries, byCommitter, 0).status).toBe("closed");
    expect(filterPatches(entries, read("/entries?committer=Heikki&status=open"), 0).matches).toHaveLength(0);
    expect(filterPatches(entries, byCommitter, 0).matches.map(e => e.cf_id)).toEqual([42]);
    expect(filterPatches(entries, read("/?reviewer=Heikki"), 63).matches.map(e => e.cf_id)).toEqual([59]);
  });

  test("combines verdict and status and sorts without mutating the source", () => {
    const result = filterPatches(entries, read("/entries?verdict=UNROASTED&order=newest"), 63);
    expect(result.matches.map(e => e.cf_id)).toEqual([59, 42]);
    expect(entries[1]!.cf_id).toBe(42);
    expect(filterPatches(entries, read("/entries?status=ready+for+committer"), 0).matches).toEqual([base]);
    expect(filterPatches(entries, read("/?status=closed"), 63).matches.map(e => e.cf_id)).toEqual([42]);
  });

  test("recognizes patch links and IDs without redirecting free text", () => {
    for (const q of ["#5879", "CF 5879", "5879", "https://commitfest.postgresql.org/patch/5879/", "https://pgroast.dev/patch/5879?view=changes"]) {
      expect(patchIdFromSearch(q)).toBe(5879);
      expect(filterPatches(entries, { ...read("/"), query: q }, 63).matches).toEqual([base]);
    }
    expect(patchIdFromSearch("BUG #19702")).toBeNull();
    expect(patchIdFromSearch("0")).toBeNull();
  });

  test("puts reasoning before tool output and bounds the collapsed excerpt", () => {
    const text = "**Verification:** logs\r\n\r\n### Verdict Reasoning\r\n\r\nA lock is missing.\r\n\r\n### Tests\r\n\r\nBuild passed";
    expect(roastLead(text)).toBe("A lock is missing.");
    expect(roastLead("**Steering focus:** Test\nA plain report.")).toBe("A plain report.");
    expect(roastLead("A complete sentence. ".repeat(60)).length).toBeLessThanOrEqual(420);
    expect(roastLead("")).toBe("");
  });
});
