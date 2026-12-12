export interface EntryItem {
  cf_id: number;
  title: string;
  status: string;
  topic?: string;
  authors: string;
  reviewers?: string;
  committer?: string;
  thread_url?: string;
  verdict: string;
  confidence?: string;
  kind?: string;
  seen_in_production?: boolean;
  workaround?: string;
  failing_summary?: string;
  commitfest_ids?: number[];
}

// Keep URLs independent of the current CommitFest until a specific one is selected.
export interface PatchFilters {
  festival: number | "active";
  status: string;
  verdict: string;
  query: string;
  role: "any" | "author" | "reviewer" | "committer";
  order: "rank" | "newest" | "oldest";
}

export function readPatchFilters(url: URL): PatchFilters {
  const params = url.searchParams;
  // A named committer often only appears after a patch has closed.
  const directory = url.pathname.startsWith("/entries") || params.get("tab") === "entries" ||
    (params.has("committer") && !params.has("status"));
  const festival = Number(params.get("commitfest"));
  const order = params.get("order");
  const role = (["author", "reviewer", "committer"] as const).find((key) => params.has(key)) ?? "any";
  return {
    festival: Number.isSafeInteger(festival) && festival > 0 ? festival : directory ? 0 : "active",
    status: params.get("status") || (directory ? "all" : "open"),
    verdict: params.get("verdict") || "all",
    query: params.get(role === "any" ? "q" : role) || "",
    role,
    order: order === "newest" || order === "oldest" ? order : "rank",
  };
}

export function patchListPath(filters: PatchFilters): string {
  const params = new URLSearchParams();
  const directory = filters.festival !== "active";
  if (filters.festival !== "active" && filters.festival > 0) params.set("commitfest", String(filters.festival));
  if (filters.status !== (directory ? "all" : "open") || (!directory && filters.role === "committer")) params.set("status", filters.status);
  if (filters.verdict !== "all") params.set("verdict", filters.verdict);
  if (filters.role !== "any") params.set(filters.role, filters.query);
  else if (filters.query) params.set("q", filters.query);
  if (filters.order !== "rank") params.set("order", filters.order);
  return (directory ? "/entries" : "/") + (params.size ? `?${params}` : "");
}

export function patchIdFromSearch(input: string): number | null {
  const match = input.trim().match(/^(?:(?:https?:\/\/)?(?:commitfest\.postgresql\.org|pgroast\.dev)\/patch\/|(?:patch|cf)\/|(?:cf\s*)?#?)?(\d{1,9})\/?(?:[?#].*)?$/i);
  return Number(match?.[1]) || null;
}

const closed = /^(?:committed|rejected|returned with feedback|withdrawn|moved to .+)$/i;
export function isClosed(entry: EntryItem): boolean {
  return closed.test(entry.status?.trim() || "");
}

export function filterPatches(entries: EntryItem[], filters: PatchFilters, festivalId: number) {
  const scope = festivalId ? entries.filter(e => e.commitfest_ids?.includes(festivalId)) : entries;
  const status = filters.status.toLowerCase();
  const q = filters.query.trim().toLowerCase();
  const id = patchIdFromSearch(q);
  const candidates = scope.filter(e => {
    if (filters.verdict !== "all" && (e.verdict || "UNROASTED") !== filters.verdict) return false;
    if (!q) return true;
    if (filters.role === "any" && id) return e.cf_id === id;
    const field = filters.role === "author" ? e.authors : filters.role === "reviewer" ? e.reviewers :
      filters.role === "committer" ? e.committer : [e.cf_id, e.title, e.authors, e.reviewers, e.committer, e.topic].join(" ");
    return (field || "").toLowerCase().includes(q);
  });
  const matches = candidates.filter(e => {
    if (status === "all") return true;
    if (status === "open") return !isClosed(e);
    if (status === "closed") return isClosed(e);
    return (e.status || "").trim().toLowerCase() === status;
  });
  if (filters.order === "newest") matches.sort((a, b) => b.cf_id - a.cf_id);
  if (filters.order === "oldest") matches.sort((a, b) => a.cf_id - b.cf_id);
  const closedCount = candidates.filter(isClosed).length;
  const roasted = scope.filter(e => e.verdict && e.verdict !== "UNROASTED").length;
  return { matches, total: scope.length, open: candidates.length - closedCount, closed: closedCount, roasted };
}

// Show the author's reasoning verbatim, before test logs and model metadata.
export function roastLead(markdown: string): string {
  const body = markdown.replace(/\r\n/g, "\n");
  const heading = /^#{1,4}\s+Verdict Reasoning\s*$/im.exec(body);
  const text = heading ? body.slice(heading.index + heading[0].length) : body;
  const paragraph = text
    .replace(/^(?:#{1,6}[ \t]|\*\*(?:Verification|Steering focus):\*\*).*$/gim, "")
    .trim().split(/\n\s*\n/, 1)[0] || "";
  if (paragraph.startsWith("```")) return "";
  if (paragraph.length <= 420) return paragraph;
  const excerpt = paragraph.slice(0, 420);
  const sentenceEnd = excerpt.lastIndexOf(". ");
  return sentenceEnd >= 120 ? excerpt.slice(0, sentenceEnd + 1) : excerpt.replace(/\s+\S*$/, "") + "…";
}
