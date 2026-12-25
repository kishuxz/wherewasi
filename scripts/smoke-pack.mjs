#!/usr/bin/env node
/**
 * Packs the real tarball and uses it the way a stranger would.
 *
 *   1. `npm pack` (which runs `prepack`, so this also proves the build hook)
 *   2. inspect the archive: required files, nothing private or machine-specific
 *   3. install it into an empty project with lifecycle scripts disabled
 *   4. run the installed binary outside this checkout, with a throwaway HOME:
 *      version, help, pause, resume, list, handoff, and linked-worktree discovery
 *
 * Nothing is published. Step 3 resolves runtime dependencies from the
 * configured npm registry or cache. The content checks are defense in depth,
 * not a complete secret scan; review the tarball listing before a release.
 *
 *   node scripts/smoke-pack.mjs [--keep]   # --keep leaves the temp dir for inspection
 */
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
const keep = process.argv.includes("--keep");
const work = mkdtempSync(path.join(realpathSync(tmpdir()), "wherewasi smoke "));

const evidence = [];
function check(condition, message) {
  if (!condition) throw new Error(`smoke-pack: ${message}`);
  evidence.push(`ok  ${message}`);
}
function run(command, args, opts = {}) {
  return execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...opts,
  });
}

try {
  // 1. Pack. `--pack-destination` keeps the tarball out of the checkout.
  const packs = path.join(work, "packs");
  mkdirSync(packs);
  const packed = JSON.parse(
    run("npm", ["pack", "--json", "--pack-destination", packs], { cwd: ROOT }),
  );
  const tarball = path.join(packs, packed[0].filename);
  check(statSync(tarball).isFile(), `packed ${packed[0].filename} (${packed[0].size} bytes)`);

  // 2. Inspect the real archive, not the dry-run manifest.
  const listing = run("tar", ["-tzf", tarball]).split("\n").filter(Boolean);
  const entries = listing.map((entry) => entry.replace(/^package\//, ""));
  for (const required of ["package.json", "README.md", "LICENSE", "CHANGELOG.md", "dist/cli.js"]) {
    check(entries.includes(required), `tarball contains ${required}`);
  }
  for (const file of Object.values(pkg.bin))
    check(entries.includes(file), `bin target ${file} is packed`);
  const allowed = (entry) =>
    ["package.json", "README.md", "LICENSE", "CHANGELOG.md"].includes(entry) ||
    entry.startsWith("dist/");
  const unexpected = entries.filter((entry) => !allowed(entry));
  check(
    !unexpected.length,
    `only dist/ and package metadata are packed${unexpected.length ? `: ${unexpected.join(", ")}` : ""}`,
  );
  const forbidden =
    /(^|\/)(node_modules|\.context|\.wherewasi|\.git|test|src|eval|skills|docs)(\/|$)|(^|\/)\.env(\.|$)|\.(tgz|zip|pem|key)$/;
  check(
    !entries.some((entry) => forbidden.test(entry)),
    "no node_modules, checkpoints, env files, sources, tests or archives",
  );

  const extracted = path.join(work, "extracted");
  mkdirSync(extracted);
  run("tar", ["-xzf", tarball, "-C", extracted]);
  const packageRoot = path.join(extracted, "package");
  const manifest = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"));
  check(
    manifest.bin?.wherewasi === "dist/cli.js",
    `bin maps wherewasi -> ${manifest.bin?.wherewasi}`,
  );
  check(manifest.license === "MIT", `license is ${manifest.license}`);
  check(
    JSON.stringify(Object.keys(manifest.dependencies).sort()) ===
      JSON.stringify(Object.keys(pkg.dependencies).sort()),
    `runtime dependencies: ${Object.keys(manifest.dependencies).sort().join(", ")}`,
  );
  check(
    !manifest.dependencies.typescript &&
      !manifest.scripts?.postinstall &&
      !manifest.scripts?.install,
    "no consumer-side build or install script",
  );
  const cli = readFileSync(path.join(packageRoot, "dist/cli.js"), "utf8");
  check(cli.startsWith("#!/usr/bin/env node\n"), "dist/cli.js has a node shebang");
  check(
    (statSync(path.join(packageRoot, "dist/cli.js")).mode & 0o111) !== 0,
    "dist/cli.js is executable in the archive",
  );

  // Machine-specific paths and obvious credential shapes. Defense in depth only.
  const markers = [
    { name: "this checkout's path", test: (text) => text.includes(ROOT) },
    {
      name: "this user's home path",
      test: (text) => homedir().length > 1 && text.includes(homedir()),
    },
    {
      name: "a private key block",
      test: (text) => /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text),
    },
    {
      name: "a provider key",
      test: (text) =>
        /\bsk-(?:ant-)?[A-Za-z0-9]{20,}|\bgh[pousr]_[A-Za-z0-9]{36}|\bAKIA[0-9A-Z]{16}\b/.test(
          text,
        ),
    },
  ];
  const walk = (dir) =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)],
    );
  for (const file of walk(packageRoot)) {
    const text = readFileSync(file, "utf8");
    for (const marker of markers) {
      if (marker.test(text))
        throw new Error(`smoke-pack: ${path.relative(packageRoot, file)} contains ${marker.name}`);
    }
  }
  check(true, `no machine paths or credential markers in ${listing.length} packed files`);

  // 3. Install into an empty project, with every lifecycle script disabled.
  const consumer = path.join(work, "consumer project");
  mkdirSync(consumer);
  run("npm", ["init", "-y"], { cwd: consumer });
  run(
    "npm",
    ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error", tarball],
    { cwd: consumer },
  );
  const bin = path.join(consumer, "node_modules", ".bin", "wherewasi");
  check(statSync(bin).isFile(), "installed node_modules/.bin/wherewasi");

  // 4. Exercise it outside the checkout, with no global wherewasi and a private HOME.
  const home = path.join(work, "home");
  mkdirSync(home);
  const env = {
    ...process.env,
    HOME: home,
    NO_COLOR: "1",
    WHEREWASI_API_KEY: "",
    GROQ_API_KEY: "",
    ANTHROPIC_API_KEY: "",
    WHEREWASI_BASE_URL: "",
    WHEREWASI_WITH_SESSION: "",
    WHEREWASI_WITH_THINKING: "",
  };
  const wherewasi = (cwd, args) => run(bin, args, { cwd, env });

  const version = wherewasi(consumer, ["--version"]).trim();
  check(version === pkg.version, `wherewasi --version prints ${version}`);
  const help = wherewasi(consumer, ["--help"]);
  check(
    ["pause", "resume", "handoff", "list"].every((c) => help.includes(c)),
    "wherewasi --help lists pause, resume, handoff, list",
  );
  check(
    wherewasi(consumer, ["list", "--help"]).includes("--all-worktrees"),
    "list --help documents --all-worktrees",
  );

  const project = path.join(work, "target project");
  mkdirSync(project);
  const git = (cwd, ...args) => run("git", args, { cwd, env });
  git(project, "init", "-q", "-b", "main");
  git(project, "config", "user.email", "smoke@example.invalid");
  git(project, "config", "user.name", "Smoke Test");
  git(project, "config", "commit.gpgsign", "false");
  git(project, "commit", "-q", "--allow-empty", "-m", "base");

  wherewasi(project, [
    "pause",
    "--local-only",
    "--no-session",
    "--tag",
    "alpha",
    "--actor",
    "codex",
    "smoke alpha note",
  ]);
  check(
    wherewasi(project, ["resume", "alpha"]).includes("smoke alpha note"),
    "pause then resume alpha",
  );
  check(
    wherewasi(project, ["list"]).includes("alpha"),
    "list shows alpha in the original worktree",
  );
  const local = JSON.parse(wherewasi(project, ["handoff", "alpha", "--json"]));
  check(
    local.task === "alpha" && local.actor === "codex",
    "handoff alpha --json in the original worktree",
  );

  const linked = path.join(work, "linked worktree");
  git(project, "worktree", "add", "-q", "-b", "linked", linked);
  const linkedList = wherewasi(linked, ["list"]);
  check(
    linkedList.includes("wherewasi list --all-worktrees"),
    "default list in the linked worktree points at --all-worktrees",
  );
  const all = wherewasi(linked, ["list", "--all-worktrees"]);
  check(
    all.includes("alpha") && all.includes(project),
    "list --all-worktrees in the linked worktree shows alpha and its worktree",
  );
  const remote = JSON.parse(wherewasi(linked, ["handoff", "alpha", "--json"]));
  check(
    remote.developerNote === "smoke alpha note" && remote.repository.currentPath === linked,
    "handoff alpha --json in the linked worktree",
  );

  console.log(evidence.join("\n"));
  console.log(`\nsmoke-pack: PASS (${evidence.length} checks)${keep ? `\nkept: ${work}` : ""}`);
} catch (error) {
  console.log(evidence.join("\n"));
  const detail = error && typeof error === "object" && "stderr" in error ? `\n${error.stderr}` : "";
  console.error(`\n${error instanceof Error ? error.message : String(error)}${detail}`);
  if (keep) console.error(`kept: ${work}`);
  process.exitCode = 1;
} finally {
  if (!keep) rmSync(work, { recursive: true, force: true });
}
