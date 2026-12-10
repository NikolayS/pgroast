import type { CommitfestProgressItem, CommitfestProgressPayload } from "../db.ts";

function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtNum(n: number): string {
  return Number(n || 0).toLocaleString("en-US");
}

function pctWidth(part: number, total: number): string {
  if (!total || total <= 0 || part <= 0) return "0%";
  const p = Math.min(100, (part / total) * 100);
  return `${p.toFixed(2)}%`;
}

function pct1(part: number, total: number): string {
  if (!total || total <= 0) return "0%";
  const v = Math.round((part / total) * 1000) / 10;
  return `${Number.isInteger(v) ? v.toFixed(0) : v.toFixed(1)}%`;
}

function formatDateRange(start: string, end: string): string {
  if (!start && !end) return "";
  if (start && end) return `${start} → ${end}`;
  return start || end;
}

function phasePillClass(phase: CommitfestProgressItem["phase"]): string {
  if (phase === "processing") return "p-info";
  if (phase === "intake") return "p-ok";
  if (phase === "drafts") return "p-warn";
  return "p-muted";
}

export function renderHomeMissionHero(params: {
  origin: string;
  progress: CommitfestProgressPayload | null;
  joinMode: "agent" | "cli";
}): string {
  const { origin, progress, joinMode } = params;
  const overall = progress?.overall;
  const activity = progress?.activity;
  const activeCfs = (progress?.commitfests || []).filter((c) => c.phase === "processing" || c.phase === "intake");
  const activeNames = activeCfs.map((c) => c.name).join(" & ");
  const unroasted = overall?.unroastedPatches ?? 0;
  const activeLeases = activity?.activeLeasesCount ?? 0;

  let kickerHtml = `<span class="hero-kicker-dot"></span><span>Postgres CommitFest AI pre-review</span>`;
  if (activeLeases > 0) {
    kickerHtml = `<span class="hero-kicker-dot is-live"></span><span><strong>${fmtNum(activeLeases)}</strong> agent${activeLeases === 1 ? "" : "s"} roasting right now · <strong>${fmtNum(unroasted)}</strong> unroasted patches waiting</span>`;
  } else if (overall && overall.totalPatches > 0) {
    if (unroasted > 0) {
      kickerHtml = `<span class="hero-kicker-dot"></span><span><strong>${fmtNum(unroasted)}</strong> unroasted patches across ${esc(activeNames || "active CommitFests")} · <strong>${overall.pctRoasted.toFixed(1)}%</strong> covered</span>`;
    } else {
      kickerHtml = `<span class="hero-kicker-dot is-live"></span><span><strong>100%</strong> of ${esc(activeNames || "active CommitFest")} patches roasted</span>`;
    }
  }

  const agentCmd = `Read ${origin}/join.txt and follow it.`;
  const cliCmd = `npx pgroast@latest init`;
  const activeCmd = joinMode === "cli" ? cliCmd : agentCmd;
  const activeCopyLabel = joinMode === "cli" ? "Copy command" : "Copy for your agent";
  const activeHint =
    joinMode === "cli"
      ? `Requires Node.js >= 18 (no Bun or repo clone). Auto-detects local Postgres or runs zero-DB.`
      : `Paste into Claude Code, Codex, Gemini CLI, Cursor, or Antigravity. It handles setup and roasting from there.`;

  return `
    <section class="mission-hero" aria-label="PgRoast mission">
      <div class="hero-kicker">${kickerHtml}</div>
      <h1 class="hero-headline">Roast every Postgres patch before a human touches it.</h1>
      <p class="hero-sub">
        Postgres CommitFests alternate between an <strong>intake month</strong> (new patches arriving) and a <strong>processing month</strong> (committers deciding outcomes). PgRoast reviews patches off-list against 2,547 past rejections, builds and tests them on master, and publishes findings here. It <strong>never posts to <code>pgsql-hackers</code> or CommitFest</strong>.
      </p>

      <form class="hero-jump-form" id="hero-cf-jump-form" autocomplete="off">
        <input
          type="text"
          id="hero-cf-jump-input"
          class="hero-jump-input mono"
          placeholder="Jump to any CommitFest patch (e.g. 6303, 5879, or commitfest.postgresql.org/patch/7538/)"
          aria-label="CommitFest patch ID or URL"
        />
        <button type="submit" class="btn btn-secondary btn-sm">Open patch →</button>
      </form>

      <div class="join-box">
        <div class="join-box-top">
          <div class="join-mode-tabs" role="tablist" aria-label="Participation method">
            <button type="button" class="join-tab ${joinMode === "agent" ? "active" : ""}" data-hero-join-mode="agent" role="tab" aria-selected="${joinMode === "agent"}">For your AI agent</button>
            <button type="button" class="join-tab ${joinMode === "cli" ? "active" : ""}" data-hero-join-mode="cli" role="tab" aria-selected="${joinMode === "cli"}">1-command CLI</button>
          </div>
          <a class="join-txt-link mono" href="/join.txt" target="_blank" rel="noopener">/join.txt ↗</a>
        </div>
        <div class="join-cmd-row">
          <code class="join-cmd mono" id="hero-join-cmd">${esc(activeCmd)}</code>
          <button type="button" class="btn btn-primary btn-sm" id="hero-join-copy-btn">${esc(activeCopyLabel)}</button>
        </div>
        <div class="join-hint">${esc(activeHint)}</div>
      </div>

      <div class="hero-actions-row">
        <button type="button" class="btn btn-secondary btn-sm" data-home-nav="contribute">Donate weekly quota →</button>
        ${
          unroasted > 0
            ? `<button type="button" class="btn btn-secondary btn-sm" data-home-jump-unroasted="1">Browse unroasted patches →</button>`
            : `<button type="button" class="btn btn-secondary btn-sm" data-home-nav="entries">Browse all patches →</button>`
        }
        <button type="button" class="btn btn-ghost btn-sm" data-open-about="">What is a roast?</button>
      </div>

      <div class="home-depth-strip">
        <strong style="color:var(--text);">Every level starts with the idea:</strong>
        <span><span class="pill p-warn" style="font-size:10.5px;padding:1px 7px;">Light</span> idea, thread &amp; 2,547 precedents</span>
        <span><span class="pill p-info" style="font-size:10.5px;padding:1px 7px;">Medium</span> + code, compile &amp; tests</span>
        <span><span class="pill p-danger" style="font-size:10.5px;padding:1px 7px;">Dark</span> + live patched Postgres SQL</span>
      </div>
    </section>
  `;
}

export function renderActivityPulseCard(progress: CommitfestProgressPayload | null): string {
  if (!progress) return "";
  const act = progress.activity;
  const ov = progress.overall;
  const has24h = act.opinionsLast24h > 0;
  const eyebrow = has24h ? "TODAY SO FAR" : "COMMUNITY ROASTING SO FAR";

  let leadHtml = "";
  if (has24h) {
    const lvlParts = [
      act.levels24h.dark > 0 ? `<strong>${fmtNum(act.levels24h.dark)}</strong> Dark` : "",
      act.levels24h.medium > 0 ? `<strong>${fmtNum(act.levels24h.medium)}</strong> Medium` : "",
      act.levels24h.light > 0 ? `<strong>${fmtNum(act.levels24h.light)}</strong> Light` : "",
    ]
      .filter(Boolean)
      .join(", ");
    leadHtml = `In the last 24 h, <strong>${fmtNum(act.contributorsLast24h)}</strong> contributor${act.contributorsLast24h === 1 ? "" : "s"} published <strong>${fmtNum(act.opinionsLast24h)}</strong> roast${act.opinionsLast24h === 1 ? "" : "s"}${lvlParts ? ` (${lvlParts})` : ""}. All time: <strong>${fmtNum(act.opinionsTotal)}</strong> community roasts across <strong>${fmtNum(act.contributorsTotal)}</strong> contributor${act.contributorsTotal === 1 ? "" : "s"}.`;
  } else {
    const lvlParts = [
      act.levelsTotal.dark > 0 ? `<strong>${fmtNum(act.levelsTotal.dark)}</strong> Dark` : "",
      act.levelsTotal.medium > 0 ? `<strong>${fmtNum(act.levelsTotal.medium)}</strong> Medium` : "",
      act.levelsTotal.light > 0 ? `<strong>${fmtNum(act.levelsTotal.light)}</strong> Light` : "",
    ]
      .filter(Boolean)
      .join(", ");
    const beforeHumanPart =
      ov.beforeHumanTotal > 0
        ? ` Across active CommitFests, <strong>${fmtNum(ov.beforeHumanRoasted)}</strong> of <strong>${fmtNum(ov.beforeHumanTotal)}</strong> unreviewed patches (${pct1(ov.beforeHumanRoasted, ov.beforeHumanTotal)}) already have an AI roast waiting before first human review.`
        : "";
    leadHtml = `<strong>${fmtNum(act.opinionsTotal)}</strong> community roasts published (${lvlParts || "all levels"}) by <strong>${fmtNum(act.contributorsTotal)}</strong> contributor${act.contributorsTotal === 1 ? "" : "s"}${act.opinionsLast7d > 0 ? ` · <strong>${fmtNum(act.opinionsLast7d)}</strong> in the last 7 days` : ""}.${beforeHumanPart}`;
  }

  return `
    <section class="pulse-card" aria-label="Roasting activity pulse">
      <div class="pulse-eyebrow">${eyebrow}</div>
      <p class="pulse-body">
        ${leadHtml}
        <button type="button" class="about-link-inline" data-home-nav="opinions" style="margin-left:4px;">Watch roasts →</button>
      </p>
      <div class="pulse-foot">
        AI roasts are early pre-review signals — never final committer verdicts, and nothing is auto-posted to <code class="mono">pgsql-hackers</code>.
        <button type="button" class="about-link-inline" data-home-nav="contribute" style="margin-left:4px;">Credits &amp; auto-contribute</button>
      </div>
    </section>
  `;
}

function renderSingleCfProgressCard(cf: CommitfestProgressItem): string {
  const off = cf.official;
  const r = cf.roasting;
  const closedOther = off.moved + off.returnedOrRejected + off.withdrawn;
  const openWaiting = Math.max(0, off.open - off.readyForCommitter);
  const dateRange = formatDateRange(cf.startDate, cf.endDate);
  const beforeHumanMissing = Math.max(0, r.beforeHumanTotal - r.beforeHumanRoasted);

  const depthBits = [
    r.darkRoasted > 0 ? `${fmtNum(r.darkRoasted)} Dark` : "",
    r.mediumRoasted > 0 ? `${fmtNum(r.mediumRoasted)} Med` : "",
    r.lightRoasted > 0 ? `${fmtNum(r.lightRoasted)} Light` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return `
    <article class="cf-prog-card ${cf.phase === "intake" ? "is-intake" : ""}">
      <div class="cf-prog-head">
        <div class="cf-prog-title-block">
          <div class="cf-prog-title-row">
            <h3 class="cf-prog-name">${esc(cf.name)}</h3>
            ${cf.id > 0 ? `<span class="mono dim cf-prog-id">CF #${cf.id}</span>` : ""}
            <span class="pill ${phasePillClass(cf.phase)}">${esc(cf.phaseLabel)}</span>
            ${dateRange ? `<span class="mono dim cf-prog-dates">${esc(dateRange)}</span>` : ""}
          </div>
          <div class="cf-prog-hint">${esc(cf.phaseHint)}</div>
        </div>
        <div class="cf-prog-actions">
          ${
            r.unroasted > 0 && cf.id > 0
              ? `<button type="button" class="btn btn-secondary btn-sm" data-cf-jump-cf="${cf.id}" data-cf-jump-verdict="UNROASTED">Unroasted →</button>`
              : ""
          }
          ${
            r.nextUnroastedCfId
              ? `<button type="button" class="btn btn-primary btn-sm" data-cf-copy-roast="${r.nextUnroastedCfId}" title="Copy CLI command to roast CF ${r.nextUnroastedCfId}: ${esc(r.nextUnroastedTitle)}">Roast CF ${r.nextUnroastedCfId}</button>`
              : ""
          }
          ${
            cf.id > 0
              ? `<button type="button" class="btn btn-ghost btn-sm" data-cf-jump-cf="${cf.id}" data-cf-jump-verdict="all">All</button>`
              : ""
          }
        </div>
      </div>

      <div class="cf-tracks">
        <div class="cf-track-col">
          <div class="cf-track-head">
            <span class="cf-track-label">Official CommitFest</span>
            <span class="cf-track-frac mono dim">${fmtNum(off.processed)} / ${fmtNum(cf.total)} decided</span>
          </div>
          <div class="cf-track-pct-row">
            <span class="cf-track-pct">${off.pctProcessed.toFixed(1)}%</span>
          </div>
          <div class="prog-bar" role="img" aria-label="Official CommitFest progress: ${off.pctProcessed.toFixed(1)}% decided">
            <span class="prog-seg seg-committed" style="width:${pctWidth(off.committed, cf.total)}" title="Committed: ${off.committed}"></span>
            <span class="prog-seg seg-closed-other" style="width:${pctWidth(closedOther, cf.total)}" title="Moved / Returned / Withdrawn: ${closedOther}"></span>
            <span class="prog-seg seg-rfc" style="width:${pctWidth(off.readyForCommitter, cf.total)}" title="Ready for Committer: ${off.readyForCommitter}"></span>
          </div>
          <div class="prog-legend">
            ${off.committed > 0 ? `<span><span class="dot" style="background:#4cb782"></span><strong>${fmtNum(off.committed)}</strong> committed</span>` : ""}
            ${off.moved > 0 ? `<span><span class="dot" style="background:#64748b"></span><strong>${fmtNum(off.moved)}</strong> moved</span>` : ""}
            ${
              off.returnedOrRejected + off.withdrawn > 0
                ? `<span><span class="dot" style="background:#94a3b8"></span><strong>${fmtNum(off.returnedOrRejected + off.withdrawn)}</strong> closed</span>`
                : ""
            }
            ${off.readyForCommitter > 0 ? `<span><span class="dot" style="background:#5e6ad2"></span><strong>${fmtNum(off.readyForCommitter)}</strong> ready for committer</span>` : ""}
            ${openWaiting > 0 ? `<span><span class="dot" style="background:var(--border-strong, #737682)"></span><strong>${fmtNum(openWaiting)}</strong> needs review</span>` : ""}
          </div>
        </div>

        <div class="cf-track-col">
          <div class="cf-track-head">
            <span class="cf-track-label">PgRoast AI coverage</span>
            <span class="cf-track-frac mono dim">${fmtNum(r.roasted)} / ${fmtNum(cf.total)} roasted</span>
          </div>
          <div class="cf-track-pct-row">
            <span class="cf-track-pct is-roast">${r.pctRoasted.toFixed(1)}%</span>
          </div>
          <div class="prog-bar" role="img" aria-label="PgRoast AI coverage: ${r.pctRoasted.toFixed(1)}% roasted">
            <span class="prog-seg seg-community" style="width:${pctWidth(r.communityRoasted, cf.total)}" title="Community roasts: ${r.communityRoasted}"></span>
            <span class="prog-seg seg-baseline" style="width:${pctWidth(r.baselineOnly, cf.total)}" title="Baseline brief roasts: ${r.baselineOnly}"></span>
            <span class="prog-seg seg-active" style="width:${pctWidth(r.inProgress, cf.total)}" title="In progress now: ${r.inProgress}"></span>
          </div>
          <div class="prog-legend">
            ${r.communityRoasted > 0 ? `<span><span class="dot" style="background:#10b981"></span><strong>${fmtNum(r.communityRoasted)}</strong> community${depthBits ? ` <span class="dim">(${depthBits})</span>` : ""}</span>` : ""}
            ${r.baselineOnly > 0 ? `<span><span class="dot" style="background:#38bdf8"></span><strong>${fmtNum(r.baselineOnly)}</strong> baseline</span>` : ""}
            ${r.inProgress > 0 ? `<span><span class="dot" style="background:#ef4444"></span><strong>${fmtNum(r.inProgress)}</strong> in progress</span>` : ""}
            <span><span class="dot" style="background:var(--border-strong, #737682)"></span><strong>${fmtNum(r.unroasted)}</strong> untouched</span>
          </div>

          ${
            r.beforeHumanTotal > 0
              ? `
            <div class="cf-prehuman-row">
              <span>Before first human review: <strong>${fmtNum(r.beforeHumanRoasted)} / ${fmtNum(r.beforeHumanTotal)}</strong> (${pct1(r.beforeHumanRoasted, r.beforeHumanTotal)})${
                beforeHumanMissing > 0 && cf.id > 0
                  ? ` · <button type="button" class="about-link-inline" data-cf-jump-cf="${cf.id}" data-cf-jump-verdict="UNROASTED" data-cf-jump-status="Needs review">${fmtNum(beforeHumanMissing)} waiting →</button>`
                  : ""
              }</span>
            </div>
          `
              : ""
          }
        </div>
      </div>
    </article>
  `;
}

export function renderCommitfestProgressBoard(progress: CommitfestProgressPayload | null): string {
  if (!progress || progress.commitfests.length === 0) return "";
  const ov = progress.overall;
  const activeCfs = progress.commitfests.filter((c) => c.phase === "processing" || c.phase === "intake");
  const activeNames = activeCfs.map((c) => c.name).join(" + ");

  return `
    <section class="cf-board" aria-label="CommitFest progress">
      <div class="cf-board-head">
        <div>
          <h2 class="cf-board-title">CommitFest Progress</h2>
          <p class="cf-board-sub">
            Two tracks per CommitFest: <strong>Official</strong> (human decisions) and <strong>PgRoast AI</strong> (roasting before humans touch patches).
          </p>
        </div>
        <button type="button" class="btn btn-secondary btn-sm" data-home-nav="contribute">Join with your agent →</button>
      </div>

      ${
        activeCfs.length > 1 && ov.totalPatches > 0
          ? `
        <div class="cf-overall-card">
          <div class="cf-overall-top">
            <div>
              <div class="cf-overall-title">
                Progress: <strong>${fmtNum(ov.roastedPatches)}</strong> of <strong>${fmtNum(ov.totalPatches)}</strong> active patches roasted <span class="dim">(${esc(activeNames)})</span>
              </div>
              <div class="cf-overall-pct-row">
                <span class="cf-overall-pct">${ov.pctRoasted.toFixed(1)}%</span>
              </div>
            </div>
            ${
              ov.unroastedPatches > 0
                ? `<button type="button" class="btn btn-primary btn-sm" data-home-jump-unroasted="1">Pick an unroasted patch →</button>`
                : ""
            }
          </div>
          <div class="prog-bar prog-bar-lg" role="img" aria-label="Overall active CommitFest roasting progress: ${ov.pctRoasted.toFixed(1)}%">
            <span class="prog-seg seg-community" style="width:${pctWidth(ov.roastedPatches, ov.totalPatches)}"></span>
            <span class="prog-seg seg-active" style="width:${pctWidth(progress.activity.activeLeasesCount, ov.totalPatches)}"></span>
          </div>
          <div class="prog-legend">
            <span><span class="dot" style="background:#10b981"></span><strong>${fmtNum(ov.roastedPatches)}</strong> roasted</span>
            ${progress.activity.activeLeasesCount > 0 ? `<span><span class="dot" style="background:#ef4444"></span><strong>${fmtNum(progress.activity.activeLeasesCount)}</strong> in progress</span>` : ""}
            <span><span class="dot" style="background:var(--border-strong, #737682)"></span><strong>${fmtNum(ov.unroastedPatches)}</strong> untouched</span>
            ${
              ov.beforeHumanTotal > 0
                ? `<span>· <strong>${fmtNum(ov.beforeHumanRoasted)} / ${fmtNum(ov.beforeHumanTotal)}</strong> unreviewed patches covered before first human touch</span>`
                : ""
            }
          </div>
        </div>
      `
          : ""
      }

      <div class="cf-board-list">
        ${progress.commitfests.map((cf) => renderSingleCfProgressCard(cf)).join("")}
      </div>
    </section>
  `;
}
