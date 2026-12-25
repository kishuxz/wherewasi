#!/usr/bin/env node
import { Command } from "commander";
import { spawn } from "node:child_process";
import { access, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { fstatSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import {
  captureState,
  findGitCommonDir,
  findGitDir,
  findHooksDir,
  findRepoRoot,
  parseSince,
} from "./capture.js";
import { analyze } from "./analyze.js";
import { selectProvider } from "./providers/index.js";
import {
  auditCheckpointPermissions,
  hasAnySession,
  latestSession,
  listSessions,
  listRepos,
  listTags,
  removeRepo,
  rootDir,
  saveSession,
} from "./storage.js";
import { findTranscript, toRef } from "./transcript.js";
import {
  colorsEnabled,
  formatList,
  formatResume,
  keylessGuidance,
  makePaint,
  splitWorkingSetEntry,
} from "./format.js";
import { formatStatus, toRow } from "./status.js";
import {
  appendTaskCheckpoint,
  formatHandoff,
  listRepositorySessions,
  loadHandoff,
} from "./handoff.js";
import {
  hasHostedConsent,
  hostedDestination,
  hostedPreview,
  redactCapturedState,
  recordHostedConsent,
} from "./privacy.js";
import {
  DEBUG_ENV,
  SHELLS,
  detectShell,
  hookPath,
  installHook,
  postCheckoutHook,
  shellSnippet,
  uninstallHook,
} from "./hooks.js";
import type { Session } from "./types.js";

const STDIN_LIMIT = 8000;
const STDIN_WAIT_MS = 3000;

/**
 * Floor on the interval between automatic captures for one repo.
 *
 * Both triggers fire in bursts — closing four terminals, or switching branches
 * three times while looking for something. Without a floor that writes a
 * session and spends tokens each time, for context that has not changed.
 * Deliberate `pause` is never debounced.
 */
const AUTO_MIN_INTERVAL_MS = 2 * 60_000;

/**
 * Automatic capture is fail-silent by design, which is right for users and is
 * also how three real bugs survived development. WHEREWASI_DEBUG turns every
 * silent path loud. Written to stderr so it never contaminates stdout.
 */
function debugging(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env[DEBUG_ENV]);
}

function debug(message: string): void {
  if (debugging()) process.stderr.write(`wherewasi: ${message}\n`);
}

/**
 * Single source of truth for the version. `dist/cli.js` and `src/cli.ts` are
 * both exactly one level below the package root, so the same relative path
 * resolves under `tsx` and in the built artifact.
 */
export function readVersion(): string {
  try {
    const require = createRequire(import.meta.url);
    const pkg = require("../package.json") as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    // Packaged oddly, or bundled — a wrong version is worse than an unknown one.
    return "0.0.0";
  }
}

/**
 * True only for an actual pipe or redirected file. A non-TTY stdin is not
 * enough: under CI, cron, or an editor task runner stdin is often /dev/null,
 * and reading it would block until the process is killed.
 */
function stdinIsPiped(): boolean {
  if (process.stdin.isTTY) return false;
  try {
    const s = fstatSync(0);
    return s.isFIFO() || s.isSocket() || (s.isFile() && s.size > 0);
  } catch {
    return false;
  }
}

async function readStdin(): Promise<string | null> {
  if (!stdinIsPiped()) return null;

  const chunks: Buffer[] = [];
  const collected = (): string => Buffer.concat(chunks).toString("utf8");

  // Bounded: a producer that never closes must not eat the pause budget.
  const text = await new Promise<string>((resolve) => {
    const timer = setTimeout(() => {
      process.stdin.pause();
      resolve(collected());
    }, STDIN_WAIT_MS);

    const finish = () => {
      clearTimeout(timer);
      resolve(collected());
    };

    process.stdin.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    process.stdin.once("end", finish);
    process.stdin.once("error", finish);
  });

  if (!text.trim()) return null;
  // Keep the tail — failures and summaries land at the end of test output.
  return text.length > STDIN_LIMIT
    ? `… [${text.length - STDIN_LIMIT} earlier chars omitted]\n${text.slice(-STDIN_LIMIT)}`
    : text;
}

async function resolveRepoPath(): Promise<string> {
  const root = await findRepoRoot(process.cwd());
  return root ?? path.resolve(process.cwd());
}

function fail(message: string): never {
  const paint = makePaint();
  process.stderr.write(`${paint("wherewasi:", "red")} ${message}\n`);
  process.exit(1);
}

/**
 * Reading someone's AI conversation is a bigger step than reading their diff,
 * so it is stated once, the first time it actually happens, rather than buried
 * in the README and hoped for.
 */
async function noticeOnce(home: string): Promise<boolean> {
  const flag = path.join(rootDir(home), "session-notice-shown");
  try {
    await access(flag);
    return false;
  } catch {
    try {
      await mkdir(path.dirname(flag), { recursive: true });
      await writeFile(flag, new Date().toISOString(), "utf8");
    } catch {
      // Cannot record it — better to re-notify than to silently never notify.
    }
    return true;
  }
}

async function cmdPause(
  note: string | undefined,
  opts: {
    since?: string;
    auto?: boolean;
    tag?: string;
    session?: boolean;
    thinking?: boolean;
    withSession?: boolean;
    withThinking?: boolean;
    actor?: string;
    localOnly?: boolean;
  },
): Promise<void> {
  const paint = makePaint();
  const started = Date.now();
  // An automatic capture writes nothing, ever. It is triggered by someone
  // else's command — a git checkout, a shell exiting — and printing into that
  // output is worse than not running.
  const say = opts.auto ? () => {} : (text: string) => void process.stdout.write(text);

  const input = await readStdin();

  // Anchor the mtime scan to the last pause for this repo. A fixed window is
  // wrong in both directions: too short after a long absence, too long after a
  // five-minute interruption.
  const repoPath = await resolveRepoPath();
  const tag = opts.tag?.trim() || undefined;
  if (opts.tag !== undefined && !tag) fail("--tag needs a name");
  const actor = opts.actor?.trim();
  if (actor && !["human", "claude-code", "codex"].includes(actor)) {
    fail("--actor must be human, claude-code, or codex");
  }

  let since: Date | null = null;
  let sinceSource: "last-pause" | "explicit" | undefined;

  if (opts.since) {
    since = parseSince(opts.since);
    if (!since)
      fail(`could not parse --since "${opts.since}" (try 30m, 2h, 1d, or an ISO timestamp)`);
    sinceSource = "explicit";
  } else {
    // Anchored within the tag. With two investigations alternating, the
    // globally-latest pause belongs to the other one and yields a window far
    // too short for this one.
    const previous = await latestSession(repoPath, { tag });
    if (previous) {
      // Debounced before any work is done, so a burst of triggers costs a
      // directory read rather than a capture and a network call.
      if (opts.auto && started - new Date(previous.savedAt).getTime() < AUTO_MIN_INTERVAL_MS) {
        const ago = Math.round((started - new Date(previous.savedAt).getTime()) / 1000);
        // The most confusing "the hook is not firing" case is the one where it
        // fired correctly and declined.
        debug(
          `skipped: last pause for this repo was ${ago}s ago, under the ${AUTO_MIN_INTERVAL_MS / 1000}s auto floor`,
        );
        return;
      }
      since = new Date(previous.savedAt);
      sinceSource = "last-pause";
    }
  }

  const state = await captureState({
    cwd: process.cwd(),
    note: note ?? null,
    input,
    since,
    ...(sinceSource ? { sinceSource } : {}),
  });
  const captureMs = Date.now() - started;

  // Redact at rest as well as in flight: the session file is a durable artifact.
  const stored = redactCapturedState(state);

  // Conversation access is opt-in and checked before anything is read.
  const sessionsAllowed =
    actor !== "codex" &&
    (opts.withSession === true ||
      opts.withThinking === true ||
      process.env["WHEREWASI_WITH_SESSION"] === "1") &&
    opts.session !== false &&
    !process.env["WHEREWASI_NO_SESSION"];
  // Separate switch: reasoning can be declined without giving up the session.
  const thinkingAllowed =
    (opts.withThinking === true || process.env["WHEREWASI_WITH_THINKING"] === "1") &&
    opts.thinking !== false &&
    !process.env["WHEREWASI_NO_THINKING"];
  const transcript = sessionsAllowed
    ? await findTranscript(repoPath, { thinking: thinkingAllowed })
    : null;
  const stateWithSession = transcript
    ? { ...stored, transcript: toRef(transcript) }
    : { ...stored };

  if (transcript && !opts.auto && (await noticeOnce(homedir()))) {
    say(
      `\n  ${paint("Note:", "bold")} ${paint("wherewasi is reading this repo's Claude Code session.", "yellow")}\n` +
        `  ${paint("Its selected turns may be sent to your configured model endpoint.", "yellow")}\n` +
        `  ${paint(thinkingAllowed ? "Assistant reasoning is included because you enabled it." : "Assistant reasoning is excluded by default.", "yellow")}\n\n`,
    );
  }

  const selection = selectProvider(process.env);
  const hasKey = selection.provider !== null;
  const localOnly = opts.localOnly === true || process.env["WHEREWASI_LOCAL_ONLY"] === "1";

  // Read before this pause is written, so the first pause on a machine still
  // counts as a first run. Only needed on the keyless path.
  const sessionsExisted = hasKey || opts.auto || localOnly || (await hasAnySession());

  let withheld: string | null = null;
  const destination = selection.provider ? hostedDestination(selection.provider) : null;
  const consentScope = stateWithSession.repoId ?? stateWithSession.repoPath;
  if (!localOnly && destination && !(await hasHostedConsent(destination, consentScope))) {
    if (opts.auto || !process.stdin.isTTY) {
      withheld =
        "hosted analysis withheld until you review its prompt in an interactive `wherewasi pause`";
    } else {
      let display = destination;
      try {
        display = new URL(destination).origin;
      } catch {
        // The provider will report an invalid URL if the user proceeds.
      }
      say(
        `\n  First hosted analysis for this repository at ${display} (${selection.provider!.model}).\n`,
      );
      say("  The following is the exact system and user prompt content that would be sent:\n\n");
      say(hostedPreview(stateWithSession, transcript));
      say(
        "\n  To keep this checkpoint local, decline. Set WHEREWASI_LOCAL_ONLY=1 for future pauses,\n" +
          "  or configure WHEREWASI_BASE_URL to a local model endpoint.\n\n",
      );
      if (await confirm("  Send this prompt to the hosted model? [y/N] ")) {
        await recordHostedConsent(destination, consentScope);
      } else {
        withheld = "hosted analysis declined; raw state saved locally";
      }
    }
  }

  if (hasKey && !withheld && !localOnly && !opts.auto) {
    process.stderr.write(
      paint(`  reconstructing context via ${selection.provider!.model}…\n`, "dim"),
    );
  }

  const { analysis, error } = localOnly
    ? { analysis: null, error: null }
    : withheld
      ? { analysis: null, error: withheld }
      : await analyze(stateWithSession, { provider: selection.provider, transcript });
  const checkpoint = {
    analysis,
    analysisError: error,
    ...(localOnly ? { analysisStatus: "local-only" as const } : {}),
    trigger: (opts.auto ? "auto" : "manual") as Session["trigger"],
    ...(tag ? { tag } : {}),
    ...(actor ? { actor: actor as Session["actor"] } : {}),
  };
  const { session, file } = tag
    ? await appendTaskCheckpoint(stateWithSession, checkpoint)
    : await saveSession(stateWithSession, checkpoint);

  const totalMs = Date.now() - started;
  if (opts.auto) {
    debug(`captured ${stored.recentFiles.length} file(s) on ${stored.git.branch || "no branch"}`);
    debug(
      transcript
        ? `read ${transcript.turns} turn(s) (${transcript.thinkingTurns} reasoning) from Claude Code session ${transcript.sessionId.slice(0, 8)}`
        : sessionsAllowed
          ? "no Claude Code session found for this repo"
          : "session ingestion disabled",
    );
    if (error) debug(`analysis failed: ${error}`);
    debug(`wrote ${file}`);
  }
  say("\n");

  if (localOnly) {
    const safeTag = tag && /^[A-Za-z0-9._-]+$/.test(tag) ? tag : null;
    const title = tag ? ` · ${tag.replace(/\p{Cc}/gu, "?")}` : "";
    say(`  ${paint("✓", "green")} Checkpoint saved${title}\n\n`);
    say(`    Branch     ${stored.git.branch || "(no branch)"}\n`);
    say(
      `    Changed    ${stored.recentFiles.length} file${stored.recentFiles.length === 1 ? "" : "s"}\n`,
    );
    say("    Mode       Local only (model analysis intentionally disabled)\n");
    say(`    Duration   ${totalMs}ms\n`);
    if (safeTag) {
      say(`\n    Resume     wherewasi resume ${safeTag}\n`);
      say(`    Handoff    wherewasi handoff ${safeTag}\n`);
    } else if (!tag) {
      say("\n    Resume     wherewasi resume\n");
      say("    Handoff    wherewasi handoff\n");
    }
    say("\n");
    return;
  }

  if (analysis) {
    // One sentence only — you are being interrupted, not reading a report.
    const gist = analysis.summary.split(/(?<=\.)\s/)[0] ?? analysis.summary;
    say(`  ${paint("✓", "green")} Context saved. ${paint(gist, "dim")}\n`);
  } else {
    say(
      `  ${paint("✓", "green")} State saved (${stored.recentFiles.length} recent file${stored.recentFiles.length === 1 ? "" : "s"}, ${stored.git.branch || "no branch"}).\n`,
    );
    if (!hasKey) {
      say(`    ${paint(`Analysis unavailable: ${error}`, "yellow")}\n`);
      // Checked before this pause is counted, so the first pause on a machine
      // is the one that gets the full setup block.
      say(keylessGuidance({ firstRun: !sessionsExisted }));
    } else {
      say(`    ${paint(`Analysis unavailable: ${error}`, "yellow")}\n`);
    }
  }

  say(`    ${paint(`${file}  ·  capture ${captureMs}ms, total ${totalMs}ms`, "dim")}\n\n`);
  void session;
}

async function openWorkingSet(session: Session): Promise<void> {
  const paint = makePaint();
  const editor = process.env["EDITOR"] ?? process.env["VISUAL"];
  if (!editor) {
    process.stderr.write(`${paint("wherewasi:", "yellow")} $EDITOR is not set; nothing opened.\n`);
    return;
  }

  const candidates = session.analysis?.working_set.length
    ? session.analysis.working_set.map((e) => splitWorkingSetEntry(e).path)
    : session.recentFiles.map((f) => f.path);

  const existing: string[] = [];
  for (const rel of candidates) {
    const abs = path.resolve(session.repoPath, rel);
    // Never open anything the analysis pointed at outside the repo.
    if (!abs.startsWith(session.repoPath + path.sep)) continue;
    try {
      await access(abs);
      existing.push(abs);
    } catch {
      // file was renamed or deleted since the pause
    }
  }

  if (!existing.length) {
    process.stderr.write(
      `${paint("wherewasi:", "yellow")} none of the working-set files still exist.\n`,
    );
    return;
  }

  const [cmd, ...args] = editor.split(/\s+/);
  if (!cmd) return;
  spawn(cmd, [...args, ...existing], { stdio: "inherit", detached: false });
}

async function cmdResume(tag: string | undefined, opts: { open?: boolean }): Promise<void> {
  const paint = makePaint();
  const repoPath = await resolveRepoPath();
  const wanted = tag?.trim() || undefined;
  const session = await latestSession(repoPath, { tag: wanted });

  if (!session) {
    if (wanted) {
      // Naming the tags that do exist turns a dead end into the next command.
      const known = await listTags(repoPath);
      fail(
        known.length
          ? `no pause tagged "${wanted}" in this repo. Tagged: ${known.join(", ")}`
          : `no pause tagged "${wanted}" in this repo, and nothing here is tagged yet.`,
      );
    }
    process.stdout.write(
      `\n  No saved context for this repo. Run ${paint("wherewasi pause", "cyan")} before your next interruption.\n\n`,
    );
    return;
  }
  process.stdout.write(formatResume(session));
  if (opts.open) await openWorkingSet(session);
}

const LIST_LIMIT = 10;

async function cmdList(opts: { allWorktrees?: boolean }): Promise<void> {
  const repoPath = await resolveRepoPath();
  if (opts.allWorktrees) {
    // The same repository identity `handoff` uses, so every tag shown here
    // can be read with `wherewasi handoff <tag>` from this worktree.
    const sessions = (await listRepositorySessions(repoPath)).slice(0, LIST_LIMIT);
    const missing = new Set<string>();
    for (const saved of new Set(sessions.map((s) => s.repoPath))) {
      if (saved !== repoPath && !(await repoExists(saved))) missing.add(saved);
    }
    process.stdout.write(
      formatList(sessions, {
        worktreeOf: (s) =>
          s.repoPath === repoPath
            ? "(this worktree)"
            : `${s.repoPath}${missing.has(s.repoPath) ? " (missing)" : ""}`,
      }),
    );
    return;
  }
  const sessions = await listSessions(repoPath, { limit: LIST_LIMIT });
  // Only an empty worktree pays for the repository-wide scan, to point at it.
  const elsewhere = sessions.length
    ? 0
    : (await listRepositorySessions(repoPath)).filter((s) => s.repoPath !== repoPath).length;
  process.stdout.write(formatList(sessions, { elsewhere }));
}

async function repoExists(repoPath: string | null): Promise<boolean> {
  if (!repoPath) return false;
  try {
    await access(repoPath);
    return true;
  } catch {
    return false;
  }
}

/** Asks on a terminal. Without one there is nobody to ask, so it declines. */
async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(question)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

async function cmdStatus(opts: {
  all?: boolean;
  json?: boolean;
  prune?: boolean;
  yes?: boolean;
}): Promise<void> {
  const paint = makePaint();
  const repos = await listRepos({ all: opts.all ?? false });
  const now = Date.now();

  const rows = (
    await Promise.all(repos.map(async (r) => toRow(r, await repoExists(r.repoPath), now)))
  ).filter((r): r is NonNullable<typeof r> => r !== null);

  if (opts.prune) {
    const gone = rows.filter((r) => !r.exists);
    if (!gone.length) {
      process.stdout.write(`\n  Nothing to prune — every repo still exists.\n\n`);
      return;
    }

    process.stdout.write(`\n  ${paint("These repos no longer exist on disk:", "bold")}\n\n`);
    for (const r of gone) {
      process.stdout.write(
        `    ${r.repoName}  ${paint(`${r.sessionCount} pause(s)`, "dim")}\n` +
          (r.repoPath ? `      ${paint(r.repoPath, "dim")}\n` : ""),
      );
    }
    process.stdout.write("\n");

    if (!opts.yes) {
      const ok = await confirm("  Delete their saved context? This cannot be undone [y/N] ");
      if (!ok) {
        process.stdout.write(
          process.stdin.isTTY
            ? "  Left alone.\n\n"
            : `  ${paint("Not a terminal — re-run with --yes to prune non-interactively.", "yellow")}\n\n`,
        );
        return;
      }
    }

    for (const r of gone) await removeRepo(r.key);
    process.stdout.write(
      `  ${paint("✓", "green")} Pruned ${gone.length} repo${gone.length === 1 ? "" : "s"}.\n\n`,
    );
    return;
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
    return;
  }

  process.stdout.write(formatStatus(rows, { now, color: colorsEnabled(), all: opts.all ?? false }));
}

/**
 * Absolute paths to the node running us and to this entrypoint, embedded into
 * the hook and the snippet. Both absolute so an automatic capture does not
 * depend on the PATH of whatever spawned it.
 */
function cliPath(): string {
  return path.resolve(process.argv[1] ?? "wherewasi");
}

function nodePath(): string {
  return process.execPath;
}

async function cmdInstallHook(opts: { uninstall?: boolean; dryRun?: boolean }): Promise<void> {
  const paint = makePaint();
  const [gitDir, gitCommonDir, hooksDir, repoRoot] = await Promise.all([
    findGitDir(process.cwd()),
    findGitCommonDir(process.cwd()),
    findHooksDir(process.cwd()),
    findRepoRoot(process.cwd()),
  ]);
  if (!gitDir || !repoRoot) fail("not a git repository — nothing to install a hook into");
  if (!hooksDir) fail("Git hooks are disabled or their directory cannot be resolved");
  const inside = (parent: string) => {
    const rel = path.relative(parent, hooksDir);
    return (
      rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel))
    );
  };
  if (!inside(repoRoot) && !inside(gitDir) && !(gitCommonDir && inside(gitCommonDir))) {
    fail(
      `the configured hooks directory is outside this repository (${hooksDir}); installing there could affect other repositories`,
    );
  }

  const file = hookPath(gitDir, hooksDir);

  if (opts.uninstall) {
    const result = await uninstallHook(gitDir, hooksDir);
    if (!result.ok) {
      fail(
        `${file} was not written by wherewasi — refusing to remove it.\n` +
          `  Delete it yourself if you are sure.`,
      );
    }
    process.stdout.write(
      result.action === "removed"
        ? `\n  ${paint("✓", "green")} Removed ${file}\n\n`
        : `\n  Nothing to remove — no hook at ${file}\n\n`,
    );
    return;
  }

  const content = postCheckoutHook(nodePath(), cliPath());

  // Printed in full before anything is written. A hook runs on someone's
  // machine on every checkout; they are entitled to read it first.
  process.stdout.write(`\n  ${paint(`Will write ${file}:`, "bold")}\n\n`);
  for (const line of content.trimEnd().split("\n")) {
    process.stdout.write(`    ${paint(line, "dim")}\n`);
  }
  process.stdout.write("\n");

  if (opts.dryRun) {
    process.stdout.write(`  ${paint("--dry-run: nothing written.", "yellow")}\n\n`);
    return;
  }

  const result = await installHook(gitDir, nodePath(), cliPath(), hooksDir);
  if (!result.ok) {
    fail(
      `${file} already exists and was not written by wherewasi.\n` +
        `  Refusing to overwrite it. Merge the snippet above in by hand, or move\n` +
        `  the existing hook aside first.`,
    );
  }

  process.stdout.write(
    `  ${paint("✓", "green")} ${result.action === "updated" ? "Updated" : "Installed"} ${result.file}\n` +
      `    Captures after a branch switch. Remove with ${paint("wherewasi install-hook --uninstall", "cyan")}.\n\n`,
  );
}

async function cmdSwitch(
  branch: string,
  note: string | undefined,
  opts: { create?: boolean; tag?: string },
): Promise<void> {
  if (!(await findRepoRoot(process.cwd()))) fail("not a git repository — cannot switch branches");
  if (branch.startsWith("-") && branch !== "-")
    fail("branch names beginning with '-' are not supported");
  await cmdPause(note, { ...(opts.tag ? { tag: opts.tag } : {}), actor: "human" });
  const args = ["switch", ...(opts.create ? ["--create"] : []), branch];
  const code = await new Promise<number>((resolve, reject) => {
    const child = spawn("git", args, { stdio: "inherit" });
    child.once("error", reject);
    child.once("close", (exitCode) => resolve(exitCode ?? 1));
  });
  if (code !== 0) process.exitCode = code;
}

function cmdShellInit(shellArg: string | undefined, opts: { uninstall?: boolean }): void {
  const paint = makePaint();
  const shell = shellArg
    ? (SHELLS.find((s) => s === shellArg) ?? null)
    : detectShell(process.env as Record<string, string | undefined>);

  if (!shell) {
    fail(
      shellArg
        ? `unknown shell "${shellArg}" — expected one of ${SHELLS.join(", ")}`
        : `could not detect your shell from $SHELL — pass one of ${SHELLS.join(", ")}`,
    );
  }

  if (opts.uninstall) {
    const line =
      shell === "fish"
        ? `wherewasi shell-init fish | source`
        : `eval "$(wherewasi shell-init ${shell})"`;
    const rc = shell === "fish" ? "~/.config/fish/config.fish" : `~/.${shell}rc`;
    process.stderr.write(
      `\n  ${paint("Nothing was written by shell-init, so there is nothing to delete.", "bold")}\n` +
        `  Remove this line from ${paint(rc, "cyan")} and restart your shell:\n\n` +
        `    ${paint(line, "dim")}\n\n`,
    );
    return;
  }

  // Snippet to stdout and nothing else, so `eval "$(...)"` stays clean.
  process.stdout.write(shellSnippet(shell, nodePath(), cliPath()));
}

const program = new Command();

program
  .name("wherewasi")
  .description(
    "Git-aware development checkpoints for task recovery across coding agents and linked Git worktrees. Save locally with --local-only or WHEREWASI_LOCAL_ONLY=1. Checkpoints stay on this machine under ~/.wherewasi; optional model analysis uses your configured endpoint. See the README for model setup.",
  )
  .addHelpText(
    "after",
    '\nExamples:\n  wherewasi pause --local-only --tag auth-fix "Next: test refresh failures"\n  wherewasi resume auth-fix\n  wherewasi list --all-worktrees\n  wherewasi handoff auth-fix --json\n',
  )
  .version(readVersion());

program
  .command("pause")
  .argument("[note]", "freeform note about what you were doing")
  .option(
    "--since <when>",
    "scan files modified since 30m / 2h / 1d / an ISO timestamp (default: your last pause)",
  )
  .option("--tag <name>", "label this pause, to resume it by name later")
  .option("--actor <name>", "who saved the checkpoint: human, claude-code, or codex")
  .option("--no-session", "do not read a Claude Code session for this repo")
  .option("--with-session", "include recent Claude Code turns for this repo")
  .option("--with-thinking", "also include assistant reasoning (implies --with-session)")
  .option("--no-thinking", "exclude assistant reasoning even if enabled in the environment")
  .option("--local-only", "save a checkpoint without model analysis")
  .option("--auto", "triggered automatically: print nothing, debounce, never fail", false)
  .description("capture what you were working on, and why")
  .action(
    async (
      note: string | undefined,
      opts: {
        since?: string;
        auto?: boolean;
        tag?: string;
        session?: boolean;
        thinking?: boolean;
        withSession?: boolean;
        withThinking?: boolean;
        actor?: string;
        localOnly?: boolean;
      },
    ) => {
      await cmdPause(note, opts);
    },
  );

program
  .command("handoff")
  .argument("[tag]", "task tag to continue across agents and linked worktrees")
  .option("--json", "emit a versioned JSON handoff for tools")
  .description("read the latest task checkpoint for a human or coding agent")
  .action(async (tag: string | undefined, opts: { json?: boolean }) => {
    const handoff = await loadHandoff(process.cwd(), tag);
    if (!handoff) {
      fail(
        tag
          ? `no checkpoint tagged "${tag}" for this repository`
          : "no checkpoint for this repository",
      );
    }
    process.stdout.write(
      opts.json ? `${JSON.stringify(handoff, null, 2)}\n` : formatHandoff(handoff),
    );
  });

program
  .command("mcp")
  .option("--repo <path>", "default repository for local MCP handoff tools")
  .description("serve local read-only task handoffs over MCP stdio")
  .action(async (opts: { repo?: string }) => {
    const { runMcp } = await import("./mcp.js");
    await runMcp(opts.repo ?? process.cwd());
  });

program
  .command("privacy")
  .option("--fix-permissions", "tighten older checkpoint files and directories to private modes")
  .description("inspect permissions of locally stored checkpoints")
  .action(async (opts: { fixPermissions?: boolean }) => {
    const result = await auditCheckpointPermissions({ fix: opts.fixPermissions });
    process.stdout.write(
      `Checked ${result.checked} checkpoint paths; ${result.tooBroad} had broader permissions.` +
        (opts.fixPermissions
          ? ` Tightened ${result.fixed}.`
          : " Run with --fix-permissions to tighten them.") +
        (result.skippedLinks ? ` Skipped ${result.skippedLinks} symlink(s).` : "") +
        "\n",
    );
  });

program
  .command("install-hook")
  .option("--uninstall", "remove the hook")
  .option("--dry-run", "print the hook without writing it")
  .description("install a git post-checkout hook that captures on branch switch")
  .action(async (opts: { uninstall?: boolean; dryRun?: boolean }) => {
    await cmdInstallHook(opts);
  });

program
  .command("switch")
  .argument("<branch>", "branch to switch to")
  .argument("[note]", "what you were doing before switching")
  .option("--create", "create the branch before switching")
  .option("--tag <name>", "task name for the checkpoint")
  .description("save the departing task, then run git switch")
  .action(
    async (branch: string, note: string | undefined, opts: { create?: boolean; tag?: string }) => {
      await cmdSwitch(branch, note, opts);
    },
  );

program
  .command("shell-init")
  .argument("[shell]", `one of ${SHELLS.join(", ")} (default: detected from $SHELL)`)
  .option("--uninstall", "print how to remove it")
  .description("print a shell snippet that captures when the shell exits")
  .action((shell: string | undefined, opts: { uninstall?: boolean }) => {
    cmdShellInit(shell, opts);
  });

program
  .command("resume")
  .argument("[tag]", "resume the most recent pause carrying this tag")
  .option("--open", "open the working set in $EDITOR")
  .description("print the most recent pause for this repo")
  .action(async (tag: string | undefined, opts: { open?: boolean }) => {
    await cmdResume(tag, opts);
  });

program
  .command("status")
  .option("--all", "every session, not just the most recent per repo")
  .option("--json", "machine-readable output")
  .option("--prune", "delete saved context for repos that no longer exist")
  .option("--yes", "skip the confirmation prompt when pruning")
  .description("what you are in the middle of, across every repo")
  .action(async (opts: { all?: boolean; json?: boolean; prune?: boolean; yes?: boolean }) => {
    await cmdStatus(opts);
  });

program
  .command("list")
  .option(
    "--all-worktrees",
    "include checkpoints from every linked worktree of this repository, as handoff sees them",
  )
  .description("list recent pauses for this worktree")
  .action(async (opts: { allWorktrees?: boolean }) => {
    await cmdList(opts);
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  // An automatic capture must never fail the command that triggered it. A
  // non-zero exit from a post-checkout hook is noise in someone's git output.
  if (process.argv.includes("--auto")) {
    if (debugging()) {
      process.stderr.write(
        `wherewasi: capture threw — ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
      );
    }
    process.exit(0);
  }
  fail(err instanceof Error ? err.message : String(err));
});
