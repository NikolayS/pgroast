// Resolve a CLI argument to a CommitFest entry and/or a mailing-list thread, fetch it
// (cached, polite), apply --blind / --before, and collect the prose of the proposal's patches.

import { existsSync, statSync } from "node:fs";
import { cachePath, fetchText } from "./fetch.ts";
import {
  flatThreadUrl,
  messageUrl,
  parseCommitfestPatch,
  parseFlatThread,
  parseSingleMessagePage,
  selectNonFlatMessageIds,
} from "./parse.ts";
import { extractPatchCodeHunks, extractPatchProse, isReadableAttachment, MAX_DOC_HUNK_CHARS } from "./patchprose.ts";
import type {
  CfEntry,
  InputRef,
  LoadOptions,
  PatchProse,
  ProposalInput,
  Thread,
  ThreadMessage,
} from "./types.ts";

/** Attachments larger than this are not downloaded. */
export const MAX_ATTACHMENT_BYTES = 1536 * 1024;
const LIVE_PAGE_TTL = 15 * 60_000;

/** At most this many attachments are read per run. */
export const MAX_ATTACHMENTS = 8;
/** Default cap on individual /message-id/ pages fetched when /message-id/flat/ falls back. */
export const DEFAULT_MAX_NONFLAT_MESSAGES = 35;

/** Consecutive /message-id/flat/ failures before bypassing /flat/ directly to /message-id/. */
export const FLAT_FAIL_THRESHOLD = 2;
/** Cooldown (ms) before probing /message-id/flat/ again after the breaker trips. */
export const FLAT_COOLDOWN_MS = 10 * 60_000;

let flatConsecutiveFails = 0;
let flatBypassUntilMs = 0;

export function resetFlatCircuitBreaker(): void {
  flatConsecutiveFails = 0;
  flatBypassUntilMs = 0;
}

export function getFlatCircuitBreakerState(): {
  consecutiveFails: number;
  bypassUntilMs: number;
  isOpen: boolean;
} {
  const isOpen = flatConsecutiveFails >= FLAT_FAIL_THRESHOLD && Date.now() < flatBypassUntilMs;
  return { consecutiveFails: flatConsecutiveFails, bypassUntilMs: flatBypassUntilMs, isOpen };
}

export function parseInputRef(arg: string): InputRef {
  const s = arg.trim();
  if (/^\d+$/.test(s)) return { kind: "cf", id: Number(s) };

  const cf = s.match(/^https?:\/\/commitfest\.postgresql\.org\/(?:patch\/(\d+)|\d+\/(\d+))\/?/i);
  if (cf) return { kind: "cf", id: Number(cf[1] ?? cf[2]) };

  const arch = s.match(
    /^https?:\/\/(?:www\.)?postgresql\.org\/message-id\/(?:flat\/|raw\/|mbox\/)?([^?#]+?)\/?(?:[?#].*)?$/i,
  );
  const short = s.match(/^https?:\/\/postgr\.es\/m\/([^?#]+?)\/?(?:[?#].*)?$/i);
  const raw = arch?.[1] ?? short?.[1];
  if (raw) {
    let id = raw;
    try {
      id = decodeURIComponent(raw);
    } catch {
      // keep as is
    }
    return { kind: "msgid", messageId: id };
  }
  if (/^<?[^\s<>@]+@[^\s<>@]+>?$/.test(s)) return { kind: "msgid", messageId: s.replace(/^<|>$/g, "") };
  throw new Error(
    `cannot understand input "${arg}": expected a CommitFest patch id or URL, a message-id, or a postgresql.org thread URL`,
  );
}

export function validateDate(d: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d + "T00:00:00Z"))) {
    throw new Error(`bad date "${d}": expected YYYY-MM-DD`);
  }
  return d;
}

/** Apply --before (strictly before the date, UTC) and --blind (first N). Both may apply. */
export function filterMessages(
  messages: ThreadMessage[],
  opts: { blind?: number | null; before?: string | null },
): ThreadMessage[] {
  let out = messages;
  if (opts.before) {
    const cutoff = validateDate(opts.before) + "T00:00:00Z";
    out = out.filter((m) => m.date !== "" && m.date < cutoff);
  }
  if (opts.blind != null) {
    if (!Number.isInteger(opts.blind) || opts.blind < 1) throw new Error("--blind needs a positive integer");
    out = out.slice(0, opts.blind);
  }
  return out;
}

/**
 * Remove what would reveal the outcome. With --blind the whole status/history/reviewer
 * part goes; with only --before, history entries before the cutoff are kept.
 */
export function redactCf(cf: CfEntry, opts: { blind?: number | null; before?: string | null }): CfEntry {
  if (opts.blind == null && !opts.before) return cf;
  const cutoff = opts.before ? opts.before + "T00:00:00Z" : null;
  return {
    ...cf,
    status: null,
    statuses: [],
    reviewers: "",
    committer: "",
    targetVersion: "",
    links: [],
    history:
      opts.blind == null && cutoff
        ? cf.history.filter((h) => h.when < cutoff && !/^Closed in commitfest/i.test(h.what))
        : [],
    threads: cf.threads.map((t) => ({ ...t, latestAt: null })),
    redacted: true,
  };
}

/** True when an attachment is explicitly marked nocfbot (auxiliary/side patch, not the main patch series). */
export function isNocfbotAttachment(name: string): boolean {
  return /(?:^|[._-])nocfbot(?:$|[._-])/i.test(name) || /\.nocfbot$/i.test(name);
}

/** True when an attachment is a patch/diff file that cfbot would pick up. */
function isCfbotPatchAttachment(name: string, contentType: string): boolean {
  if (isNocfbotAttachment(name)) return false;
  if (!isReadableAttachment(name, contentType)) return false;
  return /\.(patch|diff)$/i.test(name);
}

/** Infer a revision label like "v8", "v13", or "v20251216" from patch attachment filenames. */
export function inferPatchVersion(names: string[]): string | null {
  for (const name of names) {
    if (isNocfbotAttachment(name)) continue;
    const dated = name.match(/^v(\d{4}-\d{2}-\d{2})(?=[-_.]|$)/i);
    if (dated) return `v${dated[1]}`;
    const lead = name.match(/^v(\d+(?:\.\d+)*)(?=[-_.]|$)/i);
    if (lead) return `v${lead[1]}`;
    const mid = name.match(/[-_.]v(\d+(?:\.\d+)*)(?=[-_.](?:patch|diff|txt)|\b)/i);
    if (mid) return `v${mid[1]}`;
  }
  return null;
}

/**
 * Messages whose attachments describe the proposal:
 *  1. The latest visible message with a patch attachment from ANY sender (matching cfbot's rule,
 *     skipping `nocfbot*` attachments).
 *  2. The first visible message with a patch attachment (if different, for comparison/context).
 */
export function pickProposalMessages(messages: ThreadMessage[]): ThreadMessage[] {
  let withPatch = messages.filter((m) => m.attachments.some((a) => isCfbotPatchAttachment(a.name, a.contentType)));
  if (withPatch.length === 0) {
    withPatch = messages.filter((m) =>
      m.attachments.some((a) => !isNocfbotAttachment(a.name) && isReadableAttachment(a.name, a.contentType)),
    );
  }
  if (withPatch.length === 0) return [];
  const first = withPatch[0]!;
  // A reviewer can attach an unversioned diagnostic helper after a real
  // series. Require an explicit diagnostic signal, not just a sender change.
  let i = withPatch.length - 1;
  while (i > 0) {
    const msg = withPatch[i]!;
    const patches = msg.attachments.filter(a => isCfbotPatchAttachment(a.name, a.contentType));
    const prose = msg.body.split("\n").filter(line => !/^\s*>/.test(line)).join(" ");
    if (!patches.length || inferPatchVersion(patches.map(a => a.name)) ||
        !patches.every(a => /(?:injection[-_]?point|repro(?:ducer)?|diagnostic|debug)[-_.]/i.test(a.name)) ||
        !/\b(?:only to help reproduce|for reproduction only|diagnostic only|only for reproducing|not for commit)\b/i.test(prose)) break;
    i--;
  }
  const latest = withPatch[i]!;
  return latest === first ? [first] : [latest, first];
}

/** Merge messages from multiple threads of one CommitFest entry: deduplicated by message-id, sorted chronologically. */
export function mergeProposalThreads(threads: Thread[]): Thread {
  const primary = threads[0]!;
  const seen = new Set<string>();
  const all: ThreadMessage[] = [];
  const lists = new Set<string>();
  for (const t of threads) {
    for (const l of t.lists) lists.add(l);
    for (const m of t.messages) {
      const key = m.messageId || m.url;
      if (seen.has(key)) continue;
      seen.add(key);
      all.push({ ...m, threadUrl: m.threadUrl ?? t.threadUrl });
    }
  }
  all.sort((a, b) => a.date.localeCompare(b.date));
  const messages = all.map((m, i) => ({ ...m, index: i + 1 }));
  return {
    threadUrl: primary.threadUrl,
    rootMessageId: primary.rootMessageId,
    subject: primary.subject,
    lists: [...lists],
    messages,
  };
}

async function loadPatchProse(
  messages: ThreadMessage[],
  opts: LoadOptions,
  warnings: string[],
): Promise<{
  patchProse: PatchProse[];
  latestPatchFrom: string | null;
  latestPatchDate: string | null;
  latestPatchVersion: string | null;
}> {
  const picked = pickProposalMessages(messages);
  const latestMsg = picked[0] ?? null;
  const latestPatchFrom = latestMsg?.from ?? null;
  const latestPatchDate = latestMsg?.date ?? null;
  const latestPatchVersion = latestMsg
    ? inferPatchVersion(latestMsg.attachments.filter((a) => !isNocfbotAttachment(a.name)).map((a) => a.name))
    : null;

  const out: PatchProse[] = [];
  let budget = MAX_ATTACHMENTS;
  for (let pi = 0; pi < picked.length; pi++) {
    const msg = picked[pi]!;
    const isLatest = pi === 0;
    for (const att of msg.attachments) {
      if (isNocfbotAttachment(att.name) || !isReadableAttachment(att.name, att.contentType)) continue;
      if (budget <= 0) {
        warnings.push(`attachment limit (${MAX_ATTACHMENTS}) reached; ${att.name} not read`);
        continue;
      }
      if (att.sizeBytes != null && att.sizeBytes > MAX_ATTACHMENT_BYTES) {
        warnings.push(`attachment ${att.name} (${att.sizeText}) is too large; not read`);
        continue;
      }
      budget--;
      const text = await fetchText(att.url, {
        offline: opts.offline,
        cacheDir: opts.cacheDir,
        maxBytes: MAX_ATTACHMENT_BYTES,
      });
      if (text == null) {
        warnings.push(`attachment ${att.name} could not be read`);
        continue;
      }
      if (text.includes("\u0000")) {
        warnings.push(`attachment ${att.name} looks binary; skipped`);
        continue;
      }
      const prose = extractPatchProse(text);
      if (prose.files.length === 0 && prose.commitMessages.length === 0) {
        // Not a diff. Keep it only when it is plainly a prose file (README, notes).
        if (!/README|\.(md|txt)$/i.test(att.name)) continue;
        const cut = text.length > MAX_DOC_HUNK_CHARS;
        out.push({
          attachment: att,
          fromMessageIndex: msg.index,
          fromAuthor: msg.from,
          fromDate: msg.date,
          isLatest,
          commitMessages: [],
          files: [],
          docHunks: [{ path: att.name, text: cut ? text.slice(0, MAX_DOC_HUNK_CHARS) + "\n[... truncated ...]" : text }],
          truncated: cut,
        });
        continue;
      }
      let codeHunks: { path: string; text: string }[] | undefined;
      let rawText: string | undefined;
      if (opts.includeCode && isLatest && /\.(patch|diff)$/i.test(att.name)) {
        const extracted = extractPatchCodeHunks(text, opts.maxCodeChars ?? 65_000);
        codeHunks = extracted.codeHunks;
        rawText = text;
      }
      out.push({
        attachment: att,
        fromMessageIndex: msg.index,
        fromAuthor: msg.from,
        fromDate: msg.date,
        isLatest,
        ...prose,
        ...(codeHunks ? { codeHunks } : {}),
        ...(rawText ? { rawText } : {}),
      });
    }
  }
  return { patchProse: out, latestPatchFrom, latestPatchDate, latestPatchVersion };
}

export async function loadCfEntry(id: number, opts: LoadOptions = {}): Promise<CfEntry> {
  const url = `https://commitfest.postgresql.org/patch/${id}/`;
  const html = await fetchText(url, {
    maxAgeMs: LIVE_PAGE_TTL,
    offline: opts.offline,
    cacheDir: opts.cacheDir,
    fetchImpl: opts.fetchImpl,
    sleepImpl: opts.sleepImpl,
    log: opts.log,
  });
  if (html == null) throw new Error(`CommitFest patch ${id} not found (${url})`);
  return parseCommitfestPatch(html, id);
}

/**
 * Fallback thread loader using individual canonical /message-id/<id> pages.
 * Reads <select id="thread_select"> on the seed message to discover all messages in the thread,
 * then fetches them politely through the on-disk cache.
 */
export async function loadThreadViaMessages(messageId: string, opts: LoadOptions = {}): Promise<Thread> {
  const log = opts.log ?? ((m: string) => console.error(m));
  const seedUrl = messageUrl(messageId);
  const fetchBase = {
    offline: opts.offline,
    cacheDir: opts.cacheDir,
    fetchImpl: opts.fetchImpl,
    sleepImpl: opts.sleepImpl,
    log: opts.log,
    maxTries: 3,
    initialDelayMs: 2000,
  };

  const seedHtml = await fetchText(seedUrl, { ...fetchBase, maxAgeMs: LIVE_PAGE_TTL });
  if (seedHtml == null) throw new Error(`thread not found: ${seedUrl}`);
  const seed = parseSingleMessagePage(seedHtml);

  const byId = new Map<string, ThreadMessage>([[seed.message.messageId, seed.message]]);
  const lists = new Set<string>(seed.lists);
  const maxMessages = Math.max(1, opts.maxNonFlatMessages ?? DEFAULT_MAX_NONFLAT_MESSAGES);

  let targetIds: string[];
  if (seed.threadMessages.length > 0) {
    const picked = selectNonFlatMessageIds(seed.threadMessages, maxMessages, {
      before: opts.before ? validateDate(opts.before) : null,
      blind: opts.blind ?? null,
    });
    if (picked.truncated) {
      log(`  /message-id/ fallback: reading ${picked.selected.length} of ${picked.totalBeforeLimit} messages in thread ${messageId}`);
    }
    targetIds = picked.selected;
  } else {
    targetIds = [seed.message.messageId, ...seed.responseIds.slice(0, Math.max(0, maxMessages - 1))];
  }

  for (const id of targetIds) {
    if (byId.has(id)) continue;
    const html = await fetchText(messageUrl(id), { ...fetchBase, maxTries: 2 });
    if (html == null) continue;
    try {
      const parsed = parseSingleMessagePage(html);
      byId.set(parsed.message.messageId, parsed.message);
      for (const l of parsed.lists) lists.add(l);
    } catch {
      // Skip malformed secondary message pages without failing the whole thread.
    }
  }

  const all = [...byId.values()].sort((a, b) => a.date.localeCompare(b.date));
  const messages = all.map((m, i) => ({ ...m, index: i + 1 }));
  const root = messages[0]!;
  return {
    threadUrl: messageUrl(root.messageId),
    rootMessageId: root.messageId,
    subject: root.subject,
    lists: [...lists],
    messages,
  };
}

export async function loadThread(messageId: string, opts: LoadOptions = {}): Promise<Thread> {
  const log = opts.log ?? ((m: string) => console.error(m));
  const url = flatThreadUrl(messageId);
  const cachedFlatPath = cachePath(url, opts.cacheDir);

  // Fast path: already cached on disk (or offline mode).
  if (existsSync(cachedFlatPath) && (opts.offline || Date.now() - statSync(cachedFlatPath).mtimeMs < LIVE_PAGE_TTL)) {
    const html = await fetchText(url, { offline: true, cacheDir: opts.cacheDir });
    if (html != null) {
      try {
        return parseFlatThread(html);
      } catch {
        // Fall through to non-flat if cached flat page was corrupted/error HTML.
      }
    }
  }
  if (opts.offline) {
    return loadThreadViaMessages(messageId, opts);
  }

  const now = Date.now();
  const breakerOpen = flatConsecutiveFails >= FLAT_FAIL_THRESHOLD && now < flatBypassUntilMs;
  const halfOpenProbe = flatConsecutiveFails >= FLAT_FAIL_THRESHOLD && now >= flatBypassUntilMs;

  if (!breakerOpen) {
    let lastStatus: number | null = null;
    const html = await fetchText(url, {
      maxAgeMs: LIVE_PAGE_TTL,
      offline: opts.offline,
      cacheDir: opts.cacheDir,
      fetchImpl: opts.fetchImpl,
      sleepImpl: opts.sleepImpl,
      log: opts.log,
      maxTries: halfOpenProbe ? 1 : 2,
      initialDelayMs: 1500,
      onStatus: (s) => {
        lastStatus = s;
      },
    });
    if (html != null) {
      try {
        const parsed = parseFlatThread(html);
        flatConsecutiveFails = 0;
        flatBypassUntilMs = 0;
        return parsed;
      } catch {
        // Error HTML returned with 200; treat as /flat/ failure and fall back.
      }
    }
    if (lastStatus === 404 || lastStatus === 410) {
      throw new Error(`thread not found: ${url}`);
    }
    flatConsecutiveFails++;
    if (flatConsecutiveFails >= FLAT_FAIL_THRESHOLD) {
      flatBypassUntilMs = Date.now() + FLAT_COOLDOWN_MS;
      log(
        `  /message-id/flat/ failed ${flatConsecutiveFails} times in a row (last HTTP ${lastStatus ?? "err"}); using /message-id/ links for the next ${Math.round(FLAT_COOLDOWN_MS / 60_000)}m`,
      );
    } else {
      log(`  /message-id/flat/ failed (HTTP ${lastStatus ?? "err"}); falling back to /message-id/ for ${messageId}`);
    }
  }

  return loadThreadViaMessages(messageId, opts);
}

export async function loadProposal(arg: string, opts: LoadOptions = {}): Promise<ProposalInput> {
  const ref = parseInputRef(arg);
  const warnings: string[] = [];
  const filters = { blind: opts.blind ?? null, before: opts.before ? validateDate(opts.before) : null };

  let cf: CfEntry | null = null;
  let threadIds: string[];
  if (ref.kind === "cf") {
    const fullCf = await loadCfEntry(ref.id, opts);
    if (fullCf.threads.length === 0) throw new Error(`CommitFest patch ${ref.id} has no mailing-list thread attached`);
    const sorted = [...fullCf.threads].sort((a, b) => (a.firstAt ?? "9999").localeCompare(b.firstAt ?? "9999"));
    if (sorted.length > 1 && filters.blind != null) {
      // In --blind N mode, keep earliest thread only so evaluation stays strictly compatible.
      threadIds = [sorted[0]!.messageId];
      warnings.push(
        `CommitFest entry has ${sorted.length} threads; only the earliest is read in --blind mode (${sorted[0]!.url}). Others: ` +
          sorted
            .slice(1)
            .map((t) => t.url)
            .join(", "),
      );
    } else {
      threadIds = sorted.map((t) => t.messageId);
    }
    cf = redactCf(fullCf, filters);
  } else if (ref.kind === "msgid") {
    threadIds = [ref.messageId];
  } else {
    throw new Error("a local draft is loaded with loadLocalProposal(), not from the archives");
  }

  const loadedThreads: Thread[] = [];
  const threadOpts = threadIds.length === 1 ? opts : { ...opts, blind: undefined };
  for (const id of threadIds) {
    try {
      const t = await loadThread(id, threadOpts);
      if (!loadedThreads.some((x) => x.rootMessageId === t.rootMessageId || x.threadUrl === t.threadUrl)) {
        loadedThreads.push(t);
      }
    } catch (e) {
      if (threadIds.length === 1) throw e;
      warnings.push(`a thread of this CommitFest entry could not be read (${id}): ${(e as Error).message.split("\n")[0]}`);
    }
  }
  if (loadedThreads.length === 0) throw new Error(`no thread could be read for ${arg}`);

  const full = loadedThreads.length === 1 ? loadedThreads[0]! : mergeProposalThreads(loadedThreads);
  const messages = filterMessages(full.messages, filters);
  if (messages.length === 0) {
    throw new Error(
      `no messages left after filtering (thread has ${full.messages.length}, first on ${full.messages[0]!.date}; --before ${filters.before ?? "-"}, --blind ${filters.blind ?? "-"})`,
    );
  }
  if (ref.kind === "msgid" && full.rootMessageId !== ref.messageId) {
    warnings.push(`the given message is not the thread root; reading the whole thread from ${full.threadUrl}`);
  }
  const thread: Thread = { ...full, messages };
  const loadedPatch = opts.noAttachments
    ? { patchProse: [], latestPatchFrom: null, latestPatchDate: null, latestPatchVersion: null }
    : await loadPatchProse(messages, opts, warnings);

  return {
    input: arg,
    ref,
    cf,
    thread,
    totalMessages: full.messages.length,
    filters,
    threadStart: full.messages[0]!.date,
    patchProse: loadedPatch.patchProse,
    latestPatchFrom: loadedPatch.latestPatchFrom,
    latestPatchDate: loadedPatch.latestPatchDate,
    latestPatchVersion: loadedPatch.latestPatchVersion,
    threadsRead: loadedThreads.map((t) => ({ url: t.threadUrl, subject: t.subject, messages: t.messages.length })),
    warnings,
  };
}
