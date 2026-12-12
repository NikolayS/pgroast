import { describe, expect, test } from "bun:test";
import {
  filterPatches, patchIdFromSearch, patchListPath, readPatchFilters, roastLead, type EntryItem,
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
  test("open by default, scoped coverage independent of search and status", () => {
    const home = read("/");
    expect(home.festival).toBe("active");
    const result = filterPatches(entries, home, 63);
    expect(result).toMatchObject({ open: 2, closed: 1, total: 3, roasted: 1 });
    expect(result.matches.map(e => e.cf_id)).toEqual([5879, 59]);
    expect(filterPatches(entries, read("/?q=heikki"), 63)).toMatchObject({ open: 1, closed: 1, total: 3, roasted: 1 });
    expect(filterPatches(entries, read("/entries"), 0).matches.length).toBe(4);
    expect(read("/?tab=entries")).toEqual(read("/entries"));
  });

  test("shareable filters round-trip including selected roles, sort and prior CommitFests", () => {
    for (const path of ["/", "/entries", "/?q=a%2Bb%26c", "/?reviewer=Heikki&order=oldest",
      "/?committer=Heikki+Linnakangas", "/?committer=Heikki&status=open",
      "/entries?commitfest=62&author=x4m&status=Ready+for+Committer&verdict=NEEDS-DESIGN-DISCUSSION"]) {
      expect(read(patchListPath(read(path)))).toEqual(read(path));
    }
    const byCommitter = read("/?committer=Heikki+Linnakangas");
    expect(byCommitter.festival).toBe(0);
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
