#!/usr/bin/env node
// Launcher for `npx pgroast`.
// Runs directly on Node.js >= 18 using the bundled `dist/cli.mjs` (zero Bun required!).
// In an unbuilt git clone, falls back to `bun run src/cli.ts`.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);

if (args.length === 1 && (args[0] === "-V" || args[0] === "-v" || args[0] === "--version" || args[0] === "version")) {
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    console.log(`pgroast ${pkg.version || "0.0.0"}`);
    process.exit(0);
  } catch {
    // fall through
  }
}

const bundled = join(root, "dist", "cli.mjs");
if (existsSync(bundled)) {
  const mod = await import(pathToFileURL(bundled).href);
  if (typeof mod.main === "function") {
    try {
      const code = await mod.main(args);
      process.exit(typeof code === "number" ? code : 0);
    } catch (err) {
      console.error(`pgroast: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  }
}

const bun = process.env.PGROAST_BUN_BIN || "bun";
const r = spawnSync(bun, ["run", join(root, "src", "cli.ts"), ...args], { stdio: "inherit" });
if (r.error) {
  if (r.error.code === "ENOENT") {
    const installCmd =
      process.platform === "win32"
        ? 'powershell -c "irm bun.sh/install.ps1 | iex"'
        : "curl -fsSL https://bun.sh/install | bash";
    console.error(
      `pgroast: dist/cli.mjs is not built yet, and \`bun\` was not found on PATH.\nInstall from npm (no Bun needed): npx pgroast@latest init\nOr install Bun for local development: ${installCmd}`,
    );
    process.exit(127);
  }
  console.error(`pgroast: could not start bun: ${r.error.message}`);
  process.exit(1);
}
process.exit(r.status ?? 1);
