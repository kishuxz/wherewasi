#!/usr/bin/env node
/**
 * Guards `npm pack` and `npm publish` (both run `prepack`).
 *
 * `files` lists `dist`, but `dist` is gitignored, so a fresh checkout packs
 * successfully into a tarball with no CLI in it: the install "works" and the
 * command does not exist. `prepack` builds first; this script makes the two
 * ways that can still go wrong fail loudly instead of shipping that tarball.
 *
 *   --tools   before the build: the TypeScript compiler must be installed
 *   (default) after the build: every bin entry and every compiled module exists
 *
 * `--root <dir>` points at another package root, for tests.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const rootFlag = args.indexOf("--root");
const root =
  rootFlag >= 0
    ? path.resolve(args[rootFlag + 1] ?? ".")
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function fail(message) {
  console.error(`wherewasi prepack: ${message}`);
  process.exit(1);
}

if (args.includes("--tools")) {
  try {
    createRequire(path.join(root, "package.json")).resolve("typescript/package.json");
  } catch {
    fail(
      "TypeScript is not installed, so dist/ cannot be built and the package would contain no CLI.\n" +
        "Install the development dependencies first: pnpm install --frozen-lockfile",
    );
  }
  process.exit(0);
}

const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const problems = [];

const bins = typeof pkg.bin === "string" ? { [pkg.name]: pkg.bin } : (pkg.bin ?? {});
if (!Object.keys(bins).length) problems.push("package.json has no bin entry");
for (const [name, target] of Object.entries(bins)) {
  const file = path.join(root, target);
  let stat;
  try {
    stat = statSync(file);
  } catch {
    problems.push(`bin "${name}" points at ${target}, which does not exist`);
    continue;
  }
  if (!stat.isFile()) {
    problems.push(`bin "${name}" (${target}) is not a file`);
    continue;
  }
  if (!readFileSync(file, "utf8").startsWith("#!/usr/bin/env node\n")) {
    problems.push(`bin "${name}" (${target}) does not start with a node shebang`);
  }
  if (process.platform !== "win32" && (stat.mode & 0o111) === 0) {
    problems.push(`bin "${name}" (${target}) is not executable`);
  }
}

// A partial or stale dist/ can carry a valid cli.js that imports a module that
// was never emitted. Every source module must have its compiled counterpart.
function sources(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts") ? [full] : [];
  });
}
const src = path.join(root, "src");
for (const file of sources(src)) {
  const compiled = path.join(root, "dist", path.relative(src, file).replace(/\.ts$/, ".js"));
  try {
    statSync(compiled);
  } catch {
    problems.push(`${path.relative(root, compiled)} is missing`);
  }
}

if (problems.length) {
  fail(
    `the build output is incomplete, so the package would not run:\n` +
      problems.map((p) => `  - ${p}`).join("\n") +
      "\nRun the build (pnpm build) and check its output.",
  );
}
