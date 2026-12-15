// Dual-build PostgreSQL reproducer harness.
//
// Provides:
// 1. REPRO_LIB_SH — a clean bash library sourced by agent-authored reproducer scripts.
//    Supports standalone clusters, primary+standby streaming/logical setups, pg_dump/psql,
//    automatic crash/TRAP detection, and deterministic PGROAST_RESULT exit codes:
//      0  = OK    (no bug observed)
//      1  = BUG   (reproduced wrong result / failure)
//      2  = CRASH (server crash / TRAP assertion / PANIC)
//      77 = SKIP  (setup/prerequisite unavailable; never counted as pass or bug)
// 2. runReproScript() — deterministically executes a reproducer script in an isolated
//    temp WORKDIR against patched binaries AND (optionally) unpatched master binaries.

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type ReproStatus = "OK" | "BUG" | "CRASH" | "SKIP" | "TIMEOUT" | "ERROR";

export interface ReproRunResult {
  status: ReproStatus;
  exitCode: number;
  reason: string;
  durationMs: number;
  outputExcerpt: string;
  crashDetected: boolean;
}

export interface DualReproResult {
  patched: ReproRunResult;
  master?: ReproRunResult;
}

export const REPRO_LIB_SH = `#!/usr/bin/env bash
# PgRoast isolated PostgreSQL reproducer library.
# Expects PG_BIN (path to installed postgres bin/) and WORKDIR (ephemeral temp dir).
set -uo pipefail

: "\${PG_BIN:?PG_BIN must point to PostgreSQL bin directory}"
: "\${WORKDIR:=$(mktemp -d)}"
export PATH="\${PG_BIN}:\${PATH}"
export PGHOST="\${WORKDIR}"
export PGUSER="\${PGUSER:-postgres}"
export LC_ALL=C

_PGROAST_STARTED_NODES=()
_PGROAST_NEXT_PORT="\${PGROAST_BASE_PORT:-$(( 20000 + ($$ % 30000) ))}"

_pgroast_node_dir() { echo "\${WORKDIR}/node_\${1:-primary}"; }
_pgroast_node_sock() { echo "\${WORKDIR}/sock_\${1:-primary}"; }
_pgroast_node_log() { echo "\${WORKDIR}/node_\${1:-primary}.log"; }
_pgroast_node_port_file() { echo "\${WORKDIR}/node_\${1:-primary}.port"; }

pg_port() {
  local name="\${1:-primary}"
  cat "$(_pgroast_node_port_file "$name")"
}

_pgroast_pid_owned() {
  local d="$1"
  [ -f "\${d}/postmaster.pid" ] || return 1
  local pid
  pid="$(head -n 1 "\${d}/postmaster.pid" 2>/dev/null | tr -d '[:space:]')"
  case "$pid" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "$pid" -gt 1 ] || return 1
  local comm exe
  comm="$(ps -o comm= -p "$pid" 2>/dev/null | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  exe="\${comm##*/}"
  [ "$exe" = "postgres" ] || return 1
  local real_d proc_cwd=""
  real_d="$(cd -P "$d" 2>/dev/null && pwd)" || return 1
  if [ -L "/proc/\${pid}/cwd" ]; then
    proc_cwd="$(readlink -f "/proc/\${pid}/cwd" 2>/dev/null || true)"
  elif command -v lsof >/dev/null 2>&1; then
    proc_cwd="$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1)"
  fi
  if [ -n "$proc_cwd" ]; then
    [ "$proc_cwd" = "$real_d" ]
    return $?
  fi
  local cmd
  cmd="$(ps -o command= -p "$pid" 2>/dev/null | sed 's/[[:space:]]*$//')"
  case "$cmd" in
    *" -D \${d}"|*" -D\${d}"|*" -D \${real_d}"|*" -D\${real_d}") return 0 ;;
    *) return 1 ;;
  esac
}

pg_cleanup() {
  local i
  for (( i=\${#_PGROAST_STARTED_NODES[@]}-1; i>=0; i-- )); do
    local n="\${_PGROAST_STARTED_NODES[$i]}"
    local d="$(_pgroast_node_dir "$n")"
    if _pgroast_pid_owned "$d"; then
      pg_ctl -D "$d" -m immediate stop >/dev/null 2>&1 || true
    fi
  done
}
trap pg_cleanup EXIT INT TERM

pg_init() {
  local name="\${1:-primary}"
  local extra="\${2:-}"
  local d="$(_pgroast_node_dir "$name")"
  local s="$(_pgroast_node_sock "$name")"
  mkdir -p "$s"
  local port="$_PGROAST_NEXT_PORT"
  _PGROAST_NEXT_PORT=$(( _PGROAST_NEXT_PORT + 1 ))
  echo "$port" > "$(_pgroast_node_port_file "$name")"
  initdb -D "$d" -U "$PGUSER" --auth=trust --no-sync --encoding=UTF8 >/dev/null 2>&1 || return 1
  {
    echo "listen_addresses = ''"
    echo "unix_socket_directories = '\${s}'"
    echo "port = \${port}"
    echo "fsync = off"
    echo "synchronous_commit = off"
    echo "logging_collector = off"
    echo "log_min_messages = warning"
    if [ -n "$extra" ]; then
      printf '%s\\n' "$extra"
    fi
  } >> "\${d}/postgresql.conf"
  if [ "$name" = "primary" ]; then
    export PGHOST="$s"
    export PGPORT="$port"
  fi
}

pg_start() {
  local name="\${1:-primary}"
  local d="$(_pgroast_node_dir "$name")"
  local l="$(_pgroast_node_log "$name")"
  _PGROAST_STARTED_NODES+=("$name")
  pg_ctl -D "$d" -l "$l" -w start >/dev/null 2>&1 || {
    echo "pg_start($name) failed. Log tail:" >&2
    tail -n 40 "$l" >&2 || true
    return 1
  }
}

pg_stop() {
  local name="\${1:-primary}"
  local mode="\${2:-fast}"
  local d="$(_pgroast_node_dir "$name")"
  if _pgroast_pid_owned "$d"; then
    pg_ctl -D "$d" -m "$mode" -w stop >/dev/null 2>&1 || true
  fi
}

pg_init_standby() {
  local primary="\${1:-primary}"
  local standby="\${2:-standby}"
  local extra="\${3:-}"
  local ps="$(_pgroast_node_sock "$primary")"
  local pp="$(pg_port "$primary")"
  local sd="$(_pgroast_node_dir "$standby")"
  local ss="$(_pgroast_node_sock "$standby")"
  mkdir -p "$ss"
  local sp="$_PGROAST_NEXT_PORT"
  _PGROAST_NEXT_PORT=$(( _PGROAST_NEXT_PORT + 1 ))
  echo "$sp" > "$(_pgroast_node_port_file "$standby")"
  pg_basebackup -h "$ps" -p "$pp" -U "$PGUSER" -D "$sd" -R -X stream --no-sync >/dev/null 2>&1 || return 1
  if [ -f "\${sd}/postgresql.auto.conf" ]; then
    grep -v '^primary_conninfo' "\${sd}/postgresql.auto.conf" > "\${sd}/postgresql.auto.conf.tmp" || true
    mv "\${sd}/postgresql.auto.conf.tmp" "\${sd}/postgresql.auto.conf"
  fi
  {
    echo "listen_addresses = ''"
    echo "unix_socket_directories = '\${ss}'"
    echo "port = \${sp}"
    echo "hot_standby = on"
    echo "primary_conninfo = 'host=\${ps} port=\${pp} user=\${PGUSER} dbname=postgres'"
    if [ -n "$extra" ]; then
      printf '%s\\n' "$extra"
    fi
  } >> "\${sd}/postgresql.conf"
}

psql_node() {
  local name="\${1:-primary}"
  shift
  local s="$(_pgroast_node_sock "$name")"
  local p="$(pg_port "$name")"
  psql -X -h "$s" -p "$p" -U "$PGUSER" "$@"
}

psql_q() {
  local sql="$1"
  local db="\${2:-postgres}"
  local name="\${3:-primary}"
  psql_node "$name" -d "$db" -v ON_ERROR_STOP=1 -Atq -c "$sql"
}

pg_check_crashes() {
  local logf
  for logf in "\${WORKDIR}"/node_*.log; do
    [ -f "$logf" ] || continue
    if grep -Eq "TRAP:|PANIC:|Segmentation fault|server process .* was terminated by signal|FailedAssertion" "$logf"; then
      echo "CRASH_LOG ($logf):" >&2
      grep -E -C 3 "TRAP:|PANIC:|Segmentation fault|server process .* was terminated by signal|FailedAssertion" "$logf" | tail -n 30 >&2
      return 1
    fi
  done
  return 0
}

result() {
  local status="$1"
  shift
  local reason="$*"
  if [ "$status" != "CRASH" ] && ! pg_check_crashes; then
    echo "PGROAST_RESULT:CRASH:Server crash or assertion failure detected (\${reason})"
    exit 2
  fi
  echo "PGROAST_RESULT:\${status}:\${reason}"
  case "$status" in
    OK)    exit 0 ;;
    BUG)   exit 1 ;;
    CRASH) exit 2 ;;
    SKIP)  exit 77 ;;
    *)     exit 1 ;;
  esac
}
`;

const CRASH_RE = /TRAP:|PANIC:|Segmentation fault|server process .* was terminated by signal|FailedAssertion/;

function parseResultLine(text: string): { status: ReproStatus; reason: string } | null {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^PGROAST_RESULT:(OK|BUG|CRASH|SKIP):(.*)$/.exec(lines[i]!.trim());
    if (m) {
      return { status: m[1] as ReproStatus, reason: m[2]!.trim() };
    }
  }
  return null;
}

const SENSITIVE_ENV_RE =
  /^(?:PG(?:DATABASE|HOST|HOSTADDR|PORT|USER|PASSWORD|PASSFILE|OPTIONS|SSL\w*|APPNAME|SERVICE|REQUIRE\w*)|(?:OPENAI|ANTHROPIC|GEMINI|GOOGLE|GITHUB|GITLAB|AWS|AZURE|CLOUDFLARE|CF_ACCESS|OPENROUTER|PGROAST)_\w+|.*(?:TOKEN|SECRET|API_KEY|PASSWORD|COOKIE|CREDENTIAL).*)$/i;

function sanitizedReproEnv(extra?: Record<string, string>): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v == null || SENSITIVE_ENV_RE.test(k)) continue;
    clean[k] = v;
  }
  return { ...clean, ...(extra ?? {}) };
}

function getProcessCwd(pid: number): string | null {
  try {
    const procLink = `/proc/${pid}/cwd`;
    if (existsSync(procLink)) return realpathSync(readlinkSync(procLink));
  } catch {
    // not Linux or unreadable
  }
  const lsof = spawnSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { encoding: "utf8", timeout: 2_000 });
  if (lsof.status === 0 && lsof.stdout) {
    const line = lsof.stdout.split("\n").find((l) => l.startsWith("n"));
    if (line && line.length > 1) return line.slice(1);
  }
  return null;
}

function killRemainingPostmasters(workDir: string): void {
  try {
    for (const entry of readdirSync(workDir)) {
      if (!entry.startsWith("node_")) continue;
      const nodeDir = join(workDir, entry);
      const pidFile = join(nodeDir, "postmaster.pid");
      if (!existsSync(pidFile)) continue;
      const firstLine = readFileSync(pidFile, "utf8").split("\n")[0]?.trim() || "";
      const pid = Number(firstLine);
      if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) {
        // Verify executable basename via `ps -o comm=` is literally "postgres", AND verify
        // kernel cwd matches realpath(nodeDir) (falling back to end-of-line -D match if lsof/proc unavailable).
        const commRes = spawnSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000 });
        const exeBase = (commRes.stdout || "").trim().split("/").pop() || "";
        if (commRes.status !== 0 || exeBase !== "postgres") continue;

        let realNodeDir: string;
        try {
          realNodeDir = realpathSync(nodeDir);
        } catch {
          continue;
        }
        const procCwd = getProcessCwd(pid);
        let owned = false;
        if (procCwd !== null) {
          owned = procCwd === realNodeDir;
        } else {
          const cmdRes = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000 });
          const cmd = (cmdRes.stdout || "").trim();
          owned =
            cmdRes.status === 0 &&
            (cmd.endsWith(` -D ${nodeDir}`) ||
              cmd.endsWith(` -D${nodeDir}`) ||
              cmd.endsWith(` -D ${realNodeDir}`) ||
              cmd.endsWith(` -D${realNodeDir}`));
        }
        if (owned) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // already exited
          }
        }
      }
    }
  } catch {
    // ignore cleanup errors
  }
}

function makeShortReproWorkDir(): string {
  // Prefer /tmp when tmpdir() is long (e.g. macOS /var/folders/...) to stay well below Unix 104-byte sun_path limit.
  const base = tmpdir().length > 24 && existsSync("/tmp") ? "/tmp" : tmpdir();
  return mkdtempSync(join(base, "pgr-"));
}

export function runSingleRepro(opts: {
  script: string;
  pgInstDir: string;
  timeoutMs?: number;
  env?: Record<string, string>;
}): ReproRunResult {
  const binDir = join(opts.pgInstDir, "bin");
  if (!existsSync(join(binDir, "postgres")) || !existsSync(join(binDir, "initdb"))) {
    return {
      status: "SKIP",
      exitCode: 77,
      reason: `PostgreSQL binaries not found at ${binDir}`,
      durationMs: 0,
      outputExcerpt: "",
      crashDetected: false,
    };
  }

  const workDir = makeShortReproWorkDir();
  const libPath = join(workDir, "repro-lib.sh");
  const scriptPath = join(workDir, "repro.sh");
  const t0 = Date.now();
  try {
    writeFileSync(libPath, REPRO_LIB_SH, "utf8");
    chmodSync(libPath, 0o755);
    writeFileSync(scriptPath, opts.script, "utf8");
    chmodSync(scriptPath, 0o755);

    const res = spawnSync("bash", [scriptPath], {
      cwd: workDir,
      timeout: opts.timeoutMs ?? 60_000,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      env: sanitizedReproEnv({
        PG_BIN: binDir,
        WORKDIR: workDir,
        REPRO_LIB: libPath,
        ...(opts.env ?? {}),
      }),
    });
    const durationMs = Date.now() - t0;
    const timedOut = Boolean(res.error && (res.error as NodeJS.ErrnoException).code === "ETIMEDOUT");
    const combined = `${res.stdout || ""}\n${res.stderr || ""}`.trim();

    // Scan ALL node_*.log files left in workDir for crashes/assertions (primary, standby, pub, sub, etc.)
    let logCrashText = "";
    try {
      for (const name of readdirSync(workDir).filter((f) => /^node_.*\.log$/.test(f)).sort()) {
        const lf = join(workDir, name);
        const txt = readFileSync(lf, "utf8");
        if (CRASH_RE.test(txt)) {
          logCrashText += `\n[${name}]\n${txt.slice(-1200)}`;
        }
      }
    } catch {
      // ignore
    }

    const crashDetected = CRASH_RE.test(combined) || logCrashText.length > 0;
    const excerpt = (combined + logCrashText).trim().slice(-2400);

    if (timedOut) {
      return {
        status: "TIMEOUT",
        exitCode: 124,
        reason: `Reproducer timed out after ${Math.round((opts.timeoutMs ?? 60_000) / 1000)}s`,
        durationMs,
        outputExcerpt: excerpt,
        crashDetected,
      };
    }

    const parsed = parseResultLine(combined);
    if (crashDetected && parsed?.status !== "SKIP") {
      return {
        status: "CRASH",
        exitCode: res.status ?? 2,
        reason: parsed?.reason || "PostgreSQL server crash or assertion failure detected",
        durationMs,
        outputExcerpt: excerpt,
        crashDetected: true,
      };
    }

    if (parsed) {
      const code = res.status;
      const expectedCode =
        parsed.status === "OK" ? 0 : parsed.status === "BUG" ? 1 : parsed.status === "CRASH" ? 2 : 77;
      if (code != null && code !== expectedCode) {
        return {
          status: "ERROR",
          exitCode: code,
          reason: `Reproducer emitted ${parsed.status} but exited with code ${code} (expected ${expectedCode})`,
          durationMs,
          outputExcerpt: excerpt,
          crashDetected,
        };
      }
      return {
        status: parsed.status,
        exitCode: code ?? expectedCode,
        reason: parsed.reason,
        durationMs,
        outputExcerpt: excerpt,
        crashDetected: parsed.status === "CRASH",
      };
    }

    const code = res.status ?? 1;
    // Never treat unmarked exit 0 as proven OK or unmarked exit 2 (e.g. bash misuse) as CRASH!
    const fallbackStatus: ReproStatus =
      code === 0 ? "SKIP" : code === 77 ? "SKIP" : "ERROR";
    const lastLine =
      code === 0
        ? "Script exited 0 without calling result OK/BUG/CRASH/SKIP"
        : combined.split("\n").filter(Boolean).slice(-1)[0] || `Exited with status ${code}`;
    return {
      status: fallbackStatus,
      exitCode: code,
      reason: lastLine.slice(0, 220),
      durationMs,
      outputExcerpt: excerpt,
      crashDetected,
    };
  } finally {
    killRemainingPostmasters(workDir);
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export function runDualRepro(opts: {
  script: string;
  patchedInstDir: string;
  masterInstDir?: string | null;
  timeoutMs?: number;
}): DualReproResult {
  const patched = runSingleRepro({
    script: opts.script,
    pgInstDir: opts.patchedInstDir,
    timeoutMs: opts.timeoutMs,
  });
  const master =
    opts.masterInstDir && existsSync(join(opts.masterInstDir, "bin", "postgres"))
      ? runSingleRepro({
          script: opts.script,
          pgInstDir: opts.masterInstDir,
          timeoutMs: opts.timeoutMs,
        })
      : undefined;
  return { patched, master };
}
