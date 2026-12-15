import { attachReviews, filterPatches, findingSentence, parseRevisionRank, patchIdFromSearch, patchListPath, readPatchFilters, roastLead, type EntryItem, type PatchFilters } from "./patch-list.ts";
import { parseReportV2, renderFindingCountsPills, renderReportV2Body, type CompactCountsView } from "./report-v2-view.ts";
import { renderAboutTab } from "./about-view.ts";
import {
  AGENT_GUIDES,
  buildAgentManualCommands,
  buildAgentSetupPrompt,
  renderAgentPickerHtml,
  type AgentGuideId,
} from "./backoffice-prompt.ts";
import type { CommitfestProgressPayload } from "../db.ts";
import {
  renderActivityPulseCard,
  renderCommitfestProgressBoard,
  renderJoinCommands,
} from "./home-progress-view.ts";
import {
  renderBriefSkeleton,
  renderConnectSkeleton,
  renderDiffSkeleton,
  renderDiscussionSkeleton,
  renderListPageSkeleton,
  renderPatchOverviewSkeleton,
} from "./skeletons.ts";
import {
  API_ENDPOINTS,
  buildApiCodeSnippet,
  buildEndpointPath,
  type ApiLang,
} from "./api-docs-view.ts";
import {
  buildQuotaAgentPrompt,
  renderContributeTab,
  type CommunityCoverageData,
  type QuotaPreviewResult,
} from "./contribute-view.ts";
import {
  filterDocsFeatures,
  renderDocsFeatureCards,
  renderDocsTab,
  type DocsCategory,
} from "./docs-view.ts";
import {
  renderHackerDirectoryCards,
  renderHackerLeaderboardRows,
  renderHackerProfilePage,
  renderHackersTab,
  type HackerCfRoleFilter,
  type HackerLbKind,
  type HackerListItem,
  type HackerProfileData,
  type HackerProfileTab,
  type HackersOverviewData,
  type HackerWindow,
} from "./hackers-view.ts";

import type { StatsOverviewData } from "../stats-queries.ts";
import {
  renderListMessagesRows,
  renderListsTab,
  type MailingListMessageItem,
  type MailingListsOverviewData,
} from "./lists-view.ts";
import {
  renderStatsObservatory,
  type StatsDarkFilter,
  type StatsQueueFilter,
  type StatsSection,
} from "./stats-view.ts";
import { initVizInteractions } from "./viz-engine.ts";

type TabId = "brief" | "hackers" | "lists" | "stats" | "entries" | "opinions" | "coordination" | "connect" | "contribute" | "docs" | "about";
type MrTabId = "overview" | "discussion" | "changes";

interface MrBodyBlock {
  kind: "text" | "quote";
  content: string;
  lineCount: number;
}

interface MrAttachment {
  name: string;
  url: string;
  contentType: string;
  sizeText: string;
  isPatch: boolean;
  isNoCfbot: boolean;
}

interface MrTimelineMessage {
  index: number;
  messageId: string;
  url: string;
  from: string;
  date: string;
  subject: string;
  isAuthor: boolean;
  isThreadStarter?: boolean;
  patchRevision: string | null;
  patchCount: number;
  blocks: MrBodyBlock[];
  attachments: MrAttachment[];
}

interface MrThreadTldr {
  pitch: string;
  latestSummary: string;
  latestBy: string;
  latestDate: string;
  startedDate: string;
  daysIdle: number;
}

interface MrDiscussionData {
  cfId: number;
  threadUrl: string;
  subject: string;
  lists: string[];
  messageCount: number;
  archivePartial?: boolean;
  archiveTotalCount?: number;
  archiveWarning?: string;
  participants: Array<{ name: string; count: number; isAuthor: boolean; isThreadStarter?: boolean }>;
  revisions: Array<{ tag: string; date: string; from: string; messageIndex: number; fileCount: number }>;
  tldr?: MrThreadTldr;
  messages: MrTimelineMessage[];
  cachedAt: string;
}

interface MrDiffCommentRef {
  messageIndex: number;
  from: string;
  date: string;
  url: string;
  excerpt: string;
  matchKind: "line" | "file";
}

interface MrDiffLine {
  type: "ctx" | "add" | "del";
  oldLine: number | null;
  newLine: number | null;
  content: string;
  comments?: MrDiffCommentRef[];
}

interface MrDiffHunk {
  header: string;
  lines: MrDiffLine[];
}

interface MrDiffFile {
  oldPath: string;
  newPath: string;
  additions: number;
  deletions: number;
  hunks: MrDiffHunk[];
  mentions?: MrDiffCommentRef[];
}

interface MrDiffData {
  cfId: number;
  source: string;
  compareUrl: string;
  files: MrDiffFile[];
  totalAdditions: number;
  totalDeletions: number;
  truncated: boolean;
  matchedLineComments?: number;
  matchedFileMentions?: number;
  cachedAt: string;
}

interface PageViewsInfo {
  total: number;
  last24h: number;
  last7d: number;
  topPatches: Array<{ cf_id: number; hits: number }>;
  topReferrers: Array<{ ref_host: string; hits: number }>;
}

interface HealthInfo {
  version?: string;
  buildDate?: string;
  gitSha?: string;
  database: { version: string; database: string };
  counts: { briefs: number; entries: number; opinions: number };
  views?: { total: number; last24h: number; last7d: number };
  oauth: {
    githubConfigured: boolean;
    googleConfigured: boolean;
    devTokenMintEnabled: boolean;
    inviteConfigured?: boolean;
    openCliRegisterEnabled?: boolean;
  };
  localWorkbenchUrl: string;
}

interface BriefSummary {
  id: number;
  slug: string;
  title: string;
  commitfest_label: string;
  published_by_handle: string;
  published_by_name: string;
  created_at: string;
}

interface BriefStats {
  totals?: { total?: number; open?: number; closed?: number; roasted?: number; unroasted?: number; openRoasted?: number; openUnroasted?: number };
  verdicts?: Array<{ verdict: string; all: number; open: number }>;
  statusMatrix?: Array<{ status: string; isClosed: boolean; total: number; counts: Record<string, number> }>;
  topTopics?: Array<{ topic: string; total: number; open: number; roasted: number; clean: number; ready: number }>;
  leaderboards?: {
    authors?: Array<{ name: string; count: number }>;
    reviewers?: Array<{ name: string; count: number }>;
    committers?: Array<{ name: string; count: number }>;
  };
}

interface BriefShortlistItem {
  cf_id: number;
  title: string;
  status: string;
  authors: string;
  verdict: string;
  kind?: string;
  seen_in_production?: boolean;
  workaround?: string;
  reasons?: string[];
  experts?: Array<{ name: string }>;
  thread_url?: string;
}

interface BriefClosingItem {
  cf_id: number;
  title: string;
  status: string;
  authors: string;
  verdict: string;
  workaround?: string;
  failing_summary?: string;
  recommended_action?: string;
  reasons?: string[];
  next_step_for_author?: string;
  thread_url?: string;
}

interface BriefDetail {
  id: number;
  slug: string;
  title: string;
  commitfest_label: string;
  published_by_handle: string;
  published_by_name: string;
  created_at: string;
  stats: BriefStats;
  shortlist: BriefShortlistItem[];
  closing: BriefClosingItem[];
  entries: EntryItem[];
}

interface OpinionItem {
  id: number;
  cf_id: number;
  contributor_name: string;
  contributor_handle: string;
  contributor_provider: string;
  contributor_avatar?: string;
  backend: string;
  roast_level?: string;
  roast_flavour?: string;
  focus_prompt?: string;
  models_json: string;
  verdict: string;
  confidence: string;
  summary?: string;
  summary_preview?: string;
  revision_label?: string;
  report_json?: string;
  finding_counts?: CompactCountsView;
  created_at: string;
  entry_title?: string;
  entry_status?: string;
  entry_authors?: string;
  feedback?: { useful: number; falsePositive: number };
}

interface LiveEntryVerdictCounts {
  total: number;
  open: number;
  closed: number;
  verdicts: Record<string, number>;
}

interface HomeBootstrapData {
  generatedAt: string;
  health: HealthInfo;
  progress: CommitfestProgressPayload | null;
  briefs: BriefSummary[];
  briefDetail: BriefDetail | null;
  liveEntryCounts: LiveEntryVerdictCounts;
  coordinationCount: number;
}

interface CoordItem {
  id: number;
  cf_id: number | null;
  bug_ref: string;
  title: string;
  status: string;
  assignee_handle: string;
  assignee_name: string;
  note: string;
  updated_at: string;
}

interface PatchConsensus {
  status: "unanimous" | "single_opinion" | "majority" | "split" | "baseline_only";
  leadingVerdict: string;
  totalOpinions: number;
  uniqueReviewers: number;
  uniqueModels: number;
  breakdown: Record<string, number>;
  headline: string;
}

interface PersonProfileLink {
  raw: string;
  name: string;
  slug: string | null;
}

interface PatchPageData {
  cf_id: number;
  entry: EntryItem | null;
  opinions: OpinionItem[];
  coordination: CoordItem[];
  consensus: PatchConsensus;
  peopleLinks?: {
    authors: PersonProfileLink[];
    reviewers: PersonProfileLink[];
    committer: PersonProfileLink[];
  };
}

const state = {
  tab: "entries" as TabId,
  selectedAgentGuide: ((): AgentGuideId => {
    try {
      const saved = localStorage.getItem("pgroast_agent_guide") as AgentGuideId | null;
      if (saved && AGENT_GUIDES.some((g) => g.id === saved)) return saved;
    } catch {
      // ignore
    }
    return "claude";
  })(),
  browserConnected: null as { handle: string; name: string; provider: string } | null,
  browserConnectedLoaded: false,
  returnTab: "entries" as TabId,
  activePatchId: null as number | null,
  activePatchRev: "latest" as string,
  activeHackerSlug: null as string | null,
  hackerProfile: null as HackerProfileData | null,
  hackerProfileLoading: false,
  hackerProfileError: "",
  hackerProfileTab: "commits" as HackerProfileTab,
  hackerCfRoleFilter: "all" as HackerCfRoleFilter,
  hackersOverview: null as HackersOverviewData | null,
  hackersLoading: false,
  hackersError: "",
  hackersWindow: "PG20" as HackerWindow,
  hackersLbTab: "authors" as HackerLbKind,
  hackersLbExpanded: false,
  hackersLbLoading: false,
  hackersLbFilter: "",
  hackersRightTab: "tax" as "tax" | "subsystems",
  hackersDirectory: [] as HackerListItem[],
  hackersDirSearch: "",
  hackersDirRole: "all",
  hackersDirSort: "activity",
  docsCoverage: null as CommunityCoverageData | null,
  docsCoverageLoading: false,
  docsCategory: "all" as DocsCategory,
  docsSearch: "",
  apiEndpointId: "health",
  apiLang: "curl" as ApiLang,
  apiParams: {} as Record<string, string>,
  apiLiveStatus: "",
  apiLiveOk: null as boolean | null,
  apiLiveMeta: "",
  apiLiveBody: "",
  apiLiveLoading: false,
  quotaPreviewBackend: "claude",
  quotaPreviewStrategy: "unroasted-first",
  quotaPreviewFlavour: "auto-by-subsystem",
  quotaPreviewLevel: "medium",
  quotaPreviewLoading: false,
  quotaPreviewError: "",
  quotaPreviewResult: null as QuotaPreviewResult | null,
  listsOverview: null as MailingListsOverviewData | null,
  listsLoading: false,
  listsError: "",
  listsSelected: "all",
  listsSearch: "",
  listsAttachmentsOnly: false,
  listsMessages: [] as MailingListMessageItem[],
  mrTab: "overview" as MrTabId,
  patchLoading: false,
  patchData: null as PatchPageData | null,
  mrDiscussionLoading: false,
  mrDiscussionError: "",
  mrDiscussion: null as MrDiscussionData | null,
  mrDiffLoading: false,
  mrDiffError: "",
  mrDiff: null as MrDiffData | null,
  mrAuthorFilter: "all",
  mrDiffOnlyCommented: false,
  mrViewedFiles: new Set<string>(),
  mrOpenFiles: new Set<string>(),
  mrInitializedOpenFiles: false,
  statsLbTab: "authors" as "authors" | "reviewers" | "committers",
  statsOverview: null as StatsOverviewData | null,
  statsLoading: false,
  statsError: "",
  statsQueueFilter: "all" as StatsQueueFilter,
  statsDarkFilter: "all" as StatsDarkFilter,
  statsSection: "all" as StatsSection,
  bootLoading: true,
  health: null as HealthInfo | null,
  views: null as PageViewsInfo | null,
  progress: null as CommitfestProgressPayload | null,
  coordinationCount: 0,
  entriesLoaded: false,
  entriesLoading: false,
  opinionsLoaded: false,
  opinionsLoading: false,
  coordinationLoaded: false,
  coordinationLoading: false,
  heroJoinMode: "agent" as "agent" | "cli",
  briefs: [] as BriefSummary[],
  selectedBriefSlug: "latest",
  briefDetail: null as BriefDetail | null,
  briefSegment: "shortlist" as "shortlist" | "closing",
  shortlistFilter: "all" as "all" | "bugfix" | "feature" | "prod",
  opinions: [] as OpinionItem[],
  opSearch: "",
  opLevel: "all" as "all" | "dark" | "medium" | "light",
  opVerdict: "all",
  opModel: "all",
  opSort: "newest" as "newest" | "depth" | "critical" | "cf_desc",
  opPage: 1,
  opPageSize: 25,
  entries: [] as EntryItem[],
  filters: readPatchFilters(new URL(location.href)),
  entryLimit: 40,
  entryError: false,
  filtersOpen: false,
  coverageOpen: false,
  focusSearch: false,
  returnScroll: 0,
  coordination: [] as CoordItem[],
  mintedToken: "",
  mintedHandle: "",
  devMintError: "",
};

const VERDICT_META: Record<string, { label: string; short: string; color: string; pillClass: string }> = {
  "NO-FUNDAMENTAL-OBJECTION": { label: "No fundamental objection", short: "No objection", color: "#4cb782", pillClass: "p-ok" },
  "NEEDS-COMMITTER-EYES": { label: "Needs committer eyes", short: "Needs committer", color: "#5e6ad2", pillClass: "p-info" },
  "NEEDS-DESIGN-DISCUSSION": { label: "Needs design discussion", short: "Design discussion", color: "#e0a83c", pillClass: "p-warn" },
  "LIKELY-REJECT": { label: "Likely reject", short: "Objection", color: "#eb5757", pillClass: "p-danger" },
  UNROASTED: { label: "Not roasted", short: "Not roasted", color: "#737682", pillClass: "" },
};

function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeHttpUrl(raw: unknown): string {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.protocol === "http:" || u.protocol === "https:") {
      if ((u.hostname === "www.postgresql.org" || u.hostname === "postgresql.org") && u.pathname.startsWith("/message-id/flat/")) {
        u.pathname = "/message-id/" + u.pathname.slice("/message-id/flat/".length);
      }
      return u.toString();
    }
  } catch {
    // invalid URL
  }
  return "";
}

function safeInt(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function getVerdictMeta(v: string) {
  return VERDICT_META[v || "UNROASTED"] ?? { label: v || "Not roasted", short: v || "Not roasted", color: "#737682", pillClass: "" };
}

function verdictPill(v: string): string {
  const m = getVerdictMeta(v);
  return `<span class="pill ${m.pillClass}">${esc(m.label)}</span>`;
}

function verdictDot(v: string): string {
  const m = getVerdictMeta(v);
  return `<span class="dot" style="background:${m.color}" title="${esc(m.label)}"></span>`;
}

const CHEVRON_SVG = `<svg class="issue-chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>`;

function renderSvgDonut(segments: Array<{ label: string; value: number; color: string }>): string {
  const total = segments.reduce((acc, s) => acc + s.value, 0);
  if (total === 0) return "";
  const cx = 60;
  const cy = 60;
  const r = 44;
  const sw = 13;
  let startDeg = 0;
  const arcs = segments
    .filter((s) => s.value > 0)
    .map((s) => {
      const frac = s.value / total;
      const sweepDeg = frac * 360;
      const curStart = startDeg;
      startDeg += sweepDeg;
      if (frac >= 0.9999) {
        return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${s.color}" stroke-width="${sw}"><title>${esc(s.label)}: ${s.value}</title></circle>`;
      }
      const a0 = ((curStart - 90) * Math.PI) / 180;
      const a1 = ((curStart + sweepDeg - 90) * Math.PI) / 180;
      const x1 = cx + r * Math.cos(a0);
      const y1 = cy + r * Math.sin(a0);
      const x2 = cx + r * Math.cos(a1);
      const y2 = cy + r * Math.sin(a1);
      const largeArc = sweepDeg > 180 ? 1 : 0;
      return `<path d="M ${x1.toFixed(3)} ${y1.toFixed(3)} A ${r} ${r} 0 ${largeArc} 1 ${x2.toFixed(3)} ${y2.toFixed(3)}" fill="none" stroke="${s.color}" stroke-width="${sw}" stroke-linecap="butt"><title>${esc(s.label)}: ${s.value}</title></path>`;
    })
    .join("");
  return `
    <svg viewBox="0 0 120 120" width="112" height="112" style="flex-shrink:0;" aria-label="Verdict distribution">
      <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="rgba(128,128,128,0.16)" stroke-width="${sw}" />
      ${arcs}
      <text x="${cx}" y="57" text-anchor="middle" fill="currentColor" font-size="18" font-weight="600">${total}</text>
      <text x="${cx}" y="71" text-anchor="middle" fill="var(--dim)" font-size="9.5">entries</text>
    </svg>
  `;
}

let inflightApiCount = 0;
let topBarShowTimer: ReturnType<typeof setTimeout> | null = null;

function ensureTopLoadingBar(): HTMLElement {
  let bar = document.getElementById("top-loading-bar");
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "top-loading-bar";
    bar.setAttribute("aria-hidden", "true");
    document.body.appendChild(bar);
  }
  return bar;
}

function beginTopProgress(): void {
  inflightApiCount++;
  if (inflightApiCount === 1) {
    const bar = ensureTopLoadingBar();
    if (topBarShowTimer) clearTimeout(topBarShowTimer);
    // Avoid flash on < 30ms local/cached hits; show immediately for any real network wait
    topBarShowTimer = setTimeout(() => {
      topBarShowTimer = null;
      if (inflightApiCount > 0) bar.classList.add("is-active");
    }, 30);
  }
}

function endTopProgress(): void {
  inflightApiCount = Math.max(0, inflightApiCount - 1);
  if (inflightApiCount === 0) {
    if (topBarShowTimer) {
      clearTimeout(topBarShowTimer);
      topBarShowTimer = null;
    }
    document.getElementById("top-loading-bar")?.classList.remove("is-active");
  }
}

async function api<T>(url: string, init?: RequestInit, opts?: { silent?: boolean }): Promise<T> {
  const showBar = !opts?.silent;
  if (showBar) beginTopProgress();
  try {
    const mergedHeaders = { "Content-Type": "application/json", ...(init?.headers || {}) };
    const res = await fetch(url, { ...init, headers: mergedHeaders });
    const data = (await res.json()) as T & { error?: string };
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  } finally {
    if (showBar) endTopProgress();
  }
}

function getLocalBackofficeUrl(cfId?: number | null): string {
  const base = (safeHttpUrl(state.health?.localWorkbenchUrl) || "http://127.0.0.1:3432").replace(/\/$/, "");
  return cfId && cfId > 0 ? `${base}/?cf=${cfId}` : `${base}/`;
}

function copyTextWithFeedback(btn: HTMLElement, text: string, defaultLabel: string): void {
  void navigator.clipboard?.writeText(text).then(
    () => {
      btn.textContent = "Copied!";
      setTimeout(() => {
        btn.textContent = defaultLabel;
      }, 1500);
    },
    () => {
      btn.textContent = "Copy failed";
      setTimeout(() => {
        btn.textContent = defaultLabel;
      }, 1500);
    },
  );
}

function parseRouteFromLocation(): { patchId: number | null; hackerSlug: string | null; tab: TabId; mrTab: MrTabId; hash: string } {
  const u = new URL(window.location.href);
  const pathMatch = u.pathname.match(/^\/patch\/(\d+)\/?$/);
  const cfParam = Number(pathMatch?.[1] || u.searchParams.get("cf") || 0);
  const viewParam = u.searchParams.get("view");
  const mrTab: MrTabId = viewParam === "discussion" || viewParam === "changes" ? viewParam : "overview";
  if (cfParam > 0) return { patchId: cfParam, hackerSlug: null, tab: state.tab, mrTab, hash: u.hash };
  const hackerMatch = u.pathname.match(/^\/hacker\/([a-z0-9-]+)\/?$/i);
  if (hackerMatch?.[1]) {
    return { patchId: null, hackerSlug: hackerMatch[1].toLowerCase(), tab: "hackers", mrTab: "overview", hash: u.hash };
  }
  const pathTabMap: Record<string, TabId> = {
    "/hackers": "hackers",
    "/lists": "lists",
    "/stats": "stats",
    "/entries": "entries",
    "/brief": "brief",
    "/roasts": "opinions",
    "/contribute": "contribute",
    "/docs": "docs",
    "/about": "about",
    "/connect": "connect",
    "/coordination": "coordination",
    "/team": "coordination",
  };
  const normPath = u.pathname.replace(/\/+$/, "").toLowerCase();
  if (normPath && pathTabMap[normPath]) {
    return { patchId: null, hackerSlug: null, tab: pathTabMap[normPath]!, mrTab: "overview", hash: u.hash };
  }
  const rawTabParam = u.searchParams.get("tab");
  const tabParam = (rawTabParam === "roasts" ? "opinions" : rawTabParam) as TabId | null;
  const validTabs: TabId[] = ["brief", "hackers", "lists", "stats", "entries", "opinions", "coordination", "connect", "contribute", "docs", "about"];
  return {
    patchId: null,
    hackerSlug: null,
    tab: tabParam && validTabs.includes(tabParam) ? tabParam : "entries",
    mrTab: "overview",
    hash: u.hash,
  };
}

async function loadMrDiscussion(cfId: number): Promise<void> {
  if (state.mrDiscussion?.cfId === cfId || state.mrDiscussionLoading) return;
  state.mrDiscussionLoading = true;
  state.mrDiscussionError = "";
  render();
  try {
    const data = await api<MrDiscussionData>(`/api/v1/entries/${cfId}/thread`);
    if (state.activePatchId !== cfId) return;
    state.mrDiscussion = data;
    state.mrDiscussionLoading = false;
    render();
  } catch (err) {
    if (state.activePatchId !== cfId) return;
    state.mrDiscussionLoading = false;
    state.mrDiscussionError = err instanceof Error ? err.message : String(err);
    render();
  }
}

async function loadMrDiff(cfId: number): Promise<void> {
  if (state.mrDiff?.cfId === cfId || state.mrDiffLoading) return;
  state.mrDiffLoading = true;
  state.mrDiffError = "";
  render();
  try {
    const data = await api<MrDiffData>(`/api/v1/entries/${cfId}/diff`);
    if (state.activePatchId !== cfId) return;
    state.mrDiff = data;
    state.mrDiffLoading = false;
    state.mrOpenFiles = new Set<string>();
    data.files.forEach((f, idx) => {
      const fp = f.newPath || f.oldPath;
      const hasComments =
        f.hunks.some((h) => h.lines.some((l) => (l.comments?.length || 0) > 0)) || (f.mentions?.length || 0) > 0;
      if (!state.mrViewedFiles.has(fp) && (idx < 5 || hasComments)) {
        state.mrOpenFiles.add(fp);
      }
    });
    state.mrInitializedOpenFiles = true;
    render();
  } catch (err) {
    if (state.activePatchId !== cfId) return;
    state.mrDiffLoading = false;
    state.mrDiffError = err instanceof Error ? err.message : String(err);
    render();
  }
}

function selectRevisionForHash(opinions: OpinionItem[], hash: string): boolean {
  const m = /^#(?:roast-(\d+)|rv2-(\d+)-[A-Za-z0-9_-]+)$/.exec(hash);
  if (!m) return false;
  const targetOpId = Number(m[1] || m[2]);
  if (!Number.isInteger(targetOpId) || targetOpId <= 0) return false;
  const op = opinions.find((o) => o.id === targetOpId);
  if (!op) return false;
  const rev = op.revision_label || parseReportV2(op.report_json)?.revision?.label || "";
  const nextRev = rev || "all";
  if (state.activePatchRev !== nextRev) {
    state.activePatchRev = nextRev;
    return true;
  }
  return false;
}

async function openPatchPage(cfId: number, pushHistory = true, initialMrTab: MrTabId = "overview", hash = ""): Promise<void> {
  if (!state.activePatchId && !state.activeHackerSlug) {
    state.returnTab = state.tab;
    state.returnScroll = window.scrollY;
  }
  state.activeHackerSlug = null;
  state.hackerProfile = null;
  state.hackerProfileLoading = false;
  state.activePatchId = cfId;
  state.activePatchRev = "latest";
  state.mrTab = initialMrTab;
  state.patchLoading = true;
  state.patchData = null;
  state.mrDiscussion = null;
  state.mrDiscussionLoading = false;
  state.mrDiscussionError = "";
  state.mrDiff = null;
  state.mrDiffLoading = false;
  state.mrDiffError = "";
  state.mrAuthorFilter = "all";
  state.mrDiffOnlyCommented = false;
  state.mrViewedFiles = new Set<string>();
  state.mrOpenFiles = new Set<string>();
  state.mrInitializedOpenFiles = false;

  if (pushHistory) {
    try {
      const qs = initialMrTab === "overview" ? "" : `?view=${encodeURIComponent(initialMrTab)}`;
      window.history.pushState({ patchId: cfId, tab: state.returnTab, mrTab: initialMrTab }, "", `/patch/${cfId}${qs}${hash}`);
    } catch {
      // ignore
    }
  }
  render();
  window.scrollTo({ top: 0 });

  if (initialMrTab === "discussion") void loadMrDiscussion(cfId);
  else if (initialMrTab === "changes") void loadMrDiff(cfId);

  try {
    const data = await api<PatchPageData>(`/api/v1/entries/${cfId}`, {
      headers: pushHistory ? { "X-PgRoast-View": "1" } : undefined,
    });
    if (state.activePatchId !== cfId) return;
    state.patchData = data;
    state.patchLoading = false;
    selectRevisionForHash(data.opinions || [], location.hash);
    const title = data.entry?.title ? `CF ${cfId}: ${data.entry.title} — PgRoast` : `CF ${cfId} — PgRoast`;
    document.title = title;
    render();
    const anchor = location.hash.match(/^#(?:roast-\d+|rv2-\d+-[A-Za-z0-9_-]+)$/)?.[0];
    if (anchor) {
      const target = document.getElementById(anchor.slice(1));
      if (target instanceof HTMLDetailsElement) target.open = true;
      target?.scrollIntoView();
    }
  } catch {
    if (state.activePatchId !== cfId) return;
    state.patchLoading = false;
    render();
  }
}

let hackerDirTimer: ReturnType<typeof setTimeout> | null = null;
const HACKERS_OVERVIEW_CACHE_TTL_MS = 60_000;
const hackersOverviewCache = new Map<HackerWindow, { data: HackersOverviewData; at: number }>();
const hackersOverviewInflight = new Map<HackerWindow, Promise<HackersOverviewData>>();

function fetchHackersOverviewWindow(win: HackerWindow, silent = false): Promise<HackersOverviewData> {
  const cached = hackersOverviewCache.get(win);
  if (cached && Date.now() - cached.at < HACKERS_OVERVIEW_CACHE_TTL_MS) {
    return Promise.resolve(cached.data);
  }
  const existing = hackersOverviewInflight.get(win);
  if (existing) return existing;
  const p = api<HackersOverviewData>(`/api/v1/hackers/overview?window=${encodeURIComponent(win)}`, undefined, { silent })
    .then((data) => {
      hackersOverviewCache.set(win, { data, at: Date.now() });
      return data;
    })
    .finally(() => {
      hackersOverviewInflight.delete(win);
    });
  hackersOverviewInflight.set(win, p);
  return p;
}

function prefetchHackersOverview(win: HackerWindow): void {
  const cached = hackersOverviewCache.get(win);
  if (cached && Date.now() - cached.at < HACKERS_OVERVIEW_CACHE_TTL_MS) return;
  void fetchHackersOverviewWindow(win, true).catch(() => {});
}

async function loadHackersOverview(win?: HackerWindow): Promise<void> {
  if (win) state.hackersWindow = win;
  const reqWin = state.hackersWindow;
  const cached = hackersOverviewCache.get(reqWin);
  if (cached && Date.now() - cached.at < HACKERS_OVERVIEW_CACHE_TTL_MS) {
    state.hackersOverview = cached.data;
    state.hackersLoading = false;
    state.hackersError = "";
    render();
    return;
  }
  state.hackersLoading = true;
  state.hackersError = "";
  render();
  beginTopProgress();
  try {
    const data = await fetchHackersOverviewWindow(reqWin, true);
    if (state.hackersWindow !== reqWin) return;
    state.hackersOverview = data;
    state.hackersLoading = false;
    render();
  } catch (err) {
    if (state.hackersWindow !== reqWin) return;
    state.hackersLoading = false;
    state.hackersError = err instanceof Error ? err.message : String(err);
    render();
  } finally {
    endTopProgress();
  }
}

async function loadHackersDirectory(updateDomOnly = false): Promise<void> {
  const qs = new URLSearchParams();
  if (state.hackersDirSearch.trim()) qs.set("search", state.hackersDirSearch.trim());
  if (state.hackersDirRole && state.hackersDirRole !== "all") qs.set("role", state.hackersDirRole);
  if (state.hackersDirSort) qs.set("sort", state.hackersDirSort);
  qs.set("limit", "60");
  const mountBefore = updateDomOnly ? document.getElementById("hacker-dir-mount") : null;
  mountBefore?.classList.add("is-updating");
  try {
    const data = await api<{ hackers: HackerListItem[] }>(`/api/v1/hackers?${qs.toString()}`);
    state.hackersDirectory = data.hackers;
    if (updateDomOnly) {
      const mount = document.getElementById("hacker-dir-mount");
      if (mount) {
        mount.innerHTML = renderHackerDirectoryCards(state.hackersDirectory);
        mount.classList.remove("is-updating");
        bindHackerClicks(mount);
        return;
      }
    }
    if (state.tab === "hackers" && !state.activeHackerSlug && !state.activePatchId) {
      render();
    }
  } catch {
    mountBefore?.classList.remove("is-updating");
  }
}

async function openHackerProfile(slug: string, pushHistory = true, year?: number): Promise<void> {
  const cleanSlug = slug.trim().toLowerCase();
  if (!cleanSlug) return;
  const switchingPerson = state.activeHackerSlug !== cleanSlug;
  if (!state.activeHackerSlug && !state.activePatchId) state.returnTab = state.tab;
  state.activePatchId = null;
  state.patchData = null;
  state.activeHackerSlug = cleanSlug;
  state.hackerProfileLoading = true;
  state.hackerProfileError = "";
  if (switchingPerson) {
    state.hackerProfile = null;
    state.hackerProfileTab = "commits";
    state.hackerCfRoleFilter = "all";
  }

  if (pushHistory && switchingPerson) {
    try {
      window.history.pushState({ hackerSlug: cleanSlug, tab: state.returnTab }, "", `/hacker/${encodeURIComponent(cleanSlug)}`);
    } catch {
      // ignore
    }
  }
  render();
  if (switchingPerson) window.scrollTo({ top: 0 });

  try {
    const qs = year ? `?year=${encodeURIComponent(String(year))}` : "";
    const data = await api<HackerProfileData>(`/api/v1/hackers/${encodeURIComponent(cleanSlug)}${qs}`, {
      headers: pushHistory && switchingPerson ? { "X-PgRoast-View": "1" } : undefined,
    });
    if (state.activeHackerSlug !== cleanSlug) return;
    state.hackerProfile = data;
    state.hackerProfileLoading = false;
    if (switchingPerson) {
      if (data.recentCommits.length > 0) state.hackerProfileTab = "commits";
      else if (data.recentReviews.length > 0) state.hackerProfileTab = "reviews";
      else if (data.commitfestEntries.length > 0) state.hackerProfileTab = "commitfest";
      else if ((data.mailingLists?.totalMessages ?? 0) > 0) state.hackerProfileTab = "lists";
      else if (data.opinions.length > 0) state.hackerProfileTab = "opinions";
      else state.hackerProfileTab = "commits";
    }
    document.title = `${data.person.name} — Postgres Hacker Profile | PgRoast`;
    render();
  } catch (err) {
    if (state.activeHackerSlug !== cleanSlug) return;
    state.hackerProfileLoading = false;
    state.hackerProfileError = err instanceof Error ? err.message : String(err);
    render();
  }
}

const fullLeaderboardCache = new Map<string, { rows: unknown[]; total: number; at: number }>();

function getCachedFullLeaderboard(win: HackerWindow, kind: HackerLbKind): { rows: unknown[]; total: number } | null {
  const hit = fullLeaderboardCache.get(`${win}|${kind}`);
  if (hit && Date.now() - hit.at < 60_000) return { rows: hit.rows, total: hit.total };
  return null;
}

async function loadFullHackerLeaderboard(win: HackerWindow, kind: HackerLbKind): Promise<void> {
  const key = `${win}|${kind}`;
  const cached = getCachedFullLeaderboard(win, kind);
  if (cached) {
    state.hackersLbLoading = false;
    if (state.tab === "hackers") render();
    return;
  }
  state.hackersLbLoading = true;
  if (state.tab === "hackers") render();
  try {
    const res = await api<{ window: HackerWindow; kind: HackerLbKind; total: number; rows: unknown[] }>(
      `/api/v1/hackers/leaderboard?window=${encodeURIComponent(win)}&kind=${encodeURIComponent(kind)}`,
    );
    fullLeaderboardCache.set(key, { rows: res.rows || [], total: Number(res.total || (res.rows || []).length), at: Date.now() });
  } catch {
    state.hackersLbExpanded = false;
  } finally {
    if (state.hackersWindow === win && state.hackersLbTab === kind) {
      state.hackersLbLoading = false;
    }
    if (state.tab === "hackers" && !state.activePatchId && !state.activeHackerSlug) render();
  }
}

async function openHackerByName(name: string): Promise<void> {
  const trimmed = name.trim();
  if (!trimmed) return;
  try {
    const res = await api<{ slug: string | null }>(`/api/v1/hackers/resolve?name=${encodeURIComponent(trimmed)}`);
    if (res.slug) {
      await openHackerProfile(res.slug, true);
      return;
    }
  } catch {
    // fallback to entries search below
  }
  jumpToEntries({ search: trimmed, verdict: "all", status: "all" });
}

async function loadDocsCoverage(force = false): Promise<void> {
  if (state.docsCoverageLoading) return;
  if (state.docsCoverage && !force) return;
  state.docsCoverageLoading = true;
  if (state.tab === "contribute") render();
  try {
    state.docsCoverage = await api<CommunityCoverageData>("/api/v1/contribute/status");
  } catch {
    // ignore transient errors
  } finally {
    state.docsCoverageLoading = false;
    if (state.tab === "contribute" && !state.activePatchId && !state.activeHackerSlug) render();
  }
}

async function loadStatsOverview(force = false): Promise<void> {
  if ((!state.hackersOverview || force) && !state.hackersLoading) {
    void loadHackersOverview();
  }
  if (state.statsLoading) return;
  if (state.statsOverview && !force) return;
  state.statsLoading = true;
  state.statsError = "";
  if (state.tab === "stats" && !state.activePatchId && !state.activeHackerSlug) render();
  try {
    state.statsOverview = await api<StatsOverviewData>("/api/v1/stats/overview");
  } catch (err) {
    state.statsError = err instanceof Error ? err.message : String(err);
  } finally {
    state.statsLoading = false;
    if (state.tab === "stats" && !state.activePatchId && !state.activeHackerSlug) render();
  }
}

async function runQuotaPreview(): Promise<void> {
  state.quotaPreviewLoading = true;
  state.quotaPreviewError = "";
  render();
  try {
    const qs = new URLSearchParams({
      backend: state.quotaPreviewBackend,
      strategy: state.quotaPreviewStrategy,
      flavour: state.quotaPreviewFlavour,
      level: state.quotaPreviewLevel,
      dry_run: "1",
    });
    const res = await api<QuotaPreviewResult & { coverage?: CommunityCoverageData }>(`/api/v1/contribute/next?${qs.toString()}`);
    state.quotaPreviewResult = {
      patch: res.patch,
      suggestedFlavour: res.suggestedFlavour,
      suggestedLevel: res.suggestedLevel,
      reason: res.reason,
      leaseExpiresAt: res.leaseExpiresAt,
    };
    if (res.coverage) state.docsCoverage = res.coverage;
  } catch (err) {
    state.quotaPreviewError = err instanceof Error ? err.message : String(err);
  } finally {
    state.quotaPreviewLoading = false;
    render();
  }
}

let listsSearchTimer: ReturnType<typeof setTimeout> | null = null;

async function loadListsOverview(): Promise<void> {
  if (state.listsLoading) return;
  state.listsLoading = true;
  state.listsError = "";
  if (state.tab === "lists") render();
  try {
    state.listsOverview = await api<MailingListsOverviewData>("/api/v1/lists/overview");
  } catch (err) {
    state.listsError = err instanceof Error ? err.message : String(err);
  } finally {
    state.listsLoading = false;
    if (state.tab === "lists" && !state.activePatchId && !state.activeHackerSlug) render();
  }
}

async function loadListsMessages(updateDomOnly = false): Promise<void> {
  const qs = new URLSearchParams({ limit: "60" });
  if (state.listsSelected && state.listsSelected !== "all") qs.set("list", state.listsSelected);
  if (state.listsSearch.trim()) qs.set("search", state.listsSearch.trim());
  if (state.listsAttachmentsOnly) qs.set("attachments", "1");
  const mountBefore = updateDomOnly ? document.getElementById("lists-messages-mount") : null;
  mountBefore?.classList.add("is-updating");
  try {
    const res = await api<{ messages: MailingListMessageItem[] }>(`/api/v1/lists/messages?${qs.toString()}`);
    state.listsMessages = res.messages;
    if (updateDomOnly) {
      const mount = document.getElementById("lists-messages-mount");
      if (mount) {
        mount.innerHTML = renderListMessagesRows(state.listsMessages);
        mount.classList.remove("is-updating");
        bindHackerClicks(mount);
        return;
      }
    }
    if (state.tab === "lists" && !state.activePatchId && !state.activeHackerSlug) render();
  } catch {
    mountBefore?.classList.remove("is-updating");
  }
}

const TAB_TITLES: Record<TabId, string> = {
  entries: "CommitFest patches",
  opinions: "Community roasts",
  brief: "CommitFest brief",
  stats: "Postgres stats",
  hackers: "Postgres hackers",
  lists: "Postgres mailing lists",
  contribute: "Contribute",
  docs: "Documentation",
  about: "About",
  connect: "Backoffice & CLI",
  coordination: "Team coordination",
};

function renderFooterDbInfo(): void {
  const health = state.health;
  const f = document.getElementById("footer-db-info");
  if (!f || !health) return;
  const ver = health.version ? `v${health.version}` : "";
  const viewTotal = safeInt(state.views?.total ?? health.views?.total ?? 0);
  const viewsPart = ` · <a class="footer-ver" href="/stats#site-traffic" id="footer-views-link">${viewTotal} view${viewTotal === 1 ? "" : "s"}</a>`;
  f.innerHTML = `<span title="PgRoast backend ${esc(ver)} · Database server ${esc(health.database.version || "PostgreSQL")}">Site totals</span> · ${safeInt(health.counts.entries).toLocaleString()} patches · ${safeInt(health.counts.opinions).toLocaleString()} reviews${viewsPart}`;
  document.getElementById("footer-views-link")?.addEventListener("click", (ev) => {
    ev.preventDefault();
    navigateToTab("stats", true, "#site-traffic");
  });
}

function readEmbeddedBootstrap(): HomeBootstrapData | null {
  try {
    const el = document.getElementById("pgroast-bootstrap");
    const raw = el?.textContent?.trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as HomeBootstrapData;
    if (!parsed || typeof parsed !== "object" || !parsed.health) return null;
    // Ignore stale bootstrap older than 10 minutes
    if (parsed.generatedAt) {
      const ageMs = Date.now() - Date.parse(parsed.generatedAt);
      if (Number.isFinite(ageMs) && ageMs > 10 * 60_000) return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function applyHomeBootstrap(boot: HomeBootstrapData): void {
  state.health = boot.health;
  state.progress = boot.progress;
  state.briefs = boot.briefs || [];
  state.briefDetail = boot.briefDetail;
  if (boot.briefDetail?.slug) {
    state.selectedBriefSlug = boot.briefDetail.slug;
  } else if (state.briefs[0]) {
    state.selectedBriefSlug = state.briefs[0].slug;
  }
  state.coordinationCount = Number(boot.coordinationCount || 0);
  renderFooterDbInfo();
}

async function loadEntries(force = false): Promise<void> {
  if (state.entriesLoading || (state.entriesLoaded && !force)) return;
  state.entriesLoading = true;
  state.entryError = false;
  if (state.tab === "entries" && !state.activePatchId && !state.activeHackerSlug) render();
  try {
    const [res] = await Promise.all([
      api<{ entries: EntryItem[] }>("/api/v1/entries?limit=2500"),
      loadOpinions(force),
    ]);
    state.entries = attachReviews(res.entries, state.opinions);
    state.entriesLoaded = true;
    state.entriesLoading = false;
    if (state.tab === "entries" && !state.activePatchId && !state.activeHackerSlug) render();
  } catch {
    state.entryError = true;
    state.entriesLoading = false;
    if (state.tab === "entries" && !state.activePatchId && !state.activeHackerSlug) render();
  }
}

let pendingOpinions: Promise<void> | undefined;
function loadOpinions(force = false): Promise<void> {
  if (pendingOpinions) return pendingOpinions;
  if (state.opinionsLoaded && !force) return Promise.resolve();
  pendingOpinions = fetchOpinions().finally(() => { pendingOpinions = undefined; });
  return pendingOpinions;
}

async function fetchOpinions(): Promise<void> {
  state.opinionsLoading = true;
  if (state.tab === "opinions" && !state.activePatchId && !state.activeHackerSlug) render();
  try {
    const reviews = new Map<number, OpinionItem>();
    let offset = 0;
    while (true) {
      const res = await api<{ opinions: OpinionItem[]; total: number }>(
        "/api/v1/opinions?limit=1000" + (offset ? `&offset=${offset}` : ""));
      const previous = reviews.size;
      for (const item of res.opinions) reviews.set(item.id, item);
      offset += res.opinions.length;
      if (offset >= res.total || res.opinions.length < 1000) break;
      if (reviews.size === previous) throw new Error("Could not load all reviews");
    }
    state.opinions = [...reviews.values()];
    if (state.entriesLoaded) state.entries = attachReviews(state.entries, state.opinions);
    state.opinionsLoaded = true;
    state.opinionsLoading = false;
    if (state.tab === "opinions" && !state.activePatchId && !state.activeHackerSlug) render();
  } catch {
    state.opinionsLoading = false;
    if (state.tab === "opinions" && !state.activePatchId && !state.activeHackerSlug) render();
  }
}

async function loadCoordination(force = false): Promise<void> {
  if (state.coordinationLoading || (state.coordinationLoaded && !force)) return;
  state.coordinationLoading = true;
  try {
    const res = await api<{ items: CoordItem[] }>("/api/v1/coordination");
    state.coordination = res.items;
    state.coordinationCount = res.items.length;
    state.coordinationLoaded = true;
    state.coordinationLoading = false;
    if (state.tab === "coordination" && !state.activePatchId && !state.activeHackerSlug) {
      render();
    }
  } catch {
    state.coordinationLoading = false;
  }
}

function ensureTabData(tab: TabId): void {
  if (tab === "entries") {
    void loadEntries();
  } else if (tab === "opinions") {
    void loadOpinions();
  } else if (tab === "coordination") {
    void loadCoordination();
  } else if (tab === "hackers") {
    if (!state.hackersOverview && !state.hackersLoading) void loadHackersOverview();
    if (state.hackersDirectory.length === 0) void loadHackersDirectory();
  } else if (tab === "lists") {
    if (!state.listsOverview && !state.listsLoading) void loadListsOverview();
    if (state.listsMessages.length === 0) void loadListsMessages();
  } else if (tab === "contribute") {
    void loadDocsCoverage();
  } else if (tab === "stats") {
    void loadStatsOverview();
  }
}

function navigateToTab(tab: TabId, pushHistory = true, hash = ""): void {
  state.activePatchId = null;
  state.patchData = null;
  state.patchLoading = false;
  state.activeHackerSlug = null;
  state.hackerProfile = null;
  state.hackerProfileLoading = false;
  state.tab = tab;
  document.title = `${TAB_TITLES[tab]} — PgRoast`;
  if (pushHistory) {
    try {
      const tabToPath: Record<TabId, string> = {
        brief: "/brief",
        hackers: "/hackers",
        lists: "/lists",
        stats: "/stats",
        entries: patchListPath(state.filters),
        opinions: "/roasts",
        contribute: "/contribute",
        docs: "/docs",
        about: "/about",
        connect: "/connect",
        coordination: "/coordination",
      };
      const targetUrl = (tabToPath[tab] || "/") + hash;
      window.history.pushState({ patchId: null, hackerSlug: null, tab }, "", targetUrl);
    } catch {
      // ignore
    }
  }
  render();
  ensureTabData(tab);
  if (hash) {
    const id = hash.replace(/^#/, "");
    setTimeout(() => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
  } else {
    window.scrollTo({ top: 0 });
  }
}

async function loadBriefDetail(slug: string): Promise<void> {
  if (!slug) {
    state.briefDetail = null;
    return;
  }
  state.briefDetail = await api<BriefDetail>(`/api/v1/briefs/${encodeURIComponent(slug)}?compact=1`);
}

async function loadAll(): Promise<void> {
  try {
    const route = parseRouteFromLocation();
    state.tab = route.tab;

    // 1. Home metadata arrives with the HTML, alongside the preloaded compact patch list.
    const embedded = readEmbeddedBootstrap();
    if (embedded) {
      applyHomeBootstrap(embedded);
      state.bootLoading = false;
      document.body.classList.remove("is-booting");
      if (route.patchId) {
        void openPatchPage(route.patchId, false, route.mrTab);
        return;
      }
      if (route.hackerSlug) {
        void openHackerProfile(route.hackerSlug, false);
        return;
      }
      render();
      ensureTabData(route.tab);
      if (route.hash) {
        const id = route.hash.replace(/^#/, "");
        setTimeout(() => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" }), 60);
      }
      return;
    }

    // 2. Direct /patch/:id or /hacker/:slug visit: fetch ONLY the target detail page immediately
    //    (never block on /api/v1/opinions or /api/v1/entries!); hydrate lightweight /api/v1/home in background.
    if (route.patchId) {
      state.bootLoading = false;
      document.body.classList.remove("is-booting");
      const patchPromise = openPatchPage(route.patchId, false, route.mrTab);
      void api<HomeBootstrapData>("/api/v1/home")
        .then((boot) => {
          applyHomeBootstrap(boot);
          // A direct link may finish loading the patch before the brief arrives.
          if ((state.tab === "entries" || state.tab === "brief") && !state.activePatchId && !state.activeHackerSlug) render();
          if (state.activePatchId === route.patchId && state.patchData && state.mrTab === "overview" &&
              (boot.briefDetail?.shortlist.some(p => p.cf_id === route.patchId) ||
               boot.briefDetail?.closing.some(p => p.cf_id === route.patchId))) {
            // Leave feedback drafts and an in-progress interaction untouched.
            if (document.querySelector(".op-fp-note-form:not([hidden]), .patch-grid :focus")) return;
            const expanded = Array.from(document.querySelectorAll<HTMLDetailsElement>(".opinion-card details[open]"))
              .map(el => el.closest<HTMLElement>(".opinion-card")?.id);
            render();
            for (const id of expanded) {
              if (id) document.getElementById(id)?.querySelector("details")?.setAttribute("open", "");
            }
          }
        })
        .catch(() => {});
      await patchPromise;
      return;
    }
    if (route.hackerSlug) {
      state.bootLoading = false;
      document.body.classList.remove("is-booting");
      const hackerPromise = openHackerProfile(route.hackerSlug, false);
      void api<HomeBootstrapData>("/api/v1/home")
        .then((boot) => applyHomeBootstrap(boot))
        .catch(() => {});
      await hackerPromise;
      return;
    }

    // 3. Direct non-home tab visit (e.g. /entries, /roasts, /docs, /about, /stats, /hackers, /lists, /contribute)
    if (route.tab === "about" || route.tab === "docs") {
      document.body.classList.remove("is-booting");
    }
    render();
    ensureTabData(route.tab);

    // Single lightweight home bootstrap call (fallback when #pgroast-bootstrap is absent)
    const boot = await api<HomeBootstrapData>("/api/v1/home");
    applyHomeBootstrap(boot);
    state.bootLoading = false;
    document.body.classList.remove("is-booting");
    render();
    if (route.hash) {
      const id = route.hash.replace(/^#/, "");
      setTimeout(() => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" }), 60);
    }
  } catch (err) {
    state.bootLoading = false;
    document.body.classList.remove("is-booting");
    const root = document.getElementById("web-main");
    if (root) {
      root.innerHTML = `<div class="card"><div class="empty-state">Failed to load companion data: ${esc(err instanceof Error ? err.message : String(err))}</div></div>`;
    }
  }
}

/* ---- Space Switcher (Public App <-> Personal Backoffice) ---- */
function openSpaceSwitcher(): void {
  const backdrop = document.getElementById("space-backdrop");
  const body = document.getElementById("space-sheet-body");
  const trigger = document.getElementById("web-space-btn");
  if (!backdrop || !body) return;

  const cfId = state.activePatchId;
  const backofficeHref = getLocalBackofficeUrl(cfId);
  const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || window.innerWidth < 768;

  body.innerHTML = `
    <div class="space-card is-current">
      <div class="space-card-head">
        <span class="space-card-title"><span class="space-dot" style="background:var(--ok)"></span>Public App</span>
        <span class="space-badge-here">You are here</span>
      </div>
      <p class="space-card-desc">
        Shared community hub at <code class="mono">${esc(window.location.host)}</code>. Compare multiple reviewers' roasts, build common ground on each patch, and share links.
      </p>
    </div>

    <div class="space-card is-backoffice">
      <div class="space-card-head">
        <span class="space-card-title"><span class="space-dot" style="background:var(--warn)"></span>Personal Backoffice</span>
        <span class="space-badge-local">Private · Local</span>
      </div>
      <p class="space-card-desc">
        Your private workspace on <code class="mono">${esc(getLocalBackofficeUrl().replace(/\/$/, ""))}</code>: compile Postgres, run your AI models, inspect diffs, keep private Work Items, and push sanitized roasts up here.
      </p>
      <div class="row" style="gap:8px;margin-top:2px;flex-wrap:wrap;">
        <button type="button" class="btn btn-primary" style="flex:1;" data-copy-bo-prompt="1">Copy AI Agent Install Prompt</button>
        <button type="button" class="btn btn-secondary" id="space-goto-setup-btn">View prompt &amp; token →</button>
      </div>
      <div class="row" style="gap:8px;margin-top:6px;">
        <a class="btn btn-ghost btn-sm" style="flex:1;" href="${esc(backofficeHref)}" target="_blank" rel="noopener" title="Already running bun run app:local on your machine?">
          ${cfId ? `Open CF ${cfId} locally ↗` : "Already running? Open local ↗"}
        </a>
        <button type="button" class="btn btn-ghost btn-sm" id="space-copy-local-btn">Copy local URL</button>
      </div>
      <div class="dim" style="font-size:11.5px;line-height:1.4;margin-top:4px;">
        Default path: paste the prompt into Claude Code, Codex, Cursor, or Antigravity to install &amp; start your Backoffice automatically.
      </div>
    </div>

    <div class="row" style="gap:8px;">
      <button type="button" class="btn btn-ghost" id="space-goto-docs-btn" style="flex:1;">
        Docs &amp; All Features →
      </button>
      <button type="button" class="btn btn-ghost" id="space-goto-team-btn" style="flex:1;">
        Team (${state.coordinationLoaded ? state.coordination.length : state.coordinationCount}) →
      </button>
    </div>
  `;

  body.querySelector<HTMLElement>("#space-copy-local-btn")?.addEventListener("click", (ev) => {
    copyTextWithFeedback(ev.currentTarget as HTMLElement, backofficeHref, "Copy");
  });
  body.querySelector("#space-goto-setup-btn")?.addEventListener("click", () => {
    closeSpaceSwitcher();
    navigateToTab("connect");
  });
  body.querySelector("#space-goto-docs-btn")?.addEventListener("click", () => {
    closeSpaceSwitcher();
    navigateToTab("docs");
  });
  body.querySelector("#space-goto-team-btn")?.addEventListener("click", () => {
    closeSpaceSwitcher();
    navigateToTab("coordination");
  });

  backdrop.hidden = false;
  trigger?.setAttribute("aria-expanded", "true");
  document.body.classList.add("sheet-open");
}

function closeSpaceSwitcher(): void {
  const backdrop = document.getElementById("space-backdrop");
  const trigger = document.getElementById("web-space-btn");
  if (!backdrop) return;
  backdrop.hidden = true;
  trigger?.setAttribute("aria-expanded", "false");
  document.body.classList.remove("sheet-open");
}

/* ---- Full-Fledged Patch Collaboration Page (/patch/:id) ---- */
function formatOpinionProfile(o: OpinionItem): string {
  const lv = (o.roast_level || "medium").toLowerCase();
  const fl = (o.roast_flavour || "default").toLowerCase();
  const lvLabel = lv === "dark" ? "Dark roast" : lv === "light" ? "Light roast" : "Medium roast";
  const flNames: Record<string, string> = {
    default: "House Blend",
    "edge-case-hunter": "The Edge-Case Hunter",
    "spec-lawyer": "The Spec Lawyer",
    "systems-architect": "The Systems Architect",
    "perf-hawk": "The Perf Hawk",
    "storage-skeptic": "The Storage Skeptic",
    "index-specialist": "The Index Specialist",
    "production-dba": "The Production DBA",
    // Silent fallback for legacy saved rows (never render living people's names)
    "tom-lane": "The Edge-Case Hunter",
    "peter-eisentraut": "The Spec Lawyer",
    "robert-haas": "The Systems Architect",
    "andres-freund": "The Perf Hawk",
    "heikki-linnakangas": "The Storage Skeptic",
    "bruce-momjian": "The Production DBA",
    "alexander-korotkov": "The Index Specialist",
  };
  const flLabel = flNames[fl] || fl;
  return fl === "default" ? `${lvLabel} · ${flLabel}` : `${lvLabel} · ${flLabel} (AI persona)`;
}

function formatOpinionModelSpec(backend: string, modelsJson: string): string {
  const b = (backend || "ai").toLowerCase().trim();
  if (modelsJson && modelsJson !== "{}") {
    try {
      const obj = JSON.parse(modelsJson) as Record<string, string>;
      if (obj.spec && obj.spec.trim()) return obj.spec.trim();
      const raw = (obj.critic || obj.synth || obj.roaster || "").trim();
      if (raw && raw !== "codex-default") {
        if (raw.includes("/")) return raw;
        const norm = raw.replace(/-(xhigh|high|medium|low|max|ultra)$/i, ":$1");
        if (/^(?:gpt-|o[134]|codex)/i.test(norm) || b === "codex") return `openai/${norm}`;
        if (/^(?:claude|opus|fable|mythos)/i.test(norm) || b === "claude") {
          return `anthropic/${norm.toLowerCase() === "opus" ? "claude-opus" : norm}`;
        }
        if (/^gemini/i.test(norm) || b === "agy") return `google/${norm}`;
        return `${b}/${norm}`;
      }
    } catch {
      // fallback below
    }
  }
  return b;
}

function formatModelsLabel(modelsJson: string): string {
  if (!modelsJson || modelsJson === "{}") return "";
  try {
    const obj = JSON.parse(modelsJson) as Record<string, string>;
    const vals = Object.entries(obj)
      .filter(([k, v]) => k !== "spec" && k !== "evidence" && Boolean(v))
      .map(([k, v]) => `${k}: ${v}`);
    return vals.join(" · ");
  } catch {
    return modelsJson;
  }
}

function extractOpinionEvidence(o: OpinionItem): string[] {
  if (o.models_json && o.models_json !== "{}") {
    try {
      const obj = JSON.parse(o.models_json) as Record<string, string>;
      if (obj.evidence && obj.evidence.trim()) {
        return obj.evidence
          .split(/\s*\|\s*|\s*·\s*/)
          .map((s) => s.trim())
          .filter(Boolean);
      }
    } catch {
      // ignore
    }
  }
  const lv = (o.roast_level || "light").toLowerCase();
  return lv === "light" ? ["Thread + Precedents (no code read)"] : [];
}

function renderEvidenceStrip(badges: string[]): string {
  if (!badges.length) return "";
  const normalizeBadge = (b: string): string => b.replace(/tests\s*✗\s*\(0 failed\)/i, "tests ✗ (suite error)");
  const clsFor = (b: string): string => {
    const low = b.toLowerCase();
    if (/(?:fail|crash|error|rejected|✗)/.test(low)) return "ev-err";
    if (/(?:⚠|issue_found|skipped|no code|timeout|partial)/.test(low)) return "ev-warn";
    if (/(?:passed|clean|applied|compiled|cassert|sql|live)/.test(low) && !/skipped|no code/.test(low)) return "ev-ok";
    return "ev-neutral";
  };
  return `<div class="opinion-evidence-strip" aria-label="Verification evidence">${badges
    .map(normalizeBadge)
    .map((b) => `<span class="ev-pill ${clsFor(b)}">${esc(b)}</span>`)
    .join("")}</div>`;
}

function parseOpinionUnpublished(o: OpinionItem): { unpublished: boolean; patchRef: string } {
  try {
    const m = JSON.parse(o.models_json || "{}") as Record<string, unknown>;
    if (m.unpublished === true || m.unpublished === "true") {
      return { unpublished: true, patchRef: typeof m.patch_ref === "string" ? m.patch_ref.trim() : "" };
    }
  } catch {
    // ignore
  }
  const rawSummary = o.summary ?? o.summary_preview ?? "";
  if (/^\s*(?:\*\*)?\[UNPUBLISHED PATCH\]/i.test(rawSummary)) {
    return { unpublished: true, patchRef: "" };
  }
  return { unpublished: false, patchRef: "" };
}

function getLocalOpinionVote(opinionId: number): "useful" | "false_positive" | null {
  try {
    const v = localStorage.getItem(`pgroast-op-vote-${opinionId}`);
    return v === "useful" || v === "false_positive" ? v : null;
  } catch {
    return null;
  }
}

function cleanVerifySnippet(raw: string): string {
  let s = (raw || "").trim();
  // Strip local temp directory prefixes from psql error paths (e.g. /var/folders/.../pgroast-darkpg-xxx/case-2.sql -> case-2.sql)
  s = s.replace(/(?:\/private)?\/var\/folders\/[^\s:"]+\/pgroast-darkpg-[^\s/":]+\//g, "");
  s = s.replace(/\/tmp\/pgroast-darkpg-[^\s/":]+\//g, "");
  // Collapse ugly flattened psql horizontal divider bars (--------+--------)
  s = s.replace(/\s*-{6,}(?:\+-{6,})*\s*/g, " | ");
  s = s.replace(/\s*\|\s*(?=\|\s*|$)/g, "").replace(/^\|\s*/, "").trim();
  return s;
}

function formatInlineMd(escaped: string): string {
  let out = escaped;
  // Safe links [label](https://...)
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => {
    return `<a href="${url}" target="_blank" rel="noopener">${label}</a>`;
  });
  // Inline code (with semantic pills for verification status tokens)
  out = out.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    const low = code.trim().toLowerCase();
    if (low === "[pass]" || low === "pass" || low === "clean" || low === "applied") {
      return `<span class="op-st op-st-ok mono">${code.replace(/^\[|\]$/g, "")}</span>`;
    }
    if (low === "[error]" || low === "[fail]" || low === "[crash]" || low === "error" || low === "fail" || low === "crash") {
      return `<span class="op-st op-st-err mono">${code.replace(/^\[|\]$/g, "")}</span>`;
    }
    if (low === "[timeout]" || low === "timeout" || low === "issue_found" || low === "[issue_found]" || low === "skipped") {
      return `<span class="op-st op-st-warn mono">${code.replace(/^\[|\]$/g, "")}</span>`;
    }
    if (code.length > 78) {
      return `<pre class="op-code op-code-inline mono"><code>${cleanVerifySnippet(code)}</code></pre>`;
    }
    return `<code class="mono">${code}</code>`;
  });
  // Bold
  out = out.replace(/\*\*([^*\n]+)\*\*/g, `<strong>$1</strong>`);
  // Italic
  out = out.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, `$1<em>$2</em>`);
  return out;
}

function formatListItemHtml(item: string): string {
  // Split trailing "— Output: `...`" or "— Error: `...`" onto its own clean code block
  const m = item.match(/^(.+?)\s+[—-]\s+(Output|Error):\s+`([^`\n]+)`\s*$/);
  if (m) {
    const head = m[1]!;
    const kind = m[2]!;
    const snippet = cleanVerifySnippet(m[3]!);
    const isErr = kind === "Error";
    return `${formatInlineMd(esc(head))}<pre class="op-case-pre ${isErr ? "is-err" : ""} mono"><span class="op-case-pre-lbl">${kind}</span><code>${esc(snippet)}</code></pre>`;
  }
  return formatInlineMd(esc(item));
}

function renderOpinionMarkdown(raw: string): string {
  const text = (raw || "").trim();
  if (!text) return `<p class="muted">No summary text included.</p>`;
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: string[] = [];
  let inCode = false;
  let codeLines: string[] = [];
  let listType: "ul" | "ol" | null = null;
  let listItems: Array<{ text: string; nested: boolean }> = [];
  let paraLines: string[] = [];

  const flushPara = () => {
    if (paraLines.length === 0) return;
    blocks.push(`<p>${paraLines.map((l) => formatInlineMd(esc(l))).join("<br/>")}</p>`);
    paraLines = [];
  };
  const flushList = () => {
    if (!listType || listItems.length === 0) return;
    const htmlParts: string[] = [];
    let i = 0;
    while (i < listItems.length) {
      const cur = listItems[i]!;
      const nestedKids: string[] = [];
      i++;
      while (i < listItems.length && listItems[i]!.nested && !cur.nested) {
        nestedKids.push(`<li>${formatListItemHtml(listItems[i]!.text)}</li>`);
        i++;
      }
      const subHtml = nestedKids.length > 0 ? `<ul class="op-sublist">${nestedKids.join("")}</ul>` : "";
      htmlParts.push(`<li${cur.nested ? ' class="op-sub-orphan"' : ""}>${formatListItemHtml(cur.text)}${subHtml}</li>`);
    }
    blocks.push(`<${listType}>${htmlParts.join("")}</${listType}>`);
    listType = null;
    listItems = [];
  };

  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      flushPara();
      flushList();
      if (inCode) {
        blocks.push(`<pre class="op-code mono"><code>${esc(codeLines.join("\n"))}</code></pre>`);
        codeLines = [];
        inCode = false;
      } else {
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) {
      flushPara();
      flushList();
      continue;
    }
    const hMatch = trimmed.match(/^(#{2,4})\s+(.+)$/);
    if (hMatch) {
      flushPara();
      flushList();
      const tag = hMatch[1]!.length <= 3 ? "h4" : "h5";
      blocks.push(`<${tag} class="op-h">${formatInlineMd(esc(hMatch[2]!))}</${tag}>`);
      continue;
    }
    const ulMatch = line.match(/^(\s*)[-*]\s+(.+)$/);
    if (ulMatch) {
      flushPara();
      if (listType && listType !== "ul") flushList();
      listType = "ul";
      listItems.push({ text: ulMatch[2]!, nested: (ulMatch[1] || "").length >= 2 });
      continue;
    }
    const olMatch = line.match(/^(\s*)\d+\.\s+(.+)$/);
    if (olMatch) {
      flushPara();
      if (listType && listType !== "ol") flushList();
      listType = "ol";
      listItems.push({ text: olMatch[2]!, nested: (olMatch[1] || "").length >= 2 });
      continue;
    }
    flushList();
    paraLines.push(trimmed);
  }
  if (inCode && codeLines.length > 0) {
    blocks.push(`<pre class="op-code mono"><code>${esc(codeLines.join("\n"))}</code></pre>`);
  }
  flushPara();
  flushList();
  return blocks.join("");
}

function summarizeOpinionPreview(md: string): string {
  const lines = (md || "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && !l.startsWith("**Verification:**"));
  const first = (lines[0] || "View patch consensus & full roast")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^[-*]\s+/, "");
  return first.length > 220 ? `${first.slice(0, 219).trimEnd()}…` : first;
}

function cleanQuoteForDisplay(raw: string): string {
  return raw
    .split("\n")
    .map((ln) => ln.replace(/^>\s?/, ""))
    .join("\n")
    .trim();
}

function quotePreviewLine(raw: string, maxLen = 84): string {
  const clean = cleanQuoteForDisplay(raw)
    .split("\n")
    .map((l) => l.replace(/^>+\s*/, "").trim())
    .find((l) => l.length > 0) || "";
  if (!clean) return "";
  return clean.length > maxLen ? `${clean.slice(0, maxLen).trimEnd()}…` : clean;
}

function renderMrDiscussionTab(cfId: number, backofficeHref: string): string {
  if (state.mrDiscussionLoading) {
    return renderDiscussionSkeleton();
  }
  if (state.mrDiscussionError) {
    return `
      <div class="card">
        <div class="empty-state">
          <div style="font-weight:600;color:var(--text);margin-bottom:6px;">Could not load -hackers discussion</div>
          <div class="muted" style="margin-bottom:12px;">${esc(state.mrDiscussionError)}</div>
          <div class="row" style="justify-content:center;gap:8px;">
            <button type="button" class="btn btn-secondary" id="mr-retry-thread-btn">Retry</button>
            <a class="btn btn-primary" href="https://commitfest.postgresql.org/patch/${cfId}/" target="_blank" rel="noopener">Open on CommitFest ↗</a>
          </div>
        </div>
      </div>
    `;
  }
  const disc = state.mrDiscussion;
  if (!disc || disc.messages.length === 0) {
    return `<div class="card"><div class="empty-state">No messages found on this thread yet.</div></div>`;
  }

  const tldr = disc.tldr;
  const visibleMessages =
    state.mrAuthorFilter && state.mrAuthorFilter !== "all"
      ? disc.messages.filter((m) => m.from === state.mrAuthorFilter)
      : disc.messages;
  const hasLongQuotes = visibleMessages.some((m) => m.blocks.some((b) => b.kind === "quote" && b.lineCount > 6));

  const firstMsgIndex = disc.messages[0]?.index ?? 1;
  const latestMsgIndex = disc.messages[disc.messages.length - 1]?.index ?? disc.messages.length;
  const cleanParticipantName = (name: string) => name.trim().replace(/^"(.*)"$/, "$1").trim() || name;

  return `
    ${
      disc.archivePartial || disc.archiveWarning
        ? `
      <div class="rv2-archive-notice" role="status">
        <strong>Partial archive data:</strong> ${esc(disc.archiveWarning || `Showing ${disc.messageCount} loaded message(s).`)}
        ${safeHttpUrl(disc.threadUrl) ? ` <a href="${esc(safeHttpUrl(disc.threadUrl))}" target="_blank" rel="noopener">Open full thread on postgresql.org ↗</a>` : ""}
      </div>`
        : ""
    }
    ${
      tldr
        ? `
      <section class="mr-tldr-card" aria-label="Thread summary and history">
        <div class="mr-tldr-head">
          <strong style="font-size:13px;">Thread TL;DR &amp; Patch History</strong>
          <span class="mono dim" style="font-size:11.5px;">
            ${tldr.startedDate ? `Started ${esc(tldr.startedDate)}` : ""}
            ${tldr.latestDate ? ` · Last active ${esc(tldr.latestDate)} (${tldr.daysIdle === 0 ? "today" : `${tldr.daysIdle}d ago`})` : ""}
          </span>
        </div>
        <div class="mr-tldr-grid">
          ${
            tldr.pitch
              ? `
            <button type="button" class="mr-tldr-box mr-tldr-link" data-jump-msg="${firstMsgIndex}" title="Jump to full message #${firstMsgIndex}">
              <div class="mr-tldr-label">
                <span>${disc.messages[0]?.isAuthor ? "Opening pitch" : "Opening post"} (#${firstMsgIndex} · ${esc(cleanParticipantName(disc.messages[0]?.from || "Starter"))}${disc.messages[0]?.isThreadStarter && !disc.messages[0]?.isAuthor ? " · Thread starter" : ""})</span>
                <span class="mr-tldr-jump" aria-hidden="true">↓</span>
              </div>
              <p>${esc(tldr.pitch)}</p>
            </button>
          `
              : ""
          }
          ${
            disc.messages.length > 1 && tldr.latestSummary
              ? `
            <button type="button" class="mr-tldr-box mr-tldr-link" data-jump-msg="${latestMsgIndex}" title="Jump to full message #${latestMsgIndex}">
              <div class="mr-tldr-label">
                <span>Latest reply (#${latestMsgIndex} · ${esc(cleanParticipantName(tldr.latestBy))})</span>
                <span class="mr-tldr-jump" aria-hidden="true">↓</span>
              </div>
              <p>${esc(tldr.latestSummary)}</p>
            </button>
          `
              : ""
          }
        </div>
        ${
          disc.revisions.length > 0
            ? `
          <div class="mr-rev-strip" aria-label="Patch revision history">
            <span class="dim" style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:0.04em;">Revisions:</span>
            ${disc.revisions
              .map(
                (r, idx) => `
              ${idx > 0 ? `<span class="dim">→</span>` : ""}
              <button type="button" class="chip" data-jump-msg="${r.messageIndex}" title="Uploaded by ${esc(r.from)} (${r.fileCount} file${r.fileCount === 1 ? "" : "s"})">
                <span class="dot" style="background:var(--ok)"></span>
                <strong class="mono">${esc(r.tag)}</strong>
                <span class="dim">${esc(r.date.slice(0, 10))}</span>
              </button>
            `,
              )
              .join("")}
          </div>
        `
            : ""
        }
      </section>
    `
        : ""
    }

    <div class="mr-toolbar">
      <div class="row" style="gap:6px;">
        <span class="tag-micro"><strong>${visibleMessages.length}${visibleMessages.length !== disc.messageCount ? `/${disc.messageCount}` : ""}</strong> messages</span>
        <span class="tag-micro"><strong>${disc.participants.length}</strong> participants</span>
        ${disc.revisions.length ? `<span class="tag-micro" style="color:var(--ok);"><strong>${disc.revisions.length}</strong> patch upload${disc.revisions.length === 1 ? "" : "s"}</span>` : ""}
      </div>
      <div class="row" style="gap:6px;">
        ${hasLongQuotes ? `<button type="button" class="btn btn-ghost btn-sm" id="mr-toggle-quotes-btn">Expand long quotes</button>` : ""}
        <button type="button" class="btn btn-secondary btn-sm" id="mr-jump-latest-btn">Latest ↓</button>
        <button type="button" class="btn btn-backoffice btn-sm" data-goto-connect="1">Reply via Backoffice →</button>
      </div>
    </div>

    ${
      disc.participants.length > 1
        ? `
      <div class="mr-participants-bar" aria-label="Filter by participant">
        <button type="button" class="chip ${state.mrAuthorFilter === "all" ? "active" : ""}" data-mr-author="all">All (${disc.messageCount})</button>
        ${disc.participants
          .slice(0, 14)
          .map(
            (p) => `
          <button type="button" class="chip ${state.mrAuthorFilter === p.name ? "active" : ""}" data-mr-author="${esc(p.name)}">
            ${esc(cleanParticipantName(p.name))}${p.isAuthor ? " · Patch Author" : p.isThreadStarter ? " · Starter" : ""} <span class="dim">(${p.count})</span>
          </button>
        `,
          )
          .join("")}
      </div>
    `
        : ""
    }

    <div class="mr-timeline" id="mr-timeline">
      ${visibleMessages
        .map((m) => {
          const initials = (m.from || "?").slice(0, 2).toUpperCase();
          const sysEvent =
            m.patchRevision && m.patchCount > 0
              ? `
            <div class="mr-sys-event">
              <span class="mr-sys-icon">↑</span>
              <span><strong>${esc(m.from)}</strong> uploaded <strong class="mono">${esc(m.patchRevision)}</strong> (${m.patchCount} patch file${m.patchCount === 1 ? "" : "s"}) · <span class="mono dim">${esc(m.date.slice(0, 10))}</span></span>
            </div>
          `
              : "";
          const bodyHtml = m.blocks
            .map((b) => {
              if (b.kind === "quote") {
                const cleaned = cleanQuoteForDisplay(b.content);
                // Short inline quotes (<= 6 lines) stay readable inline so interleaved replies make sense!
                if (b.lineCount <= 6) {
                  return `<blockquote class="mr-quote-inline">${esc(cleaned)}</blockquote>`;
                }
                const preview = quotePreviewLine(b.content);
                return `
                  <details class="mr-quote-fold">
                    <summary>
                      <span>▸ Quoted (${b.lineCount} lines)</span>
                      ${preview ? `<span class="mr-quote-preview">&ldquo;${esc(preview)}&rdquo;</span>` : ""}
                    </summary>
                    <pre class="mr-quote-pre">${esc(cleaned)}</pre>
                  </details>
                `;
              }
              return `<p class="mr-text-block">${esc(b.content)}</p>`;
            })
            .join("");
          const attHtml =
            m.attachments.length > 0
              ? `
            <div class="mr-att-row">
              ${m.attachments
                .map((a) => {
                  const safeAtt = safeHttpUrl(a.url);
                  return safeAtt
                    ? `
                <a class="mr-att-chip ${a.isPatch && !a.isNoCfbot ? "is-patch" : ""}" href="${esc(safeAtt)}" target="_blank" rel="noopener">
                  <span>${a.isPatch ? "🩹" : "📎"}</span>
                  <span class="mono">${esc(a.name)}</span>
                  ${a.sizeText ? `<span class="dim">${esc(a.sizeText)}</span>` : ""}
                </a>
              `
                    : `<span class="mr-att-chip"><span>📎</span><span class="mono">${esc(a.name)}</span></span>`;
                })
                .join("")}
            </div>
          `
              : "";
          const safeMsgUrl = safeHttpUrl(m.url);
          return `
            ${sysEvent}
            <article class="mr-msg ${m.isAuthor ? "is-author" : ""}" id="mr-msg-${m.index}">
              <div class="mr-msg-head">
                <div class="mr-msg-author">
                  <span class="mr-avatar">${esc(initials)}</span>
                  <strong style="font-size:13px;">${esc(m.from)}</strong>
                  ${m.isAuthor ? `<span class="mr-author-badge">Patch Author</span>` : m.isThreadStarter ? `<span class="mr-starter-badge">Thread Starter</span>` : ""}
                  ${m.patchRevision ? `<span class="mr-rev-badge mono">${esc(m.patchRevision)}</span>` : ""}
                </div>
                <div class="row" style="gap:8px;font-size:11.5px;">
                  <span class="mono dim">#${m.index + 1} · ${esc(m.date.slice(0, 16).replace("T", " "))} UTC</span>
                  ${safeMsgUrl ? `<a href="${esc(safeMsgUrl)}" target="_blank" rel="noopener">Archive ↗</a>` : ""}
                </div>
              </div>
              <div class="mr-msg-body">${bodyHtml || `<span class="muted">(empty body)</span>`}</div>
              ${attHtml}
            </article>
          `;
        })
        .join("")}
    </div>

    <div class="collab-cta" style="margin-top:14px;">
      <div style="font-weight:600;font-size:13.5px;">Read-only archive view</div>
      <div class="muted" style="font-size:12.5px;">
        Public discussions never auto-post to <code>pgsql-hackers</code>. Open CF ${cfId} in your local Personal Backoffice to draft a plain-text 72-column reply.
      </div>
      <div class="row" style="gap:8px;">
        <button type="button" class="btn btn-primary btn-sm" data-goto-connect="1">Set up Backoffice →</button>
        <a class="btn btn-secondary btn-sm" href="${esc(backofficeHref)}" target="_blank" rel="noopener" title="Already running bun run app:local locally?">Open locally (127.0.0.1) ↗</a>
        ${safeHttpUrl(disc.threadUrl) ? `<a class="btn btn-ghost btn-sm" href="${esc(safeHttpUrl(disc.threadUrl))}" target="_blank" rel="noopener">Original postgresql.org thread ↗</a>` : ""}
      </div>
    </div>
  `;
}

function renderMrDiffTab(cfId: number, backofficeHref: string): string {
  if (state.mrDiffLoading) {
    return renderDiffSkeleton();
  }
  if (state.mrDiffError) {
    return `
      <div class="card">
        <div class="empty-state">
          <div style="font-weight:600;color:var(--text);margin-bottom:6px;">CFBot diff unavailable</div>
          <div class="muted" style="max-width:520px;margin:0 auto 12px;">${esc(state.mrDiffError)}</div>
          <div class="row" style="justify-content:center;gap:8px;">
            <button type="button" class="btn btn-secondary" id="mr-retry-diff-btn">Retry</button>
            <a class="btn btn-primary" href="https://commitfest.postgresql.org/patch/${cfId}/" target="_blank" rel="noopener">Check patch on CommitFest ↗</a>
          </div>
        </div>
      </div>
    `;
  }
  const diff = state.mrDiff;
  if (!diff || diff.files.length === 0) {
    return `<div class="card"><div class="empty-state">No diff hunks available for CF ${cfId}.</div></div>`;
  }

  const lineCountForFile = (f: MrDiffFile) =>
    f.hunks.reduce((acc, h) => acc + h.lines.reduce((a, l) => a + (l.comments?.length || 0), 0), 0);
  const totalCommented = diff.files.filter((f) => lineCountForFile(f) > 0 || (f.mentions?.length || 0) > 0).length;
  const visibleFiles = state.mrDiffOnlyCommented
    ? diff.files.filter((f) => lineCountForFile(f) > 0 || (f.mentions?.length || 0) > 0)
    : diff.files;
  const viewedCount = diff.files.filter((f) => state.mrViewedFiles.has(f.newPath || f.oldPath)).length;
  const viewedPct = diff.files.length > 0 ? Math.round((viewedCount / diff.files.length) * 100) : 0;

  return `
    <div class="mr-toolbar">
      <div class="row" style="gap:8px;flex-wrap:wrap;">
        <span class="tag-micro"><strong>${diff.files.length}</strong> file${diff.files.length === 1 ? "" : "s"}</span>
        <span class="mono diff-stat-add">+${diff.totalAdditions}</span>
        <span class="mono diff-stat-del">-${diff.totalDeletions}</span>
        ${
          (diff.matchedLineComments || 0) + (diff.matchedFileMentions || 0) > 0
            ? `<span class="tag-micro" style="color:var(--accent-t);">💬 ${diff.matchedLineComments || 0} inline · ${diff.matchedFileMentions || 0} file mention${(diff.matchedFileMentions || 0) === 1 ? "" : "s"}</span>`
            : ""
        }
        ${diff.truncated ? `<span class="tag-micro tag-wa">Truncated for fast browsing</span>` : ""}
      </div>
      <div class="row" style="gap:6px;flex-wrap:wrap;">
        ${
          totalCommented > 0
            ? `<button type="button" class="btn ${state.mrDiffOnlyCommented ? "btn-primary" : "btn-ghost"} btn-sm" id="mr-diff-commented-btn">💬 Commented (${totalCommented})</button>`
            : ""
        }
        <button type="button" class="btn btn-ghost btn-sm" id="mr-toggle-files-btn">Collapse all</button>
        ${safeHttpUrl(diff.compareUrl) ? `<a class="btn btn-secondary btn-sm" href="${esc(safeHttpUrl(diff.compareUrl))}" target="_blank" rel="noopener">GitHub Compare ↗</a>` : ""}
        <button type="button" class="btn btn-backoffice btn-sm" data-goto-connect="1">Review via Backoffice →</button>
      </div>
    </div>

    <div class="diff-viewed-bar">
      <div class="row" style="justify-content:space-between;width:100%;font-size:12px;">
        <span class="muted">Review progress: <strong style="color:var(--text);">${viewedCount} / ${diff.files.length}</strong> files viewed</span>
        <span class="mono dim">${viewedPct}%</span>
      </div>
      <div class="diff-viewed-track"><div class="diff-viewed-fill" style="width:${viewedPct}%;"></div></div>
    </div>

    <div class="diff-file-nav" aria-label="Changed files">
      ${visibleFiles
        .map((f) => {
          const origIdx = diff.files.indexOf(f);
          const fp = f.newPath || f.oldPath;
          const shortName = fp.split("/").slice(-2).join("/");
          const cCount = lineCountForFile(f) + (f.mentions?.length || 0);
          const isViewed = state.mrViewedFiles.has(fp);
          return `
            <button type="button" class="diff-nav-pill ${isViewed ? "is-viewed" : ""}" data-jump-diff-file="${origIdx}" title="${esc(fp)}">
              ${isViewed ? `<span style="color:var(--ok);">✓</span>` : ""}
              <span class="mono">${esc(shortName)}</span>
              ${cCount > 0 ? `<span class="diff-nav-comm">💬 ${cCount}</span>` : ""}
              <span class="mono diff-stat-add">+${f.additions}</span>
            </button>
          `;
        })
        .join("")}
    </div>

    <div class="diff-files" id="mr-diff-files">
      ${visibleFiles
        .map((f, idx) => {
          const origIdx = diff.files.indexOf(f);
          const fp = f.newPath || f.oldPath;
          const isViewed = state.mrViewedFiles.has(fp);
          const lineCommentsInFile = lineCountForFile(f);
          const mentionCount = f.mentions?.length || 0;
          const isOpen = state.mrInitializedOpenFiles
            ? state.mrOpenFiles.has(fp)
            : !isViewed && (idx < 5 || lineCommentsInFile > 0 || mentionCount > 0);
          return `
        <details class="diff-file ${isViewed ? "is-viewed" : ""}" id="diff-file-${origIdx}" data-diff-fp="${esc(fp)}" ${isOpen ? "open" : ""}>
          <summary>
            <span class="diff-path">${esc(fp)}</span>
            <span class="row" style="gap:8px;flex-shrink:0;">
              ${lineCommentsInFile > 0 ? `<span class="tag-micro" style="color:var(--accent-t);">💬 ${lineCommentsInFile} inline</span>` : ""}
              ${mentionCount > 0 ? `<span class="tag-micro">💬 ${mentionCount} file</span>` : ""}
              <span class="mono diff-stat-add">+${f.additions}</span>
              <span class="mono diff-stat-del">-${f.deletions}</span>
              <label class="diff-viewed-toggle" data-viewed-wrap="1">
                <input type="checkbox" data-mark-viewed="${esc(fp)}" ${isViewed ? "checked" : ""} />
                <span>Viewed</span>
              </label>
            </span>
          </summary>
          ${
            f.mentions && f.mentions.length > 0
              ? `
            <details class="diff-file-mentions">
              <summary>💬 ${f.mentions.length} pgsql-hackers message${f.mentions.length === 1 ? "" : "s"} mention <code class="mono">${esc(fp.split("/").pop() || fp)}</code></summary>
              <div class="diff-mentions-list">
                ${f.mentions
                  .map(
                    (m) => `
                  <div class="diff-comment-card">
                    <div class="diff-comment-head">
                      <strong>${esc(m.from)}</strong>
                      <span class="mono dim">#${m.messageIndex + 1} · ${esc(m.date.slice(0, 10))}</span>
                      <button type="button" class="btn btn-ghost btn-sm" style="margin-left:auto;padding:2px 7px;font-size:11px;" data-open-disc-msg="${m.messageIndex}">View in Discussion →</button>
                    </div>
                    <div class="diff-comment-body">${esc(m.excerpt)}</div>
                  </div>
                `,
                  )
                  .join("")}
              </div>
            </details>
          `
              : ""
          }
          <div class="diff-scroll">
            <table class="diff-table">
              <tbody>
                ${f.hunks
                  .map(
                    (h) => `
                  <tr class="diff-hunk"><td colspan="3">${esc(h.header)}</td></tr>
                  ${h.lines
                    .map(
                      (ln) => `
                    <tr class="diff-${ln.type} ${ln.comments?.length ? "diff-has-comment" : ""}">
                      <td class="diff-ln">${ln.oldLine ?? ""}</td>
                      <td class="diff-ln">${ln.newLine ?? ""}</td>
                      <td class="diff-code">${ln.type === "add" ? "+" : ln.type === "del" ? "-" : " "}${esc(ln.content)}</td>
                    </tr>
                    ${
                      ln.comments && ln.comments.length > 0
                        ? `
                      <tr class="diff-inline-row">
                        <td colspan="3">
                          <div class="diff-inline-thread">
                            ${ln.comments
                              .map(
                                (c) => `
                              <div class="diff-comment-card">
                                <div class="diff-comment-head">
                                  <span class="diff-comment-badge">💬 Matched from -hackers</span>
                                  <strong>${esc(c.from)}</strong>
                                  <span class="mono dim">#${c.messageIndex + 1} · ${esc(c.date.slice(0, 10))}</span>
                                  <button type="button" class="btn btn-ghost btn-sm" style="margin-left:auto;padding:2px 7px;font-size:11px;" data-open-disc-msg="${c.messageIndex}">Read thread #${c.messageIndex + 1} →</button>
                                </div>
                                <div class="diff-comment-body">${esc(c.excerpt)}</div>
                              </div>
                            `,
                              )
                              .join("")}
                          </div>
                        </td>
                      </tr>
                    `
                        : ""
                    }
                  `,
                    )
                    .join("")}
                `,
                  )
                  .join("")}
              </tbody>
            </table>
          </div>
        </details>
      `;
        })
        .join("")}
    </div>
  `;
}

function renderPatchPage(): string {
  const cfId = state.activePatchId!;
  const slMatch = state.briefDetail?.shortlist.find((x) => x.cf_id === cfId);
  const clMatch = state.briefDetail?.closing.find((x) => x.cf_id === cfId);
  const listMatch = state.entries.find((e) => e.cf_id === cfId);
  const dbEntry = state.patchData?.entry;

  const title = dbEntry?.title || listMatch?.title || slMatch?.title || clMatch?.title || `CommitFest Patch #${cfId}`;
  const verdict = dbEntry?.verdict || listMatch?.verdict || slMatch?.verdict || clMatch?.verdict || "UNROASTED";
  const status = dbEntry?.status || listMatch?.status || slMatch?.status || clMatch?.status || "";
  const topic = dbEntry?.topic || listMatch?.topic || "";
  const authors = dbEntry?.authors || listMatch?.authors || slMatch?.authors || clMatch?.authors || "";
  const reviewers = dbEntry?.reviewers || listMatch?.reviewers || "";
  const committer = dbEntry?.committer || listMatch?.committer || "";
  const threadUrl = dbEntry?.thread_url || listMatch?.thread_url || slMatch?.thread_url || clMatch?.thread_url || "";
  const kind = dbEntry?.kind || listMatch?.kind || slMatch?.kind || "";
  const seenInProd = Boolean(dbEntry?.seen_in_production || listMatch?.seen_in_production || slMatch?.seen_in_production);
  const workaround = dbEntry?.workaround || listMatch?.workaround || slMatch?.workaround || clMatch?.workaround || "";
  const failingSummary = dbEntry?.failing_summary || clMatch?.failing_summary || "";
  const reasons = slMatch?.reasons || clMatch?.reasons || [];
  const nextStep = clMatch?.next_step_for_author || "";
  const experts = slMatch?.experts || [];

  const opinions = state.patchData?.opinions ?? state.opinions.filter((o) => o.cf_id === cfId);
  const coordination = state.patchData?.coordination ?? state.coordination.filter((c) => c.cf_id === cfId);
  const consensus = state.patchData?.consensus;

  const backLabel =
    state.returnTab === "entries"
      ? "Patches"
      : state.returnTab === "opinions"
        ? "Roasts"
        : state.returnTab === "stats"
          ? "Stats"
          : state.returnTab === "coordination"
            ? "Team"
            : state.returnTab === "brief" ? "Brief" : "Hackers";
  const backofficeHref = getLocalBackofficeUrl(cfId);
  const safeThreadUrl = safeHttpUrl(threadUrl);

  // An effective verdict may come from a published opinion. Don't count it twice.
  const breakdown = Object.entries(consensus?.breakdown ?? {}).sort((a, b) => b[1] - a[1]);
  const baselineVerdict = slMatch?.verdict || clMatch?.verdict || (!opinions.length ? verdict : "");
  const hasBaseline = Boolean((baselineVerdict && baselineVerdict !== "UNROASTED") ||
    reasons.length || workaround || failingSummary || nextStep);

  const renderLinkedPeople = (links: PersonProfileLink[] | undefined, fallbackText: string, boldFallback = false): string => {
    if (links && links.length > 0) {
      return links
        .map((p) =>
          p.slug
            ? `<a class="person-profile-link" href="/hacker/${encodeURIComponent(p.slug)}" data-open-hacker="${esc(p.slug)}" title="View ${esc(p.name)}'s Postgres profile &amp; patches">${esc(p.raw)}</a>`
            : boldFallback
              ? `<strong>${esc(p.raw)}</strong>`
              : esc(p.raw),
        )
        .join(", ");
    }
    return boldFallback ? `<strong>${esc(fallbackText)}</strong>` : esc(fallbackText);
  };

  const pLinks = state.patchData?.peopleLinks;
  const authorsHtml = authors ? renderLinkedPeople(pLinks?.authors, authors, true) : "";
  const reviewersHtml = reviewers ? renderLinkedPeople(pLinks?.reviewers, reviewers, false) : "";
  const committerHtml = committer ? renderLinkedPeople(pLinks?.committer, committer, false) : "";

  const kvRows: Array<[string, string]> = [];
  if (kind) kvRows.push(["Type", esc(kind === "bugfix" ? "Bug fix" : kind === "feature" ? "Feature" : kind)]);
  if (seenInProd) kvRows.push(["In production", "Yes"]);
  if (topic) kvRows.push(["Subsystem", esc(topic)]);
  if (reviewersHtml) kvRows.push(["Reviewers", reviewersHtml]);
  if (committerHtml) kvRows.push(["Committer", committerHtml]);

  return `
    <div class="patch-crumb">
      <button type="button" class="back-btn" id="patch-back-btn">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>
        <span><span class="desktop-only">Back to </span>${backLabel}</span>
      </button>
      <div class="row" style="gap:6px;">
        <button type="button" class="btn btn-secondary btn-sm" id="patch-copy-url-btn">Copy link</button>
        <a class="btn btn-primary btn-sm" href="https://commitfest.postgresql.org/patch/${cfId}/" target="_blank" rel="noopener">CommitFest ↗</a>
        ${safeThreadUrl ? `<a class="btn btn-secondary btn-sm" href="${esc(safeThreadUrl)}" target="_blank" rel="noopener">Thread ↗</a>` : ""}
      </div>
    </div>

    <header class="patch-heading">
      <h1 class="review-title">${esc(title)}</h1>
      <div class="patch-byline"><span class="mono">#${cfId}</span>${authorsHtml ? `<span>${authorsHtml}</span>` : ""}${status ? `<span>${esc(status)}</span>` : ""}</div>
    </header>

    <div class="mr-tabs" role="tablist" aria-label="Patch MR views">
      <button type="button" class="mr-tab ${state.mrTab === "overview" ? "active" : ""}" data-mr-tab="overview">
        <span>AI reviews</span>
        ${opinions.length ? `<span class="mr-tab-count">${opinions.length}</span>` : ""}
      </button>
      <button type="button" class="mr-tab ${state.mrTab === "discussion" ? "active" : ""}" data-mr-tab="discussion">
        <span>Discussion</span>
        ${state.mrDiscussion ? `<span class="mr-tab-count">${state.mrDiscussion.messageCount}</span>` : ""}
      </button>
      <button type="button" class="mr-tab ${state.mrTab === "changes" ? "active" : ""}" data-mr-tab="changes">
        <span>Changes</span>
        ${state.mrDiff ? `<span class="mr-tab-count">${state.mrDiff.files.length}</span>` : ""}
      </button>
    </div>

    ${
      state.mrTab === "discussion"
        ? renderMrDiscussionTab(cfId, backofficeHref)
        : state.mrTab === "changes"
          ? renderMrDiffTab(cfId, backofficeHref)
          : `
    <div class="patch-grid">
      <div class="patch-main">
        ${state.patchLoading && !opinions.length ? renderPatchOverviewSkeleton() : !state.patchLoading && !state.patchData ?
          `<div class="empty-state">Couldn’t load this review. <button class="btn btn-secondary" id="patch-retry">Try again</button></div>` :
          !opinions.length && !hasBaseline ?
          `<div class="card">${dbEntry ? "No roast published yet." : "No patch data available."}
            <button type="button" class="about-link-inline" id="patch-goto-quickstart-btn">Review this patch →</button></div>` : ""}
        ${consensus && consensus.totalOpinions > 1 ? `
          <details class="review-summary">
            <summary>${consensus.status === "split" ? "Reviews differ" : consensus.status === "unanimous" ? "Reviews agree" : "Majority agreement"}
              <span>${consensus.uniqueReviewers} contributor${consensus.uniqueReviewers === 1 ? "" : "s"} · ${consensus.uniqueModels} model${consensus.uniqueModels === 1 ? "" : "s"}</span>
            </summary>
            <div class="consensus-bar" aria-label="Verdict breakdown">
              ${breakdown.map(([key, count]) =>
                `<div class="consensus-seg" style="flex:${count};background:${getVerdictMeta(key).color}"></div>`
              ).join("")}
            </div>
            <div class="consensus-legend">${breakdown.map(([key, count]) =>
              `<span>${verdictDot(key)} ${esc(getVerdictMeta(key).label)} (${count})</span>`
            ).join("")}</div>
          </details>` : ""}
        <div class="opinion-feed">
            ${(() => {
              const parsedByOpinion = new Map(opinions.map((o) => [o.id, parseReportV2(o.report_json)]));
              const revOf = (o: OpinionItem) => o.revision_label || parsedByOpinion.get(o.id)?.revision?.label || "";
              const revLabels = [...new Set(opinions.map(revOf).filter(Boolean))].sort(
                (a, b) => parseRevisionRank(b) - parseRevisionRank(a) || b.localeCompare(a),
              );
              const highestRev = revLabels[0] || "";
              const resolvedRev =
                state.activePatchRev === "all"
                  ? "all"
                  : state.activePatchRev === "latest" && highestRev
                    ? highestRev
                    : revLabels.includes(state.activePatchRev)
                      ? state.activePatchRev
                      : highestRev || "all";

              const hasUnversioned = opinions.some((o) => !revOf(o));
              const showRevSwitcher = revLabels.length > 1 || (revLabels.length === 1 && hasUnversioned);
              const switcherHtml = showRevSwitcher
                ? `<div class="rv2-rev-switcher" role="group" aria-label="Filter by reviewed patch revision">
                    ${revLabels.map((rv, idx) => `<button type="button" class="rv2-rev-btn ${resolvedRev === rv ? "active" : ""}" data-patch-rev="${esc(rv)}">${esc(rv)}${idx === 0 ? " · latest reviewed" : ""}</button>`).join("")}
                    <button type="button" class="rv2-rev-btn ${resolvedRev === "all" ? "active" : ""}" data-patch-rev="all">All reviews (${opinions.length})</button>
                  </div>`
                : opinions.length && revLabels.length === 0
                  ? '<p class="revision-note">Revision not recorded. <a href="/patch/' + cfId + '?view=discussion" data-revision-thread>Check for updates in the thread</a></p>'
                  : "";

              const visibleOpinions = opinions.filter((o) => resolvedRev === "all" || revOf(o) === resolvedRev);
              return (
                switcherHtml +
                visibleOpinions
                  .map((o) => {
                    const initials = (o.contributor_name || o.contributor_handle || "?").slice(0, 2).toUpperCase();
                    const reportV2 = parsedByOpinion.get(o.id) ?? null;
                    const markdown = o.summary || o.summary_preview || "";
                    const lead = reportV2 ? "" : roastLead(markdown);
                    const model = formatOpinionModelSpec(o.backend, o.models_json);
                    const modelsText = formatModelsLabel(o.models_json);
                    const shortModel = model === "claude" ? "Claude (version unknown)" : model.split("/").pop()!.split(":")[0];
                    const evidenceBadges = extractOpinionEvidence(o);
                    const unpub = parseOpinionUnpublished(o);
                    const fb = o.feedback || { useful: 0, falsePositive: 0 };
                    const myVote = getLocalOpinionVote(o.id);
                    const revBadge = revOf(o);
                    let v2BodyHtml = "";
                    if (reportV2) {
                      try {
                        v2BodyHtml = renderReportV2Body(reportV2, o.id);
                      } catch {
                        v2BodyHtml = "";
                      }
                    }
                    const okRuns = reportV2 ? reportV2.agents.runs.filter((r) => r.status === "ok") : [];
                    const totalRuns = reportV2 ? reportV2.agents.runs.length : 0;
                    const creditAgents = reportV2
                      ? okRuns.map((r) => r.display_name).filter(Boolean).join(" + ") || shortModel
                      : shortModel;
                    const creditMode = reportV2
                      ? totalRuns > 0 && okRuns.length < totalRuns
                        ? `Partial (${okRuns.length}/${totalRuns} agents)`
                        : "Code review"
                      : o.roast_level === "dark"
                        ? "Deep review"
                        : o.roast_level === "medium"
                          ? "Standard review"
                          : "Light review";
                    return `
              <article class="opinion-card ${v2BodyHtml ? "opinion-card-v2" : ""}" id="roast-${o.id}" data-opinion-id="${o.id}">
                ${
                  unpub.unpublished
                    ? `<div class="op-unpublished-banner" role="note">
                        <strong>Unpublished / draft patch:</strong> this review evaluated a local or fork branch${unpub.patchRef ? ` (<code class="mono">${esc(unpub.patchRef)}</code>)` : ""}, not a patch version posted to CommitFest or <code>pgsql-hackers</code>.
                      </div>`
                    : ""
                }
                <div class="opinion-head">
                  ${reviewVerdict(o.verdict)}
                  <span class="roast-credit">
                    ${revBadge ? `<span class="rv2-pill rv2-pill-muted">${esc(revBadge)}</span> · ` : ""}
                    <span title="${esc(model)}">${esc(creditAgents)}</span>
                    · ${esc(creditMode)}
                    · <time datetime="${esc(o.created_at)}">${esc(o.created_at.slice(0, 10))}</time>
                  </span>
                </div>
                ${v2BodyHtml || `${lead ? `<div class="opinion-body review-lead">${renderOpinionMarkdown(lead)}</div>` : ""}
                <details class="review-detail">
                  <summary>Full review &amp; evidence</summary>
                  <div class="opinion-who">
                    <div class="opinion-avatar">
                      ${safeHttpUrl(o.contributor_avatar) ? `<img loading="lazy" src="${esc(safeHttpUrl(o.contributor_avatar))}" alt="" />` : esc(initials)}
                    </div>
                    <div>
                      <div class="opinion-name">${esc(o.contributor_name || o.contributor_handle)}</div>
                      <div class="opinion-sub">${esc(o.contributor_provider)} · ${esc(formatOpinionProfile(o))} · ${esc(o.confidence || "unknown")} confidence</div>
                    </div>
                  </div>
                  <p class="muted mono">${esc(model)}${modelsText ? " · " + esc(modelsText) : ""}</p>
                  ${renderEvidenceStrip(evidenceBadges)}
                  ${o.focus_prompt?.trim() ? `<p>Focus · ${esc(o.focus_prompt.trim())}</p>` : ""}
                  <div class="opinion-body">${renderOpinionMarkdown(markdown
                    .replace(/^\*\*Verification:\*\*[^\n]*\n+/m, line => evidenceBadges.length ? "" : line)
                    .replace(/^\*\*Steering focus:\*\*[^\n]*\n+/m, line => o.focus_prompt?.trim() ? "" : line))}</div>
                </details>`}
                <div class="op-feedback-bar" data-op-fb-wrap="${o.id}">
                  <div class="row" style="gap:6px;flex-wrap:wrap;align-items:center;">
                    <button type="button" class="op-fb-btn ${myVote === "useful" ? "is-active-ok" : ""}" data-op-vote="useful" data-op-id="${o.id}" title="This review surfaced a real technical issue or saved review time">
                      Helpful <span class="mono" data-op-useful-cnt="${o.id}">${fb.useful > 0 ? fb.useful : ""}</span>
                    </button>
                    <button type="button" class="op-fb-btn ${myVote === "false_positive" ? "is-active-warn" : ""}" data-op-vote="false_positive" data-op-id="${o.id}" title="Flag a false positive, outdated patch version, or wrong claim">
                      Flag false positive <span class="mono" data-op-fp-cnt="${o.id}">${fb.falsePositive > 0 ? fb.falsePositive : ""}</span>
                    </button>
                    <span class="dim" style="font-size:11px;" data-op-fb-msg="${o.id}"></span>
                  </div>
                </div>
                <form class="op-fp-note-form" data-op-fp-form="${o.id}" hidden>
                  <input type="text" class="op-fp-note-input" data-op-fp-input="${o.id}" maxlength="380" placeholder="Optional 1-line note (e.g. 'Fixed in v5')…" />
                  <button type="submit" class="btn btn-secondary btn-sm">Send note</button>
                </form>
              </article>
            `;
                  })
                  .join("")
              );
            })()}

            ${!opinions.length && hasBaseline ? '<p class="muted">No individual AI review yet. The brief below is a preliminary assessment.</p>' : ""}
            ${hasBaseline ? `
              <details class="review-detail baseline">
                <summary>Baseline assessment${slMatch || clMatch ? ` · ${esc(state.briefDetail?.commitfest_label)}` : ""}</summary>
                ${baselineVerdict ? `<p>${esc(getVerdictMeta(baselineVerdict).label)}</p>` : ""}
                ${failingSummary ? `<p>${esc(failingSummary)}</p>` : ""}
                ${workaround ? `<p>Workaround · ${esc(workaround)}</p>` : ""}
                ${reasons.length ? `<ul>${reasons.map(r => `<li>${esc(r)}</li>`).join("")}</ul>` : ""}
                ${nextStep ? `<p>${esc(nextStep)}</p>` : ""}
              </details>` : ""}
          </div>
      </div>
      <aside class="patch-aside">
        ${coordination.length ? `<details class="review-detail">
          <summary>Review claims (${coordination.length})</summary>
          <div>
              ${coordination
                .map(
                  (c) => `
                <div class="sheet-callout">
                  <div class="row" style="justify-content:space-between;margin-bottom:4px;">
                    <strong>${esc(c.title)}</strong>
                    <span class="pill p-info">${esc(c.status)}</span>
                  </div>
                  <div class="muted" style="font-size:12px;">
                    <strong>${esc(c.assignee_name)}</strong> (@${esc(c.assignee_handle)}) · ${esc(c.updated_at.slice(0, 10))}
                  </div>
                  ${c.note ? `<div style="margin-top:5px;font-size:12.5px;">${esc(c.note)}</div>` : ""}
                </div>
              `,
                )
                .join("")}
          </div>
        </details>` : ""}
        ${
          kvRows.length
            ? `
          <div class="card" style="margin-bottom:0;">
            <div class="sheet-section-label" style="margin-bottom:8px;">Patch Details</div>
            <div class="sheet-kv" style="border:none;padding:0;background:transparent;">
              ${kvRows.map(([k, v]) => `<div class="dim">${k}</div><div>${v}</div>`).join("")}
            </div>
          </div>
        `
            : ""
        }

        ${
          experts.length > 0
            ? `
          <div class="card" style="margin-bottom:0;">
            <div class="sheet-section-label" style="margin-bottom:8px;">Active Subsystem Reviewers</div>
            <div class="row" style="gap:6px;">
              ${experts.map((e) => `<span class="tag-micro">${esc(e.name)}</span>`).join("")}
            </div>
          </div>
        `
            : ""
        }

        <details class="review-detail">
          <summary>Review this patch locally</summary>
          <p>Runs against a compiled PostgreSQL build. Remove <code>--publish</code> to keep results local.</p>
          <div class="cli-bar" style="margin-bottom:6px;">
            <span class="cli-bar-label">Full review</span>
            <code class="mono cli-bar-cmd">npx pgroast@latest review ${cfId} --publish</code>
            <button type="button" class="btn btn-ghost btn-sm" data-copy-cli="npx pgroast@latest review ${cfId} --publish">Copy</button>
          </div>
          <div class="cli-bar">
            <span class="cli-bar-label">Idea only</span>
            <code class="mono cli-bar-cmd">npx pgroast@latest ${cfId} --level light --publish</code>
            <button type="button" class="btn btn-ghost btn-sm" data-copy-cli="npx pgroast@latest ${cfId} --level light --publish">Copy</button>
          </div>
          <div class="row">
            <button type="button" class="about-link-inline" data-goto-connect>CLI &amp; setup</button>
            <a href="${esc(backofficeHref)}" target="_blank" rel="noopener">Open local ↗</a>
          </div>
        </details>
        <button type="button" class="about-link-inline" data-open-about="#roast-levels">How reviews work</button>
      </aside>
    </div>
    `
    }
  `;
}

/* ---- First-Class Public Stats Observatory Tab ---- */
function renderStatsTab(): string {
  return renderStatsObservatory({
    data: state.statsOverview,
    loading: state.statsLoading,
    error: state.statsError,
    queueFilter: state.statsQueueFilter,
    darkFilter: state.statsDarkFilter,
    section: state.statsSection,
    gitOverview: state.hackersOverview,
    gitWindow: state.hackersWindow,
    gitLoading: state.hackersLoading,
  });
}

function jumpToEntries(opts: { verdict?: string; status?: string; search?: string; commitfestId?: number; focusSearch?: boolean }): void {
  state.activePatchId = null;
  state.tab = "entries";
  state.filters = {
    query: opts.search ?? "", role: "any", order: "rank",
    verdict: opts.verdict ?? "all", status: opts.status ?? "all", festival: opts.commitfestId ?? 0,
  };
  state.filtersOpen = state.coverageOpen = false;
  state.entryLimit = 40;
  state.focusSearch = Boolean(opts.focusSearch);
  navigateToTab("entries");
}

/* ---- Brief Tab (Native Linear UI) ---- */
function renderBriefListHtml(brief: BriefDetail): string {
  if (state.briefSegment === "shortlist") {
    const bugfixCount = brief.shortlist.filter((x) => x.kind === "bugfix").length;
    const featureCount = brief.shortlist.filter((x) => x.kind !== "bugfix").length;
    const prodCount = brief.shortlist.filter((x) => x.seen_in_production).length;
    const items = brief.shortlist.filter((x) => {
      if (state.shortlistFilter === "bugfix") return x.kind === "bugfix";
      if (state.shortlistFilter === "feature") return x.kind !== "bugfix";
      if (state.shortlistFilter === "prod") return Boolean(x.seen_in_production);
      return true;
    });
    return `
      <div class="chips" role="tablist" aria-label="Shortlist filters">
        <button type="button" class="chip ${state.shortlistFilter === "all" ? "active" : ""}" data-sl-filter="all">All (${brief.shortlist.length})</button>
        <button type="button" class="chip ${state.shortlistFilter === "bugfix" ? "active" : ""}" data-sl-filter="bugfix">Bug fixes (${bugfixCount})</button>
        <button type="button" class="chip ${state.shortlistFilter === "feature" ? "active" : ""}" data-sl-filter="feature">Features (${featureCount})</button>
        <button type="button" class="chip ${state.shortlistFilter === "prod" ? "active" : ""}" data-sl-filter="prod">In production (${prodCount})</button>
      </div>
      <div class="issue-list">
        ${
          items.length === 0
            ? `<div class="empty-state">No shortlist items match this filter.</div>`
            : items
                .map(
                  (x, idx) => `
          <button type="button" class="issue-row" data-open-patch="${x.cf_id}">
            <div class="issue-top">
              <div class="issue-id-group">
                ${verdictDot(x.verdict)}
                <span class="mono issue-id">#${idx + 1} · CF ${x.cf_id}</span>
                <span class="issue-status">${esc(x.status)}</span>
              </div>
              ${CHEVRON_SVG}
            </div>
            <div class="issue-title">${esc(x.title)}</div>
            <div class="issue-meta">
              <span class="tag-micro">${x.kind === "bugfix" ? "Bug fix" : "Feature"}</span>
              ${x.seen_in_production ? `<span class="tag-micro tag-prod">In prod</span>` : ""}
              ${x.workaround ? `<span class="tag-micro tag-wa">Workaround</span>` : ""}
              <span>${esc(x.authors || "—")}</span>
            </div>
            ${x.reasons?.length ? `<div class="issue-reason">${esc(x.reasons.join(" · "))}</div>` : ""}
          </button>
        `,
                )
                .join("")
        }
      </div>
    `;
  }

  return `
    <div class="issue-list">
      ${
        brief.closing.length === 0
          ? `<div class="empty-state">No closing or rethinking candidates in this brief.</div>`
          : brief.closing
              .map(
                (x, idx) => `
        <button type="button" class="issue-row" data-open-patch="${x.cf_id}">
          <div class="issue-top">
            <div class="issue-id-group">
              ${verdictDot(x.verdict)}
              <span class="mono issue-id">#${idx + 1} · CF ${x.cf_id}</span>
              <span class="issue-status">${esc(x.status)}</span>
            </div>
            ${CHEVRON_SVG}
          </div>
          <div class="issue-title">${esc(x.title)}</div>
          <div class="issue-meta">
            ${x.workaround ? `<span class="tag-micro tag-wa">Workaround / exists</span>` : ""}
            <span>${esc(x.authors || "—")}</span>
          </div>
          ${x.failing_summary || x.reasons?.length ? `<div class="issue-reason">${esc(x.failing_summary || (x.reasons ?? []).join(" · "))}</div>` : ""}
        </button>
      `,
              )
              .join("")
      }
    </div>
  `;
}

function renderBriefTab(): string {
  if (state.bootLoading && !state.briefDetail && !state.progress) {
    return renderBriefSkeleton();
  }
  const brief = state.briefDetail;
  if (!brief) {
    return `
      <div class="card">
        <div class="card-head">
          <h2>Interactive CommitFest Brief</h2>
          <button type="button" class="btn btn-primary btn-sm" id="goto-connect-btn">Connect Backoffice →</button>
        </div>
        <p class="muted" style="margin:0;">
          No CommitFest brief has been published to this companion yet. Publish one from your local Personal Backoffice.
        </p>
      </div>
    `;
  }

  const stats = brief.stats || {};
  // This is a published snapshot. Live coverage belongs to the patch list and Stats.
  const vCount = (key: string) => stats.verdicts?.find(row => row.verdict === key)?.all ?? 0;
  const total = stats.totals?.total ?? brief.entries.length;
  const openCount = stats.totals?.open ?? 0;
  const closedCount = stats.totals?.closed ?? 0;
  const unroastedCount = stats.totals?.unroasted ?? vCount("UNROASTED");
  const roastedCount = stats.totals?.roasted ?? Math.max(0, total - unroastedCount);

  const donutSegments = [
    { key: "NO-FUNDAMENTAL-OBJECTION", label: "No fundamental objection", value: vCount("NO-FUNDAMENTAL-OBJECTION"), color: "#4cb782" },
    { key: "NEEDS-COMMITTER-EYES", label: "Needs committer eyes", value: vCount("NEEDS-COMMITTER-EYES"), color: "#5e6ad2" },
    { key: "NEEDS-DESIGN-DISCUSSION", label: "Needs design discussion", value: vCount("NEEDS-DESIGN-DISCUSSION"), color: "#e0a83c" },
    { key: "LIKELY-REJECT", label: "Likely reject", value: vCount("LIKELY-REJECT"), color: "#eb5757" },
    { key: "UNROASTED", label: "Not roasted", value: vCount("UNROASTED"), color: "#737682" },
  ];

  const topTopics = (stats.topTopics ?? []).slice(0, 8);
  const maxTopic = Math.max(1, ...topTopics.map((t) => t.open || t.total));
  const matrixRows = stats.statusMatrix ?? [];

  return `

    <div class="review-header">
      <div class="page-head-main">
        <h1 class="review-title">CommitFest brief</h1>
        <div class="page-sub">
          ${esc(brief.commitfest_label)} · published ${esc(brief.created_at.slice(0, 10))}
        </div>
      </div>
      <div class="row" style="gap:6px;">
        ${
          state.briefs.length > 1
            ? `<select id="brief-select" aria-label="Select brief">${state.briefs.map((b) => `<option value="${esc(b.slug)}" ${b.slug === brief.slug ? "selected" : ""}>${esc(b.title)}</option>`).join("")}</select>`
            : ""
        }
        <div class="export-wrap">
          <button type="button" class="btn btn-secondary btn-sm" id="export-toggle-btn" aria-expanded="false">
            Export
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg>
          </button>
          <div class="export-menu" id="export-menu" hidden>
            <a class="export-item" href="/briefs/${encodeURIComponent(brief.slug)}/download.html"><span>Offline HTML</span><span class="dim">.html</span></a>
            <a class="export-item" href="/briefs/${encodeURIComponent(brief.slug)}/download.md"><span>Markdown</span><span class="dim">.md</span></a>
            <a class="export-item" href="/briefs/${encodeURIComponent(brief.slug)}/download.json"><span>Raw JSON</span><span class="dim">.json</span></a>
            <a class="export-item" href="/briefs/${encodeURIComponent(brief.slug)}/embed" target="_blank" rel="noopener"><span>Standalone view ↗</span><span class="dim">tab</span></a>
          </div>
        </div>
      </div>
    </div>

    <details class="insights-fold">
      <summary>
        <span>Brief charts · ${roastedCount} of ${total} roasted · ${openCount} open · ${closedCount} closed</span>
        <svg class="fold-chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg>
      </summary>
      <div class="insights-body">
        <div class="grid2" style="margin-bottom:${matrixRows.length ? "14px" : "0"};">
          <div>
            <div class="sheet-section-label" style="margin-bottom:10px;">Verdict distribution</div>
            <div class="donut-row">
              ${renderSvgDonut(donutSegments)}
              <div class="legend">
                ${donutSegments
                  .map(
                    (s) => `
                  <button type="button" class="legend-btn" data-jump-verdict="${s.key}">
                    <span class="legend-left"><span class="dot" style="background:${s.color}"></span><span>${esc(s.label)}</span></span>
                    <strong class="mono">${s.value}</strong>
                  </button>
                `,
                  )
                  .join("")}
              </div>
            </div>
          </div>

          <div>
            <div class="sheet-section-label" style="margin-bottom:10px;">Top subsystems (open)</div>
            <div class="hbar-list">
              ${
                topTopics
                  .map(
                    (t) => `
                <div class="hbar-item">
                  <div class="hbar-top">
                    <span class="hbar-label" title="${esc(t.topic)}">${esc(t.topic)}</span>
                    <span class="mono dim">${t.open || t.total}</span>
                  </div>
                  <div class="hbar-track"><div class="hbar-fill" style="width:${Math.round(((t.open || t.total) / maxTopic) * 100)}%"></div></div>
                </div>
              `,
                  )
                  .join("") || `<div class="muted">No topic breakdown.</div>`
              }
            </div>
          </div>
        </div>

        ${
          matrixRows.length
            ? `
          <div style="border-top:1px solid var(--border);padding-top:12px;">
            <div class="sheet-section-label" style="margin-bottom:8px;">Status × verdict · select a count to see current matches</div>
            <div class="table-scroll">
              <table class="matrix">
                <thead>
                  <tr>
                    <th>CF Status</th>
                    <th class="num">Total</th>
                    <th class="num">Clean</th>
                    <th class="num">Eyes</th>
                    <th class="num">Design</th>
                    <th class="num">Reject</th>
                    <th class="num">Unrev.</th>
                  </tr>
                </thead>
                <tbody>
                  ${matrixRows
                    .map(
                      (row) => `
                    <tr>
                      <td><strong>${esc(row.status)}</strong></td>
                      <td class="num">${row.total}</td>
                      <td class="num matrix-cell" tabindex="0" data-mx-status="${esc(row.status)}" data-mx-verdict="NO-FUNDAMENTAL-OBJECTION">${row.counts["NO-FUNDAMENTAL-OBJECTION"] ?? 0}</td>
                      <td class="num matrix-cell" tabindex="0" data-mx-status="${esc(row.status)}" data-mx-verdict="NEEDS-COMMITTER-EYES">${row.counts["NEEDS-COMMITTER-EYES"] ?? 0}</td>
                      <td class="num matrix-cell" tabindex="0" data-mx-status="${esc(row.status)}" data-mx-verdict="NEEDS-DESIGN-DISCUSSION">${row.counts["NEEDS-DESIGN-DISCUSSION"] ?? 0}</td>
                      <td class="num matrix-cell" tabindex="0" data-mx-status="${esc(row.status)}" data-mx-verdict="LIKELY-REJECT">${row.counts["LIKELY-REJECT"] ?? 0}</td>
                      <td class="num dim matrix-cell" tabindex="0" data-mx-status="${esc(row.status)}" data-mx-verdict="UNROASTED">${row.counts.UNROASTED ?? 0}</td>
                    </tr>
                  `,
                    )
                    .join("")}
                </tbody>
              </table>
            </div>
          </div>
        `
            : ""
        }
      </div>
    </details>

    <div class="seg-bar" role="tablist" aria-label="Brief lists">
      <button type="button" class="seg-btn ${state.briefSegment === "shortlist" ? "active" : ""}" data-brief-seg="shortlist">
        Shortlist <span class="seg-count">${brief.shortlist.length}</span>
      </button>
      <button type="button" class="seg-btn ${state.briefSegment === "closing" ? "active" : ""}" data-brief-seg="closing">
        Closing / Rethink <span class="seg-count">${brief.closing.length}</span>
      </button>
    </div>

    <div id="brief-list-mount">
      ${renderBriefListHtml(brief)}
    </div>
  `;
}

/* ---- CommitFest patch list ---- */
function currentFestivalId(): number {
  if (state.filters.festival !== "active") return state.filters.festival;
  const festivals = state.progress?.commitfests || [];
  return (festivals.find(cf => cf.phase === "processing") ?? festivals.find(cf => cf.phase === "intake"))?.id || 0;
}

const VERDICT_ICONS: Record<string, string> = {
  "NO-FUNDAMENTAL-OBJECTION": '<circle cx="10" cy="10" r="8"/><path d="m6 10 3 3 5-6"/>',
  "NEEDS-COMMITTER-EYES": '<path d="M1 10Q10-3 19 10Q10 23 1 10Z"/><circle cx="10" cy="10" r="2.6"/>',
  "NEEDS-DESIGN-DISCUSSION": '<path d="M2 5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9l-5 3v-3a2 2 0 0 1-2-2zM6 7h8m-8 4h5"/>',
  "LIKELY-REJECT": '<circle cx="10" cy="10" r="8"/><path d="M10 5.5v5.8m0 3v.2"/>',
};

function reviewVerdict(verdict: string): string {
  const meta = getVerdictMeta(verdict);
  const symbol = VERDICT_ICONS[verdict] ?? '<circle cx="10" cy="10" r="7" stroke-dasharray="3 3"/>';
  return `<span class="review-verdict ${meta.pillClass}" title="${esc(meta.label)}">
    <svg width="17" height="17" viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.6">${symbol}</svg>
    <span><span class="ai-prefix">AI · </span>${esc(meta.short)}</span></span>`;
}

function patchByline(authors: string): string {
  const names = (authors || "").split(/,\s*/).filter(Boolean);
  const first = names[0]?.replace(/\s+\([^()]*\)$/, "") || "";
  return first ? `<span title="${esc(authors)}">${esc(first)}${names.length > 1 ? ` +${names.length - 1}` : ""}</span>` : "";
}

type PatchResults = ReturnType<typeof filterPatches>;

function coverageBreakdown({ total, reviewed, baseline }: PatchResults): string {
  return state.opinionsLoaded
    ? `These results include ${reviewed} with individual AI reviews, ${baseline} with baseline assessments only and ${total - reviewed - baseline} without either. The charts below cover all CommitFests.`
    : "Individual review counts unavailable.";
}

function reviewCoverage({ total, reviewed, baseline }: PatchResults): string {
  if (!state.opinionsLoaded) return "Review data unavailable";
  const pct = total ? reviewed * 100 / total : 0;
  return `
    <span><span>AI-reviewed patches <b>${reviewed.toLocaleString()} / ${total.toLocaleString()}</b></span>
      <b>${total > 1 ? Number(pct.toFixed(1)) + "%" : ""} <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M2 4 6 8 10 4"/></svg></b></span>
    ${total > 1 ? `<span class="coverage-track"><i style="width:${pct}%"></i></span>` : ""}
    <span class="sr-only">Patches with a published review in these results. ${baseline} have a baseline assessment only. Show CommitFest statistics.</span>`;
}

function reviewCell(e: EntryItem): string {
  if (!state.opinionsLoaded) return '<span class="review-status">Unavailable</span>';
  if (!e.review) return `<span class="review-status">${e.verdict && e.verdict !== "UNROASTED" ? "Baseline only" : "No review"}</span>`;
  const { reviewedAt, count, split } = e.review;
  const date = reviewedAt ? `<time title="AI review published" datetime="${esc(reviewedAt)}">${esc(reviewedAt.slice(0, 10))}</time>` : "";
  const meta = [count > 1 ? (split ? "Reviews differ" : count + " reviews") : "", date].filter(Boolean).join(" · ");
  return `<span class="review-result">${reviewVerdict(e.verdict)}
    ${meta ? `<span class="review-split">${meta}</span>` : ""}</span>`;
}

function renderEntriesRowsHtml(filtered: EntryItem[]): string {
  if (!filtered.length) {
    const id = patchIdFromSearch(state.filters.query);
    return `<div class="empty-state">No patches match these filters.
      ${id && (state.filters.role === "any" || /\/patch\//i.test(state.filters.query)) ? `<a href="/patch/${id}" data-open-patch="${id}">Open #${id}</a> ·` : ""}
      ${state.filters.query && (state.filters.festival || state.filters.status !== "all") ?
        `<button type="button" class="about-link-inline" id="entry-expand">Search all CommitFests</button> ·` : ""}
      <button type="button" class="about-link-inline" id="entry-reset">Clear filters</button>
    </div>`;
  }
  const shown = filtered.slice(0, state.entryLimit);
  return `
    <div class="patch-columns column-head">
      <span>Patch &amp; AI finding <span class="result-count" aria-live="polite">(${filtered.length.toLocaleString()})</span></span>
      <span>CommitFest status</span><span>AI verdict</span>
    </div>
    ${shown.map(e => `
      <a class="patch-columns patch-line" data-open-patch="${e.cf_id}" href="/patch/${e.cf_id}">
        <span class="patch-subject">
          <strong>${esc(e.title || "Untitled patch")}</strong>
          <span class="patch-number">#${e.cf_id}</span>
          ${renderFindingCountsPills(e.review?.findingCounts, e.review?.revision)}
          ${e.review?.finding ? `<span class="patch-finding">${esc(e.review.finding)}</span>` : ""}
        </span>
        <span class="review-stage">
          <span class="review-status">${esc(e.status || "—")}</span>
          <span class="patch-byline"><span class="sr-only">Author </span>${patchByline(e.authors)}</span>
        </span>
        ${reviewCell(e)}
        ${CHEVRON_SVG}
      </a>`).join("")}
    ${filtered.length > shown.length ? `<div class="load-more-wrap"><button type="button" class="btn btn-secondary" id="entries-load-more">Show more (${filtered.length - shown.length} remaining)</button></div>` : ""}`;
}

function selectOptions(values: string[][], selected: string): string {
  return values.map(([value, label]) => `<option value="${esc(value)}" ${value === selected ? "selected" : ""}>${esc(label)}</option>`).join("");
}

function renderEntriesTab(): string {
  if (state.entryError && !state.entriesLoaded) {
    return `<div class="empty-state">Couldn’t load patches. <button class="btn" id="entry-retry">Try again</button></div>`;
  }
  if (!state.entriesLoaded || state.bootLoading) return renderListPageSkeleton("Loading patches");
  const f = state.filters;
  const festival = currentFestivalId();
  const results = filterPatches(state.entries, f, festival);
  const { matches, open, closed, concerns } = results;
  const festivals = (state.progress?.commitfests ?? []).filter(cf => cf.id > 0).map(cf => [String(cf.id), cf.name]);
  if (festival && !festivals.some(([id]) => id === String(festival))) festivals.push([String(festival), `CF #${festival}`]);
  festivals.push(["0", "All CommitFests"]);
  const tabs = [["open", "Open", open], ["closed", "Closed", closed], ["all", "All", open + closed], ["concerns", "Concerns", concerns]] as const;
  const selectedStatus = f.status === "auto" ? results.status : f.status;
  const exactStatus = !tabs.some(([key]) => key === selectedStatus);
  const committers = f.role === "committer" ? [...new Set(state.entries.map(e =>
    e.committer?.replace(/\s+\([^()]*\)$/, "").trim()).filter(Boolean))].sort() : [];
  const statuses = [...new Set(state.entries.map(e => e.status).filter(Boolean))].sort();
  if (exactStatus && !statuses.includes(f.status)) statuses.push(f.status);
  const activeFilters = [
    exactStatus && f.status,
    f.verdict !== "all" && getVerdictMeta(f.verdict).label,
    f.order !== "rank" && (f.order === "newest" ? "Highest ID first" : "Lowest ID first"),
  ].filter(Boolean);
  const extras = activeFilters.length;
  const statusArg = ["Needs review", "Waiting on Author", "Ready for Committer"].includes(f.status) ? `"${f.status}"` : "open";
  const batch = `npx pgroast@latest batch ${festival} --out ./out/cf${festival} --status ${statusArg} --backend codex --roast-level medium --flavour default --concurrency 3`;
  return `
    <div class="review-header">
      <div class="review-heading">
        <h1>CommitFest patches</h1>
        <select id="entry-festival" aria-label="CommitFest">${selectOptions(festivals, String(festival))}</select>
      </div>
      <button type="button" class="coverage" id="coverage-toggle" title="Only individual reviews count. Expand for baseline coverage." aria-expanded="${state.coverageOpen}" aria-controls="coverage-detail">
        ${reviewCoverage(results)}
      </button>
    </div>
    <div id="coverage-detail" ${state.coverageOpen ? "" : "hidden"}>
      ${state.coverageOpen ? `<p class="filter-note" id="review-breakdown">${coverageBreakdown(results)}</p>${renderActivityPulseCard(state.progress)}${renderCommitfestProgressBoard(state.progress)}
        <button type="button" class="btn btn-secondary" data-home-nav="stats">View all stats →</button>` : ""}
    </div>
    ${state.health && state.health.counts.entries > state.entries.length ? `<p role="status">Showing the first ${state.entries.length.toLocaleString()} of ${state.health.counts.entries.toLocaleString()} patches. Counts reflect the loaded patches.</p>` : ""}
    ${!state.opinionsLoaded ? `<p role="status">Showing patches without review data. <button class="about-link-inline" id="entry-retry">Retry</button></p>` : ""}
    <div class="review-tools">
      <div class="review-tabs" role="group" aria-label="Patch status">
        ${tabs.map(([key,label,n]) => `<button type="button" data-entry-status="${key}" ${key === "concerns" ? 'title="Open patches with an individual review calling for design discussion or likely rejection"' : ""} aria-pressed="${selectedStatus === key}">${label} <span>${n.toLocaleString()}</span></button>`).join("")}
      </div>
      <form id="patch-search" class="search-box" role="search">
        <select id="entry-role" aria-label="Search in">${selectOptions([["any","All fields"],["author","Author"],["reviewer","Reviewer"],["committer","Committer"]],f.role)}</select>
        <input id="pub-entry-search" type="search" autocomplete="off" aria-label="Search patches, people or CF ID" placeholder="${f.role === "any" ? "Patch, person or #ID" : "Name"}" value="${esc(f.query)}" ${committers.length ? 'list="committer-suggestions"' : ""} />
        ${committers.length ? `<datalist id="committer-suggestions">${committers.map(name => `<option value="${esc(name)}"></option>`).join("")}</datalist>` : ""}
      </form>
      <button type="button" class="tool-btn" id="filter-toggle" aria-controls="patch-filters" aria-expanded="${state.filtersOpen}">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M3 7h4m5 0h9M3 17h10m5 0h3"/><circle cx="9" cy="7" r="2.4"/><circle cx="15" cy="17" r="2.4"/></svg>
        Filters${extras ? ` (${extras})` : ""}
      </button>
    </div>
    <div class="review-filters" id="patch-filters" ${state.filtersOpen ? "" : "hidden"}>
      <label>CommitFest status<select id="entry-status">${selectOptions([...tabs.map(([val,label]) => [val,label]),...statuses.map(st => [st,st])], selectedStatus)}</select></label>
      <label>AI verdict<select id="entry-verdict">${selectOptions([["all","All verdicts"], ...Object.entries(VERDICT_META).map(([key,m]) => [key,m.short])],f.verdict)}</select></label>
      <label>Order<select id="entry-order">${selectOptions([["rank","Open concerns first"],["newest","Highest ID first"],["oldest","Lowest ID first"]],f.order)}</select></label>
      <button type="button" class="about-link-inline" id="filters-reset">Reset</button>
    </div>
    ${extras && !state.filtersOpen ? `
      <div class="active-filters">
        ${activeFilters.map(esc).join(" · ")}
        <button type="button" class="about-link-inline" id="filters-clear">Clear</button>
      </div>` : ""}
    ${f.role === "committer" ? '<p class="filter-note">Only assigned CommitFest committers match this filter.</p>' : ""}
    ${f.status === "concerns" ? '<p class="filter-note">Open patches where an AI review calls for design discussion or suggests rejection.</p>' : ""}
    <div id="entries-list-mount">${renderEntriesRowsHtml(matches)}</div>
    ${festival ? `<details class="batch-copy"><summary>Batch review via CLI · ${esc(statusArg === "open" ? "open patches" : f.status)}</summary>
    <div class="cli-bar"><code class="mono cli-bar-cmd">${esc(batch)}</code><button class="btn btn-ghost btn-sm" data-copy-cli="${esc(batch)}">Copy</button></div></details>` : ""}`;
}

function syncPatchFilters(): void {
  const path = patchListPath(state.filters);
  if (location.pathname + location.search === path) return;
  try {
    history.replaceState(history.state, "", path);
  } catch {
    // Browsers may rate-limit URL changes during fast typing. Keep filtering locally.
  }
}

function bindEntryRows(): void {
  const mount = document.getElementById("entries-list-mount");
  if (!mount) return;
  bindPatchRowClicks(mount);
  mount.querySelector("#entry-expand")?.addEventListener("click", () => {
    state.filters.festival = 0;
    state.filters.status = "all";
    navigateToTab("entries");
  });
  mount.querySelector("#entry-reset")?.addEventListener("click", () => jumpToEntries({}));
  mount.querySelector("#entries-load-more")?.addEventListener("click", () => {
    const previous = state.entryLimit;
    state.entryLimit += 40;
    updateEntriesListOnly();
    mount.querySelectorAll<HTMLElement>("[data-open-patch]")[previous]?.focus({ preventScroll: true });
  });
}

function updateEntriesListOnly(): void {
  const mount = document.getElementById("entries-list-mount");
  if (!mount) return;
  const results = filterPatches(state.entries, state.filters, currentFestivalId());
  const { matches, open, closed, concerns } = results;
  const counts = { open, closed, concerns, all: open + closed };
  const coverage = document.getElementById("coverage-toggle");
  if (coverage) coverage.innerHTML = reviewCoverage(results);
  const breakdown = document.getElementById("review-breakdown");
  if (breakdown) breakdown.textContent = coverageBreakdown(results);
  for (const [key, count] of Object.entries(counts)) {
    const node = document.querySelector(`[data-entry-status="${key}"] span`);
    if (node) {
      node.textContent = count.toLocaleString();
      node.parentElement?.setAttribute("aria-pressed", String(results.status === key));
    }
  }
  const status = document.querySelector<HTMLSelectElement>("#entry-status");
  if (status && state.filters.status === "auto") status.value = results.status;
  mount.innerHTML = renderEntriesRowsHtml(matches);
  bindEntryRows();
}

function bindEntryControls(root: HTMLElement): void {
  const f = state.filters;
  const input = root.querySelector<HTMLInputElement>("#pub-entry-search");
  function revealControls(): void {
    if (root.getBoundingClientRect().top < 0) window.scrollTo({ top: 0 });
  }
  if (input && state.focusSearch) {
    input.focus();
    state.focusSearch = false;
  }
  input?.addEventListener("input", () => {
    f.query = input.value;
    revealControls();
    state.entryLimit = 40;
    syncPatchFilters();
    updateEntriesListOnly();
  });
  root.querySelector("#patch-search")?.addEventListener("submit", ev => {
    ev.preventDefault();
    const id = patchIdFromSearch(f.query);
    if (id && (f.role === "any" || /\/patch\//i.test(f.query))) void openPatchPage(id);
  });
  const refresh = (from: Element) => {
    revealControls();
    if (from.id !== "filter-toggle") state.entryLimit = 40;
    syncPatchFilters();
    render();
    if (from.id) (document.getElementById(from.id) ?? document.getElementById("filter-toggle"))?.focus({ preventScroll: true });
  };
  root.querySelector("#entry-retry")?.addEventListener("click", () => void loadEntries(true));
  root.querySelector("#filter-toggle")?.addEventListener("click", ev => {
    state.filtersOpen = !state.filtersOpen;
    refresh(ev.currentTarget as Element);
  });
  root.querySelector("#coverage-toggle")?.addEventListener("click", () => {
    state.coverageOpen = !state.coverageOpen;
    render();
    document.getElementById("coverage-toggle")?.focus({ preventScroll: true });
  });
  root.querySelectorAll<HTMLButtonElement>("[data-entry-status]").forEach(btn => {
    btn.addEventListener("click", () => {
      f.status = btn.dataset.entryStatus!;
      refresh(btn);
      root.querySelector<HTMLButtonElement>('[data-entry-status][aria-pressed="true"]')?.focus({ preventScroll: true });
    });
  });
  root.querySelectorAll<HTMLSelectElement>("#entry-festival, #entry-role, #patch-filters select").forEach(select => {
    select.addEventListener("change", () => {
      switch (select.id) {
        case "entry-festival": f.festival = Number(select.value); break;
        case "entry-status": f.status = select.value; break;
        case "entry-role":
          f.role = select.value as PatchFilters["role"];
          if (f.role === "committer") {
            if (f.festival === "active") f.festival = 0;
            if (f.status === "open" || f.status === "all") f.status = "auto";
          } else if (f.status === "auto") f.status = "open";
          break;
        case "entry-verdict": f.verdict = select.value; break;
        case "entry-order": f.order = select.value as PatchFilters["order"]; break;
      }
      refresh(select);
    });
  });
  root.querySelectorAll("#filters-reset, #filters-clear").forEach(btn => btn.addEventListener("click", () => {
    Object.assign(f, { verdict: "all", order: "rank" });
    if (!["open", "concerns", "closed", "all", "auto"].includes(f.status)) f.status = "all";
    refresh(btn);
  }));
  bindEntryRows();
}

/* ---- Opinions Tab (Search, Depth/Verdict/Model Filter, Sort & Pagination) ---- */
const OPINION_LEVEL_RANK: Record<string, number> = { dark: 3, medium: 2, light: 1 };
const OPINION_CRITICAL_RANK: Record<string, number> = {
  "LIKELY-REJECT": 4,
  "NEEDS-DESIGN-DISCUSSION": 3,
  "NEEDS-COMMITTER-EYES": 2,
  "NO-FUNDAMENTAL-OBJECTION": 1,
};

function resolveOpinionTitle(o: OpinionItem): string {
  if (o.entry_title && o.entry_title.trim()) return o.entry_title.trim();
  const match = state.entries.find((e) => e.cf_id === o.cf_id);
  return match?.title || "";
}

function getFilteredOpinions(): OpinionItem[] {
  const q = state.opSearch.trim().toLowerCase().replace(/^#(?=\d+$)/, "");
  const lv = state.opLevel;
  const v = state.opVerdict;
  const m = state.opModel;

  const filtered = state.opinions.filter((o) => {
    const oLv = (o.roast_level || "light").toLowerCase();
    if (lv !== "all" && oLv !== lv) return false;
    if (v !== "all" && (o.verdict || "UNROASTED") !== v) return false;
    const spec = formatOpinionModelSpec(o.backend, o.models_json);
    if (m !== "all" && spec !== m) return false;
    if (q) {
      const title = resolveOpinionTitle(o);
      const hay = `${o.cf_id} ${title} ${o.entry_authors || ""} ${o.contributor_name} ${o.contributor_handle} ${o.backend} ${spec} ${o.roast_flavour || ""} ${o.focus_prompt || ""} ${o.summary_preview || o.summary || ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const sorted = [...filtered];
  if (state.opSort === "depth") {
    sorted.sort(
      (a, b) =>
        (OPINION_LEVEL_RANK[(b.roast_level || "light").toLowerCase()] || 0) -
          (OPINION_LEVEL_RANK[(a.roast_level || "light").toLowerCase()] || 0) ||
        b.created_at.localeCompare(a.created_at),
    );
  } else if (state.opSort === "critical") {
    sorted.sort(
      (a, b) =>
        (OPINION_CRITICAL_RANK[b.verdict] || 0) - (OPINION_CRITICAL_RANK[a.verdict] || 0) ||
        (OPINION_LEVEL_RANK[(b.roast_level || "light").toLowerCase()] || 0) -
          (OPINION_LEVEL_RANK[(a.roast_level || "light").toLowerCase()] || 0) ||
        b.created_at.localeCompare(a.created_at),
    );
  } else if (state.opSort === "cf_desc") {
    sorted.sort((a, b) => b.cf_id - a.cf_id || b.created_at.localeCompare(a.created_at));
  } else {
    sorted.sort((a, b) => b.created_at.localeCompare(a.created_at));
  }
  return sorted;
}

function renderOpinionsRowsHtml(filtered: OpinionItem[]): string {
  if (filtered.length === 0) {
    return `<div class="empty-state">No roasts match your current search or filter.</div>`;
  }
  const pageSize = Math.max(10, state.opPageSize);
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const page = Math.min(Math.max(1, state.opPage), totalPages);
  state.opPage = page;
  const start = (page - 1) * pageSize;
  const slice = filtered.slice(start, start + pageSize);

  const rowsHtml = slice
    .map((o) => {
      const title = resolveOpinionTitle(o);
      const preview = findingSentence(o.summary_preview || summarizeOpinionPreview(o.summary || ""));
      return `
        <a href="/patch/${o.cf_id}#roast-${o.id}" data-open-patch="${o.cf_id}" class="patch-line roast-line">
          <span class="patch-subject">
            <strong>${esc(title || `Patch #${o.cf_id}`)}</strong>
            ${preview ? `<span class="opinion-row-preview">${esc(preview)}</span>` : ""}
            <span class="patch-byline">
              <span class="mono">#${o.cf_id}</span>
              ${esc(o.contributor_handle ? "@" + o.contributor_handle : o.contributor_name)}
              · ${esc(o.roast_level || "light")} · ${esc(o.created_at.slice(0,10))}
              ${parseOpinionUnpublished(o).unpublished ? " · Unpublished patch" : ""}
            </span>
          </span>
          ${reviewVerdict(o.verdict)}
          ${CHEVRON_SVG}
        </a>`;
    })
    .join("");

  const pagerHtml =
    totalPages > 1 || filtered.length > 25
      ? `
    <div class="op-pagination" aria-label="Roasts pagination">
      <div class="dim mono" style="font-size:12px;">
        Showing ${start + 1}–${Math.min(start + slice.length, filtered.length)} of ${filtered.length}
      </div>
      <div class="row" style="gap:6px;align-items:center;flex-wrap:wrap;">
        <button type="button" class="btn btn-secondary btn-sm" id="op-prev-page" ${page <= 1 ? "disabled" : ""}>← Prev</button>
        <span class="mono" style="font-size:12px;padding:0 6px;">Page ${page} / ${totalPages}</span>
        <button type="button" class="btn btn-secondary btn-sm" id="op-next-page" ${page >= totalPages ? "disabled" : ""}>Next →</button>
        <select id="op-page-size" aria-label="Items per page" style="height:30px;padding:0 8px;border-radius:7px;border:1px solid var(--border-s);background:var(--surface);color:var(--text);font-size:12px;">
          ${[25, 50, 100].map((n) => `<option value="${n}" ${pageSize === n ? "selected" : ""}>${n} / page</option>`).join("")}
        </select>
      </div>
    </div>
  `
      : "";

  return `${rowsHtml}${pagerHtml}`;
}

function bindOpinionsListOnlyEvents(): void {
  const mount = document.getElementById("opinions-list-mount");
  if (!mount) return;
  bindPatchRowClicks(mount);
  mount.querySelector("#op-prev-page")?.addEventListener("click", () => {
    if (state.opPage > 1) {
      state.opPage--;
      updateOpinionsListOnly();
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  });
  mount.querySelector("#op-next-page")?.addEventListener("click", () => {
    state.opPage++;
    updateOpinionsListOnly();
    window.scrollTo({ top: 0, behavior: "smooth" });
  });
  mount.querySelector<HTMLSelectElement>("#op-page-size")?.addEventListener("change", (ev) => {
    state.opPageSize = Number((ev.target as HTMLSelectElement).value) || 25;
    state.opPage = 1;
    updateOpinionsListOnly();
  });
}

function updateOpinionsListOnly(): void {
  const filtered = getFilteredOpinions();
  const countEl = document.getElementById("opinions-count-badge");
  if (countEl) countEl.textContent = `${filtered.length} of ${state.opinions.length}`;
  const mount = document.getElementById("opinions-list-mount");
  if (!mount) return;
  mount.innerHTML = renderOpinionsRowsHtml(filtered);
  bindOpinionsListOnlyEvents();
}

function renderOpinionsTab(): string {
  if ((state.bootLoading || state.opinionsLoading) && !state.opinionsLoaded && state.opinions.length === 0) {
    return renderListPageSkeleton("Loading community roasts");
  }
  const filtered = getFilteredOpinions();
  const modelSpecs = Array.from(new Set(state.opinions.map((o) => formatOpinionModelSpec(o.backend, o.models_json)))).sort();

  return `
    <div class="review-header">
      <div class="review-heading">
        <h1>Community roasts</h1>
        <span class="muted" id="opinions-count-badge" aria-live="polite">${filtered.length} of ${state.opinions.length}</span>
      </div>
      ${state.coordinationCount ? `<button type="button" class="tool-btn" id="opinions-goto-team-btn">Team claims (${state.coordinationCount}) →</button>` : ""}
    </div>
    ${
      state.opinions.length === 0
        ? `
      <div class="card">
        <div class="empty-state">
          <div style="font-weight:600;color:var(--text);margin-bottom:6px;">No reviewer roasts published yet</div>
          <p class="muted" style="max-width:520px;margin:0 auto 12px;">
            Each reviewer installs their own local Personal Backoffice from <a href="https://github.com/NikolayS/pgroast" target="_blank" rel="noopener">github.com/NikolayS/pgroast</a>, runs their AI models locally on a patch, and clicks <strong>Publish Roast</strong> to compare findings here and derive common ground.
          </p>
          <button type="button" class="btn btn-primary" id="goto-connect-btn">How to connect your Backoffice →</button>
        </div>
      </div>
    `
        : `
      <div class="roast-tools">
        <div class="search-box">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
          <input id="op-search-input" type="search" autocomplete="off" aria-label="Search roasts" value="${esc(state.opSearch)}" placeholder="Search roasts, people or #ID" />
        </div>
        <select id="op-level-select" aria-label="Filter by roast depth">${selectOptions([["all","All depths"],["light","Light"],["medium","Medium"],["dark","Dark"]],state.opLevel)}</select>
        <select id="op-verdict-select" aria-label="Filter by AI verdict">${selectOptions([["all","All verdicts"],...Object.entries(VERDICT_META).filter(([k])=>k!=="UNROASTED").map(([key,m])=>[key,m.short])],state.opVerdict)}</select>
        <select id="op-model-select" aria-label="Filter by AI model">${selectOptions([["all","All models"], ...modelSpecs.map(spec => [spec,spec])],state.opModel)}</select>
        <select id="op-sort-select" aria-label="Sort roasts">${selectOptions([["newest","Newest first"],["depth","Deepest first"],["critical","Most critical"],["cf_desc","Highest ID first"]],state.opSort)}</select>
      </div>

      <div id="opinions-list-mount">
        ${renderOpinionsRowsHtml(filtered)}
      </div>
    `
    }
  `;
}

/* ---- Coordination Tab ---- */
function renderCoordinationTab(): string {
  return `
    <div class="page-head">
      <div>
        <h1 class="page-title">Team Coordination (${state.coordination.length})</h1>
        <div class="page-sub">Opt-in public claims so reviewers don't duplicate effort (private Work Items stay local)</div>
      </div>
    </div>
    ${
      state.coordination.length === 0
        ? `<div class="card"><div class="empty-state">No shared coordination items yet. Claim a patch or bug repro from your local Personal Backoffice.</div></div>`
        : `
      <div class="issue-list">
        ${state.coordination
          .map(
            (c) => `
          <button type="button" class="issue-row" ${c.cf_id ? `data-open-patch="${c.cf_id}"` : 'style="cursor:default;"'}>
            <div class="issue-top">
              <span class="mono issue-id">${c.cf_id ? `CF ${c.cf_id}` : esc(c.bug_ref || "General")}</span>
              <span class="pill p-info">${esc(c.status)}</span>
            </div>
            <div class="issue-title">${esc(c.title)}</div>
            <div class="issue-meta">
              <span class="tag-micro">${esc(c.assignee_name)} (@${esc(c.assignee_handle)})</span>
              ${c.note ? `<span>${esc(c.note)}</span>` : ""}
            </div>
          </button>
        `,
          )
          .join("")}
      </div>
    `
    }
  `;
}

/* ---- Backoffice & Space Guide Tab ---- */
function buildBackofficeInstallPrompt(): string {
  return buildAgentSetupPrompt(state.selectedAgentGuide, window.location.origin);
}

function ensureBrowserConnectedStatus(): void {
  if (state.browserConnectedLoaded) return;
  state.browserConnectedLoaded = true;
  fetch("/api/v1/auth/browser-status", { headers: { Accept: "application/json" } })
    .then((r) => (r.ok ? r.json() : null))
    .then((d: { connected?: { handle: string; name: string; provider: string } | null } | null) => {
      if (d && "connected" in d) {
        state.browserConnected = d.connected ?? null;
        if (state.tab === "connect") render();
      }
    })
    .catch(() => {
      // ignore
    });
}

function renderConnectTab(): string {
  if (state.bootLoading && !state.health) {
    return renderConnectSkeleton();
  }
  ensureBrowserConnectedStatus();
  const oauth = state.health?.oauth;
  const hubFlag = window.location.origin === "https://pgroast.dev" ? "" : ` --hub ${window.location.origin}`;
  const backofficeHref = getLocalBackofficeUrl();
  const activeGuide = AGENT_GUIDES.find((g) => g.id === state.selectedAgentGuide) || AGENT_GUIDES[0]!;
  const agentPrompt = buildAgentSetupPrompt(activeGuide.id, window.location.origin);
  const manualShellCmd = buildAgentManualCommands(activeGuide.id, window.location.origin);
  const bc = state.browserConnected;
  const bcProv = bc?.provider === "github" ? "GitHub" : bc?.provider === "google" ? "Google" : bc?.provider || "";

  return `
    <div class="page-head">
      <div class="page-head-main">
        <div class="viz-kicker">Local CLI &amp; Personal Backoffice</div>
        <h1 class="page-title">Connect Your Local CLI or Personal Backoffice</h1>
        <div class="page-sub">PgRoast.dev is 100% public and needs no website login. Everything runs locally on your machine; authorizing GitHub or Google only issues a publish-only token for your local CLI or Backoffice.</div>
      </div>
      <div class="row" style="gap:6px;flex-wrap:wrap;">
        <button type="button" class="btn btn-primary btn-sm" id="connect-copy-prompt-btn">Copy ${esc(activeGuide.label)} Prompt</button>
        <a class="btn btn-secondary btn-sm" href="/auth/cli">Authorize CLI / Backoffice</a>
        <a class="btn btn-secondary btn-sm" href="${esc(backofficeHref)}" target="_blank" rel="noopener" title="Already running bun run app:local on your laptop?">Open local ↗</a>
      </div>
    </div>

    <!-- 1. DEFAULT PATH: PER-AGENT COPY-READY PROMPT (FIRST THING ON PAGE) -->
    <div class="card" id="agent-install-prompt" style="margin-bottom:14px;">
      <div class="card-head">
        <div>
          <h2 style="margin:0;">Paste instructions into your AI coding agent</h2>
          <div class="dim" style="font-size:12px;margin-top:2px;">Choose your agent below for exact, zero-confusion instructions — no unrelated CLIs, no unnecessary repo clone or Postgres install.</div>
        </div>
        <div class="row" style="gap:6px;">
          <button type="button" class="btn btn-primary btn-sm" id="connect-copy-prompt-card-btn">Copy ${esc(activeGuide.label)} prompt</button>
          <button type="button" class="btn btn-secondary btn-sm" id="connect-copy-cmd-btn">Copy start cmd</button>
        </div>
      </div>
      ${renderAgentPickerHtml(activeGuide.id)}
      <div class="dim" style="font-size:12px;margin-bottom:8px;">
        <strong>${esc(activeGuide.label)}</strong> (<code class="mono">${esc(activeGuide.cliLabel)}</code>) — ${esc(activeGuide.tagline)}
      </div>
      <pre class="agent-prompt-pre mono" id="connect-agent-prompt-text">${esc(agentPrompt)}</pre>
      <details class="agent-manual-fold">
        <summary>Prefer manual terminal commands for ${esc(activeGuide.label)}?</summary>
        <pre class="agent-prompt-pre mono" style="margin-top:8px;">${esc(manualShellCmd)}</pre>
      </details>
    </div>

    <div class="grid2" style="margin-bottom:12px;">
      <div class="space-card is-current">
        <div class="space-card-head">
          <span class="space-card-title"><span class="space-dot" style="background:var(--ok)"></span>Public App</span>
          <span class="space-badge-here">You are here</span>
        </div>
        <p class="space-card-desc">
          Hosted at <code class="mono">${esc(window.location.host)}</code>. Safe to share patch links (<code class="mono">/patch/5879</code>) with committers, authors, and teammates.
        </p>
        <ul class="muted" style="padding-left:18px;margin:0;font-size:12.5px;display:flex;flex-direction:column;gap:5px;">
          <li>Per-patch pages showing all reviewers' roasts &amp; build logs</li>
          <li>CommitFest briefs &amp; offline HTML/MD/JSON downloads</li>
          <li>Shared team claims so reviewers avoid duplicate effort</li>
        </ul>
      </div>

      <div class="space-card is-backoffice">
        <div class="space-card-head">
          <span class="space-card-title"><span class="space-dot" style="background:var(--warn)"></span>Personal Backoffice</span>
          <span class="space-badge-local">Private · Local</span>
        </div>
        <p class="space-card-desc">
          Runs on your laptop at <code class="mono">${esc(backofficeHref.replace(/\/$/, ""))}</code> from <a href="https://github.com/NikolayS/pgroast" target="_blank" rel="noopener">github.com/NikolayS/pgroast</a>. Never exposed online.
        </p>
        <ul class="muted" style="padding-left:18px;margin:0;font-size:12.5px;display:flex;flex-direction:column;gap:5px;">
          <li>Compile Postgres, apply patches, inspect diffs, and run your AI models</li>
          <li>Private Work Items, CommitFest cookies, and Gmail drafts</li>
          <li>Explicitly publish sanitized roasts &amp; briefs up to this Public App</li>
        </ul>
      </div>
    </div>

    <div class="grid2">
      <div class="card">
        <div class="card-head">
          <h3>How moving back &amp; forth works</h3>
          <span class="pill p-ok">Zero Localhost Control</span>
        </div>
        <ul class="muted" style="padding-left:18px;margin:0;font-size:12.5px;display:flex;flex-direction:column;gap:7px;">
          <li><strong>Public → Backoffice:</strong> open any patch page (<code class="mono">/patch/5879</code>) and click <strong>Work on CF 5879 in Backoffice ↗</strong> to jump straight to that patch in your local workbench.</li>
          <li><strong>Backoffice → Public:</strong> click <strong>Public App ↗</strong> in your Backoffice sidebar or Workbench header to open the shared patch page here.</li>
          <li><strong>Publishing:</strong> data only flows <strong>Backoffice → Public</strong> when you explicitly click Publish, checked by a server-side confidentiality gate.</li>
        </ul>
      </div>

      <div class="card">
        <div class="card-head">
          <h3>Authorize Publishing (CLI &amp; Backoffice → Public)</h3>
          ${bc ? `<span class="pill p-ok">@${esc(bc.handle)}${bcProv ? ` · ${esc(bcProv)}` : ""}</span>` : ""}
        </div>
        ${
          bc
            ? `<div class="sheet-callout" style="margin-bottom:10px;font-size:12px;">
                <div class="row" style="justify-content:space-between;gap:8px;flex-wrap:wrap;">
                  <span>Authorized in this browser as <strong>@${esc(bc.handle)}</strong>${bcProv ? ` via ${esc(bcProv)}` : ""}. Local CLI stores its own token in <code class="mono">~/.pgroast/auth.json</code> (<code class="mono">npx pgroast@latest whoami</code>).</span>
                  <button type="button" class="btn btn-ghost btn-sm" id="connect-forget-browser-btn">Forget in browser</button>
                </div>
              </div>`
            : ""
        }
        ${
          oauth?.githubConfigured || oauth?.googleConfigured
            ? `
        <div class="muted" style="font-size:12.5px;margin-bottom:6px;">
          <strong>1. Publish an existing local roast</strong> (0 AI tokens burned — opens browser automatically on first run, no token copy-paste):
        </div>
        <div class="cli-bar" style="margin-bottom:10px;">
          <code class="mono cli-bar-cmd">npx pgroast@latest publish out/cf-7388${esc(hubFlag)}</code>
          <button type="button" class="btn btn-ghost btn-sm" data-copy-cli="npx pgroast@latest publish out/cf-7388${esc(hubFlag)}">Copy</button>
        </div>
        <div class="muted" style="font-size:12.5px;margin-bottom:6px;">
          <strong>2. Or authorize CLI once</strong> (saves <code class="mono">~/.pgroast/auth.json</code> automatically):
        </div>
        <div class="cli-bar" style="margin-bottom:10px;">
          <code class="mono cli-bar-cmd">npx pgroast@latest login${esc(hubFlag)}</code>
          <button type="button" class="btn btn-ghost btn-sm" data-copy-cli="npx pgroast@latest login${esc(hubFlag)}">Copy</button>
        </div>
        <div class="muted" style="font-size:12.5px;margin-bottom:6px;">
          <strong>3. Or roast &amp; publish a new patch in one step:</strong>
        </div>
        <div class="cli-bar" style="margin-bottom:12px;">
          <code class="mono cli-bar-cmd">npx pgroast@latest 7388 --level light --publish${esc(hubFlag)}</code>
          <button type="button" class="btn btn-ghost btn-sm" data-copy-cli="npx pgroast@latest 7388 --level light --publish${esc(hubFlag)}">Copy</button>
        </div>
        <div class="muted" style="font-size:12px;border-top:1px solid var(--border);padding-top:10px;margin-bottom:8px;">
          <strong>Need a manual publish token (Personal Backoffice Settings or remote SSH)?</strong> Choose either provider below:
        </div>
        <div class="sheet-actions" style="margin-bottom:4px;">
          ${oauth?.githubConfigured ? `<a class="btn btn-secondary btn-lg" href="/auth/github">Authorize with GitHub</a>` : ""}
          ${oauth?.googleConfigured ? `<a class="btn btn-secondary btn-lg" href="/auth/google">Authorize with Google</a>` : ""}
        </div>
        `
            : `
        <div class="muted" style="font-size:12.5px;margin-bottom:8px;">
          <strong>From CLI (works locally &amp; over SSH):</strong> save your publish token once, then publish any roast:
        </div>
        <div class="cli-bar" style="margin-bottom:10px;">
          <code class="mono cli-bar-cmd">npx pgroast@latest login${esc(hubFlag)} --token pgroast_pub_YOUR_TOKEN</code>
          <button type="button" class="btn btn-ghost btn-sm" data-copy-cli="npx pgroast@latest login${esc(hubFlag)} --token pgroast_pub_YOUR_TOKEN">Copy</button>
        </div>
        <div class="muted" style="font-size:12px;margin-bottom:10px;">Ask the hub admin for a publish-only token (issued via <code class="mono">bun run web:mint-token</code>) or invite code (<code class="mono">npx pgroast@latest login${esc(hubFlag)} --invite CODE</code>).</div>
        `
        }
        ${
          oauth?.devTokenMintEnabled
            ? `
          <div style="border-top:1px solid var(--border);padding-top:12px;margin-top:10px;">
            <div class="muted" style="font-size:12px;margin-bottom:8px;"><strong>Local Dev Token Mint</strong> (localhost only):</div>
            <div style="display:flex;flex-direction:column;gap:8px;">
              <select id="dev-prov"><option value="github">GitHub</option><option value="google">Google</option></select>
              <input id="dev-handle" type="text" placeholder="Handle (e.g. NikolayS)" />
              <input id="dev-name" type="text" placeholder="Display name" />
              <button type="button" class="btn btn-primary btn-lg" id="dev-mint-btn">Mint Publish Token</button>
            </div>
            ${state.devMintError ? `<div class="sheet-callout sheet-callout-warn" style="margin-top:10px;font-size:12px;">${esc(state.devMintError)}</div>` : ""}
            ${
              state.mintedToken
                ? `
              <div class="sheet-callout" style="margin-top:10px;">
                <div class="row" style="justify-content:space-between;margin-bottom:4px;">
                  <strong style="font-size:12px;">Token for @${esc(state.mintedHandle)}</strong>
                  <button type="button" class="btn btn-secondary btn-sm" id="dev-copy-token-btn">Copy token</button>
                </div>
                <code class="mono" style="word-break:break-all;font-size:12px;">${esc(state.mintedToken)}</code>
              </div>
            `
                : ""
            }
          </div>
        `
            : !oauth?.githubConfigured && !oauth?.googleConfigured && (oauth?.openCliRegisterEnabled || oauth?.inviteConfigured)
              ? `
          <div style="border-top:1px solid var(--border);padding-top:12px;">
            <div class="muted" style="font-size:12px;margin-bottom:8px;"><strong>Create a Publish Token</strong> ${oauth?.inviteConfigured && !oauth?.openCliRegisterEnabled ? "(requires team invite code)" : "(existing handles are protected)"}:</div>
            <div style="display:flex;flex-direction:column;gap:8px;">
              <input id="cli-reg-handle" type="text" placeholder="Handle (e.g. your GitHub login)" />
              <input id="cli-reg-name" type="text" placeholder="Display name (optional)" />
              ${oauth?.inviteConfigured && !oauth?.openCliRegisterEnabled ? `<input id="cli-reg-invite" type="password" placeholder="Team invite code" autocomplete="off" />` : ""}
              <button type="button" class="btn btn-primary btn-lg" id="cli-reg-mint-btn">Create Publish Token</button>
            </div>
            ${state.devMintError ? `<div class="sheet-callout sheet-callout-warn" style="margin-top:10px;font-size:12px;">${esc(state.devMintError)}</div>` : ""}
            ${
              state.mintedToken
                ? `
              <div class="sheet-callout" style="margin-top:10px;">
                <div class="row" style="justify-content:space-between;margin-bottom:4px;">
                  <strong style="font-size:12px;">Token for @${esc(state.mintedHandle)}</strong>
                  <button type="button" class="btn btn-secondary btn-sm" id="dev-copy-token-btn">Copy token</button>
                </div>
                <code class="mono" style="word-break:break-all;font-size:12px;">${esc(state.mintedToken)}</code>
                <div class="dim" style="font-size:11px;margin-top:6px;">Paste in Backoffice → Settings, or save for CLI with <code class="mono">npx pgroast@latest login --hub ${esc(window.location.origin)} --token ${esc(state.mintedToken.slice(0, 18))}…</code></div>
              </div>
            `
                : ""
            }
          </div>
        `
              : !oauth?.githubConfigured && !oauth?.googleConfigured
                ? `<div class="muted" style="font-size:12px;border-top:1px solid var(--border);padding-top:10px;">Self-service token creation is currently invite-only on this hub. Ask the hub admin for a <code class="mono">pgroast_pub_…</code> token, then save it once with <code class="mono">npx pgroast@latest login --hub ${esc(window.location.origin)} --token &lt;TOKEN&gt;</code>.</div>`
                : ""
        }
      </div>
    </div>
  `;
}

/* ---- Event Binding ---- */
function bindPatchRowClicks(container: HTMLElement | Document): void {
  container.querySelectorAll<Element>("[data-open-patch]").forEach((el) => {
    const go = () => {
      const cfId = Number(el.getAttribute("data-open-patch"));
      if (cfId > 0) void openPatchPage(cfId, true, "overview", el instanceof HTMLAnchorElement ? el.hash : "");
    };
    el.addEventListener("click", ev => {
      if (el instanceof HTMLAnchorElement) {
        const click = ev as MouseEvent;
        if (click.metaKey || click.ctrlKey || click.shiftKey || click.altKey || click.button !== 0) return;
        ev.preventDefault();
      }
      go();
    });
    if (el.tagName.toLowerCase() !== "button" && el.tagName.toLowerCase() !== "a") {
      el.addEventListener("keydown", (ev) => {
        const ke = ev as KeyboardEvent;
        if (ke.key === "Enter" || ke.key === " ") {
          ke.preventDefault();
          go();
        }
      });
    }
  });
}

function bindCliCopyButtons(container: HTMLElement | Document): void {
  container.querySelectorAll<HTMLButtonElement>("[data-copy-cli]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const cmd = btn.getAttribute("data-copy-cli") || "";
      if (cmd) copyTextWithFeedback(btn, cmd, btn.textContent || "Copy");
    });
  });
}

function bindHackerClicks(container: HTMLElement | Document): void {
  container.querySelectorAll<Element>("[data-open-hacker]").forEach((el) => {
    const activate = (ev?: Event) => {
      if (ev && el.tagName.toLowerCase() === "a") {
        const me = ev as MouseEvent;
        if (me.metaKey || me.ctrlKey || me.shiftKey || me.altKey || me.button === 1) return;
        ev.preventDefault();
      }
      const slug = el.getAttribute("data-open-hacker") || "";
      if (slug) void openHackerProfile(slug, true);
    };
    el.addEventListener("click", (ev) => activate(ev));
    if (el.tagName.toLowerCase() !== "button" && el.tagName.toLowerCase() !== "a") {
      el.addEventListener("keydown", (ev) => {
        const ke = ev as KeyboardEvent;
        if (ke.key === "Enter" || ke.key === " ") {
          ke.preventDefault();
          activate();
        }
      });
    }
  });
}

function bindBriefListEvents(): void {
  const brief = state.briefDetail;
  if (!brief) return;

  document.querySelectorAll<HTMLButtonElement>("[data-sl-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.shortlistFilter = (btn.dataset.slFilter as typeof state.shortlistFilter) || "all";
      const mount = document.getElementById("brief-list-mount");
      if (mount) {
        mount.innerHTML = renderBriefListHtml(brief);
        bindBriefListEvents();
      }
    });
  });

  const mount = document.getElementById("brief-list-mount");
  if (mount) bindPatchRowClicks(mount);
}

const MORE_TABS = new Set<TabId>(["brief", "about", "lists", "contribute", "docs", "coordination", "connect"]);

function openMoreSheet(): void {
  const backdrop = document.getElementById("more-backdrop");
  const body = document.getElementById("more-sheet-body");
  const trigger = document.getElementById(window.innerWidth < 768 ? "web-mobile-more-btn" : "web-more-btn");
  if (!backdrop || !body) return;

  const items: Array<{ tab: TabId; title: string; sub: string; badge?: string }> = [
    { tab: "brief", title: "CommitFest brief", sub: "Shortlist, closing candidates and downloads" },
    { tab: "about", title: "About PgRoast", sub: "How AI reviews work" },
    { tab: "lists", title: "Mailing lists", sub: "Search the PostgreSQL archives" },
    { tab: "contribute", title: "Contribute", sub: "Use your spare AI quota to review patches" },
    { tab: "docs", title: "Documentation", sub: "CLI tutorial and API explorer" },
    { tab: "coordination", title: "Team Coordination", sub: "Opt-in reviewer claims", badge: String(state.coordinationLoaded ? state.coordination.length : state.coordinationCount) },
    { tab: "connect", title: "Personal Backoffice", sub: "Set up local builds and publishing" },
  ];

  body.innerHTML = `
    <div class="more-nav-grid">
      ${items
        .map(
          (it) => `
        <button type="button" class="more-nav-item ${!state.activePatchId && !state.activeHackerSlug && state.tab === it.tab ? "is-active" : ""}" data-more-tab="${it.tab}">
          <div style="min-width:0;flex:1;">
            <div class="more-nav-title">${esc(it.title)}</div>
            <div class="more-nav-sub">${esc(it.sub)}</div>
          </div>
          ${it.badge ? `<span class="pill mono">${esc(it.badge)}</span>` : ""}
          ${CHEVRON_SVG}
        </button>
      `,
        )
        .join("")}
    </div>
  `;

  body.querySelectorAll<HTMLButtonElement>("[data-more-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const t = btn.dataset.moreTab as TabId;
      closeMoreSheet();
      if (t) navigateToTab(t);
    });
  });

  backdrop.hidden = false;
  trigger?.setAttribute("aria-expanded", "true");
  document.body.classList.add("sheet-open");
  document.getElementById("more-close-btn")?.focus();
}

function closeMoreSheet(): void {
  const backdrop = document.getElementById("more-backdrop");
  const trigger = document.getElementById(window.innerWidth < 768 ? "web-mobile-more-btn" : "web-more-btn");
  if (!backdrop || backdrop.hidden) return;
  backdrop.hidden = true;
  trigger?.setAttribute("aria-expanded", "false");
  document.body.classList.remove("sheet-open");
  trigger?.focus();
}

function render(): void {
  const active = state.activeHackerSlug ? "hackers" : state.activePatchId ? "entries" : state.tab;
  document.querySelectorAll<HTMLButtonElement>("#web-nav .nav-link, #web-bottom-nav .btab[data-tab]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === active);
    if (btn.dataset.tab === active) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  });
  for (const moreBtn of document.querySelectorAll("#web-mobile-more-btn, #web-more-btn")) {
    moreBtn.classList.toggle("active", !state.activePatchId && !state.activeHackerSlug && MORE_TABS.has(state.tab));
  }

  const root = document.getElementById("web-main")!;
  if (state.activeHackerSlug) {
    const backLabel =
      state.returnTab === "stats"
        ? "Stats"
        : state.returnTab === "entries"
          ? "Patches"
          : state.returnTab === "brief"
            ? "Brief"
            : "Hackers";
    root.innerHTML = renderHackerProfilePage({
      profile: state.hackerProfile,
      loading: state.hackerProfileLoading,
      error: state.hackerProfileError,
      activeTab: state.hackerProfileTab,
      cfRoleFilter: state.hackerCfRoleFilter,
      backLabel,
    });
    const slug = state.activeHackerSlug;
    document.getElementById("hacker-back-btn")?.addEventListener("click", () => {
      navigateToTab(state.returnTab === "hackers" ? "hackers" : state.returnTab);
    });
    document.getElementById("hacker-copy-url-btn")?.addEventListener("click", (ev) => {
      copyTextWithFeedback(ev.currentTarget as HTMLElement, `${window.location.origin}/hacker/${encodeURIComponent(slug)}`, "Copy profile link");
    });
    document.querySelectorAll<HTMLButtonElement>("[data-hacker-year]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const yr = Number(btn.dataset.hackerYear);
        if (yr > 1990) void openHackerProfile(slug, false, yr);
      });
    });
    document.querySelectorAll<HTMLButtonElement>("[data-hacker-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.hackerProfileTab = (btn.dataset.hackerTab as HackerProfileTab) || "commits";
        render();
      });
    });
    document.querySelectorAll<HTMLButtonElement>("[data-hacker-cf-role]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.hackerCfRoleFilter = (btn.dataset.hackerCfRole as HackerCfRoleFilter) || "all";
        render();
      });
    });
    document.querySelectorAll<HTMLElement>("[data-hacker-jump-tab]").forEach((el) => {
      const jump = (ev?: Event) => {
        ev?.stopPropagation();
        state.hackerProfileTab = (el.dataset.hackerJumpTab as HackerProfileTab) || "commits";
        if (el.dataset.hackerJumpRole) {
          state.hackerCfRoleFilter = (el.dataset.hackerJumpRole as HackerCfRoleFilter) || "all";
        }
        render();
        document.getElementById("hacker-activity-feed")?.scrollIntoView({ behavior: "smooth", block: "start" });
      };
      el.addEventListener("click", jump);
      if (el.tagName.toLowerCase() !== "button") {
        el.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            jump(ev);
          }
        });
      }
    });
    bindHackerClicks(root);
    bindPatchRowClicks(root);
    return;
  }

  if (state.activePatchId) {
    root.innerHTML = renderPatchPage();
    const cfId = state.activePatchId;
    const publicShareHref = `${window.location.origin}/patch/${cfId}`;

    root.querySelector("[data-revision-thread]")?.addEventListener("click", ev => {
      ev.preventDefault();
      root.querySelector<HTMLButtonElement>('[data-mr-tab="discussion"]')?.click();
    });
    document.getElementById("patch-retry")?.addEventListener("click", () => void openPatchPage(cfId, false, state.mrTab));
    document.getElementById("patch-back-btn")?.addEventListener("click", () => {
      navigateToTab(state.returnTab);
      if (state.returnTab === "entries" || state.returnTab === "opinions") {
        window.scrollTo({ top: state.returnScroll });
        root.querySelector<HTMLElement>(`[data-open-patch="${cfId}"]`)?.focus({ preventScroll: true });
      }
    });
    document.getElementById("patch-copy-url-btn")?.addEventListener("click", (ev) => {
      const shareWithHash = location.hash ? `${publicShareHref}${location.hash}` : publicShareHref;
      copyTextWithFeedback(ev.currentTarget as HTMLElement, shareWithHash, "Copy link");
    });
    root.querySelectorAll<HTMLAnchorElement>("[data-rv2-link]").forEach((a) => {
      a.addEventListener("click", (ev) => {
        ev.preventDefault();
        const id = a.dataset.rv2Link || "";
        const target = id ? document.getElementById(id) : null;
        if (target instanceof HTMLDetailsElement) target.open = true;
        if (id) history.replaceState(null, "", `#${id}`);
        target?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      });
    });
    root.querySelectorAll<HTMLButtonElement>("[data-patch-rev]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.activePatchRev = btn.dataset.patchRev || "all";
        render();
      });
    });
    root.querySelectorAll<HTMLButtonElement>("[data-copy-repro]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const targetId = btn.dataset.copyRepro || "";
        const pre = targetId ? document.getElementById(targetId) : null;
        if (pre?.textContent) {
          copyTextWithFeedback(btn, pre.textContent, "Copy script");
        }
      });
    });
    bindCliCopyButtons(root);
    document.querySelectorAll<HTMLElement>("[data-goto-connect]").forEach((el) => {
      el.addEventListener("click", () => navigateToTab("connect"));
    });

    // Lightweight committers' signal-check feedback buttons on each published roast
    const submitOpinionFeedback = async (opinionId: number, vote: "useful" | "false_positive", note = "") => {
      try {
        const res = await api<{ ok: boolean; useful: number; falsePositive: number; myVote: "useful" | "false_positive" }>(
          `/api/v1/opinions/${opinionId}/feedback`,
          { method: "POST", body: JSON.stringify({ vote, note }) },
        );
        try {
          localStorage.setItem(`pgroast-op-vote-${opinionId}`, res.myVote);
        } catch {
          // ignore
        }
        const uEl = root.querySelector<HTMLElement>(`[data-op-useful-cnt="${opinionId}"]`);
        const fEl = root.querySelector<HTMLElement>(`[data-op-fp-cnt="${opinionId}"]`);
        if (uEl) uEl.textContent = res.useful > 0 ? String(res.useful) : "";
        if (fEl) fEl.textContent = res.falsePositive > 0 ? String(res.falsePositive) : "";
        root.querySelectorAll<HTMLButtonElement>(`[data-op-id="${opinionId}"][data-op-vote]`).forEach((b) => {
          b.classList.toggle("is-active-ok", b.dataset.opVote === "useful" && res.myVote === "useful");
          b.classList.toggle("is-active-warn", b.dataset.opVote === "false_positive" && res.myVote === "false_positive");
        });
        // Update cached opinion count in state
        const cachedOp = state.patchData?.opinions?.find((o) => o.id === opinionId);
        if (cachedOp) cachedOp.feedback = { useful: res.useful, falsePositive: res.falsePositive };
        const msgEl = root.querySelector<HTMLElement>(`[data-op-fb-msg="${opinionId}"]`);
        if (note) {
          const form = root.querySelector<HTMLFormElement>(`[data-op-fp-form="${opinionId}"]`);
          if (form) form.hidden = true;
          if (msgEl) msgEl.textContent = "Note saved -- thanks.";
        } else if (msgEl) {
          msgEl.textContent = vote === "useful" ? "Thanks!" : "Flagged (optional note below)";
        }
      } catch (err) {
        const msgEl = root.querySelector<HTMLElement>(`[data-op-fb-msg="${opinionId}"]`);
        if (msgEl) msgEl.textContent = err instanceof Error ? err.message : "Could not record feedback";
      }
    };
    root.querySelectorAll<HTMLButtonElement>("[data-op-vote][data-op-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const opId = Number(btn.dataset.opId || 0);
        const vote = btn.dataset.opVote === "false_positive" ? "false_positive" : "useful";
        if (!opId) return;
        const form = root.querySelector<HTMLFormElement>(`[data-op-fp-form="${opId}"]`);
        if (form) {
          form.hidden = vote !== "false_positive";
          if (vote === "false_positive") {
            const inp = form.querySelector<HTMLInputElement>("input");
            setTimeout(() => inp?.focus(), 30);
          }
        }
        void submitOpinionFeedback(opId, vote);
      });
    });
    root.querySelectorAll<HTMLFormElement>("[data-op-fp-form]").forEach((form) => {
      form.addEventListener("submit", (ev) => {
        ev.preventDefault();
        const opId = Number(form.dataset.opFpForm || 0);
        const inp = form.querySelector<HTMLInputElement>("input");
        const note = (inp?.value || "").trim();
        if (!opId) return;
        void submitOpinionFeedback(opId, "false_positive", note);
      });
    });

    const switchMrTab = (next: MrTabId) => {
      state.mrTab = next;
      try {
        const qs = next === "overview" ? "" : `?view=${encodeURIComponent(next)}`;
        window.history.replaceState({ patchId: cfId, tab: state.returnTab, mrTab: next }, "", `/patch/${cfId}${qs}`);
      } catch {
        // ignore
      }
      if (next === "discussion" && state.mrDiscussion?.cfId !== cfId && !state.mrDiscussionLoading) {
        void loadMrDiscussion(cfId);
        return;
      }
      if (next === "changes" && state.mrDiff?.cfId !== cfId && !state.mrDiffLoading) {
        void loadMrDiff(cfId);
        return;
      }
      render();
    };

    // GitLab MR-style tab switching (Overview / Discussion / Changes)
    bindHackerClicks(root);
    document.querySelectorAll<HTMLButtonElement>("[data-mr-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        switchMrTab((btn.dataset.mrTab as MrTabId) || "overview");
      });
    });
    document.querySelectorAll<HTMLButtonElement>("[data-jump-mr-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        switchMrTab((btn.dataset.jumpMrTab as MrTabId) || "overview");
      });
    });

    // Discussion tab controls
    document.getElementById("mr-retry-thread-btn")?.addEventListener("click", () => {
      state.mrDiscussion = null;
      state.mrDiscussionError = "";
      void loadMrDiscussion(cfId);
    });
    document.getElementById("mr-jump-latest-btn")?.addEventListener("click", () => {
      const msgs = document.querySelectorAll("#mr-timeline .mr-msg");
      msgs[msgs.length - 1]?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    document.getElementById("mr-toggle-quotes-btn")?.addEventListener("click", (ev) => {
      const btn = ev.currentTarget as HTMLButtonElement;
      const folds = Array.from(document.querySelectorAll<HTMLDetailsElement>("#mr-timeline details.mr-quote-fold"));
      const anyClosed = folds.some((d) => !d.open);
      folds.forEach((d) => {
        d.open = anyClosed;
      });
      btn.textContent = anyClosed ? "Collapse long quotes" : "Expand long quotes";
    });
    document.querySelectorAll<HTMLButtonElement>("[data-mr-author]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.mrAuthorFilter = btn.dataset.mrAuthor || "all";
        render();
      });
    });
    document.querySelectorAll<HTMLButtonElement>("[data-jump-msg]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const msgId = btn.dataset.jumpMsg || "";
        if (state.mrAuthorFilter !== "all") {
          state.mrAuthorFilter = "all";
          render();
        }
        const targetEl = document.getElementById(`mr-msg-${msgId}`);
        if (targetEl) {
          targetEl.scrollIntoView({ behavior: "smooth", block: "start" });
          targetEl.classList.remove("is-jump-target");
          void targetEl.offsetWidth;
          targetEl.classList.add("is-jump-target");
          window.setTimeout(() => targetEl.classList.remove("is-jump-target"), 1800);
        }
      });
    });

    // Changes tab controls
    document.getElementById("mr-retry-diff-btn")?.addEventListener("click", () => {
      state.mrDiff = null;
      state.mrDiffError = "";
      void loadMrDiff(cfId);
    });
    document.getElementById("mr-diff-commented-btn")?.addEventListener("click", () => {
      state.mrDiffOnlyCommented = !state.mrDiffOnlyCommented;
      render();
    });
    document.getElementById("mr-toggle-files-btn")?.addEventListener("click", (ev) => {
      const btn = ev.currentTarget as HTMLButtonElement;
      const files = Array.from(document.querySelectorAll<HTMLDetailsElement>("#mr-diff-files details.diff-file"));
      const anyOpen = files.some((d) => d.open);
      files.forEach((d) => {
        d.open = !anyOpen;
        const fp = d.dataset.diffFp || "";
        if (fp) {
          if (!anyOpen) state.mrOpenFiles.add(fp);
          else state.mrOpenFiles.delete(fp);
        }
      });
      btn.textContent = anyOpen ? "Expand all" : "Collapse all";
    });
    document.querySelectorAll<HTMLDetailsElement>("#mr-diff-files details.diff-file").forEach((d) => {
      d.addEventListener("toggle", () => {
        const fp = d.dataset.diffFp || "";
        if (!fp) return;
        if (d.open) state.mrOpenFiles.add(fp);
        else state.mrOpenFiles.delete(fp);
      });
    });
    document.querySelectorAll<HTMLButtonElement>("[data-jump-diff-file]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = btn.dataset.jumpDiffFile;
        const el = document.getElementById(`diff-file-${idx}`) as HTMLDetailsElement | null;
        if (el) {
          el.open = true;
          const fp = el.dataset.diffFp || "";
          if (fp) state.mrOpenFiles.add(fp);
          el.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      });
    });
    document.querySelectorAll<HTMLElement>("[data-viewed-wrap]").forEach((lbl) => {
      lbl.addEventListener("click", (ev) => ev.stopPropagation());
    });
    document.querySelectorAll<HTMLInputElement>("[data-mark-viewed]").forEach((cb) => {
      cb.addEventListener("change", (ev) => {
        ev.stopPropagation();
        const fp = cb.dataset.markViewed || "";
        if (!fp) return;
        if (cb.checked) {
          state.mrViewedFiles.add(fp);
          state.mrOpenFiles.delete(fp);
        } else {
          state.mrViewedFiles.delete(fp);
          state.mrOpenFiles.add(fp);
        }
        render();
      });
    });
    document.querySelectorAll<HTMLButtonElement>("[data-open-disc-msg]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const msgIdx = btn.dataset.openDiscMsg;
        state.mrTab = "discussion";
        state.mrAuthorFilter = "all";
        if (!state.mrDiscussion && !state.mrDiscussionLoading) {
          await loadMrDiscussion(cfId);
        } else {
          render();
        }
        setTimeout(() => {
          document.getElementById(`mr-msg-${msgIdx}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
        }, 60);
      });
    });
    return;
  }

  if (state.tab === "brief") root.innerHTML = renderBriefTab();
  else if (state.tab === "hackers") {
    const fullLb = state.hackersLbExpanded ? getCachedFullLeaderboard(state.hackersWindow, state.hackersLbTab) : null;
    root.innerHTML = renderHackersTab({
      overview: state.hackersOverview,
      loading: state.hackersLoading,
      error: state.hackersError,
      window: state.hackersWindow,
      lbTab: state.hackersLbTab,
      lbExpanded: state.hackersLbExpanded,
      lbLoading: state.hackersLbLoading,
      lbFilter: state.hackersLbFilter,
      lbFullRows: fullLb?.rows ?? null,
      lbFullTotal: fullLb?.total ?? null,
      rightTab: state.hackersRightTab,
      directory: state.hackersDirectory,
      dirSearch: state.hackersDirSearch,
      dirRole: state.hackersDirRole,
      dirSort: state.hackersDirSort,
    });
  } else if (state.tab === "lists") {
    root.innerHTML = renderListsTab({
      overview: state.listsOverview,
      loading: state.listsLoading,
      error: state.listsError,
      selectedList: state.listsSelected,
      search: state.listsSearch,
      attachmentsOnly: state.listsAttachmentsOnly,
      messages: state.listsMessages,
    });
  } else if (state.tab === "stats") root.innerHTML = renderStatsTab();
  else if (state.tab === "entries") root.innerHTML = renderEntriesTab();
  else if (state.tab === "opinions") root.innerHTML = renderOpinionsTab();
  else if (state.tab === "coordination") root.innerHTML = renderCoordinationTab();
  else if (state.tab === "contribute") {
    root.innerHTML = renderContributeTab({
      origin: window.location.origin,
      coverage: state.docsCoverage,
      coverageLoading: state.docsCoverageLoading,
      previewBackend: state.quotaPreviewBackend,
      previewStrategy: state.quotaPreviewStrategy,
      previewFlavour: state.quotaPreviewFlavour,
      previewLevel: state.quotaPreviewLevel,
      previewLoading: state.quotaPreviewLoading,
      previewError: state.quotaPreviewError,
      previewResult: state.quotaPreviewResult,
    });
  } else if (state.tab === "docs") {
    root.innerHTML = renderDocsTab({
      origin: window.location.origin,
      category: state.docsCategory,
      search: state.docsSearch,
      apiEndpointId: state.apiEndpointId,
      apiLang: state.apiLang,
      apiParams: state.apiParams,
      apiLiveStatus: state.apiLiveStatus,
      apiLiveOk: state.apiLiveOk,
      apiLiveMeta: state.apiLiveMeta,
      apiLiveBody: state.apiLiveBody,
      apiLiveLoading: state.apiLiveLoading,
      selectedAgent: state.selectedAgentGuide,
    });
  } else if (state.tab === "about") {
    root.innerHTML = renderAboutTab();
  } else root.innerHTML = renderConnectTab();

  bindCliCopyButtons(root);

  if (state.tab === "about") {
    root.querySelectorAll<HTMLElement>("[data-about-nav]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const target = (btn.getAttribute("data-about-nav") as TabId) || "brief";
        navigateToTab(target);
      });
    });
  }

  // Contribute tab events
  if (state.tab === "contribute") {
    bindPatchRowClicks(root);
    document.getElementById("contrib-jump-setup-btn")?.addEventListener("click", () => {
      document.getElementById("quota-setup")?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    document.getElementById("contrib-refresh-btn")?.addEventListener("click", () => {
      void loadDocsCoverage(true);
    });
    document.getElementById("contrib-copy-prompt-btn")?.addEventListener("click", (ev) => {
      copyTextWithFeedback(ev.currentTarget as HTMLElement, buildQuotaAgentPrompt(window.location.origin), "Copy agent prompt");
    });
    document.getElementById("contrib-goto-backoffice-btn")?.addEventListener("click", () => {
      navigateToTab("connect");
    });
    document.getElementById("contrib-goto-docs-btn")?.addEventListener("click", () => {
      navigateToTab("docs", true, "#cli-reference");
    });
    document.getElementById("qp-backend")?.addEventListener("change", (ev) => {
      state.quotaPreviewBackend = (ev.target as HTMLSelectElement).value || "claude";
      render();
    });
    document.getElementById("qp-strategy")?.addEventListener("change", (ev) => {
      state.quotaPreviewStrategy = (ev.target as HTMLSelectElement).value || "unroasted-first";
      render();
    });
    document.getElementById("qp-flavour")?.addEventListener("change", (ev) => {
      state.quotaPreviewFlavour = (ev.target as HTMLSelectElement).value || "auto-by-subsystem";
      render();
    });
    document.getElementById("qp-level")?.addEventListener("change", (ev) => {
      state.quotaPreviewLevel = (ev.target as HTMLSelectElement).value || "medium";
      render();
    });
    document.getElementById("quota-preview-btn")?.addEventListener("click", () => {
      void runQuotaPreview();
    });
  }

  // Docs & All Features tab events
  if (state.tab === "docs") {
    const bindDocsCardActions = (container: HTMLElement | Document) => {
      container.querySelectorAll<HTMLButtonElement>("[data-docs-nav]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const target = (btn.dataset.docsNav as TabId) || "brief";
          navigateToTab(target);
        });
      });
      container.querySelectorAll<HTMLButtonElement>("[data-copy-snippet]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const text = btn.dataset.copySnippet || "";
          if (text) copyTextWithFeedback(btn, text, btn.textContent || "Copy");
        });
      });
    };
    bindDocsCardActions(root);

    const updateDocsFeaturesOnly = () => {
      const mount = document.getElementById("docs-feature-mount");
      if (!mount) return;
      mount.innerHTML = renderDocsFeatureCards(filterDocsFeatures(state.docsCategory, state.docsSearch));
      bindDocsCardActions(mount);
    };
    const docsSearchInput = document.getElementById("docs-feature-search") as HTMLInputElement | null;
    docsSearchInput?.addEventListener("input", () => {
      state.docsSearch = docsSearchInput.value;
      updateDocsFeaturesOnly();
    });
    document.querySelectorAll<HTMLButtonElement>("[data-docs-cat]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.docsCategory = (btn.dataset.docsCat as DocsCategory) || "all";
        document.querySelectorAll<HTMLButtonElement>("[data-docs-cat]").forEach((b) => {
          b.classList.toggle("active", b.dataset.docsCat === state.docsCategory);
        });
        updateDocsFeaturesOnly();
      });
    });

    // Interactive CLI Playground builder
    const updateCliPlayground = () => {
      const cmd = (document.getElementById("pg-cli-cmd") as HTMLSelectElement | null)?.value || "roast";
      const backend = (document.getElementById("pg-cli-backend") as HTMLSelectElement | null)?.value || "claude";
      const modelRaw = ((document.getElementById("pg-cli-model") as HTMLInputElement | null)?.value || "").trim();
      const flavour = (document.getElementById("pg-cli-flavour") as HTMLSelectElement | null)?.value || "default";
      const level = (document.getElementById("pg-cli-level") as HTMLSelectElement | null)?.value || "light";
      const target = ((document.getElementById("pg-cli-target") as HTMLInputElement | null)?.value || "7388").trim() || "7388";
      const focusRaw = ((document.getElementById("pg-cli-focus") as HTMLInputElement | null)?.value || "").trim();
      const focusFlag = focusRaw ? ` --focus "${focusRaw.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : "";

      const mMatch = modelRaw.match(/^(.+?):(low|medium|high|xhigh|max|ultra)$/i);
      const baseModel = mMatch ? mMatch[1]! : modelRaw;
      const effort = mMatch ? mMatch[2]!.toLowerCase() : "";
      const envPrefix =
        backend === "codex" && modelRaw
          ? `PGROAST_CODEX_MODEL=${modelRaw} `
          : backend === "claude" && baseModel && baseModel !== "opus"
            ? `PGROAST_ROASTER_MODEL=${baseModel} PGROAST_CRITIC_MODEL=${baseModel} `
            : backend === "agy" && baseModel
              ? `PGROAST_AGY_MODEL=${baseModel} `
              : "";

      let built = "";
      if (cmd === "roast") {
        const fl = flavour === "auto-by-subsystem" ? "default" : flavour;
        built = `${envPrefix}npx pgroast@latest ${target} --backend ${backend} --level ${level} --flavour ${fl}${focusFlag}`;
      } else if (cmd === "prepare") {
        const fl = flavour === "auto-by-subsystem" ? "default" : flavour;
        built = `npx pgroast@latest prepare ${target} --level ${level} --flavour ${fl}${focusFlag}`;
      } else if (cmd === "login") {
        built = `npx pgroast@latest login`;
      } else if (cmd === "logout") {
        built = `npx pgroast@latest logout`;
      } else if (cmd === "contribute") {
        const qb = backend === "dual" ? "claude" : backend;
        built = `npx pgroast@latest contribute --once --backend ${qb}${baseModel ? ` --model ${baseModel}` : ""}${effort ? ` --effort ${effort}` : ""} --flavour ${flavour} --level ${level} --publish`;
      } else if (cmd === "batch") {
        const fl = flavour === "auto-by-subsystem" ? "default" : flavour;
        const cfNum = /^\d{1,3}$/.test(target) ? target : "62";
        built = `${envPrefix}npx pgroast@latest batch ${cfNum} --out ./out/cf${cfNum} --status open --concurrency 3 --backend ${backend} --roast-level ${level} --flavour ${fl}${focusFlag}`;
      } else if (cmd === "pushback") {
        built = `${envPrefix}npx pgroast@latest pushback ${target} --backend ${backend}`;
      } else if (cmd === "shortlist") {
        built = `npx pgroast@latest shortlist ./out/cf62 --top 20 --reject 50 --pg-repo ~/postgres`;
      } else if (cmd === "bugs") {
        built = `${envPrefix}npx pgroast@latest bugs --days 14 --limit 30 --backend ${backend}`;
      } else {
        built = `npx pgroast@latest publish ./pgroast-out/cf-${target}`;
      }
      const outEl = document.getElementById("pg-cli-output");
      if (outEl) outEl.textContent = built;
    };
    ["pg-cli-cmd", "pg-cli-backend", "pg-cli-model", "pg-cli-flavour", "pg-cli-level", "pg-cli-target", "pg-cli-focus"].forEach((id) => {
      document.getElementById(id)?.addEventListener("change", updateCliPlayground);
      document.getElementById(id)?.addEventListener("input", updateCliPlayground);
    });
    document.getElementById("pg-cli-copy-btn")?.addEventListener("click", (ev) => {
      const txt = document.getElementById("pg-cli-output")?.textContent || "";
      if (txt) copyTextWithFeedback(ev.currentTarget as HTMLElement, txt, "Copy");
    });

    // Stripe-style 3-column Interactive API Reference
    const getActiveApiEp = () => API_ENDPOINTS.find((e) => e.id === state.apiEndpointId) || API_ENDPOINTS[0]!;
    const refreshStripeCodeOnly = () => {
      const ep = getActiveApiEp();
      const pre = document.getElementById("stripe-code-pre");
      const urlEl = document.getElementById("stripe-url-preview");
      if (pre) pre.textContent = buildApiCodeSnippet(ep, state.apiLang, window.location.origin, state.apiParams);
      if (urlEl) urlEl.textContent = `${ep.method} ${buildEndpointPath(ep, state.apiParams)}`;
    };
    document.querySelectorAll<HTMLButtonElement>("[data-api-select]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextId = btn.dataset.apiSelect || "health";
        if (nextId !== state.apiEndpointId) {
          state.apiEndpointId = nextId;
          state.apiParams = {};
          state.apiLiveStatus = "";
          state.apiLiveOk = null;
          state.apiLiveMeta = "";
          state.apiLiveBody = "";
          render();
        }
      });
    });
    document.querySelectorAll<HTMLButtonElement>("[data-api-lang]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.apiLang = (btn.dataset.apiLang as ApiLang) || "curl";
        document.querySelectorAll<HTMLButtonElement>("[data-api-lang]").forEach((b) => {
          b.classList.toggle("active", b.dataset.apiLang === state.apiLang);
        });
        refreshStripeCodeOnly();
      });
    });
    document.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-api-param]").forEach((inp) => {
      const onChange = () => {
        const k = inp.getAttribute("data-api-param") || "";
        if (!k) return;
        state.apiParams[k] = inp.value;
        refreshStripeCodeOnly();
      };
      inp.addEventListener("input", onChange);
      inp.addEventListener("change", onChange);
    });
    document.getElementById("stripe-copy-code-btn")?.addEventListener("click", (ev) => {
      const txt = document.getElementById("stripe-code-pre")?.textContent || "";
      if (txt) copyTextWithFeedback(ev.currentTarget as HTMLElement, txt, "Copy");
    });
    document.getElementById("stripe-try-btn")?.addEventListener("click", async () => {
      const ep = getActiveApiEp();
      if (ep.method !== "GET") return;
      const targetPath = buildEndpointPath(ep, state.apiParams);
      state.apiLiveLoading = true;
      state.apiLiveBody = "Fetching live PostgreSQL response…";
      render();
      const t0 = performance.now();
      try {
        const res = await fetch(targetPath, { headers: { Accept: "application/json, text/plain" } });
        const ms = Math.round(performance.now() - t0);
        const raw = await res.text();
        let pretty = raw;
        try {
          pretty = JSON.stringify(JSON.parse(raw), null, 2);
        } catch {
          // plain text
        }
        state.apiLiveStatus = `${res.status} ${res.statusText || (res.ok ? "OK" : "ERROR")}`;
        state.apiLiveOk = res.ok;
        state.apiLiveMeta = `${ms} ms · ${raw.length.toLocaleString()} B`;
        state.apiLiveBody = pretty.length > 20000 ? `${pretty.slice(0, 20000)}\n… (truncated ${pretty.length - 20000} bytes)` : pretty;
      } catch (err) {
        state.apiLiveStatus = "NETWORK ERROR";
        state.apiLiveOk = false;
        state.apiLiveMeta = "";
        state.apiLiveBody = err instanceof Error ? err.message : String(err);
      } finally {
        state.apiLiveLoading = false;
        render();
      }
    });
  }

  // Hackers Observatory tab events
  if (state.tab === "hackers") {
    bindHackerClicks(root);
    document.querySelectorAll<HTMLElement>("[data-hacker-window]").forEach((el) => {
      const trigger = () => {
        const nextWin = (el.dataset.hackerWindow as HackerWindow) || "PG20";
        if (el.tagName === "TR" && state.statsSection === "git") {
          state.statsSection = "all";
        }
        void loadHackersOverview(nextWin);
        if (state.hackersLbExpanded) {
          state.hackersLbFilter = "";
          void loadFullHackerLeaderboard(nextWin, state.hackersLbTab);
        }
        if (el.tagName === "TR") {
          setTimeout(() => document.getElementById("stats-window-activity")?.scrollIntoView({ behavior: "smooth", block: "start" }), 60);
        }
      };
      el.addEventListener("click", trigger);
      const prefWin = (el.dataset.hackerWindow as HackerWindow) || "PG20";
      el.addEventListener("pointerenter", () => prefetchHackersOverview(prefWin), { passive: true });
      el.addEventListener("focus", () => prefetchHackersOverview(prefWin), { passive: true });
      if (el.tagName === "TR") {
        el.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            trigger();
          }
        });
      }
    });
    document.querySelectorAll<HTMLButtonElement>("[data-hacker-lb]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextKind = (btn.dataset.hackerLb as HackerLbKind) || "committers";
        state.hackersLbTab = nextKind;
        state.hackersLbFilter = "";
        if (state.hackersLbExpanded) {
          void loadFullHackerLeaderboard(state.hackersWindow, nextKind);
        }
        render();
      });
    });
    document.querySelectorAll<HTMLButtonElement>("[data-hacker-lb-expand]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.hackersLbExpanded = true;
        state.hackersLbFilter = "";
        void loadFullHackerLeaderboard(state.hackersWindow, state.hackersLbTab);
      });
    });
    document.querySelectorAll<HTMLButtonElement>("[data-hacker-lb-collapse]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.hackersLbExpanded = false;
        state.hackersLbFilter = "";
        render();
      });
    });
    const lbFilterInput = document.getElementById("hacker-lb-filter") as HTMLInputElement | null;
    lbFilterInput?.addEventListener("input", () => {
      state.hackersLbFilter = lbFilterInput.value;
      const mount = document.getElementById("hacker-lb-list-mount");
      const cntEl = document.getElementById("hacker-lb-count");
      const fullLb = getCachedFullLeaderboard(state.hackersWindow, state.hackersLbTab);
      if (mount && fullLb) {
        const res = renderHackerLeaderboardRows({
          lbTab: state.hackersLbTab,
          rows: fullLb.rows,
          filter: state.hackersLbFilter,
        });
        mount.innerHTML = res.html;
        bindHackerClicks(mount);
        if (cntEl) {
          cntEl.textContent = `Showing ${res.matched.toLocaleString("en-US")} of ${fullLb.total.toLocaleString("en-US")} ranked`;
        }
      }
    });
    document.querySelectorAll<HTMLButtonElement>("[data-hacker-right-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.hackersRightTab = (btn.dataset.hackerRightTab as "tax" | "subsystems") || "tax";
        render();
      });
    });
    document.querySelectorAll<HTMLElement>("[data-goto-stats]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.statsSection = "git";
        navigateToTab("stats");
      });
    });
    document.querySelectorAll<HTMLElement>("[data-goto-lists]").forEach((btn) => {
      btn.addEventListener("click", () => {
        navigateToTab("lists");
      });
    });
    const dirInput = document.getElementById("hacker-dir-search") as HTMLInputElement | null;
    dirInput?.addEventListener("input", () => {
      state.hackersDirSearch = dirInput.value;
      if (hackerDirTimer) clearTimeout(hackerDirTimer);
      hackerDirTimer = setTimeout(() => {
        void loadHackersDirectory(true);
      }, 200);
    });
    document.getElementById("hacker-dir-role")?.addEventListener("change", (ev) => {
      state.hackersDirRole = (ev.target as HTMLSelectElement).value || "all";
      void loadHackersDirectory(true);
    });
    document.getElementById("hacker-dir-sort")?.addEventListener("change", (ev) => {
      state.hackersDirSort = (ev.target as HTMLSelectElement).value || "activity";
      void loadHackersDirectory(true);
    });
  }

  // Mailing Lists Archive tab events
  if (state.tab === "lists") {
    bindHackerClicks(root);
    document.querySelectorAll<HTMLButtonElement>("[data-list-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.listsSelected = btn.dataset.listFilter || "all";
        render();
        void loadListsMessages(true);
      });
    });
    document.getElementById("lists-all-select")?.addEventListener("change", (ev) => {
      state.listsSelected = (ev.target as HTMLSelectElement).value || "all";
      render();
      void loadListsMessages(true);
    });
    document.getElementById("lists-att-only")?.addEventListener("change", (ev) => {
      state.listsAttachmentsOnly = (ev.target as HTMLInputElement).checked;
      void loadListsMessages(true);
    });
    const listInput = document.getElementById("lists-search-input") as HTMLInputElement | null;
    listInput?.addEventListener("input", () => {
      state.listsSearch = listInput.value;
      if (listsSearchTimer) clearTimeout(listsSearchTimer);
      listsSearchTimer = setTimeout(() => {
        void loadListsMessages(true);
      }, 200);
    });
  }

  // Stats tab events
  if (state.tab === "stats") {
    bindPatchRowClicks(root);
    bindHackerClicks(root);
    document.getElementById("stats-refresh-btn")?.addEventListener("click", () => void loadStatsOverview(true));
    document.querySelectorAll<HTMLButtonElement>("[data-stats-section]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.statsSection = (btn.dataset.statsSection as StatsSection) || "all";
        render();
      });
    });
    document.querySelectorAll<HTMLElement>("[data-hacker-window]").forEach((el) => {
      const trigger = () => {
        const nextWin = (el.dataset.hackerWindow as HackerWindow) || "PG20";
        if (el.tagName === "TR" && state.statsSection === "git") {
          state.statsSection = "all";
        }
        void loadHackersOverview(nextWin);
        if (state.hackersLbExpanded) {
          state.hackersLbFilter = "";
          void loadFullHackerLeaderboard(nextWin, state.hackersLbTab);
        }
        if (el.tagName === "TR") {
          setTimeout(() => document.getElementById("stats-window-activity")?.scrollIntoView({ behavior: "smooth", block: "start" }), 60);
        }
      };
      el.addEventListener("click", trigger);
      const prefWin = (el.dataset.hackerWindow as HackerWindow) || "PG20";
      el.addEventListener("pointerenter", () => prefetchHackersOverview(prefWin), { passive: true });
      el.addEventListener("focus", () => prefetchHackersOverview(prefWin), { passive: true });
      if (el.tagName === "TR") {
        el.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            trigger();
          }
        });
      }
    });
    document.querySelectorAll<HTMLButtonElement>("[data-stats-qfilter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.statsQueueFilter = (btn.dataset.statsQfilter as StatsQueueFilter) || "all";
        render();
      });
    });
    document.querySelectorAll<HTMLButtonElement>("[data-stats-dfilter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.statsDarkFilter = (btn.dataset.statsDfilter as StatsDarkFilter) || "all";
        render();
      });
    });
    document.querySelectorAll<Element>("[data-stats-topic]").forEach((el) => {
      const activate = () => {
        const topic = (el.getAttribute("data-stats-topic") || "").split("/")[0]!.trim();
        jumpToEntries({ search: topic, verdict: "all", status: "all" });
      };
      el.addEventListener("click", activate);
      if (el.tagName.toLowerCase() !== "button") {
        el.addEventListener("keydown", (ev) => {
          const ke = ev as KeyboardEvent;
          if (ke.key === "Enter" || ke.key === " ") {
            ke.preventDefault();
            activate();
          }
        });
      }
    });
    document.querySelectorAll<HTMLElement>("[data-stats-verdict]").forEach((el) => {
      el.addEventListener("click", () => {
        const verdict = (el.dataset.statsVerdict || "all").trim();
        jumpToEntries({ verdict, status: "all", search: "" });
      });
    });
    document.querySelectorAll<HTMLElement>("[data-stats-matrix-status]").forEach((el) => {
      const activate = () => {
        const status = (el.dataset.statsMatrixStatus || "all").trim();
        const verdict = (el.dataset.statsMatrixVerdict || "all").trim();
        jumpToEntries({ status, verdict, search: "" });
      };
      el.addEventListener("click", activate);
      if (el.tagName.toLowerCase() !== "button") {
        el.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            activate();
          }
        });
      }
    });
    document.querySelectorAll<HTMLElement>("[data-stats-person]").forEach((el) => {
      el.addEventListener("click", () => {
        const name = (el.dataset.statsPerson || "").trim();
        if (name) jumpToEntries({ search: name, verdict: "all", status: "all" });
      });
    });
    document.querySelectorAll<Element>("[data-stats-roaster]").forEach((el) => {
      const activate = () => {
        const handle = (el.getAttribute("data-stats-roaster") || "").trim();
        state.opSearch = handle;
        state.opLevel = "all";
        state.opVerdict = "all";
        state.opModel = "all";
        state.opPage = 1;
        navigateToTab("opinions");
      };
      el.addEventListener("click", (ev) => {
        if ((ev.target as HTMLElement | null)?.closest("[data-open-hacker]")) return;
        activate();
      });
      el.addEventListener("keydown", (ev) => {
        const ke = ev as KeyboardEvent;
        if (ke.key === "Enter" || ke.key === " ") {
          ke.preventDefault();
          activate();
        }
      });
    });
    document.querySelectorAll<HTMLButtonElement>("[data-stats-goto-contribute]").forEach((btn) => {
      btn.addEventListener("click", () => navigateToTab("contribute"));
    });
  }

  // Opinions tab events (search, depth/verdict/model filters, sort, pagination)
  if (state.tab === "opinions") {
    bindOpinionsListOnlyEvents();
    document.getElementById("opinions-goto-team-btn")?.addEventListener("click", () => navigateToTab("coordination"));
    const opSearch = document.getElementById("op-search-input") as HTMLInputElement | null;
    opSearch?.addEventListener("input", () => {
      state.opSearch = opSearch.value;
      state.opPage = 1;
      updateOpinionsListOnly();
    });
    document.getElementById("op-model-select")?.addEventListener("change", (ev) => {
      state.opModel = (ev.target as HTMLSelectElement).value || "all";
      state.opPage = 1;
      updateOpinionsListOnly();
    });
    document.getElementById("op-sort-select")?.addEventListener("change", (ev) => {
      state.opSort = ((ev.target as HTMLSelectElement).value as typeof state.opSort) || "newest";
      state.opPage = 1;
      updateOpinionsListOnly();
    });
    document.getElementById("op-level-select")?.addEventListener("change", ev => {
      state.opLevel = (ev.target as HTMLSelectElement).value as typeof state.opLevel;
      state.opPage = 1;
      updateOpinionsListOnly();
    });
    document.getElementById("op-verdict-select")?.addEventListener("change", ev => {
      state.opVerdict = (ev.target as HTMLSelectElement).value;
      state.opPage = 1;
      updateOpinionsListOnly();
    });
  }

  // Coordination tab row links
  if (state.tab === "coordination") {
    bindPatchRowClicks(root);
  }

  // Coverage and brief controls
  document.querySelectorAll<HTMLElement>("[data-home-nav]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = (btn.dataset.homeNav as TabId) || "contribute";
      navigateToTab(target);
    });
  });
  document.querySelectorAll<HTMLElement>("[data-home-jump-unroasted]").forEach((btn) => {
    btn.addEventListener("click", () => {
      jumpToEntries({ verdict: "UNROASTED", status: "all", search: "", commitfestId: 0 });
    });
  });
  document.querySelectorAll<HTMLElement>("[data-cf-jump-cf]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const cfId = Number(btn.dataset.cfJumpCf || 0) || 0;
      const verdict = btn.dataset.cfJumpVerdict || "all";
      const status = btn.dataset.cfJumpStatus || "all";
      jumpToEntries({ commitfestId: cfId, verdict, status, search: "" });
    });
  });
  document.querySelectorAll<HTMLElement>("[data-cf-copy-roast]").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      const patchId = btn.dataset.cfCopyRoast || "";
      if (!patchId) return;
      const cmd = `npx pgroast@latest ${patchId} --level medium --publish`;
      copyTextWithFeedback(ev.currentTarget as HTMLElement, cmd, `Roast CF ${patchId}`);
    });
  });

  document.getElementById("goto-connect-btn")?.addEventListener("click", () => {
    navigateToTab("connect");
  });
  const exportBtn = document.getElementById("export-toggle-btn");
  const exportMenu = document.getElementById("export-menu");
  exportBtn?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (!exportMenu) return;
    const open = exportMenu.hidden;
    exportMenu.hidden = !open;
    exportBtn.setAttribute("aria-expanded", String(open));
  });

  document.getElementById("brief-select")?.addEventListener("change", async (ev) => {
    state.selectedBriefSlug = (ev.target as HTMLSelectElement).value;
    await loadBriefDetail(state.selectedBriefSlug);
    render();
  });

  document.querySelectorAll<HTMLButtonElement>("[data-brief-seg]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.briefSegment = (btn.dataset.briefSeg as "shortlist" | "closing") || "shortlist";
      document.querySelectorAll<HTMLButtonElement>("[data-brief-seg]").forEach((b) => {
        b.classList.toggle("active", b.dataset.briefSeg === state.briefSegment);
      });
      const mount = document.getElementById("brief-list-mount");
      if (mount && state.briefDetail) {
        mount.innerHTML = renderBriefListHtml(state.briefDetail);
        bindBriefListEvents();
      }
    });
  });

  const briefFestival = state.tab === "brief"
    ? Number(state.briefDetail?.commitfest_label.match(/#(\d+)/)?.[1]) || undefined
    : undefined;
  document.querySelectorAll<HTMLElement>("[data-jump-verdict]").forEach((el) => {
    el.addEventListener("click", () => {
      jumpToEntries({ verdict: el.dataset.jumpVerdict || "all", status: "all", commitfestId: briefFestival });
    });
  });

  document.querySelectorAll<Element>("[data-mx-status]").forEach((el) => {
    const activate = () => {
      jumpToEntries({
        commitfestId: briefFestival,
        status: el.getAttribute("data-mx-status") || "all",
        verdict: el.getAttribute("data-mx-verdict") || "all",
        search: "",
      });
    };
    el.addEventListener("click", activate);
    if (el.tagName.toLowerCase() !== "button") {
      el.addEventListener("keydown", (ev) => {
        const ke = ev as KeyboardEvent;
        if (ke.key === "Enter" || ke.key === " ") {
          ke.preventDefault();
          activate();
        }
      });
    }
  });

  if (state.tab === "brief") bindBriefListEvents();

  // Clickable Roasts filter shortcuts (e.g. backend pills & top contributors on /contribute)
  root.querySelectorAll<HTMLElement>("[data-open-roasts-q]").forEach((el) => {
    el.addEventListener("click", () => {
      const q = (el.dataset.openRoastsQ || "").trim();
      state.opSearch = q;
      state.opLevel = "all";
      state.opVerdict = "all";
      state.opModel = "all";
      state.opPage = 1;
      navigateToTab("opinions");
    });
  });

  if (state.tab === "entries") bindEntryControls(root);

  // Connect / Backoffice tab events
  const installPromptText = buildBackofficeInstallPrompt();
  document.getElementById("connect-copy-prompt-btn")?.addEventListener("click", (ev) => {
    copyTextWithFeedback(ev.currentTarget as HTMLElement, installPromptText, "Copy AI Agent Install Prompt");
  });
  document.getElementById("connect-copy-prompt-card-btn")?.addEventListener("click", (ev) => {
    copyTextWithFeedback(ev.currentTarget as HTMLElement, installPromptText, "Copy prompt");
  });
  document.getElementById("connect-copy-cmd-btn")?.addEventListener("click", (ev) => {
    copyTextWithFeedback(ev.currentTarget as HTMLElement, "bun run app:local", "Copy start cmd");
  });
  document.getElementById("dev-copy-token-btn")?.addEventListener("click", (ev) => {
    copyTextWithFeedback(ev.currentTarget as HTMLElement, state.mintedToken, "Copy token");
  });
  document.getElementById("connect-forget-browser-btn")?.addEventListener("click", async () => {
    try {
      await fetch("/api/v1/auth/forget", { method: "POST" });
    } catch {
      // ignore
    }
    state.browserConnected = null;
    render();
  });
  document.getElementById("cli-reg-mint-btn")?.addEventListener("click", async () => {
    const handle = (document.getElementById("cli-reg-handle") as HTMLInputElement | null)?.value.trim() || "";
    const name = (document.getElementById("cli-reg-name") as HTMLInputElement | null)?.value.trim() || "";
    const inviteCode = (document.getElementById("cli-reg-invite") as HTMLInputElement | null)?.value.trim() || "";
    if (!handle) {
      state.devMintError = "Please enter a handle first.";
      render();
      return;
    }
    state.devMintError = "";
    try {
      const res = await api<{ token: string; contributor: { handle: string } }>("/api/v1/auth/cli-register", {
        method: "POST",
        body: JSON.stringify({ handle, name: name || handle, ...(inviteCode ? { inviteCode } : {}) }),
      });
      state.mintedToken = res.token;
      state.mintedHandle = res.contributor.handle;
    } catch (err) {
      state.devMintError = err instanceof Error ? err.message : String(err);
    }
    render();
  });
  document.getElementById("dev-mint-btn")?.addEventListener("click", async () => {
    const provider = (document.getElementById("dev-prov") as HTMLSelectElement).value;
    const handle = (document.getElementById("dev-handle") as HTMLInputElement).value.trim();
    const name = (document.getElementById("dev-name") as HTMLInputElement).value.trim();
    if (!handle) {
      state.devMintError = "Please enter a handle first.";
      render();
      return;
    }
    state.devMintError = "";
    try {
      const res = await api<{ token: string; contributor: { handle: string } }>("/api/v1/tokens/dev", {
        method: "POST",
        body: JSON.stringify({ provider, handle, name: name || handle }),
      });
      state.mintedToken = res.token;
      state.mintedHandle = res.contributor.handle;
    } catch (err) {
      state.devMintError = err instanceof Error ? err.message : String(err);
    }
    render();
  });
}

/* ---- Global Shell Listeners ---- */
document.querySelectorAll<HTMLButtonElement>("#web-nav .nav-link[data-tab], #web-bottom-nav .btab[data-tab]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const tab = btn.dataset.tab as TabId | undefined;
    if (tab) navigateToTab(tab);
  });
});

const joinDialog = document.getElementById("join-dialog") as HTMLDialogElement;
const joinPatch = document.getElementById("join-patch") as HTMLInputElement;
joinPatch.addEventListener("input", showJoinCommands);
function showJoinCommands(): void {
  const area = document.getElementById("join-commands")!;
  const id = patchIdFromSearch(joinPatch.value);
  area.innerHTML = !id && joinPatch.value.trim()
    ? `<p role="status">Enter a patch ID or CommitFest patch URL.</p>`
    : renderJoinCommands(location.origin, state.heroJoinMode, id);
  area.querySelectorAll<HTMLButtonElement>("[data-hero-join-mode]").forEach(btn => {
    btn.addEventListener("click", () => {
      state.heroJoinMode = btn.dataset.heroJoinMode === "cli" ? "cli" : "agent";
      showJoinCommands();
      area.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
    });
  });
  area.querySelector("#hero-join-copy-btn")?.addEventListener("click", ev => {
    const btn = ev.currentTarget as HTMLButtonElement;
    copyTextWithFeedback(btn, area.querySelector("#hero-join-cmd")!.textContent || "", btn.textContent || "Copy");
  });
}
document.getElementById("join-btn")?.addEventListener("click", () => {
  joinPatch.value = state.activePatchId ? String(state.activePatchId) : "";
  showJoinCommands();
  joinDialog.showModal();
  joinPatch.focus();
});

document.getElementById("web-home-btn")?.addEventListener("click", () => {
  state.filters = readPatchFilters(new URL("/", location.href));
  state.filtersOpen = state.coverageOpen = false;
  state.entryLimit = 40;
  navigateToTab("entries");
});

document.getElementById("footer-about-link")?.addEventListener("click", (ev) => {
  ev.preventDefault();
  navigateToTab("about");
});

document.addEventListener("click", (ev) => {
  const agentTab = (ev.target as Element | null)?.closest<HTMLElement>("[data-agent-guide]");
  if (agentTab) {
    const nextAgent = agentTab.dataset.agentGuide as AgentGuideId | undefined;
    if (nextAgent && AGENT_GUIDES.some((g) => g.id === nextAgent) && nextAgent !== state.selectedAgentGuide) {
      state.selectedAgentGuide = nextAgent;
      try {
        localStorage.setItem("pgroast_agent_guide", nextAgent);
      } catch {
        // ignore
      }
      render();
    }
    return;
  }
  const boCopy = (ev.target as Element | null)?.closest<HTMLElement>("[data-copy-bo-prompt]");
  if (boCopy) {
    ev.preventDefault();
    ev.stopPropagation();
    copyTextWithFeedback(boCopy, buildBackofficeInstallPrompt(), boCopy.textContent || "Copy AI Agent Install Prompt");
    return;
  }
});

document.getElementById("web-main")?.addEventListener("click", (ev) => {
  const el = ev.target as Element | null;
  const qsBtn = el?.closest<HTMLElement>("#intro-quickstart-btn, #patch-goto-quickstart-btn");
  if (qsBtn) {
    ev.preventDefault();
    navigateToTab("docs", true, "#quickstart");
    return;
  }
  const trigger = el?.closest<HTMLElement>("[data-open-about]");
  if (!trigger) return;
  ev.preventDefault();
  ev.stopPropagation();
  const hash = trigger.getAttribute("data-open-about") || "";
  navigateToTab("about", true, hash);
});

document.getElementById("footer-contribute-link")?.addEventListener("click", (ev) => {
  ev.preventDefault();
  navigateToTab("contribute");
});

document.getElementById("footer-docs-link")?.addEventListener("click", (ev) => {
  ev.preventDefault();
  navigateToTab("docs");
});

document.getElementById("web-space-btn")?.addEventListener("click", () => {
  joinDialog.close();
  openSpaceSwitcher();
});

document.getElementById("space-close-btn")?.addEventListener("click", closeSpaceSwitcher);
document.getElementById("space-backdrop")?.addEventListener("click", (ev) => {
  if (ev.target === ev.currentTarget) closeSpaceSwitcher();
});

document.getElementById("web-quick-search-btn")?.addEventListener("click", () => {
  jumpToEntries({ focusSearch: true });
});

const WEB_THEMES: Array<{ id: string; label: string; bg: string; accent: string }> = [
  { id: "dark", label: "Midnight", bg: "#0b0c0e", accent: "#5e6ad2" },
  { id: "light", label: "Daylight", bg: "#ffffff", accent: "#5e6ad2" },
  { id: "paper", label: "Warm Paper", bg: "#faf8f4", accent: "#ac471e" },
  { id: "espresso", label: "Espresso", bg: "#14100d", accent: "#c97842" },
  { id: "nord", label: "Nord", bg: "#2e3440", accent: "#88c0d0" },
  { id: "tokyo", label: "Tokyo Night", bg: "#1a1b26", accent: "#7aa2f7" },
  { id: "postgres", label: "Postgres Classic", bg: "#f6f9fc", accent: "#336791" },
  { id: "contrast", label: "High Contrast", bg: "#000000", accent: "#6cb6ff" },
];
const validWebThemeIds = new Set(WEB_THEMES.map((t) => t.id));
const DEFAULT_DAY_THEME = "paper";
const DEFAULT_NIGHT_THEME = "espresso";

let webThemeMode: string = "system";
let webDayTheme: string = DEFAULT_DAY_THEME;
let webNightTheme: string = DEFAULT_NIGHT_THEME;
const systemDarkMq = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

function isSystemNight(): boolean {
  if (systemDarkMq) return systemDarkMq.matches;
  return false;
}

function getResolvedWebTheme(): string {
  if (webThemeMode === "system") {
    return isSystemNight() ? webNightTheme : webDayTheme;
  }
  return validWebThemeIds.has(webThemeMode) ? webThemeMode : DEFAULT_DAY_THEME;
}

function renderWebThemeMenu(): void {
  const menu = document.getElementById("web-theme-menu");
  if (!menu) return;
  const isSys = webThemeMode === "system";
  const dayInfo = WEB_THEMES.find((t) => t.id === webDayTheme) || WEB_THEMES[2]!;
  const nightInfo = WEB_THEMES.find((t) => t.id === webNightTheme) || WEB_THEMES[3]!;
  const nowLabel = isSystemNight() ? "Night" : "Day";
  const optsHtml = (selected: string) =>
    WEB_THEMES.map((t) => `<option value="${t.id}" ${t.id === selected ? "selected" : ""}>${esc(t.label)}</option>`).join("");

  menu.innerHTML =
    `<div class="theme-menu-head">Appearance</div>` +
    `<button type="button" class="theme-opt ${isSys ? "active" : ""}" role="menuitemradio" aria-checked="${isSys}" data-pick-theme="system">` +
    `<span class="theme-swatch" style="background:linear-gradient(135deg,${dayInfo.bg} 50%,${nightInfo.bg} 50%);"><span class="theme-swatch-accent" style="background:${isSystemNight() ? nightInfo.accent : dayInfo.accent};"></span></span>` +
    `<span>System <span class="dim" style="font-size:11px;">(${nowLabel})</span></span>` +
    `${isSys ? `<span class="theme-check">✓</span>` : ""}` +
    `</button>` +
    `<div class="theme-sys-box">` +
    `<label class="theme-sys-row"><span>☀ Day</span><select id="web-theme-day-sel" aria-label="Day theme">${optsHtml(webDayTheme)}</select></label>` +
    `<label class="theme-sys-row"><span>☾ Night</span><select id="web-theme-night-sel" aria-label="Night theme">${optsHtml(webNightTheme)}</select></label>` +
    `</div>` +
    `<div class="theme-menu-divider"></div>` +
    `<div class="theme-menu-head">Fixed Theme</div>` +
    WEB_THEMES.map(
      (t) => `
      <button type="button" class="theme-opt ${!isSys && t.id === webThemeMode ? "active" : ""}" role="menuitemradio" aria-checked="${!isSys && t.id === webThemeMode}" data-pick-theme="${t.id}">
        <span class="theme-swatch" style="background:${t.bg};"><span class="theme-swatch-accent" style="background:${t.accent};"></span></span>
        <span>${esc(t.label)}</span>
        ${!isSys && t.id === webThemeMode ? `<span class="theme-check">✓</span>` : ""}
      </button>
    `,
    ).join("");
}

function applyWebTheme(modeOrId: string, persist = true): void {
  webThemeMode = modeOrId === "system" || validWebThemeIds.has(modeOrId) ? modeOrId : "system";
  const resolved = getResolvedWebTheme();
  document.documentElement.setAttribute("data-theme", resolved);
  const meta = document.getElementById("meta-theme-color");
  const info = WEB_THEMES.find((t) => t.id === resolved);
  if (meta && info) meta.setAttribute("content", info.bg);
  if (persist) {
    try {
      localStorage.setItem("pgroast-web-theme", webThemeMode);
      localStorage.setItem("pgroast-web-theme-day", webDayTheme);
      localStorage.setItem("pgroast-web-theme-night", webNightTheme);
    } catch {
      // ignore private browsing storage errors
    }
  }
  renderWebThemeMenu();
}

function closeThemeMenu(): void {
  const menu = document.getElementById("web-theme-menu");
  const btn = document.getElementById("web-theme-btn");
  if (menu && !menu.hidden) menu.hidden = true;
  if (btn) btn.setAttribute("aria-expanded", "false");
}

document.getElementById("web-theme-btn")?.addEventListener("click", (ev) => {
  ev.stopPropagation();
  const menu = document.getElementById("web-theme-menu");
  const btn = document.getElementById("web-theme-btn");
  if (!menu) return;
  const opening = menu.hidden;
  if (opening) renderWebThemeMenu();
  menu.hidden = !opening;
  btn?.setAttribute("aria-expanded", String(opening));
});

document.getElementById("web-theme-menu")?.addEventListener("click", (ev) => {
  ev.stopPropagation();
  const pick = (ev.target as HTMLElement).closest<HTMLButtonElement>("[data-pick-theme]");
  if (!pick?.dataset.pickTheme) return;
  applyWebTheme(pick.dataset.pickTheme, true);
  if (pick.dataset.pickTheme !== "system") closeThemeMenu();
});

document.getElementById("web-theme-menu")?.addEventListener("change", (ev) => {
  ev.stopPropagation();
  const target = ev.target as HTMLSelectElement;
  if (target.id === "web-theme-day-sel" && validWebThemeIds.has(target.value)) {
    webDayTheme = target.value;
    applyWebTheme("system", true);
  } else if (target.id === "web-theme-night-sel" && validWebThemeIds.has(target.value)) {
    webNightTheme = target.value;
    applyWebTheme("system", true);
  }
});

systemDarkMq?.addEventListener?.("change", () => {
  if (webThemeMode === "system") applyWebTheme("system", false);
});

// Close dropdown menus when clicking outside
document.addEventListener("click", () => {
  const exportMenu = document.getElementById("export-menu");
  if (exportMenu && !exportMenu.hidden) exportMenu.hidden = true;
  closeThemeMenu();
});

// Browser / iPhone Back-swipe navigation
window.addEventListener("popstate", () => {
  const route = parseRouteFromLocation();
  if (route.patchId) {
    // Hash-only navigation inside the same patch should NOT refetch or wipe open findings
    if (state.activePatchId === route.patchId && state.mrTab === (route.mrTab || "overview") && state.patchData) {
      if (selectRevisionForHash(state.patchData.opinions || [], location.hash)) {
        render();
      }
      const anchor = location.hash.match(/^#(?:roast-\d+|rv2-\d+-[A-Za-z0-9_-]+)$/)?.[0];
      if (anchor) {
        const target = document.getElementById(anchor.slice(1));
        if (target instanceof HTMLDetailsElement) target.open = true;
        target?.scrollIntoView();
      }
      return;
    }
    void openPatchPage(route.patchId, false, route.mrTab);
  } else if (route.hackerSlug) {
    void openHackerProfile(route.hackerSlug, false);
  } else {
    state.activePatchId = null;
    state.patchData = null;
    state.activeHackerSlug = null;
    state.hackerProfile = null;
    state.tab = route.tab;
    if (route.tab === "entries") {
      state.filters = readPatchFilters(new URL(location.href));
      state.filtersOpen = state.coverageOpen = false;
    }
    document.title = `${TAB_TITLES[route.tab]} — PgRoast`;
    render();
    ensureTabData(route.tab);
  }
});

document.getElementById("web-more-btn")?.addEventListener("click", openMoreSheet);
document.getElementById("web-mobile-more-btn")?.addEventListener("click", () => openMoreSheet());
document.getElementById("more-close-btn")?.addEventListener("click", () => closeMoreSheet());
document.getElementById("more-backdrop")?.addEventListener("click", (ev) => {
  if (ev.target === ev.currentTarget) closeMoreSheet();
});

document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") {
    closeSpaceSwitcher();
    closeMoreSheet();
    closeThemeMenu();
  }
});

// Restore saved or system theme on load (default: System -> Warm Paper at day, Espresso at night)
try {
  const savedDay = localStorage.getItem("pgroast-web-theme-day");
  const savedNight = localStorage.getItem("pgroast-web-theme-night");
  if (savedDay && validWebThemeIds.has(savedDay)) webDayTheme = savedDay;
  if (savedNight && validWebThemeIds.has(savedNight)) webNightTheme = savedNight;
  const saved = localStorage.getItem("pgroast-web-theme");
  if (saved && (saved === "system" || validWebThemeIds.has(saved))) {
    applyWebTheme(saved, false);
  } else {
    applyWebTheme("system", false);
  }
} catch {
  applyWebTheme("system", false);
}

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}

initVizInteractions();
void loadAll();
