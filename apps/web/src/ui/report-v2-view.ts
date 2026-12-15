// Structured v2 Review Report Renderer for PgRoast Web UI.
//
// Features:
// - Defensive normalization in parseReportV2() so malformed JSON never crashes render()
// - Honest coverage banner when a multi-agent run was degraded
// - Compact 3-axis Verdict strip (Idea / Design / Readiness)
// - ONE unified expandable Findings list (no duplicate table + cards)
// - Patched vs master proof table with accurate sub-second timing + both log excerpts
// - Copyable reproducer script with valid HTML (copy button outside <summary>)
// - First-class Verified Patch Fixes, Fixed Since Earlier Revision, and Dismissed/Withdrawn
// - Plain engineering language and theme-token colors (readable in espresso/paper/dark/light/nord/tokyo/contrast)
// - Strict uniform 4-sided 1px neutral borders (zero one-sided accent stripes)

export interface ReproRunView {
  status: string;
  exitCode: number;
  reason: string;
  durationMs: number;
  outputExcerpt?: string;
  crashDetected?: boolean;
}

export interface FindingViewV2 {
  id: string;
  severity: "BUG" | "RISKY" | "DESIGN" | "NITPICK";
  origin: "introduced" | "pre-existing" | "design";
  evidence: "reproduced" | "from_hunk" | "static" | "design_question";
  state: "open" | "fixed" | "dismissed" | "withdrawn";
  first_seen_rev: string;
  fixed_in_rev?: string;
  location: string;
  title: string;
  summary: string;
  mechanism: string;
  code_excerpt?: string;
  repro_script?: string;
  repro_filename?: string;
  repro_result?: {
    patched: ReproRunView;
    master?: ReproRunView;
  };
  found_by: string[];
  precedent_ids: string[];
}

export interface VerifiedFixView {
  title: string;
  repro_script?: string;
  patched: ReproRunView;
  master?: ReproRunView;
}

export interface ReportViewV2 {
  schema_version: 2;
  cf_id?: number;
  title: string;
  authors?: string;
  revision: {
    label: string;
    date: string;
    attachments: string[];
    base_ref: string;
    base_sha: string;
    thread_url: string;
    thread_cutoff: string;
    message_count: number;
  };
  verdicts: {
    idea: { status: string; basis: string; reason: string };
    design: { status: string; reason: string };
    readiness: { status: string; summary: string };
    legacy_verdict: string;
    confidence: string;
  };
  assessment: string;
  findings: FindingViewV2[];
  verified_fixes?: VerifiedFixView[];
  checks: {
    git_apply: string;
    apply_detail: string;
    meson_compile: string;
    compile_duration_ms: number;
    compile_detail: string;
    test_suites: string[];
    tests_status: string;
    tests_run: number;
    tests_passed: number;
    tests_failed: number;
    tests_skipped: number;
    test_detail: string;
    checked: string[];
    not_checked: string[];
  };
  prior_attempts: Array<{
    id: string;
    title: string;
    outcome: string;
    date: string;
    reason: string;
    url: string;
  }>;
  agents: {
    runs: Array<{ agent: string; display_name: string; status: string; duration_ms: number; findings_raw: number }>;
    elapsed_ms: number;
  };
  created_at: string;
}

export interface CompactCountsView {
  open: number;
  bug: number;
  risky: number;
  design: number;
  nitpick: number;
  reproduced: number;
  fixed: number;
}

function escHtml(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeLink(url: string | undefined): string {
  if (!url) return "";
  const trimmed = url.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : "";
}

function formatDurationSec(ms: unknown): string {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "<0.1s";
  if (n < 1000) return `${Math.max(0.1, Math.round(n / 100) / 10).toFixed(1)}s`;
  return `${(Math.round(n / 100) / 10).toFixed(1)}s`;
}

function normReproRun(raw: unknown): ReproRunView | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  return {
    status: String(r.status || "UNKNOWN"),
    exitCode: Number(r.exitCode ?? 0),
    reason: String(r.reason || ""),
    durationMs: Number(r.durationMs ?? 0),
    outputExcerpt: typeof r.outputExcerpt === "string" ? r.outputExcerpt : undefined,
    crashDetected: Boolean(r.crashDetected),
  };
}

/** Defensively parse and normalize a v2 report JSON string; returns null if invalid. */
export function parseReportV2(raw: string | undefined | null): ReportViewV2 | null {
  if (!raw || raw.length < 15) return null;
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    if (!obj || typeof obj !== "object" || obj.schema_version !== 2) return null;
    if (!obj.verdicts || typeof obj.verdicts !== "object" || !Array.isArray(obj.findings)) return null;

    const revRaw = (obj.revision && typeof obj.revision === "object" ? obj.revision : {}) as Record<string, unknown>;
    const vRaw = obj.verdicts as Record<string, unknown>;
    const ideaRaw = (vRaw.idea && typeof vRaw.idea === "object" ? vRaw.idea : {}) as Record<string, unknown>;
    const designRaw = (vRaw.design && typeof vRaw.design === "object" ? vRaw.design : {}) as Record<string, unknown>;
    const readyRaw = (vRaw.readiness && typeof vRaw.readiness === "object" ? vRaw.readiness : {}) as Record<string, unknown>;
    const chkRaw = (obj.checks && typeof obj.checks === "object" ? obj.checks : {}) as Record<string, unknown>;
    const agRaw = (obj.agents && typeof obj.agents === "object" ? obj.agents : {}) as Record<string, unknown>;

    const validSev = new Set(["BUG", "RISKY", "DESIGN", "NITPICK"]);
    const validOrigin = new Set(["introduced", "pre-existing", "design"]);
    const validEv = new Set(["reproduced", "from_hunk", "static", "design_question"]);
    const validState = new Set(["open", "fixed", "dismissed", "withdrawn"]);

    const findings: FindingViewV2[] = obj.findings
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
      .map((f, idx) => {
        const rr = f.repro_result && typeof f.repro_result === "object" ? (f.repro_result as Record<string, unknown>) : null;
        const patchedRun = rr ? normReproRun(rr.patched) : undefined;
        const masterRun = rr ? normReproRun(rr.master) : undefined;
        const rawState = String(f.state || "open");
        return {
          id: String(f.id || `F${String(idx + 1).padStart(3, "0")}`),
          severity: (validSev.has(String(f.severity)) ? String(f.severity) : "RISKY") as FindingViewV2["severity"],
          origin: (validOrigin.has(String(f.origin)) ? String(f.origin) : "introduced") as FindingViewV2["origin"],
          evidence: (validEv.has(String(f.evidence)) ? String(f.evidence) : "static") as FindingViewV2["evidence"],
          state: (validState.has(rawState) ? rawState : "open") as FindingViewV2["state"],
          first_seen_rev: String(f.first_seen_rev || revRaw.label || "v1"),
          fixed_in_rev: typeof f.fixed_in_rev === "string" ? f.fixed_in_rev : undefined,
          location: String(f.location || ""),
          title: String(f.title || "Untitled finding"),
          summary: String(f.summary || ""),
          mechanism: String(f.mechanism || ""),
          code_excerpt: typeof f.code_excerpt === "string" && f.code_excerpt.trim() ? f.code_excerpt : undefined,
          repro_script: typeof f.repro_script === "string" && f.repro_script.trim() ? f.repro_script : undefined,
          repro_filename: typeof f.repro_filename === "string" ? f.repro_filename : undefined,
          repro_result: patchedRun ? { patched: patchedRun, ...(masterRun ? { master: masterRun } : {}) } : undefined,
          found_by: Array.isArray(f.found_by) ? f.found_by.map(String).filter(Boolean) : [],
          precedent_ids: Array.isArray(f.precedent_ids) ? f.precedent_ids.map(String).filter(Boolean) : [],
        };
      });

    const verifiedFixes: VerifiedFixView[] = [];
    if (Array.isArray(obj.verified_fixes)) {
      for (const rawFix of obj.verified_fixes) {
        if (!rawFix || typeof rawFix !== "object") continue;
        const x = rawFix as Record<string, unknown>;
        const p = normReproRun(x.patched);
        if (!p) continue;
        const m = normReproRun(x.master);
        verifiedFixes.push({
          title: String(x.title || "Verified fix"),
          ...(typeof x.repro_script === "string" ? { repro_script: x.repro_script } : {}),
          patched: p,
          ...(m ? { master: m } : {}),
        });
      }
    }

    return {
      schema_version: 2,
      cf_id: typeof obj.cf_id === "number" ? obj.cf_id : undefined,
      title: String(obj.title || ""),
      authors: typeof obj.authors === "string" ? obj.authors : undefined,
      revision: {
        label: String(revRaw.label || ""),
        date: String(revRaw.date || ""),
        attachments: Array.isArray(revRaw.attachments) ? revRaw.attachments.map(String) : [],
        base_ref: String(revRaw.base_ref || ""),
        base_sha: String(revRaw.base_sha || ""),
        thread_url: String(revRaw.thread_url || ""),
        thread_cutoff: String(revRaw.thread_cutoff || ""),
        message_count: Number(revRaw.message_count ?? 0),
      },
      verdicts: {
        idea: {
          status: String(ideaRaw.status || "PLAUSIBLE"),
          basis: String(ideaRaw.basis || "own"),
          reason: String(ideaRaw.reason || ""),
        },
        design: {
          status: String(designRaw.status || "OPEN_QUESTIONS"),
          reason: String(designRaw.reason || ""),
        },
        readiness: {
          status: String(readyRaw.status || "NEEDS_WORK"),
          summary: String(readyRaw.summary || ""),
        },
        legacy_verdict: String(vRaw.legacy_verdict || "NEEDS-COMMITTER-EYES"),
        confidence: String(vRaw.confidence || "medium"),
      },
      assessment: String(obj.assessment || ""),
      findings,
      ...(verifiedFixes.length > 0 ? { verified_fixes: verifiedFixes } : {}),
      checks: {
        git_apply: String(chkRaw.git_apply || "skipped"),
        apply_detail: String(chkRaw.apply_detail || ""),
        meson_compile: String(chkRaw.meson_compile || "skipped"),
        compile_duration_ms: Number(chkRaw.compile_duration_ms ?? 0),
        compile_detail: String(chkRaw.compile_detail || ""),
        test_suites: Array.isArray(chkRaw.test_suites) ? chkRaw.test_suites.map(String) : [],
        tests_status: String(chkRaw.tests_status || "skipped"),
        tests_run: Number(chkRaw.tests_run ?? 0),
        tests_passed: Number(chkRaw.tests_passed ?? 0),
        tests_failed: Number(chkRaw.tests_failed ?? 0),
        tests_skipped: Number(chkRaw.tests_skipped ?? 0),
        test_detail: String(chkRaw.test_detail || ""),
        checked: Array.isArray(chkRaw.checked) ? chkRaw.checked.map(String) : [],
        not_checked: Array.isArray(chkRaw.not_checked) ? chkRaw.not_checked.map(String) : [],
      },
      prior_attempts: Array.isArray(obj.prior_attempts)
        ? obj.prior_attempts
            .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === "object"))
            .map((p) => ({
              id: String(p.id || ""),
              title: String(p.title || ""),
              outcome: String(p.outcome || ""),
              date: String(p.date || ""),
              reason: String(p.reason || ""),
              url: String(p.url || ""),
            }))
        : [],
      agents: {
        runs: Array.isArray(agRaw.runs)
          ? agRaw.runs
              .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object"))
              .map((r) => ({
                agent: String(r.agent || ""),
                display_name: String(r.display_name || r.agent || "AI"),
                status: String(r.status || "ok"),
                duration_ms: Number(r.duration_ms ?? 0),
                findings_raw: Number(r.findings_raw ?? 0),
              }))
          : [],
        elapsed_ms: Number(agRaw.elapsed_ms ?? 0),
      },
      created_at: String(obj.created_at || ""),
    };
  } catch {
    return null;
  }
}

/** Compact list-row pills (max 3 pills: revision + worst severity + reproduced). */
export function renderFindingCountsPills(counts?: CompactCountsView, revision?: string): string {
  if (!counts) return "";
  const pills: string[] = [];
  if (revision) pills.push(`<span class="rv2-pill rv2-pill-muted">${escHtml(revision)}</span>`);
  if (counts.bug > 0) pills.push(`<span class="rv2-pill rv2-sev-bug">${counts.bug} BUG</span>`);
  else if (counts.risky > 0) pills.push(`<span class="rv2-pill rv2-sev-risky">${counts.risky} RISKY</span>`);
  else if (counts.design > 0) pills.push(`<span class="rv2-pill rv2-sev-design">${counts.design} DESIGN</span>`);
  else if (counts.nitpick > 0) pills.push(`<span class="rv2-pill rv2-sev-nit">${counts.nitpick} NIT</span>`);
  else if (counts.fixed > 0) pills.push(`<span class="rv2-pill rv2-pill-ok">${counts.fixed} fixed</span>`);
  else pills.push(`<span class="rv2-pill rv2-pill-ok">No open bugs</span>`);

  if (counts.reproduced > 0 && pills.length < 3) {
    pills.push(`<span class="rv2-pill rv2-ev-repro">${counts.reproduced} reproduced</span>`);
  }
  return pills.length ? `<span class="rv2-inline-pills">${pills.join("")}</span>` : "";
}

function sevClass(sev: string): string {
  if (sev === "BUG") return "rv2-sev-bug";
  if (sev === "RISKY") return "rv2-sev-risky";
  if (sev === "DESIGN") return "rv2-sev-design";
  return "rv2-sev-nit";
}

function evidenceLabel(ev: string): { label: string; cls: string } {
  if (ev === "reproduced") return { label: "Reproduced", cls: "rv2-ev-repro" };
  if (ev === "from_hunk") return { label: "From diff", cls: "rv2-pill-muted" };
  if (ev === "design_question") return { label: "Design question", cls: "rv2-pill-muted" };
  return { label: "Static", cls: "rv2-pill-muted" };
}

function axisTone(status: string): string {
  const s = status.toUpperCase();
  if (s === "PLAUSIBLE" || s === "SOUND" || s === "READY") return "rv2-pill-ok";
  if (s === "DOUBTFUL" || s === "FLAWED" || s === "BLOCKED") return "rv2-sev-bug";
  return "rv2-sev-risky";
}

function reproTone(status: string): string {
  if (status === "OK") return "rv2-pill-ok";
  if (status === "BUG" || status === "CRASH") return "rv2-sev-bug";
  return "rv2-pill-muted";
}

function renderDualRow(labelHtml: string, run: ReproRunView): string {
  return `
    <div class="rv2-cmp-row">
      <div class="rv2-cmp-head">
        <span class="rv2-cmp-build">${labelHtml}</span>
        <span class="rv2-pill ${reproTone(run.status)}">${escHtml(run.status)}</span>
        <span class="mono muted rv2-cmp-time">${escHtml(formatDurationSec(run.durationMs))}</span>
      </div>
      <div class="rv2-cmp-detail">${escHtml(run.reason)}</div>
    </div>`;
}

function renderDualTable(
  revLabel: string,
  baseSha: string,
  patched: ReproRunView,
  master?: ReproRunView,
): string {
  return `
    <div class="rv2-repro-box">
      <div class="rv2-sublabel">Patched vs master</div>
      <div class="rv2-cmp-list">
        ${renderDualRow(`<strong>Patched (${escHtml(revLabel || "patch")})</strong>`, patched)}
        ${master ? renderDualRow(`Master (${escHtml(baseSha || "base")})`, master) : ""}
      </div>
      ${
        patched.outputExcerpt || master?.outputExcerpt
          ? `<details class="rv2-log-toggle">
              <summary>Execution output</summary>
              ${patched.outputExcerpt ? `<div class="muted rv2-log-label">Patched build</div><pre class="op-code mono"><code>${escHtml(patched.outputExcerpt)}</code></pre>` : ""}
              ${master?.outputExcerpt ? `<div class="muted rv2-log-label">Master build</div><pre class="op-code mono"><code>${escHtml(master.outputExcerpt)}</code></pre>` : ""}
            </details>`
          : ""
      }
    </div>`;
}

export function renderReportV2Body(report: ReportViewV2, opinionId: number): string {
  const openFindings = report.findings.filter((f) => f.state === "open");
  const fixedFindings = report.findings.filter((f) => f.state === "fixed");
  const closedOther = report.findings.filter((f) => f.state === "dismissed" || f.state === "withdrawn");
  const okRuns = report.agents.runs.filter((r) => r.status === "ok");
  const totalRuns = report.agents.runs.length;
  const degraded = totalRuns > 0 && okRuns.length < totalRuns;

  const revBits: string[] = [];
  if (report.revision.label) revBits.push(`<strong>${escHtml(report.revision.label)}</strong>`);
  if (report.revision.base_sha) revBits.push(`base <code class="mono">${escHtml(report.revision.base_sha)}</code>`);
  if (report.revision.attachments.length) {
    revBits.push(`${report.revision.attachments.length} patch file${report.revision.attachments.length === 1 ? "" : "s"}`);
  }
  if (report.checks.git_apply === "conflict") {
    revBits.push(`<span class="rv2-pill rv2-sev-risky">Apply conflict</span>`);
  } else if (report.checks.meson_compile === "fail") {
    revBits.push(`<span class="rv2-pill rv2-sev-bug">Build failed</span>`);
  } else if (report.checks.meson_compile === "skipped") {
    revBits.push(`<span class="rv2-pill rv2-pill-muted">Static only</span>`);
  }
  if (degraded) {
    revBits.push(`<span class="rv2-pill rv2-sev-risky">Partial: ${okRuns.length}/${totalRuns} agents</span>`);
  }

  // Unified expandable findings list (no duplicate summary table + cards!)
  const findingItems = openFindings
    .map((f, idx) => {
      const ev = evidenceLabel(f.evidence);
      const openByDefault = idx === 0 && (f.severity === "BUG" || f.evidence === "reproduced");
      const anchorId = `rv2-${opinionId}-${f.id}`;
      const scriptId = `rv2-script-${opinionId}-${f.id}`;
      return `
        <details class="rv2-finding" id="${escHtml(anchorId)}" ${openByDefault ? "open" : ""}>
          <summary class="rv2-finding-head">
            <span class="mono rv2-finding-id">${escHtml(f.id)}</span>
            <span class="rv2-pill ${sevClass(f.severity)}">${escHtml(f.severity)}</span>
            <span class="rv2-finding-main">
              <span class="rv2-finding-title">${escHtml(f.title)}</span>
              ${f.location ? `<span class="muted mono rv2-loc">${escHtml(f.location)}</span>` : ""}
            </span>
            <span class="rv2-finding-meta">
              <span class="rv2-pill ${ev.cls}">${escHtml(ev.label)}</span>
              <span class="rv2-pill rv2-pill-muted">${escHtml(f.origin)}</span>
              <span class="mono muted">${escHtml(f.first_seen_rev)}</span>
            </span>
          </summary>
          <div class="rv2-finding-body">
            <div class="rv2-finding-bar">
              ${f.found_by.length ? `<span class="muted">Found by ${escHtml(f.found_by.join(", "))}</span>` : "<span></span>"}
              <a class="rv2-permalink" href="#${escHtml(anchorId)}" data-rv2-link="${escHtml(anchorId)}">Link to ${escHtml(f.id)}</a>
            </div>
            <p class="rv2-summary">${escHtml(f.summary)}</p>
            ${f.mechanism && f.mechanism.trim() !== f.summary.trim() ? `<p class="rv2-mech"><strong>Mechanism:</strong> ${escHtml(f.mechanism)}</p>` : ""}
            ${f.code_excerpt ? `<pre class="op-code mono"><code>${escHtml(f.code_excerpt)}</code></pre>` : ""}
            ${f.repro_result ? renderDualTable(report.revision.label, report.revision.base_sha, f.repro_result.patched, f.repro_result.master) : ""}
            ${
              f.repro_script
                ? `
              <div class="rv2-script-wrap">
                <div class="rv2-script-head">
                  <span class="mono muted">${escHtml(f.repro_filename || `tests/${f.id}.sh`)}</span>
                  <button type="button" class="btn btn-secondary btn-sm rv2-copy-repro" data-copy-repro="${escHtml(scriptId)}">Copy script</button>
                </div>
                <pre class="op-code mono" id="${escHtml(scriptId)}"><code>${escHtml(f.repro_script)}</code></pre>
              </div>`
                : ""
            }
          </div>
        </details>`;
    })
    .join("");

  const verifiedFixesSection =
    report.verified_fixes && report.verified_fixes.length > 0
      ? `
      <div class="rv2-section">
        <h4 class="rv2-section-title">Verified Patch Fixes (${report.verified_fixes.length})</h4>
        ${report.verified_fixes
          .map((vf, idx) => {
            const scriptId = `rv2-fix-${opinionId}-${idx + 1}`;
            return `
            <details class="rv2-finding" ${openFindings.length === 0 && idx === 0 ? "open" : ""}>
              <summary class="rv2-finding-head">
                <span class="rv2-pill rv2-pill-ok">FIX VERIFIED</span>
                <span class="rv2-finding-title">${escHtml(vf.title)}</span>
              </summary>
              <div class="rv2-finding-body">
                ${renderDualTable(report.revision.label, report.revision.base_sha, vf.patched, vf.master)}
                ${
                  vf.repro_script
                    ? `<div class="rv2-script-wrap">
                        <div class="rv2-script-head">
                          <span class="mono muted">tests/fix-${idx + 1}.sh</span>
                          <button type="button" class="btn btn-secondary btn-sm rv2-copy-repro" data-copy-repro="${escHtml(scriptId)}">Copy script</button>
                        </div>
                        <pre class="op-code mono" id="${escHtml(scriptId)}"><code>${escHtml(vf.repro_script)}</code></pre>
                      </div>`
                    : ""
                }
              </div>
            </details>`;
          })
          .join("")}
      </div>`
      : "";

  const fixedSection =
    fixedFindings.length > 0
      ? `
      <div class="rv2-section">
        <h4 class="rv2-section-title">Fixed Since Earlier Revision (${fixedFindings.length})</h4>
        <ul class="rv2-check-list">
          ${fixedFindings
            .map(
              (f) => `
            <li>
              <span class="mono">${escHtml(f.id)}</span>
              <span class="rv2-pill rv2-pill-ok">FIXED in ${escHtml(f.fixed_in_rev || report.revision.label)}</span>
              <strong>${escHtml(f.title)}</strong>
              <span class="muted">(since ${escHtml(f.first_seen_rev)})</span>
            </li>`,
            )
            .join("")}
        </ul>
      </div>`
      : "";

  const dismissedSection =
    closedOther.length > 0
      ? `
      <details class="rv2-section rv2-disclosure">
        <summary class="rv2-section-title">Dismissed / Withdrawn (${closedOther.length})</summary>
        <ul class="rv2-check-list">
          ${closedOther
            .map(
              (f) => `
            <li>
              <span class="mono">${escHtml(f.id)}</span>
              <span class="rv2-pill rv2-pill-muted">${escHtml(f.state)}</span>
              <span>${escHtml(f.title)}</span>
            </li>`,
            )
            .join("")}
        </ul>
      </details>`
      : "";

  const priorSection =
    report.prior_attempts.length > 0
      ? `
      <details class="rv2-section rv2-disclosure">
        <summary class="rv2-section-title">Prior Attempts on pgsql-hackers (${report.prior_attempts.length})</summary>
        <ul class="rv2-check-list">
          ${report.prior_attempts
            .map((p) => {
              const href = safeLink(p.url);
              const titleHtml = href
                ? `<a href="${escHtml(href)}" target="_blank" rel="noopener">${escHtml(p.title)}</a>`
                : escHtml(p.title);
              return `<li><strong>${titleHtml}</strong> <span class="muted">(${escHtml(p.outcome)}${p.date ? `, ${escHtml(p.date.slice(0, 10))}` : ""})</span> — ${escHtml(p.reason)}</li>`;
            })
            .join("")}
        </ul>
      </details>`
      : "";

  return `
    <div class="rv2-wrap">
      ${revBits.length ? `<div class="rv2-rev-bar">${revBits.join(' <span class="muted">·</span> ')}</div>` : ""}

      <div class="rv2-axes">
        <div class="rv2-axis-card">
          <div class="rv2-axis-head">
            <span class="rv2-axis-label">Idea</span>
            <span class="rv2-pill ${axisTone(report.verdicts.idea.status)}">${escHtml(report.verdicts.idea.status.replace(/_/g, " "))}</span>
          </div>
          <p class="rv2-axis-reason">${escHtml(report.verdicts.idea.reason)}</p>
        </div>
        <div class="rv2-axis-card">
          <div class="rv2-axis-head">
            <span class="rv2-axis-label">Design</span>
            <span class="rv2-pill ${axisTone(report.verdicts.design.status)}">${escHtml(report.verdicts.design.status.replace(/_/g, " "))}</span>
          </div>
          <p class="rv2-axis-reason">${escHtml(report.verdicts.design.reason)}</p>
        </div>
        <div class="rv2-axis-card">
          <div class="rv2-axis-head">
            <span class="rv2-axis-label">Readiness</span>
            <span class="rv2-pill ${axisTone(report.verdicts.readiness.status)}">${escHtml(report.verdicts.readiness.status.replace(/_/g, " "))}</span>
          </div>
          <p class="rv2-axis-reason">${escHtml(report.verdicts.readiness.summary)}</p>
        </div>
      </div>

      ${report.assessment ? `<p class="rv2-assessment">${escHtml(report.assessment)}</p>` : ""}

      <div class="rv2-section">
        <h4 class="rv2-section-title">Findings (${openFindings.length} open${fixedFindings.length ? `, ${fixedFindings.length} fixed` : ""})</h4>
        ${
          openFindings.length > 0
            ? `<div class="rv2-finding-cards">${findingItems}</div>`
            : `<p class="muted">No open correctness or design findings on ${escHtml(report.revision.label || "this revision")}.</p>`
        }
      </div>

      ${verifiedFixesSection}
      ${fixedSection}
      ${dismissedSection}

      <div class="rv2-checks-grid">
        <div class="rv2-check-card">
          <div class="rv2-sublabel">What Was Checked</div>
          <ul class="rv2-check-list">
            ${(report.checks.checked.length ? report.checks.checked : ["Static code and thread review."])
              .map((c) => `<li>${escHtml(c)}</li>`)
              .join("")}
          </ul>
        </div>
        <div class="rv2-check-card">
          <div class="rv2-sublabel">Not Checked / Skipped</div>
          <ul class="rv2-check-list">
            ${(report.checks.not_checked.length ? report.checks.not_checked : ["Back branches and full PostgreSQL test suite were not run."])
              .map((n) => `<li>${escHtml(n)}</li>`)
              .join("")}
          </ul>
        </div>
      </div>

      ${priorSection}
    </div>`;
}
