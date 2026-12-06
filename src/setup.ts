// Cross-platform onboarding, Postgres auto-detection, and persistent user config (~/.pgroast/config.json).
//
// Supports:
//   npx pgroast@latest init              Interactive 3-step setup wizard (human-friendly, smart defaults)
//   npx pgroast@latest init --yes        Zero-prompt auto-configuration (honors detected Postgres or zero-DB)
//   npx pgroast@latest init --json       Machine-readable environment probe for AI coding agents
//   npx pgroast@latest init --agent      Prints a ready-to-paste prompt for Claude Code / Codex / Cursor / agy
//
// Honors every way developers run Postgres across macOS, Linux, WSL, and Windows:
//   - Zero-DB bundled mode (data/precedents.sql.gz + ~/.pgroast/cache/enrichment.json)
//   - Existing PGROAST_DSN / DATABASE_URL / PGHOST
//   - Local Unix sockets (/tmp on macOS, /var/run/postgresql on Linux — Homebrew, Postgres.app, apt/systemd)
//   - Local TCP (127.0.0.1:5432 — Windows, WSL, Docker Desktop, Colima, OrbStack)
//   - Running Docker / Podman Postgres containers (auto-discovered via `docker ps` / `podman ps`)
//   - Optional 1-command Postgres container spin-up or custom DSN

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir, platform, arch } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { gunzipSync } from "node:zlib";
import { parseDsn } from "./corpus/db.ts";
import { CLI_BACKENDS, isInsideCursorIde, onPath, resolveCursorBin, type BackendName, type SingleBackendName } from "./roast/llm.ts";
import { detectLocalPgRepo } from "./roast/verify.ts";
import { DEFAULT_HUB_URL, resolvePublishToken } from "./publish.ts";
import { REPO_ROOT } from "./thread/fetch.ts";

export type PostgresMode = "zero-db" | "local" | "container" | "custom";

export interface PgroastUserConfig {
  version: 1;
  updatedAt: string;
  postgresMode: PostgresMode;
  dsn?: string;
  psqlBin?: string;
  containerRuntime?: "docker" | "podman";
  containerName?: string;
  backend?: BackendName;
  pgRepo?: string;
  hubUrl?: string;
}

export interface DetectedPostgresCandidate {
  id: string;
  kind: "env" | "socket" | "tcp" | "container";
  label: string;
  dsn: string;
  host: string;
  port: number;
  source: string; // e.g. "PGROAST_DSN", "Unix socket (/tmp)", "Postgres.app / Homebrew", "Docker container"
  reachable: boolean;
  serverVersion?: string;
  hasPrecedentDb?: boolean;
  containerRuntime?: "docker" | "podman";
  containerName?: string;
}

export interface DetectedAiCli {
  name: SingleBackendName;
  found: boolean;
  path: string | null;
  version: string | null;
}

export interface EnvironmentProbe {
  os: "macos" | "linux" | "wsl" | "windows";
  arch: string;
  runtime: "bun" | "node";
  nodeVersion: string | null;
  bunVersion: string | null;
  aiClis: DetectedAiCli[];
  recommendedBackend: BackendName | null;
  psqlBin: string | null;
  createdbBin: string | null;
  containerRuntimes: Array<"docker" | "podman">;
  postgresCandidates: DetectedPostgresCandidate[];
  pgRepo: string | null;
  verifyTools: Record<"git" | "meson" | "ninja" | "psql", boolean>;
  publishConfigured: boolean;
  publishHubUrl: string;
  configPath: string;
  existingConfig: PgroastUserConfig | null;
}

export function getUserConfigPath(env: Record<string, string | undefined> = process.env): string {
  if (env.PGROAST_CONFIG_PATH?.trim()) return resolve(env.PGROAST_CONFIG_PATH.trim());
  const home = env.HOME || env.USERPROFILE || homedir();
  return join(home, ".pgroast", "config.json");
}

export function loadUserConfig(env: Record<string, string | undefined> = process.env): PgroastUserConfig | null {
  const path = getUserConfigPath(env);
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<PgroastUserConfig>;
    if (!raw || typeof raw !== "object") return null;
    const mode = raw.postgresMode;
    if (mode !== "zero-db" && mode !== "local" && mode !== "container" && mode !== "custom") return null;
    const rawHub = typeof raw.hubUrl === "string" ? raw.hubUrl.trim() : "";
    const migratedHub = rawHub && /pgroast\.postgres\.ai/i.test(rawHub) ? DEFAULT_HUB_URL : rawHub;
    const cfg: PgroastUserConfig = {
      version: 1,
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
      postgresMode: mode,
      ...(typeof raw.dsn === "string" && raw.dsn.trim() ? { dsn: raw.dsn.trim() } : {}),
      ...(typeof raw.psqlBin === "string" && raw.psqlBin.trim() ? { psqlBin: raw.psqlBin.trim() } : {}),
      ...(raw.containerRuntime === "docker" || raw.containerRuntime === "podman"
        ? { containerRuntime: raw.containerRuntime }
        : {}),
      ...(typeof raw.containerName === "string" && raw.containerName.trim() ? { containerName: raw.containerName.trim() } : {}),
      ...(typeof raw.backend === "string" && raw.backend.trim() ? { backend: raw.backend.trim() as BackendName } : {}),
      ...(typeof raw.pgRepo === "string" && raw.pgRepo.trim() ? { pgRepo: raw.pgRepo.trim() } : {}),
      ...(migratedHub ? { hubUrl: migratedHub } : {}),
    };
    if (rawHub && migratedHub !== rawHub) {
      try {
        saveUserConfig({ ...cfg, updatedAt: new Date().toISOString() }, env);
      } catch {
        // ignore read-only config dir
      }
    }
    return cfg;
  } catch {
    return null;
  }
}

export function saveUserConfig(cfg: PgroastUserConfig, env: Record<string, string | undefined> = process.env): string {
  const path = getUserConfigPath(env);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // ignore on Windows filesystems
  }
  return path;
}

export function detectOsKind(): "macos" | "linux" | "wsl" | "windows" {
  const p = platform();
  if (p === "darwin") return "macos";
  if (p === "win32") return "windows";
  try {
    if (existsSync("/proc/version") && /microsoft|wsl/i.test(readFileSync("/proc/version", "utf8"))) {
      return "wsl";
    }
  } catch {
    // ignore
  }
  return "linux";
}

/** Find a Postgres client binary (psql or createdb) across PATH, Postgres.app, Homebrew, Linux packages, and Windows Program Files. */
export function findPostgresBin(binName: "psql" | "createdb" = "psql"): string | null {
  const isWin = platform() === "win32";
  const exe = isWin ? `${binName}.exe` : binName;
  const fromPath = onPath(exe) ?? (isWin ? onPath(binName) : null);
  if (fromPath) return fromPath;

  const candidates: string[] = [];
  if (platform() === "darwin") {
    candidates.push(`/Applications/Postgres.app/Contents/Versions/latest/bin/${binName}`);
    try {
      const pgAppDir = "/Applications/Postgres.app/Contents/Versions";
      if (existsSync(pgAppDir)) {
        const vers = readdirSync(pgAppDir)
          .filter((d) => /^\d+$/.test(d))
          .sort((a, b) => Number(b) - Number(a));
        for (const v of vers) candidates.push(join(pgAppDir, v, "bin", binName));
      }
    } catch {
      // ignore
    }
    for (const prefix of ["/opt/homebrew", "/usr/local"]) {
      for (const v of [19, 18, 17, 16, 15, 14]) {
        candidates.push(`${prefix}/opt/postgresql@${v}/bin/${binName}`);
      }
      candidates.push(`${prefix}/opt/libpq/bin/${binName}`);
      candidates.push(`${prefix}/bin/${binName}`);
    }
  } else if (isWin) {
    for (const root of ["C:\\Program Files\\PostgreSQL", "C:\\Program Files (x86)\\PostgreSQL"]) {
      try {
        if (existsSync(root)) {
          const vers = readdirSync(root).sort((a, b) => Number(b) - Number(a));
          for (const v of vers) candidates.push(join(root, v, "bin", exe));
        }
      } catch {
        // ignore
      }
    }
  } else {
    // Linux (Debian/Ubuntu, RHEL/Fedora, Arch)
    try {
      if (existsSync("/usr/lib/postgresql")) {
        const vers = readdirSync("/usr/lib/postgresql").sort((a, b) => Number(b) - Number(a));
        for (const v of vers) candidates.push(`/usr/lib/postgresql/${v}/bin/${binName}`);
      }
    } catch {
      // ignore
    }
    for (const v of [19, 18, 17, 16, 15, 14]) {
      candidates.push(`/usr/pgsql-${v}/bin/${binName}`);
    }
    candidates.push(`/usr/bin/${binName}`, `/usr/local/bin/${binName}`);
  }

  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

/** Discover running local Unix sockets (.s.PGSQL.<port>) in /tmp and /var/run/postgresql. */
export function discoverLocalPostgresSockets(dirs: string[] = ["/tmp", "/var/run/postgresql"]): Array<{ dir: string; port: number }> {
  const found: Array<{ dir: string; port: number }> = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    try {
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir)) {
        const m = name.match(/^\.s\.PGSQL\.(\d+)$/);
        if (!m) continue;
        const port = Number(m[1]);
        if (!Number.isInteger(port) || port <= 0) continue;
        const key = `${dir}:${port}`;
        if (seen.has(key)) continue;
        seen.add(key);
        found.push({ dir, port });
      }
    } catch {
      // ignore unreadable dirs
    }
  }
  return found.sort((a, b) => a.port - b.port);
}

const PG_SERVER_IMAGE_RE =
  /^(?:postgres(?:ql)?|extended-postgres|pgvector|postgis|timescaledb(?:-ha)?|citus|paradedb|supabase-postgres|pgautoupgrade|ferretdb-postgres|orientdb-postgres)$/i;
const PG_NON_SERVER_RE = /(?:postgrest|exporter|pgbouncer|pgadmin|pgwatch|reporter|flask|grafana|prometheus|instance-jobs|client|backup|proxy)/i;

/** Parse `docker ps --format '{{.Names}}\t{{.Image}}\t{{.Ports}}'` lines for actual Postgres server containers. */
export function parsePostgresContainersOutput(
  stdout: string,
  runtime: "docker" | "podman",
): Array<{ name: string; image: string; hostPort: number | null; runtime: "docker" | "podman" }> {
  const out: Array<{ name: string; image: string; hostPort: number | null; runtime: "docker" | "podman" }> = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const [name = "", image = "", ports = ""] = line.split("\t");
    if (!name || !image) continue;
    const noDigest = image.split("@")[0]!;
    const noTag = noDigest.split(":")[0]!;
    const baseName = noTag.split("/").pop() || "";
    if (PG_NON_SERVER_RE.test(baseName) || PG_NON_SERVER_RE.test(noTag)) continue;
    const isPgImage =
      PG_SERVER_IMAGE_RE.test(baseName) ||
      /(?:^|\/)(?:postgres(?:ql)?|bitnami\/postgresql|supabase\/postgres|postgis\/postgis|pgvector\/pgvector|timescale\/timescaledb(?:-ha)?|citusdata\/citus|paradedb\/paradedb|postgresai\/extended-postgres)$/i.test(
        noTag,
      );
    if (!isPgImage) continue;
    const pm = ports.match(/(?:[\d.:[\]]+:)?(\d+)->5432\/tcp/);
    const hostPort = pm ? Number(pm[1]) : null;
    out.push({ name, image, hostPort, runtime });
  }
  return out;
}

function discoverPostgresContainers(runtimes: Array<"docker" | "podman">): Array<{ name: string; image: string; hostPort: number | null; runtime: "docker" | "podman" }> {
  const out: Array<{ name: string; image: string; hostPort: number | null; runtime: "docker" | "podman" }> = [];
  for (const rt of runtimes) {
    const r = spawnSync(rt, ["ps", "--format", "{{.Names}}\t{{.Image}}\t{{.Ports}}"], {
      encoding: "utf8",
      timeout: 3_000,
    });
    if (r.status === 0 && r.stdout) {
      out.push(...parsePostgresContainersOutput(r.stdout, rt));
    }
  }
  return out;
}

/** Quick connectivity check: Bun.SQL under Bun; psql or raw TCP/Unix socket probe under Node.js. */
async function probePostgresConnection(
  dsn: string,
  psqlBin?: string | null,
): Promise<{ reachable: boolean; serverVersion?: string; hasPrecedentDb?: boolean }> {
  const kv = parseDsn(dsn);
  const port = Number(kv.port ?? 5432);
  const host = kv.host ?? "127.0.0.1";
  const targetDb = kv.dbname ?? "pgroast";

  // 1. Bun native SQL fast path
  const BunSQL = typeof Bun !== "undefined" ? (Bun as unknown as { SQL?: new (o: unknown) => {
    (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]>;
    close: () => Promise<void>;
  } }).SQL : undefined;
  if (BunSQL) {
    try {
      const baseOpts: Record<string, unknown> = {
        username: kv.user ?? process.env.PGUSER ?? process.env.USER ?? "postgres",
        max: 1,
        idleTimeout: 2,
        connectionTimeout: 2,
      };
      if (kv.password) baseOpts.password = kv.password;
      if (host.startsWith("/")) baseOpts.path = join(host, `.s.PGSQL.${port}`);
      else Object.assign(baseOpts, { hostname: host, port });

      const tryDb = async (database: string): Promise<{ ok: boolean; version?: string; hasPrecedent?: boolean }> => {
        const sql = new BunSQL({ ...baseOpts, database });
        try {
          const res = await Promise.race([
            sql`select current_setting('server_version') as v, to_regclass('public.precedent') is not null as has_p`,
            new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 2_000)),
          ]);
          const row = res[0] as { v?: string; has_p?: boolean } | undefined;
          return { ok: true, version: row?.v?.split(" ")[0], hasPrecedent: Boolean(row?.has_p) };
        } catch {
          return { ok: false };
        } finally {
          await sql.close().catch(() => undefined);
        }
      };

      const first = await tryDb(targetDb);
      if (first.ok) return { reachable: true, serverVersion: first.version, hasPrecedentDb: first.hasPrecedent };
      if (targetDb !== "postgres") {
        const fallback = await tryDb("postgres");
        if (fallback.ok) return { reachable: true, serverVersion: fallback.version, hasPrecedentDb: false };
      }
      return { reachable: false };
    } catch {
      return { reachable: false };
    }
  }

  // 2. Node.js path: use psql if available for exact version + precedent check
  if (psqlBin) {
    const env = {
      ...process.env,
      ...(kv.host ? { PGHOST: kv.host } : {}),
      ...(kv.port ? { PGPORT: kv.port } : {}),
      ...(kv.user ? { PGUSER: kv.user } : {}),
      ...(kv.password ? { PGPASSWORD: kv.password } : {}),
      PGCONNECT_TIMEOUT: "2",
    };
    const queryDb = (db: string) =>
      spawnSync(
        psqlBin,
        ["-w", "-XAtq", "-d", db, "-c", "select current_setting('server_version') || '|' || (to_regclass('public.precedent') is not null)::text"],
        { env, encoding: "utf8", timeout: 2_500, stdio: ["ignore", "pipe", "pipe"] },
      );
    const r1 = queryDb(targetDb);
    if (r1.status === 0 && r1.stdout.trim()) {
      const [ver = "", hasP = ""] = r1.stdout.trim().split("|");
      return { reachable: true, serverVersion: ver.split(" ")[0] || undefined, hasPrecedentDb: hasP === "true" || hasP === "t" };
    }
    if (targetDb !== "postgres") {
      const r2 = queryDb("postgres");
      if (r2.status === 0 && r2.stdout.trim()) {
        const [ver = ""] = r2.stdout.trim().split("|");
        return { reachable: true, serverVersion: ver.split(" ")[0] || undefined, hasPrecedentDb: false };
      }
    }
  }

  // 3. Pure Node.js fallback: raw socket/TCP connect check (no psql needed)
  return new Promise((resolve) => {
    let settled = false;
    const finish = (reachable: boolean) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve({ reachable });
    };
    const sock = host.startsWith("/")
      ? createConnection(join(host, `.s.PGSQL.${port}`))
      : createConnection({ host, port });
    sock.setTimeout(1_500);
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
  });
}

export function buildDsnForCandidate(opts: { host: string; port: number; dbname?: string; user?: string }): string {
  const db = opts.dbname || "pgroast";
  if (opts.host.startsWith("/")) {
    const parts = [`dbname=${db}`, `host=${opts.host}`];
    if (opts.port !== 5432) parts.push(`port=${opts.port}`);
    if (opts.user) parts.push(`user=${opts.user}`);
    return parts.join(" ");
  }
  const userPart = opts.user ? `${encodeURIComponent(opts.user)}@` : "";
  return `postgres://${userPart}${opts.host}:${opts.port}/${db}`;
}

export async function probeEnvironment(env: Record<string, string | undefined> = process.env): Promise<EnvironmentProbe> {
  const osKind = detectOsKind();
  const isBun = typeof Bun !== "undefined";
  const bunVersion = isBun ? Bun.version : null;
  const nodeVersion = process.versions?.node || null;

  // 1. Detect AI CLIs (fast: PATH + --version only, no LLM calls)
  const aiClis: DetectedAiCli[] = CLI_BACKENDS.map((name) => {
    const bin =
      name === "claude"
        ? env.PGROAST_CLAUDE_BIN || "claude"
        : name === "codex"
          ? env.PGROAST_CODEX_BIN || "codex"
          : name === "opencode"
            ? env.PGROAST_OPENCODE_BIN || "opencode"
            : name === "cursor"
              ? resolveCursorBin(env) || env.PGROAST_CURSOR_BIN || "agent"
              : env.PGROAST_AGY_BIN || "agy";
    const foundPath = name === "cursor" ? resolveCursorBin(env) : onPath(bin);
    let version: string | null = null;
    if (foundPath) {
      const r = spawnSync(foundPath, ["--version"], { encoding: "utf8", timeout: 4_000 });
      if (r.status === 0) version = (r.stdout || r.stderr || "").trim().split("\n")[0] || null;
    }
    return { name, found: Boolean(foundPath), path: foundPath, version };
  });

  const foundNames = aiClis.filter((c) => c.found).map((c) => c.name);
  const recommendedBackend: BackendName | null =
    isInsideCursorIde(env) && foundNames.includes("cursor")
      ? "cursor"
      : foundNames.includes("claude")
        ? "claude"
        : foundNames.includes("cursor")
          ? "cursor"
          : foundNames.includes("opencode")
            ? "opencode"
            : foundNames.includes("agy")
              ? "agy"
              : foundNames.includes("codex")
                ? "codex"
                : null;

  // 2. Detect Postgres client tools & container runtimes
  const psqlBin = findPostgresBin("psql");
  const createdbBin = findPostgresBin("createdb");
  const containerRuntimes: Array<"docker" | "podman"> = [];
  if (onPath("docker")) containerRuntimes.push("docker");
  if (onPath("podman")) containerRuntimes.push("podman");

  // 3. Gather Postgres candidates (env -> containers -> Unix sockets -> localhost:5432)
  const rawCandidates: Array<Omit<DetectedPostgresCandidate, "reachable" | "serverVersion" | "hasPrecedentDb">> = [];
  const seenKeys = new Set<string>();
  const addCand = (c: Omit<DetectedPostgresCandidate, "reachable" | "serverVersion" | "hasPrecedentDb">) => {
    const key = `${c.kind}:${c.host}:${c.port}:${c.containerName ?? ""}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    rawCandidates.push(c);
  };

  for (const envVar of ["PGROAST_DSN", "DATABASE_URL"] as const) {
    const val = env[envVar]?.trim();
    if (!val) continue;
    const kv = parseDsn(val);
    const host = kv.host || "localhost";
    const port = Number(kv.port || 5432);
    addCand({
      id: `env-${envVar.toLowerCase()}`,
      kind: "env",
      label: `Environment ${envVar} (${host}:${port})`,
      dsn: val,
      host,
      port,
      source: envVar,
    });
  }

  if (env.PGHOST?.trim()) {
    const host = env.PGHOST.trim();
    const port = Number(env.PGPORT || 5432);
    addCand({
      id: "env-pghost",
      kind: "env",
      label: `Environment PGHOST (${host}:${port})`,
      dsn: buildDsnForCandidate({ host, port, user: env.PGUSER }),
      host,
      port,
      source: "PGHOST",
    });
  }

  // Running Docker / Podman Postgres containers (only probe TCP when hostPort is actually published!)
  for (const ctr of discoverPostgresContainers(containerRuntimes)) {
    const port = ctr.hostPort ?? 0;
    const host = "127.0.0.1";
    addCand({
      id: `container-${ctr.runtime}-${ctr.name}`,
      kind: "container",
      label: `${ctr.runtime === "docker" ? "Docker" : "Podman"} container "${ctr.name}" (${ctr.image}${port ? `, port ${port}` : ", no host port published"})`,
      dsn: port ? buildDsnForCandidate({ host, port, user: "postgres" }) : "",
      host,
      port,
      source: `${ctr.runtime} container`,
      containerRuntime: ctr.runtime,
      containerName: ctr.name,
    });
  }

  // Unix sockets (macOS /tmp & Linux /var/run/postgresql)
  if (osKind !== "windows") {
    for (const sock of discoverLocalPostgresSockets()) {
      const hint =
        sock.dir === "/var/run/postgresql"
          ? "Linux system Postgres"
          : osKind === "macos"
            ? "macOS local Postgres (Homebrew / Postgres.app)"
            : "Local Unix socket";
      addCand({
        id: `socket-${sock.dir.replace(/[^a-z0-9]/gi, "")}-${sock.port}`,
        kind: "socket",
        label: `${hint} on port ${sock.port} (${sock.dir})`,
        dsn: buildDsnForCandidate({ host: sock.dir, port: sock.port }),
        host: sock.dir,
        port: sock.port,
        source: hint,
      });
    }
  }

  // Local TCP fallback (Windows, WSL, Docker Desktop / Colima / OrbStack port forward)
  const hasTcp5432 = rawCandidates.some((c) => !c.host.startsWith("/") && c.port === 5432);
  if (!hasTcp5432) {
    addCand({
      id: "tcp-localhost-5432",
      kind: "tcp",
      label: "Local TCP Postgres (127.0.0.1:5432)",
      dsn: buildDsnForCandidate({ host: "127.0.0.1", port: 5432 }),
      host: "127.0.0.1",
      port: 5432,
      source: "localhost TCP",
    });
  }

  const probed = await Promise.all(
    rawCandidates.map(async (c): Promise<DetectedPostgresCandidate> => {
      if (!c.dsn) {
        return { ...c, reachable: false };
      }
      const r = await probePostgresConnection(c.dsn, psqlBin);
      return {
        ...c,
        reachable: r.reachable,
        ...(r.serverVersion ? { serverVersion: r.serverVersion } : {}),
        ...(r.hasPrecedentDb !== undefined ? { hasPrecedentDb: r.hasPrecedentDb } : {}),
      };
    }),
  );

  // Keep reachable candidates + container/env candidates even if auth differed
  const postgresCandidates = probed.filter((c) => c.reachable || c.kind === "container" || c.kind === "env");

  const pgRepo = detectLocalPgRepo(env.PGROAST_PG_REPO);
  const pub = resolvePublishToken();

  return {
    os: osKind,
    arch: arch(),
    runtime: isBun ? "bun" : "node",
    nodeVersion,
    bunVersion,
    aiClis,
    recommendedBackend,
    psqlBin,
    createdbBin,
    containerRuntimes,
    postgresCandidates,
    pgRepo,
    verifyTools: {
      git: Boolean(onPath("git")),
      meson: Boolean(onPath("meson")),
      ninja: Boolean(onPath("ninja")),
      psql: Boolean(psqlBin),
    },
    publishConfigured: Boolean(pub.token),
    publishHubUrl: env.PGROAST_PUBLIC_HUB_URL || pub.hubUrl || DEFAULT_HUB_URL,
    configPath: getUserConfigPath(env),
    existingConfig: loadUserConfig(env),
  };
}

/**
 * Load the bundled 2,547-row precedent dump into a Postgres instance, supporting:
 *   - host psql/createdb (on PATH, Postgres.app, Homebrew, Linux, Windows Program Files)
 *   - Docker / Podman container exec (`docker exec -i <name> psql ...`) when host psql is missing
 */
export function loadPrecedentDb(opts: {
  dsn: string;
  psqlBin?: string | null;
  createdbBin?: string | null;
  containerRuntime?: "docker" | "podman";
  containerName?: string;
}): { ok: boolean; rows?: number; alreadyLoaded?: boolean; message: string } {
  const dump = join(REPO_ROOT, "data", "precedents.sql.gz");
  if (!existsSync(dump)) {
    return { ok: false, message: `${dump} is missing` };
  }
  const kv = parseDsn(opts.dsn);
  const db = kv.dbname ?? "pgroast";
  const user = kv.user || (opts.containerName ? "postgres" : undefined);

  const psql = opts.psqlBin ?? findPostgresBin("psql");
  const createdb = opts.createdbBin ?? findPostgresBin("createdb");

  const runPsql = (args: string[], input?: Buffer) => {
    if (psql) {
      const env = {
        ...process.env,
        ...(kv.host ? { PGHOST: kv.host } : {}),
        ...(kv.port ? { PGPORT: kv.port } : {}),
        ...(user ? { PGUSER: user } : {}),
        ...(kv.password ? { PGPASSWORD: kv.password } : {}),
      };
      return spawnSync(psql, args, { env, input, encoding: "utf8", maxBuffer: 1 << 28 });
    }
    if (opts.containerRuntime && opts.containerName) {
      const uArgs = user ? ["-U", user] : [];
      return spawnSync(opts.containerRuntime, ["exec", "-i", opts.containerName, "psql", ...uArgs, ...args], {
        input,
        encoding: "utf8",
        maxBuffer: 1 << 28,
      });
    }
    return null;
  };

  const runCreatedb = () => {
    if (createdb) {
      const env = {
        ...process.env,
        ...(kv.host ? { PGHOST: kv.host } : {}),
        ...(kv.port ? { PGPORT: kv.port } : {}),
        ...(user ? { PGUSER: user } : {}),
        ...(kv.password ? { PGPASSWORD: kv.password } : {}),
      };
      return spawnSync(createdb, [db], { env, encoding: "utf8" });
    }
    // Fallback: CREATE DATABASE via psql connected to `postgres`
    const safeDb = db.replace(/"/g, '""');
    return runPsql(["-XAtq", "-d", "postgres", "-c", `CREATE DATABASE "${safeDb}"`]);
  };

  const has = runPsql(["-XAtq", "-d", db, "-c", "select to_regclass('public.precedent') is not null"]);
  if (!has) {
    return {
      ok: false,
      message: "psql was not found on PATH (or Postgres.app / Homebrew / container). Install Postgres client tools or use zero-DB mode (`npx pgroast@latest init --zero-db`).",
    };
  }
  if (has.status === 0 && has.stdout.trim() === "t") {
    const n = runPsql(["-XAtq", "-d", db, "-c", "select count(*) from precedent"]);
    const rows = Number(n?.stdout?.trim() || "0") || 0;
    return { ok: true, alreadyLoaded: true, rows, message: `database "${db}" already holds the precedent index (${rows} rows); nothing to do` };
  }
  if (has.status !== 0) {
    const c = runCreatedb();
    if (!c || c.status !== 0) {
      return {
        ok: false,
        message: `creating database "${db}" failed: ${(c?.stderr || c?.error?.message || "unknown error").trim()}\nIs Postgres running? Or run \`npx pgroast@latest init --zero-db\` to use the built-in zero-DB precedent index.`,
      };
    }
  }
  const load = runPsql(["-Xq", "-v", "ON_ERROR_STOP=1", "-d", db], gunzipSync(readFileSync(dump)));
  if (!load || load.status !== 0) {
    return {
      ok: false,
      message: `loading the precedent index failed: ${(load?.stderr || load?.error?.message || "").trim().split("\n").slice(0, 5).join("\n")}`,
    };
  }
  const n = runPsql(["-XAtq", "-d", db, "-c", "select count(*) from precedent"]);
  const rows = Number(n?.stdout?.trim() || "0") || 0;
  return { ok: true, rows, message: `loaded the precedent index into "${db}": ${rows} rows` };
}

export function buildAgentOnboardingPrompt(probe?: EnvironmentProbe): string {
  const detectedLines: string[] = [];
  if (probe) {
    const clis = probe.aiClis.filter((c) => c.found).map((c) => c.name);
    const pgSummary = probe.postgresCandidates.length
      ? probe.postgresCandidates
          .slice(0, 4)
          .map((p) => `${p.label}${p.serverVersion ? ` [PG ${p.serverVersion}]` : ""}${p.reachable ? " (reachable)" : ""}`)
          .join("; ")
      : "none running (zero-DB bundled mode works out of the box)";
    detectedLines.push(
      `Detected machine context (${probe.os}/${probe.arch}):`,
      `- AI CLIs: ${clis.length ? clis.join(", ") : "none detected yet"}`,
      `- Postgres: ${pgSummary}`,
      `- Local postgres.git: ${probe.pgRepo || "not found (Light roasts work without it)"}`,
      "",
    );
  }
  return [
    "Set up PgRoast (`npx pgroast@latest`) on this machine and run my first Postgres patch roast:",
    "",
    ...detectedLines,
    "1. Run `npx pgroast@latest init --json` to inspect my OS, AI CLIs (claude / codex / agy / opencode / cursor), and local Postgres setup (Homebrew, Postgres.app, Linux service, Docker/Podman container, or zero-DB mode). Do NOT clone pgroast.git and do NOT force Claude login if Cursor (`agent`), OpenCode (`opencode`), Codex, or Antigravity is preferred.",
    "2. Honor my existing Postgres setup if one is running (or pick zero-DB mode if none is running — PgRoast ships all 2,547 precedents bundled and needs zero Postgres for Light roasts). Save config with `npx pgroast@latest init --yes` (or `--zero-db --yes` / `--backend cursor`).",
    "3. Run `npx pgroast@latest doctor` to verify my AI CLI login (for Cursor CLI: `curl https://cursor.com/install -fsS | bash && agent login`).",
    "4. Run a fast Light roast on an open CommitFest patch (for example `npx pgroast@latest 7388 --level light`, or `--level medium` if a local `postgres.git` + meson/ninja are ready). To publish to https://pgroast.dev, sign in once with `npx pgroast@latest login --hub https://pgroast.dev --token <TOKEN>` (ideal for remote SSH machines) or add `--publish`.",
  ].join("\n");
}

export interface InitCliOptions {
  yes: boolean;
  json: boolean;
  agent: boolean;
  zeroDb: boolean;
  dsn?: string;
  backend?: BackendName;
  pgRepo?: string;
  initDb: boolean;
  help: boolean;
}

export function parseInitArgs(argv: string[]): InitCliOptions {
  const opts: InitCliOptions = {
    yes: false,
    json: false,
    agent: false,
    zeroDb: false,
    initDb: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (tok === "-h" || tok === "--help") opts.help = true;
    else if (tok === "-y" || tok === "--yes") opts.yes = true;
    else if (tok === "--json") opts.json = true;
    else if (tok === "--agent" || tok === "--agent-prompt") opts.agent = true;
    else if (tok === "--zero-db") opts.zeroDb = true;
    else if (tok === "--init-db") opts.initDb = true;
    else if ((tok === "--dsn" || tok === "--pg-dsn") && argv[i + 1]) opts.dsn = argv[++i]!.trim();
    else if (tok.startsWith("--dsn=")) opts.dsn = tok.slice("--dsn=".length).trim();
    else if (tok === "--backend" && argv[i + 1]) opts.backend = argv[++i]!.trim().toLowerCase() as BackendName;
    else if (tok.startsWith("--backend=")) opts.backend = tok.slice("--backend=".length).trim().toLowerCase() as BackendName;
    else if (tok === "--pg-repo" && argv[i + 1]) opts.pgRepo = resolve(argv[++i]!.trim());
    else if (tok.startsWith("--pg-repo=")) opts.pgRepo = resolve(tok.slice("--pg-repo=".length).trim());
    else throw new Error(`unknown option for init: ${tok}`);
  }
  return opts;
}

export function renderInitHelp(): string {
  return [
    "pgroast init — Simple cross-platform setup (macOS, Linux, WSL, Windows, Docker/Podman, or zero-DB)",
    "",
    "Usage:",
    "  npx pgroast@latest init                   Interactive 3-step setup wizard",
    "  npx pgroast@latest init --yes             Auto-detect and save ~/.pgroast/config.json with zero prompts",
    "  npx pgroast@latest init --zero-db --yes   Configure zero-DB mode (no local Postgres required)",
    "  npx pgroast@latest init --dsn URL --yes   Configure a specific Postgres DSN (local, container, or remote)",
    "  npx pgroast@latest init --json            Print machine-readable probe JSON (great for AI agents)",
    "  npx pgroast@latest init --agent           Print a 1-paste onboarding prompt for your AI coding agent",
    "",
    "Options:",
    "  -y, --yes            Accept detected defaults without prompting",
    "  --zero-db            Use bundled 2,547 precedents + local JSON cache (no Postgres needed)",
    "  --dsn URL            Use an explicit Postgres URL or libpq DSN",
    "  --init-db            Load the 2,547-row precedent dump into the chosen Postgres database",
    "  --backend NAME       Default AI CLI backend (claude, codex, agy, opencode, cursor, dual)",
    "  --pg-repo PATH       Path to local postgres.git clone for Medium/Dark roasts",
    "  --json               Output structured JSON probe",
    "  --agent              Output a ready-to-paste AI agent setup prompt",
  ].join("\n");
}

function renderProbeSummary(probe: EnvironmentProbe): string {
  const lines: string[] = [];
  const rtLabel = probe.runtime === "bun" ? `bun ${probe.bunVersion ?? "?"}` : `node ${probe.nodeVersion ?? "?"}`;
  lines.push(`PgRoast quickstart (${probe.os}/${probe.arch}, ${rtLabel})`);
  lines.push("");
  const foundClis = probe.aiClis.filter((c) => c.found);
  lines.push(
    `  AI CLIs:      ${
      foundClis.length
        ? foundClis.map((c) => `${c.name}${c.version ? ` (${c.version})` : ""}`).join(", ")
        : "none found on PATH (install claude, codex, agy, opencode, or cursor `agent`)"
    }`,
  );
  const pgReachable = probe.postgresCandidates.filter((p) => p.reachable);
  lines.push(
    `  Postgres:     ${
      pgReachable.length
        ? pgReachable.map((p) => `${p.label}${p.serverVersion ? ` [PG ${p.serverVersion}]` : ""}`).join(" | ")
        : "no running local Postgres detected (zero-DB bundled mode works immediately)"
    }`,
  );
  lines.push(
    `  Containers:   ${probe.containerRuntimes.length ? probe.containerRuntimes.join(", ") : "none detected"}`,
  );
  lines.push(
    `  postgres.git: ${probe.pgRepo ?? "not found (Light roasts work without it; clone postgres.git for Medium/Dark)"}`,
  );
  lines.push(
    `  Build tools:  git:${probe.verifyTools.git ? "ok" : "missing"}  meson:${probe.verifyTools.meson ? "ok" : "missing"}  ninja:${probe.verifyTools.ninja ? "ok" : "missing"}  psql:${probe.verifyTools.psql ? "ok" : "missing"}`,
  );
  lines.push(
    `  Publish:      ${probe.publishConfigured ? `configured -> ${probe.publishHubUrl}` : "local-only (add --publish anytime for 1-step sign-in)"}`,
  );
  return lines.join("\n");
}

export async function initMain(argv: string[]): Promise<number> {
  let opts: InitCliOptions;
  try {
    opts = parseInitArgs(argv);
  } catch (e) {
    console.error(`pgroast init: ${(e as Error).message}`);
    console.error("Run 'pgroast init --help' for options.");
    return 2;
  }

  if (opts.help) {
    console.log(renderInitHelp());
    return 0;
  }

  const probe = await probeEnvironment();

  if (opts.agent) {
    console.log(buildAgentOnboardingPrompt(probe));
    return 0;
  }

  if (opts.json && !opts.yes && !opts.zeroDb && !opts.dsn) {
    console.log(JSON.stringify(probe, null, 2));
    return 0;
  }

  const interactive = !opts.yes && !opts.zeroDb && !opts.dsn && Boolean(process.stdin.isTTY && process.stdout.isTTY);

  let postgresMode: PostgresMode = "zero-db";
  let dsn: string | undefined;
  let containerRuntime: "docker" | "podman" | undefined;
  let containerName: string | undefined;
  let backend: BackendName | undefined = opts.backend ?? probe.recommendedBackend ?? undefined;
  let pgRepo: string | undefined = opts.pgRepo ?? probe.pgRepo ?? undefined;
  let shouldLoadDb = opts.initDb;

  if (!opts.json) {
    console.log(renderProbeSummary(probe));
    console.log("");
  }

  const reachablePg = probe.postgresCandidates.filter((c) => c.reachable);

  if (opts.zeroDb) {
    postgresMode = "zero-db";
  } else if (opts.dsn) {
    postgresMode = "custom";
    dsn = opts.dsn;
  } else if (!interactive) {
    // Non-interactive --yes: prefer reachable detected Postgres if already loaded, otherwise zero-DB for zero-friction start
    const loadedPg = reachablePg.find((c) => c.hasPrecedentDb);
    const chosen = opts.initDb ? (loadedPg ?? reachablePg[0]) : loadedPg;
    if (chosen) {
      postgresMode = chosen.kind === "container" ? "container" : "local";
      dsn = chosen.dsn;
      containerRuntime = chosen.containerRuntime;
      containerName = chosen.containerName;
    } else {
      postgresMode = "zero-db";
    }
  } else {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      // Step 1: Postgres choice
      console.log("1. Choose Postgres setup (all modes include the 2,547 historical precedents):");
      const menu: Array<{
        key: string;
        label: string;
        mode: PostgresMode;
        dsn?: string;
        containerRuntime?: "docker" | "podman";
        containerName?: string;
        hasPrecedentDb?: boolean;
        spinUpContainer?: "docker" | "podman";
      }> = [];

      menu.push({
        key: "1",
        label: "Zero-DB bundled mode — instant start, no Postgres server required",
        mode: "zero-db",
      });

      let idx = 2;
      for (const c of probe.postgresCandidates) {
        menu.push({
          key: String(idx++),
          label: `${c.label}${c.serverVersion ? ` [PG ${c.serverVersion}]` : ""}${c.hasPrecedentDb ? " (precedent DB ready)" : c.reachable ? " (reachable)" : ""}`,
          mode: c.kind === "container" ? "container" : "local",
          dsn: c.dsn,
          containerRuntime: c.containerRuntime,
          containerName: c.containerName,
          hasPrecedentDb: c.hasPrecedentDb,
        });
      }

      if (probe.containerRuntimes.length > 0 && !probe.postgresCandidates.some((c) => c.kind === "container")) {
        const rt = probe.containerRuntimes[0]!;
        menu.push({
          key: String(idx++),
          label: `Start a fresh Postgres 18 container via ${rt} (port 5432, isolated)`,
          mode: "container",
          spinUpContainer: rt,
        });
      }

      menu.push({
        key: String(idx++),
        label: "Enter a custom Postgres URL / DSN (postgres://user:pass@host:port/db)",
        mode: "custom",
      });

      const defaultIdx = reachablePg.find((c) => c.hasPrecedentDb)
        ? menu.findIndex((m) => m.hasPrecedentDb) + 1
        : 1;
      for (const m of menu) {
        const star = m.key === String(defaultIdx) ? " (default)" : "";
        console.log(`   [${m.key}] ${m.label}${star}`);
      }

      const ans1 = (await rl.question(`   Select [1-${menu.length}] (default ${defaultIdx}): `)).trim() || String(defaultIdx);
      const picked = menu.find((m) => m.key === ans1) ?? menu[defaultIdx - 1]!;

      if (picked.spinUpContainer) {
        const rt = picked.spinUpContainer;
        const cName = "pgroast-pg";
        console.log(`   Starting Postgres 18 container "${cName}" via ${rt}…`);
        const run = spawnSync(
          rt,
          ["run", "-d", "--name", cName, "-p", "5432:5432", "-e", "POSTGRES_HOST_AUTH_METHOD=trust", "postgres:18"],
          { encoding: "utf8" },
        );
        if (run.status === 0) {
          postgresMode = "container";
          containerRuntime = rt;
          containerName = cName;
          dsn = "postgres://postgres@127.0.0.1:5432/pgroast";
          shouldLoadDb = true;
          console.log(`   Container "${cName}" started. Waiting 3 s for Postgres to accept connections…`);
          await new Promise((r) => setTimeout(r, 3_000));
        } else {
          console.log(`   Could not start container (${(run.stderr || "").trim().split("\n")[0]}). Falling back to zero-DB mode.`);
          postgresMode = "zero-db";
        }
      } else if (picked.mode === "custom") {
        const customDsn = (await rl.question("   Postgres URL or DSN (e.g. postgres://localhost:5432/pgroast): ")).trim();
        if (customDsn) {
          postgresMode = "custom";
          dsn = customDsn;
        } else {
          postgresMode = "zero-db";
        }
      } else {
        postgresMode = picked.mode;
        dsn = picked.dsn;
        containerRuntime = picked.containerRuntime;
        containerName = picked.containerName;
      }

      if (postgresMode !== "zero-db" && dsn && !picked.hasPrecedentDb && !shouldLoadDb) {
        const loadAns = (await rl.question("   Load the 2,547-row precedent index into this Postgres now? [Y/n]: ")).trim().toLowerCase();
        shouldLoadDb = loadAns === "" || loadAns === "y" || loadAns === "yes";
      }

      // Step 2: AI CLI backend
      const foundClis = probe.aiClis.filter((c) => c.found).map((c) => c.name);
      if (foundClis.length > 1) {
        const choices: BackendName[] = [...foundClis];
        if (foundClis.includes("claude") && foundClis.includes("agy")) choices.push("dual");
        console.log("");
        console.log(`2. Default AI CLI backend (${choices.join(", ")}):`);
        const defB = backend ?? choices[0]!;
        const ans2 = (await rl.question(`   Backend (default ${defB}): `)).trim().toLowerCase();
        if (ans2 && (choices as string[]).includes(ans2)) backend = ans2 as BackendName;
        else backend = defB;
      }
    } finally {
      rl.close();
    }
  }

  const cfg: PgroastUserConfig = {
    version: 1,
    updatedAt: new Date().toISOString(),
    postgresMode,
    ...(dsn ? { dsn } : {}),
    ...(probe.psqlBin ? { psqlBin: probe.psqlBin } : {}),
    ...(containerRuntime ? { containerRuntime } : {}),
    ...(containerName ? { containerName } : {}),
    ...(backend ? { backend } : {}),
    ...(pgRepo ? { pgRepo } : {}),
    hubUrl: probe.publishHubUrl,
  };
  const savedPath = saveUserConfig(cfg);

  let dbLoadResult: { ok: boolean; message: string } | null = null;
  if (shouldLoadDb && dsn) {
    dbLoadResult = loadPrecedentDb({
      dsn,
      psqlBin: probe.psqlBin,
      createdbBin: probe.createdbBin,
      containerRuntime,
      containerName,
    });
  }

  if (opts.json) {
    console.log(JSON.stringify({ ok: true, configPath: savedPath, config: cfg, dbLoad: dbLoadResult, probe }, null, 2));
    return 0;
  }

  console.log("");
  console.log(`Saved config -> ${savedPath}`);
  console.log(`  postgresMode: ${cfg.postgresMode}${cfg.dsn ? ` (${cfg.dsn})` : " (bundled 2,547 precedents + local JSON cache)"}`);
  if (cfg.backend) console.log(`  backend:      ${cfg.backend}`);
  if (cfg.pgRepo) console.log(`  pgRepo:       ${cfg.pgRepo}`);
  if (dbLoadResult) {
    console.log(`  precedent DB: ${dbLoadResult.ok ? dbLoadResult.message : `warning: ${dbLoadResult.message}`}`);
  }

  const canMedium = Boolean(cfg.pgRepo && probe.verifyTools.git && probe.verifyTools.meson && probe.verifyTools.ninja);
  const nextLevel = canMedium ? "medium" : "light";
  console.log("");
  console.log("Ready! Run your first roast:");
  console.log(`  npx pgroast@latest 7388 --level ${nextLevel}`);
  console.log("");
  console.log("Tip: add --focus \"Check WAL & lock ordering\" to steer scrutiny, or --publish to share on https://pgroast.dev.");
  return 0;
}
