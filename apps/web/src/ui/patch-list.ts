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
  review?: PatchReview;
}

interface FindingCountsPreview {
  open: number;
  bug: number;
  risky: number;
  design: number;
  nitpick: number;
  reproduced: number;
  fixed: number;
}

interface ReviewPreview {
  cf_id: number;
  verdict: string;
  roast_level?: string;
  summary_preview?: string;
  revision_label?: string;
  finding_counts?: FindingCountsPreview;
  created_at: string;
}

interface PatchReview {
  finding: string;
  reviewedAt?: string;
  revision?: string;
  findingCounts?: FindingCountsPreview;
  split: boolean;
  count: number;
}

export function parseRevisionRank(label?: string): number {
  if (!label) return -1;
  const m = /^v?(\d{1,9})(?:\.(\d{1,3})(?:[^0-9]|$)|[^0-9]|$)/i.exec(label.trim());
  if (!m) return -1;
  return Number(m[1]) * 1000 + Number(m[2] || 0);
}

// Prefer the highest reviewed revision (e.g. v4 > v2), then depth and recency.
// Never pair a verdict with a different model's reasoning when multiple reviews disagree.
export function attachReviews(entries: EntryItem[], opinions: ReviewPreview[]): EntryItem[] {
  const byPatch = new Map<number, ReviewPreview[]>();
  for (const opinion of opinions) {
    const list = byPatch.get(opinion.cf_id) ?? [];
    list.push(opinion);
    byPatch.set(opinion.cf_id, list);
  }
  const depth = (r: ReviewPreview) => r.roast_level === "dark" ? 3 : r.roast_level === "medium" ? 2 : 1;
  const cmp = (a: ReviewPreview, b: ReviewPreview) =>
    parseRevisionRank(b.revision_label) - parseRevisionRank(a.revision_label) ||
    depth(b) - depth(a) ||
    b.created_at.localeCompare(a.created_at);
  return entries.map(entry => {
    const list = byPatch.get(entry.cf_id);
    if (!list?.length) return entry.review ? { ...entry, review: undefined } : entry;
    const maxRevRank = Math.max(...list.map(r => parseRevisionRank(r.revision_label)));
    const latestPool = maxRevRank >= 0 ? list.filter(r => parseRevisionRank(r.revision_label) === maxRevRank) : list;
    const sameVerdict = latestPool.filter(r => r.verdict === entry.verdict).sort(cmp);
    const primary = sameVerdict[0] ?? [...latestPool].sort(cmp)[0];
    // Keep the displayed verdict and finding preview from the SAME highest-reviewed revision!
    const syncedVerdict =
      maxRevRank >= 0 && primary?.verdict ? primary.verdict : entry.verdict;
    return { ...entry, verdict: syncedVerdict, review: {
      count: list.length,
      split: new Set(list.map(r => r.verdict).filter(Boolean)).size > 1,
      finding: findingSentence(primary?.summary_preview || ""),
      reviewedAt: primary?.created_at,
      ...(primary?.revision_label ? { revision: primary.revision_label } : {}),
      ...(primary?.finding_counts ? { findingCounts: primary.finding_counts } : {}),
    }};
  });
}

// Keep complete sentences (including qualifiers) wherever the compact API
// provides them. A period inside a version or a name is not a sentence break.
export function findingSentence(text: string): string {
  const clean = text.replace(/`/g, "").replace(/\s+/g, " ").trim();
  const end = /[.!?](?=\s+[A-Z0-9(]|$)/.exec(clean);
  if (end) return clean.slice(0, end.index + 1);
  return clean.replace(/\s+\S*…$/, "…");
}

function hasConcern(entry: EntryItem): boolean {
  return !!entry.review && (entry.verdict === "NEEDS-DESIGN-DISCUSSION" || entry.verdict === "LIKELY-REJECT");
}

function priority(entry: EntryItem) {
  // Stable ties retain the CommitFest recommendation order. These are review
  // dispositions, not estimates of the likelihood or severity of a bug.
  const history = isClosed(entry) ? 100 : 0;
  const stage = entry.status === "Ready for Committer" ? 0 : entry.status === "Waiting on Author" ? 2 : 1;
  if (!entry.review) return history + 12 + stage;
  if (hasConcern(entry)) {
    // Leave objections awaiting the author behind work ready for a reviewer.
    const discussion = entry.verdict === "NEEDS-DESIGN-DISCUSSION";
    if (stage === 2) return history + (discussion ? 5 : 4);
    return history + (discussion ? 2 : 0) + stage;
  }
  return history + (entry.verdict === "NEEDS-COMMITTER-EYES" ? 6 : 9) + stage;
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
    status: params.get("status") || (role === "committer" ? "auto" : directory ? "all" : "open"),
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
  const defaultStatus = filters.role === "committer" ? "auto" : directory ? "all" : "open";
  if (filters.status !== defaultStatus) params.set("status", filters.status);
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
  const q = filters.query.trim().toLowerCase();
  const id = patchIdFromSearch(q);
  const candidates = scope.filter(e => {
    if (filters.verdict !== "all" && (e.verdict || "UNROASTED") !== filters.verdict) return false;
    if (!q) return filters.role !== "committer" || !!e.committer?.trim();
    if (filters.role === "any" && id) return e.cf_id === id;
    const field = filters.role === "author" ? e.authors : filters.role === "reviewer" ? e.reviewers :
      filters.role === "committer" ? e.committer : [e.cf_id, e.title, e.authors, e.reviewers, e.committer, e.topic].join(" ");
    return (field || "").toLowerCase().includes(q);
  });
  const closedCount = candidates.filter(isClosed).length;
  const open = candidates.length - closedCount;
  // A committer link opens on current work, or history when there is none.
  // An explicit status always wins, including an empty Open view.
  const status = filters.status === "auto" ? (open || !closedCount ? "open" : "closed") : filters.status.toLowerCase();
  const matches = candidates.filter(e => {
    if (status === "all") return true;
    if (status === "open") return !isClosed(e);
    if (status === "closed") return isClosed(e);
    if (status === "concerns") return !isClosed(e) && hasConcern(e);
    return (e.status || "").trim().toLowerCase() === status;
  });
  if (filters.order === "newest") matches.sort((a, b) => b.cf_id - a.cf_id);
  if (filters.order === "oldest") matches.sort((a, b) => a.cf_id - b.cf_id);
  if (filters.order === "rank") matches.sort((a, b) => priority(a) - priority(b));
  const reviewed = matches.filter(e => e.review).length;
  const baseline = matches.filter(e => !e.review && e.verdict && e.verdict !== "UNROASTED").length;
  const concerns = candidates.filter(e => !isClosed(e) && hasConcern(e)).length;
  return { matches, total: matches.length, status, open, closed: closedCount, concerns, reviewed, baseline };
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
