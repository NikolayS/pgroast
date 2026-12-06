import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface BackofficeUpdateInfo {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  releaseUrl: string;
  releaseName: string;
  source: "hub" | "github" | "none";
  canAutoUpdate: boolean;
  dirtyReason: string;
  gitBranch: string;
  gitSha: string;
  checkedAt: string;
  error?: string;
}

export interface BackofficeUpdateApplyResult {
  ok: boolean;
  oldVersion: string;
  newVersion: string;
  gitSha: string;
  restarting: boolean;
  output: string;
}

const DEFAULT_RELEASES_URL = "https://github.com/NikolayS/pgroast/releases";
const GITHUB_LATEST_API = "https://api.github.com/repos/NikolayS/pgroast/releases/latest";
const CACHE_TTL_MS = 10 * 60 * 1000;

let cachedCheck: { key: string; at: number; info: BackofficeUpdateInfo } | null = null;

export function clearUpdateCheckCache(): void {
  cachedCheck = null;
}

export function normalizeSemver(raw: string | null | undefined): string {
  return String(raw ?? "")
    .trim()
    .replace(/^v/i, "")
    .replace(/[-+].*$/, "");
}

/** Compare two semver strings (returns >0 if a > b, <0 if a < b, 0 if equal). */
export function compareSemver(a: string, b: string): number {
  const pa = normalizeSemver(a)
    .split(".")
    .map((n) => Number.parseInt(n, 10) || 0);
  const pb = normalizeSemver(b)
    .split(".")
    .map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da - db;
  }
  return 0;
}

function runGit(repoDir: string, args: string[], timeoutMs = 30_000) {
  return spawnSync("git", ["-C", repoDir, ...args], {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
}

function resolveBunBin(): string {
  if (process.execPath && existsSync(process.execPath) && /bun/i.test(process.execPath)) {
    return process.execPath;
  }
  const homeBun = join(homedir(), ".bun", "bin", "bun");
  return existsSync(homeBun) ? homeBun : "bun";
}

export function inspectRepoUpdateReadiness(repoDir: string): {
  isGitRepo: boolean;
  gitBranch: string;
  gitSha: string;
  canAutoUpdate: boolean;
  dirtyReason: string;
} {
  const abs = resolve(repoDir);
  if (!existsSync(join(abs, ".git"))) {
    return {
      isGitRepo: false,
      gitBranch: "",
      gitSha: "",
      canAutoUpdate: false,
      dirtyReason: "Backoffice directory is not a git clone; update manually with git pull or reinstall.",
    };
  }
  const br = runGit(abs, ["rev-parse", "--abbrev-ref", "HEAD"], 5_000);
  const sha = runGit(abs, ["rev-parse", "--short", "HEAD"], 5_000);
  const gitBranch = br.status === 0 ? br.stdout.trim() : "";
  const gitSha = sha.status === 0 ? sha.stdout.trim() : "";

  if (!gitBranch || gitBranch === "HEAD") {
    return {
      isGitRepo: true,
      gitBranch: gitBranch || "detached",
      gitSha,
      canAutoUpdate: false,
      dirtyReason: "Repo is in detached HEAD state — switch to main (`git checkout main`) before auto-updating.",
    };
  }

  const st = runGit(abs, ["status", "--porcelain", "--untracked-files=no"], 5_000);
  const dirtyLines = (st.stdout || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (dirtyLines.length > 0) {
    return {
      isGitRepo: true,
      gitBranch,
      gitSha,
      canAutoUpdate: false,
      dirtyReason: `Working tree has ${dirtyLines.length} modified tracked file(s) — commit or stash before auto-updating.`,
    };
  }

  return {
    isGitRepo: true,
    gitBranch,
    gitSha,
    canAutoUpdate: true,
    dirtyReason: "",
  };
}

export function readRepoPackageVersion(repoDir: string, fallback: string): string {
  try {
    const raw = JSON.parse(readFileSync(join(resolve(repoDir), "package.json"), "utf8")) as { version?: string };
    return raw.version?.trim() || fallback;
  } catch {
    return fallback;
  }
}

export async function checkForBackofficeUpdate(opts: {
  currentVersion: string;
  repoDir: string;
  hubUrl?: string;
  force?: boolean;
  fetchFn?: typeof fetch;
}): Promise<BackofficeUpdateInfo> {
  const hubBase = (opts.hubUrl || "https://pgroast.dev").trim().replace(/\/$/, "");
  const cacheKey = `${opts.currentVersion}|${resolve(opts.repoDir)}|${hubBase}`;
  if (!opts.force && cachedCheck && cachedCheck.key === cacheKey && Date.now() - cachedCheck.at < CACHE_TTL_MS) {
    return cachedCheck.info;
  }

  const fn = opts.fetchFn ?? fetch;
  const repoState = inspectRepoUpdateReadiness(opts.repoDir);

  let bestVersion = opts.currentVersion;
  let releaseUrl = DEFAULT_RELEASES_URL;
  let releaseName = `v${opts.currentVersion}`;
  let source: "hub" | "github" | "none" = "none";
  const errors: string[] = [];

  const [hubRes, ghRes] = await Promise.allSettled([
    fn(`${hubBase}/api/v1/health`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(4_500),
    }),
    fn(GITHUB_LATEST_API, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": `pgroast-app/${opts.currentVersion}`,
      },
      signal: AbortSignal.timeout(4_500),
    }),
  ]);

  if (hubRes.status === "fulfilled" && hubRes.value.ok) {
    try {
      const data = (await hubRes.value.json()) as { version?: string };
      const v = normalizeSemver(data.version);
      if (v && compareSemver(v, bestVersion) >= 0) {
        bestVersion = v;
        releaseName = `v${v}`;
        releaseUrl = `https://github.com/NikolayS/pgroast/releases/tag/v${v}`;
        source = "hub";
      }
    } catch (err) {
      errors.push(`hub parse: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (hubRes.status === "rejected") {
    errors.push(`hub: ${hubRes.reason instanceof Error ? hubRes.reason.message : String(hubRes.reason)}`);
  }

  if (ghRes.status === "fulfilled" && ghRes.value.ok) {
    try {
      const gh = (await ghRes.value.json()) as { tag_name?: string; html_url?: string; name?: string };
      const v = normalizeSemver(gh.tag_name);
      if (v && compareSemver(v, bestVersion) > 0) {
        bestVersion = v;
        releaseName = gh.name?.trim() || gh.tag_name?.trim() || `v${v}`;
        releaseUrl = gh.html_url?.trim() || `https://github.com/NikolayS/pgroast/releases/tag/v${v}`;
        source = "github";
      } else if (v && compareSemver(v, bestVersion) === 0 && gh.html_url?.trim()) {
        releaseUrl = gh.html_url.trim();
        if (gh.name?.trim()) releaseName = gh.name.trim();
      }
    } catch (err) {
      errors.push(`github parse: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (ghRes.status === "rejected") {
    errors.push(`github: ${ghRes.reason instanceof Error ? ghRes.reason.message : String(ghRes.reason)}`);
  }

  const updateAvailable = compareSemver(bestVersion, opts.currentVersion) > 0;
  const info: BackofficeUpdateInfo = {
    currentVersion: normalizeSemver(opts.currentVersion) || opts.currentVersion,
    latestVersion: normalizeSemver(bestVersion) || bestVersion,
    updateAvailable,
    releaseUrl,
    releaseName,
    source,
    canAutoUpdate: repoState.canAutoUpdate,
    dirtyReason: repoState.dirtyReason,
    gitBranch: repoState.gitBranch,
    gitSha: repoState.gitSha,
    checkedAt: new Date().toISOString(),
    ...(source === "none" && errors.length ? { error: errors.join("; ") } : {}),
  };

  if (source !== "none") {
    cachedCheck = { key: cacheKey, at: Date.now(), info };
  }
  return info;
}

export async function applyBackofficeUpdate(opts: {
  repoDir: string;
  currentVersion: string;
}): Promise<BackofficeUpdateApplyResult> {
  const abs = resolve(opts.repoDir);
  const readiness = inspectRepoUpdateReadiness(abs);
  if (!readiness.canAutoUpdate) {
    throw new Error(readiness.dirtyReason || "Repository is not ready for automatic update.");
  }

  const logLines: string[] = [];
  const runStep = (label: string, bin: string, args: string[], timeoutMs = 120_000): { ok: boolean; out: string } => {
    logLines.push(`$ ${bin} ${args.join(" ")}`);
    const res = spawnSync(bin, args, {
      cwd: abs,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
    const out = `${res.stdout || ""}${res.stderr || ""}`.trim();
    if (out) logLines.push(out.slice(-2000));
    if (res.status !== 0) {
      return { ok: false, out: `${label} failed (exit ${res.status ?? "err"}): ${out.slice(-600)}` };
    }
    return { ok: true, out };
  };

  const fetchStep = runStep("git fetch", "git", ["fetch", "origin", "--tags"], 45_000);
  if (!fetchStep.ok) throw new Error(fetchStep.out);

  const pullStep = runStep("git pull --ff-only", "git", ["pull", "--ff-only", "origin", readiness.gitBranch], 60_000);
  if (!pullStep.ok) throw new Error(pullStep.out);

  const bunBin = resolveBunBin();
  let inst = runStep("bun install", bunBin, ["install", "--frozen-lockfile"], 120_000);
  if (!inst.ok) {
    inst = runStep("bun install", bunBin, ["install"], 120_000);
    if (!inst.ok) throw new Error(inst.out);
  }

  // Keep dist/cli.mjs fresh if build:cli exists
  const buildStep = runStep("bun run build:cli", bunBin, ["run", "build:cli"], 60_000);
  if (!buildStep.ok) {
    logLines.push(`(warning: ${buildStep.out})`);
  }

  clearUpdateCheckCache();
  const newVersion = readRepoPackageVersion(abs, opts.currentVersion);
  const shaRes = runGit(abs, ["rev-parse", "--short", "HEAD"], 5_000);
  const gitSha = shaRes.status === 0 ? shaRes.stdout.trim() : readiness.gitSha;

  return {
    ok: true,
    oldVersion: opts.currentVersion,
    newVersion,
    gitSha,
    restarting: true,
    output: logLines.join("\n").slice(-6000),
  };
}
