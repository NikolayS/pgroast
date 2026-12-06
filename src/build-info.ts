import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface BuildInfo {
  version: string;
  buildDate: string;
  gitSha: string;
}

export function readBuildInfo(repoRoot: string): BuildInfo {
  let version = "0.5.0";
  try {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { version?: string };
    if (pkg.version?.trim()) version = pkg.version.trim();
  } catch {
    // ignore
  }

  let gitSha = "";
  let buildDate = "";

  // 1. Live git metadata when running from a git checkout (e.g. Backoffice or local dev)
  if (existsSync(join(repoRoot, ".git"))) {
    try {
      const r = spawnSync("git", ["-C", repoRoot, "show", "-s", "--format=%h|%cs", "HEAD"], {
        encoding: "utf8",
        timeout: 3_000,
      });
      if (r.status === 0 && r.stdout.trim()) {
        const [sha = "", dt = ""] = r.stdout.trim().split("|");
        if (sha && /^[0-9a-f]{6,12}$/i.test(sha)) gitSha = sha;
        if (dt && /^\d{4}-\d{2}-\d{2}$/.test(dt)) buildDate = dt;
      }
    } catch {
      // ignore
    }
  }

  // 2. Fallback to build-info.json stamped on deploy (when .git is excluded on prod servers)
  if (!gitSha || !buildDate) {
    try {
      const metaPath = join(repoRoot, "build-info.json");
      if (existsSync(metaPath)) {
        const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<BuildInfo>;
        if (!gitSha && typeof meta.gitSha === "string" && meta.gitSha.trim()) gitSha = meta.gitSha.trim();
        if (!buildDate && typeof meta.buildDate === "string" && meta.buildDate.trim()) buildDate = meta.buildDate.trim();
      }
    } catch {
      // ignore
    }
  }

  return { version, buildDate, gitSha };
}
