// Polite, read-only HTTP GET with an on-disk cache.
//
// Rules (see docs/design.md):
//  - GET only. No cookies, no credentials, no POST: this module cannot post anything anywhere.
//  - User-Agent "pgroast/0.1".
//  - At least MIN_INTERVAL_MS between requests to one host.
//  - Immutable attachments stay cached. Live thread and CF pages use a freshness limit.
//  - 429 / 5xx / network errors: retry with exponential backoff, honouring Retry-After.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function findPackageRoot(startDir: string): string {
  let dir = startDir;
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(startDir, "..", "..");
}

export const USER_AGENT = "pgroast/0.1";
export const MIN_INTERVAL_MS = 1100;
export const REPO_ROOT = findPackageRoot(dirname(fileURLToPath(import.meta.url)));
/** True when running from an installed package (npx, bunx, global install), not from a clone. */
export const INSTALLED = /[\\/]node_modules[\\/]/.test(REPO_ROOT);
/**
 * Where fetched pages are cached: PGROAST_CACHE_DIR; else data/cache in a clone; else the user's
 * cache directory, because a package directory is not a place to keep data.
 */
export const CACHE_ROOT = process.env.PGROAST_CACHE_DIR
  ? resolve(process.env.PGROAST_CACHE_DIR)
  : INSTALLED
    ? join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "pgroast")
    : join(REPO_ROOT, "data", "cache");
export const DEFAULT_CACHE_DIR = join(CACHE_ROOT, "threads");
/** Where results go by default: out/ in a clone, ./pgroast-out in the current directory when installed. */
export const DEFAULT_OUT_ROOT = INSTALLED ? resolve("pgroast-out") : join(REPO_ROOT, "out");

/** Hosts this tool is allowed to read. Anything else is refused. */
export const ALLOWED_HOSTS = new Set(["www.postgresql.org", "postgr.es", "commitfest.postgresql.org"]);

export interface FetchOptions {
  cacheDir?: string;
  /** Re-fetch older mutable pages when online. Offline reads never expire. */
  maxAgeMs?: number;
  /** Never touch the network; a cache miss returns null. */
  offline?: boolean;
  maxTries?: number;
  /** Initial retry backoff in ms for 429/5xx/network errors (default 5000). */
  initialDelayMs?: number;
  /** Refuse bodies larger than this (bytes). The body is not cached when refused. */
  maxBytes?: number;
  /** Optional hook receiving the HTTP status of each network response (0 on network error). */
  onStatus?: (status: number) => void;
  /** Injected for tests. */
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  log?: (msg: string) => void;
}

export interface FetchStats {
  fetched: number;
  cached: number;
  notFound: number;
  failed: number;
}

export const stats: FetchStats = { fetched: 0, cached: 0, notFound: 0, failed: 0 };

const lastRequestAt = new Map<string, number>();
const hostQueue = new Map<string, Promise<unknown>>();

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Map a URL to a stable file path under <cacheDir>/<host>/. */
export function cachePath(url: string, cacheDir: string = DEFAULT_CACHE_DIR): string {
  const u = new URL(url);
  let name = (u.pathname.replace(/^\/+|\/+$/g, "") || "_root").replace(/[^A-Za-z0-9._-]+/g, "_");
  if (u.search) name += "__" + u.search.slice(1).replace(/[^A-Za-z0-9._=-]+/g, "_");
  if (name.length > 150) {
    name = name.slice(0, 100) + "_" + createHash("sha1").update(name).digest("hex").slice(0, 16);
  }
  return join(cacheDir, u.host, name);
}

function parseRetryAfter(v: string | null): number | null {
  if (!v) return null;
  if (/^\d+$/.test(v.trim())) return Number(v.trim()) * 1000;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : Math.max(0, t - Date.now());
}

/**
 * GET a URL as text. Returns null for 404, for an offline cache miss, for an oversized body,
 * and after all retries failed.
 */
export async function fetchText(url: string, opts: FetchOptions = {}): Promise<string | null> {
  const u = new URL(url);
  if (u.protocol !== "https:" || !ALLOWED_HOSTS.has(u.host)) {
    throw new Error(`refusing to fetch ${url}: host not in the read-only allow list`);
  }
  const p = cachePath(url, opts.cacheDir);
  const usable = (file: string) => existsSync(file) &&
    (opts.offline || opts.maxAgeMs == null || Date.now() - statSync(file).mtimeMs < opts.maxAgeMs);
  if (usable(p)) {
    stats.cached++;
    return readFileSync(p, "utf8");
  }
  if (usable(p + ".404")) {
    stats.notFound++;
    return null;
  }
  if (opts.offline) return null;

  // Serialise requests per host so the minimum interval holds under concurrency.
  const prev = hostQueue.get(u.host) ?? Promise.resolve();
  const run = prev.then(() => fetchUncached(url, p, opts));
  hostQueue.set(
    u.host,
    run.catch(() => undefined),
  );
  return run;
}

async function fetchUncached(url: string, p: string, opts: FetchOptions): Promise<string | null> {
  const host = new URL(url).host;
  const doFetch = opts.fetchImpl ?? fetch;
  const doSleep = opts.sleepImpl ?? sleep;
  const log = opts.log ?? ((m: string) => console.error(m));
  const maxTries = opts.maxTries ?? 5;
  let delay = opts.initialDelayMs ?? 5000;

  for (let attempt = 0; attempt < maxTries; attempt++) {
    const wait = (lastRequestAt.get(host) ?? 0) + MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await doSleep(wait);
    lastRequestAt.set(host, Date.now());
    try {
      const res = await doFetch(url, {
        method: "GET",
        headers: { "User-Agent": USER_AGENT, Accept: "text/html,text/plain,*/*" },
        redirect: "follow",
        credentials: "omit",
        signal: AbortSignal.timeout(60_000),
      });
      opts.onStatus?.(res.status);
      if (res.status === 404 || res.status === 410) {
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p + ".404", "");
        stats.notFound++;
        return null;
      }
      if (res.status === 429 || res.status >= 500) {
        if (attempt + 1 < maxTries) {
          const ra = parseRetryAfter(res.headers.get("retry-after"));
          const pause = Math.min(ra ?? delay, 300_000);
          log(`  HTTP ${res.status} on ${url}; backing off ${Math.round(pause / 1000)}s`);
          await doSleep(pause);
          delay = Math.min(delay * 2, 300_000);
        } else {
          log(`  HTTP ${res.status} on ${url}; giving up after ${maxTries} tries`);
        }
        continue;
      }
      if (!res.ok) {
        log(`  HTTP ${res.status} on ${url}; giving up`);
        break;
      }
      const len = Number(res.headers.get("content-length") ?? "0");
      if (opts.maxBytes && len > opts.maxBytes) {
        log(`  ${url}: ${len} bytes, over the ${opts.maxBytes} limit; skipped`);
        return null;
      }
      const body = await res.text();
      if (opts.maxBytes && body.length > opts.maxBytes) {
        log(`  ${url}: ${body.length} bytes, over the ${opts.maxBytes} limit; skipped`);
        return null;
      }
      mkdirSync(dirname(p), { recursive: true });
      const tmp = `${p}.${process.pid}.${Math.random().toString(36).slice(2, 7)}.tmp`;
      writeFileSync(tmp, body);
      renameSync(tmp, p);
      stats.fetched++;
      return body;
    } catch (e) {
      opts.onStatus?.(0);
      if (attempt + 1 < maxTries) {
        log(`  network error on ${url}: ${(e as Error).message}; backing off ${Math.round(delay / 1000)}s`);
        await doSleep(delay);
        delay = Math.min(delay * 2, 300_000);
      } else {
        log(`  network error on ${url}: ${(e as Error).message}; giving up after ${maxTries} tries`);
      }
    }
  }
  stats.failed++;
  return null;
}
