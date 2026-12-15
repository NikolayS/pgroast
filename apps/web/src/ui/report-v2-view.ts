// Structured v2 Review Report Renderer for PgRoast Web UI.
//
// Renders:
// - Revision header (v4 · base SHA · attachments · date)
// - Three-axis Verdict Strip (Idea / Design / Readiness)
// - First-screen Structured Findings Table (ID, Severity, Finding, Origin, Evidence, Since, Found by)
// - Expandable Finding Details with Patched-vs-Master verification proof + copyable Reproducer script
// - Fixed Since Earlier Revision section
// - What Was Checked / Not Checked 2-column matrix
// - Historical -hackers Prior Attempts (PgRoast's 2,547-entry corpus)
//
// Styling rule: uniform 4-sided 1px neutral borders and subtle surface contrast only.
// No one-sided thick colored accent bars.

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

export function parseReportV2(raw: string | undefined | null): ReportViewV2 | null {
  if (!raw || raw.length < 15) return null;
  try {
    const obj = JSON.parse(raw) as Partial<ReportViewV2>;
    if (obj && obj.schema_version === 2 && obj.verdicts && Array.isArray(obj.findings)) {
      return obj as ReportViewV2;
    }
  } catch {
    // ignore malformed json
  }
  return null;
}

export function renderFindingCountsPills(counts?: CompactCountsView, revision?: string): string {
  if (!counts) return "";
  const pills: string[] = [];
  if (revision) pills.push(`<span class="rv2-pill rv2-pill-muted">${escHtml(revision)}</span>`);
  if (counts.bug > 0) pills.push(`<span class="rv2-pill rv2-sev-bug">${counts.bug} BUG</span>`);
  if (counts.risky > 0) pills.push(`<span class="rv2-pill rv2-sev-risky">${counts.risky} RISKY</span>`);
  if (counts.design > 0) pills.push(`<span class="rv2-pill rv2-sev-design">${counts.design} DESIGN</span>`);
  if (counts.nitpick > 0 && counts.bug === 0 && counts.risky === 0) {
    pills.push(`<span class="rv2-pill rv2-sev-nit">${counts.nitpick} NIT</span>`);
  }
  if (counts.reproduced > 0) {
    pills.push(`<span class="rv2-pill rv2-ev-repro">${counts.reproduced} reproduced</span>`);
  }
  if (counts.open === 0 && counts.fixed === 0) {
    pills.push(`<span class="rv2-pill rv2-pill-ok">No open bugs</span>`);
  } else if (counts.open === 0 && counts.fixed > 0) {
    pills.push(`<span class="rv2-pill rv2-pill-ok">${counts.fixed} fixed</span>`);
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
  if (ev === "from_hunk") return { label: "From hunk", cls: "rv2-pill-muted" };
  if (ev === "design_question") return { label: "Design Q", cls: "rv2-pill-muted" };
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

export function renderReportV2Body(report: ReportViewV2, opinionId: number): string {
  const openFindings = report.findings.filter((f) => f.state === "open");
  const fixedFindings = report.findings.filter((f) => f.state === "fixed");
  const okAgents = report.agents?.runs?.filter((r) => r.status === "ok").map((r) => r.display_name) ?? [];
  const uniqueAgents = [...new Set(okAgents)];

  const revBits: string[] = [];
  if (report.revision?.label) revBits.push(`<strong>${escHtml(report.revision.label)}</strong>`);
  if (report.revision?.base_sha) revBits.push(`base <code class="mono">${escHtml(report.revision.base_sha)}</code>`);
  if (report.revision?.attachments?.length) {
    revBits.push(`${report.revision.attachments.length} patch file${report.revision.attachments.length === 1 ? "" : "s"}`);
  }
  if (uniqueAgents.length) revBits.push(`agents: ${escHtml(uniqueAgents.join(", "))}`);
  if (report.agents?.elapsed_ms) revBits.push(`${Math.max(1, Math.round(report.agents.elapsed_ms / 1000))}s`);

  const findingRows = openFindings
    .map((f) => {
      const ev = evidenceLabel(f.evidence);
      const by = f.found_by?.length ? ` · by ${escHtml(f.found_by.join(", "))}` : "";
      return `
        <tr>
          <td class="mono rv2-col-id"><a href="#rv2-${opinionId}-${escHtml(f.id)}">${escHtml(f.id)}</a></td>
          <td><span class="rv2-pill ${sevClass(f.severity)}">${escHtml(f.severity)}</span></td>
          <td class="rv2-col-title">
            <a href="#rv2-${opinionId}-${escHtml(f.id)}">${escHtml(f.title)}</a>
            <div class="muted rv2-loc">${f.location ? `<span class="mono">${escHtml(f.location)}</span>` : ""}${by}</div>
          </td>
          <td>
            <div class="rv2-ev-stack">
              <span class="rv2-pill ${ev.cls}">${escHtml(ev.label)}</span>
              <span class="rv2-pill rv2-pill-muted">${escHtml(f.origin)}</span>
            </div>
          </td>
          <td class="mono">${escHtml(f.first_seen_rev || report.revision.label || "v1")}</td>
        </tr>`;
    })
    .join("");

  const findingCards = openFindings
    .map((f, idx) => {
      const ev = evidenceLabel(f.evidence);
      const openByDefault = idx === 0 && (f.severity === "BUG" || f.evidence === "reproduced");
      const repro = f.repro_result;
      return `
        <details class="rv2-finding" id="rv2-${opinionId}-${escHtml(f.id)}" ${openByDefault ? "open" : ""}>
          <summary class="rv2-finding-head">
            <span class="mono rv2-finding-id">${escHtml(f.id)}</span>
            <span class="rv2-pill ${sevClass(f.severity)}">${escHtml(f.severity)}</span>
            <span class="rv2-finding-title">${escHtml(f.title)}</span>
            <span class="rv2-finding-meta">
              <span class="rv2-pill rv2-pill-muted">${escHtml(f.origin)}</span>
              <span class="rv2-pill ${ev.cls}">${escHtml(ev.label)}</span>
              ${f.found_by?.length ? `<span class="muted">by ${escHtml(f.found_by.join(", "))}</span>` : ""}
            </span>
          </summary>
          <div class="rv2-finding-body">
            ${f.location ? `<div class="rv2-kv"><span>Location</span><code class="mono">${escHtml(f.location)}</code></div>` : ""}
            <p class="rv2-summary">${escHtml(f.summary)}</p>
            ${f.mechanism && f.mechanism.trim() !== f.summary.trim() ? `<p class="rv2-mech"><strong>Mechanism:</strong> ${escHtml(f.mechanism)}</p>` : ""}
            ${f.code_excerpt ? `<pre class="op-code mono"><code>${escHtml(f.code_excerpt)}</code></pre>` : ""}
            ${
              repro
                ? `
              <div class="rv2-repro-box">
                <div class="rv2-sublabel">Dual-Build Verification (independently executed)</div>
                <div class="rv2-cmp-scroll">
                <table class="rv2-cmp-table">
                  <thead><tr><th>Build</th><th>Outcome</th><th>Time</th><th>Detail</th></tr></thead>
                  <tbody>
                    <tr>
                      <td><strong>Patched (${escHtml(report.revision.label || "patch")})</strong></td>
                      <td><span class="rv2-pill ${reproTone(repro.patched.status)}">${escHtml(repro.patched.status)}</span></td>
                      <td class="mono">${Math.max(1, Math.round(repro.patched.durationMs / 100) / 10)}s</td>
                      <td>${escHtml(repro.patched.reason)}</td>
                    </tr>
                    ${
                      repro.master
                        ? `<tr>
                            <td>Unpatched master (${escHtml(report.revision.base_sha || "base")})</td>
                            <td><span class="rv2-pill ${reproTone(repro.master.status)}">${escHtml(repro.master.status)}</span></td>
                            <td class="mono">${Math.max(1, Math.round(repro.master.durationMs / 100) / 10)}s</td>
                            <td>${escHtml(repro.master.reason)}</td>
                          </tr>`
                        : ""
                    }
                  </tbody>
                </table>
                </div>
                ${
                  repro.patched.outputExcerpt
                    ? `<details class="rv2-log-toggle"><summary>Execution log excerpt</summary><pre class="op-code mono"><code>${escHtml(repro.patched.outputExcerpt)}</code></pre></details>`
                    : ""
                }
              </div>`
                : ""
            }
            ${
              f.repro_script
                ? `
              <details class="rv2-script-box">
                <summary>
                  <span>Runnable reproducer (${escHtml(f.repro_filename || `tests/${f.id}.sh`)})</span>
                  <button type="button" class="btn btn-secondary btn-sm rv2-copy-repro" data-copy-repro="rv2-script-${opinionId}-${escHtml(f.id)}">Copy script</button>
                </summary>
                <pre class="op-code mono" id="rv2-script-${opinionId}-${escHtml(f.id)}"><code>${escHtml(f.repro_script)}</code></pre>
              </details>`
                : ""
            }
          </div>
        </details>`;
    })
    .join("");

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
              <span class="muted">(first seen ${escHtml(f.first_seen_rev)})</span>
            </li>`,
            )
            .join("")}
        </ul>
      </div>`
      : "";

  const priorSection =
    report.prior_attempts?.length > 0
      ? `
      <details class="rv2-section rv2-disclosure">
        <summary class="rv2-section-title">Prior Attempts — Historical -hackers Precedents (${report.prior_attempts.length})</summary>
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
      <div class="rv2-rev-bar">
        ${revBits.join(' <span class="muted">·</span> ')}
      </div>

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
            ? `
          <div class="rv2-table-scroll">
            <table class="rv2-findings-table">
              <thead>
                <tr>
                  <th>ID</th>
                  <th>Severity</th>
                  <th>Finding</th>
                  <th>Evidence</th>
                  <th>Since</th>
                </tr>
              </thead>
              <tbody>${findingRows}</tbody>
            </table>
          </div>
          <div class="rv2-finding-cards">${findingCards}</div>`
            : `<p class="muted">No open correctness or design findings on ${escHtml(report.revision.label || "this revision")}.</p>`
        }
      </div>

      ${fixedSection}

      <div class="rv2-checks-grid">
        <div class="rv2-check-card">
          <div class="rv2-sublabel">What Was Checked</div>
          <ul class="rv2-check-list">
            ${(report.checks?.checked?.length ? report.checks.checked : ["Static code and thread review."])
              .map((c) => `<li>${escHtml(c)}</li>`)
              .join("")}
          </ul>
        </div>
        <div class="rv2-check-card">
          <div class="rv2-sublabel">Not Checked / Skipped</div>
          <ul class="rv2-check-list">
            ${(report.checks?.not_checked?.length ? report.checks.not_checked : ["Back branches and full PostgreSQL test suite were not run."])
              .map((n) => `<li>${escHtml(n)}</li>`)
              .join("")}
          </ul>
        </div>
      </div>

      ${priorSection}
    </div>`;
}
