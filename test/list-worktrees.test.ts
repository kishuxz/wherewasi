import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { captureState } from "../src/capture.js";
import { listRepositorySessions } from "../src/handoff.js";
import { saveSession, sessionsDir } from "../src/storage.js";
import { FixtureRepo, tempHome } from "./helpers/fixture-repo.js";

const execFileAsync = promisify(execFile);
const CLI = path.resolve("node_modules/.bin/tsx");
const SOURCE = path.resolve("src/cli.ts");

/**
 * `list` is scoped to one working tree, like `resume`; `handoff` follows the
 * Git repository across linked worktrees. `list --all-worktrees` is the
 * discovery view that matches `handoff`, so a linked worktree can find a tag
 * without knowing it in advance.
 */
// Every step runs the real CLI in a child process, so these take seconds each.
describe(
  "repository-wide checkpoint discovery across linked worktrees",
  { timeout: 60_000 },
  () => {
    const cleanups: (() => Promise<void>)[] = [];
    afterEach(async () => {
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    });

    async function setup(name = "wherewasi-fixture-") {
      const repo = await FixtureRepo.create(name);
      cleanups.push(() => repo.cleanup());
      await repo.write("app.ts", "export const app = true;\n");
      await repo.commit("base");
      const home = await tempHome();
      cleanups.push(home.cleanup);
      const env = {
        ...process.env,
        HOME: home.dir,
        NO_COLOR: "1",
        WHEREWASI_API_KEY: "",
        GROQ_API_KEY: "",
        ANTHROPIC_API_KEY: "",
        WHEREWASI_BASE_URL: "",
        WHEREWASI_WITH_SESSION: "",
        WHEREWASI_WITH_THINKING: "",
      };
      const run = (cwd: string, args: string[]) =>
        execFileAsync(CLI, [SOURCE, ...args], { cwd, env });
      const pause = (cwd: string, tag: string, note: string) =>
        run(cwd, ["pause", "--local-only", "--no-session", "--tag", tag, note]);
      const addWorktree = async (dir: string, branch: string) => {
        await repo.git("worktree", "add", "-b", branch, dir);
        return dir;
      };
      return { repo, home, env, run, pause, addWorktree };
    }

    it("1. the original working tree discovers its own checkpoints", async () => {
      const { repo, run, pause } = await setup();
      await pause(repo.dir, "alpha", "alpha note");

      const local = await run(repo.dir, ["list"]);
      expect(local.stdout).toContain("alpha");
      const all = await run(repo.dir, ["list", "--all-worktrees"]);
      expect(all.stdout).toContain("alpha");
      expect(all.stdout).toContain("(this worktree)");
    });

    it("2-3. a linked worktree discovers a shared tag and named handoff still works", async () => {
      const { repo, home, run, pause, addWorktree } = await setup();
      await pause(repo.dir, "alpha", "alpha note");
      const linked = await addWorktree(path.join(home.dir, "linked"), "linked-branch");

      // The default stays worktree-scoped, but no longer dead-ends silently.
      const local = await run(linked, ["list"]);
      expect(local.stdout).toContain("No checkpoints in this worktree");
      expect(local.stdout).toContain("1 checkpoint available in another worktree");
      expect(local.stdout).toContain("wherewasi list --all-worktrees");

      const all = await run(linked, ["list", "--all-worktrees"]);
      expect(all.stdout).toContain("alpha");
      expect(all.stdout).toContain(repo.dir);

      const handoff = JSON.parse((await run(linked, ["handoff", "alpha", "--json"])).stdout);
      expect(handoff.task).toBe("alpha");
      expect(handoff.developerNote).toBe("alpha note");
      expect(handoff.repository.savedPath).toBe(repo.dir);
      expect(handoff.repository.currentPath).toBe(linked);
    });

    it("4-5. multiple linked worktrees and multiple tags are all discoverable from any of them", async () => {
      const { repo, home, run, pause, addWorktree } = await setup();
      const first = await addWorktree(path.join(home.dir, "wt-one"), "one");
      const second = await addWorktree(path.join(home.dir, "wt-two"), "two");
      await pause(repo.dir, "alpha", "from main");
      await pause(first, "beta", "from first");
      await pause(second, "gamma", "from second");
      await pause(second, "delta", "also from second");

      for (const cwd of [repo.dir, first, second]) {
        const { stdout } = await run(cwd, ["list", "--all-worktrees"]);
        for (const tag of ["alpha", "beta", "gamma", "delta"]) expect(stdout).toContain(tag);
        for (const dir of [repo.dir, first, second]) {
          expect(stdout.includes(dir) || cwd === dir).toBe(true);
        }
      }
      // Each worktree's default list remains its own.
      const local = (await run(first, ["list"])).stdout;
      expect(local).toContain("beta");
      expect(local).not.toContain("alpha");
      expect(local).not.toContain("gamma");
    });

    it("6. the same tag saved from two worktrees is one task; handoff reads its newest revision", async () => {
      const { repo, home, run, pause, addWorktree } = await setup();
      const linked = await addWorktree(path.join(home.dir, "linked"), "linked-branch");
      await pause(repo.dir, "shared", "first revision in main");
      await pause(linked, "shared", "second revision in linked");

      const { stdout } = await run(repo.dir, ["list", "--all-worktrees"]);
      expect(stdout).toContain("first revision in main");
      expect(stdout).toContain("second revision in linked");
      // Newest first, matching handoff's choice.
      expect(stdout.indexOf("second revision")).toBeLessThan(stdout.indexOf("first revision"));
      const handoff = JSON.parse((await run(repo.dir, ["handoff", "shared", "--json"])).stdout);
      expect(handoff.developerNote).toBe("second revision in linked");
    });

    it("7-8. unrelated repositories and independent clones stay isolated", async () => {
      const { repo, home, run, pause } = await setup();
      await pause(repo.dir, "alpha", "original repository");

      const unrelated = await FixtureRepo.create("wherewasi-unrelated-");
      cleanups.push(() => unrelated.cleanup());
      await unrelated.write("other.ts", "export {};\n");
      await unrelated.commit("other");
      await pause(unrelated.dir, "secret-unrelated", "unrelated repository");

      // A clone shares history and remote shape but not the Git common directory.
      const clone = path.join(home.dir, "independent clone");
      await execFileAsync("git", ["clone", "-q", repo.dir, clone]);
      await pause(clone, "clone-task", "independent clone");

      const fromOriginal = (await run(repo.dir, ["list", "--all-worktrees"])).stdout;
      expect(fromOriginal).toContain("alpha");
      expect(fromOriginal).not.toContain("secret-unrelated");
      expect(fromOriginal).not.toContain("clone-task");

      const fromClone = (await run(clone, ["list", "--all-worktrees"])).stdout;
      expect(fromClone).toContain("clone-task");
      expect(fromClone).not.toContain("alpha");
      await expect(run(clone, ["handoff", "alpha", "--json"])).rejects.toMatchObject({ code: 1 });

      const fromUnrelated = (await run(unrelated.dir, ["list"])).stdout;
      expect(fromUnrelated).not.toContain("other worktrees");
    });

    it("9. handles repository and worktree paths containing spaces", async () => {
      const { repo, home, run, pause, addWorktree } = await setup("wherewasi fixture with spaces-");
      expect(repo.dir).toContain(" ");
      const linked = await addWorktree(
        path.join(home.dir, "linked worktree with spaces"),
        "spaced",
      );
      await pause(repo.dir, "alpha", "spaced note");

      const { stdout } = await run(linked, ["list", "--all-worktrees"]);
      expect(stdout).toContain("alpha");
      expect(stdout).toContain(repo.dir);
      const handoff = JSON.parse((await run(linked, ["handoff", "alpha", "--json"])).stdout);
      expect(handoff.repository.currentPath).toBe(linked);
    });

    it("10. keeps checkpoints from a removed worktree discoverable and marks the path missing", async () => {
      const { repo, home, run, pause, addWorktree } = await setup();
      const doomed = await addWorktree(path.join(home.dir, "doomed"), "doomed");
      await pause(doomed, "orphan", "saved before the worktree was removed");
      await repo.git("worktree", "remove", "--force", doomed);
      await repo.git("worktree", "prune");

      const { stdout } = await run(repo.dir, ["list", "--all-worktrees"]);
      expect(stdout).toContain("orphan");
      expect(stdout).toContain(`${doomed} (missing)`);
      const handoff = JSON.parse((await run(repo.dir, ["handoff", "orphan", "--json"])).stdout);
      expect(handoff.repository.savedPath).toBe(doomed);
      expect(handoff.verification.status).not.toBe("current");
    });

    it("11. reports missing checkpoints without failing", async () => {
      const { repo, home, run, addWorktree } = await setup();
      const linked = await addWorktree(path.join(home.dir, "linked"), "linked-branch");
      const all = await run(linked, ["list", "--all-worktrees"]);
      expect(all.stdout).toContain("No pauses saved for this repository's worktrees yet");
      const local = await run(repo.dir, ["list"]);
      expect(local.stdout).toContain("No checkpoints in this worktree");
      expect(local.stdout).not.toContain("other worktrees");
      await expect(run(linked, ["handoff", "alpha", "--json"])).rejects.toMatchObject({ code: 1 });
    });

    it("12. reads legacy checkpoints without repoId or checkpointId and skips malformed files", async () => {
      const { repo, home, run, addWorktree } = await setup();
      const linked = await addWorktree(path.join(home.dir, "linked"), "linked-branch");
      const state = await captureState({ cwd: repo.dir, note: "legacy note" });
      const { repoId: _repoId, ...legacyState } = state;
      const { session, file } = await saveSession(
        legacyState,
        { analysis: null, analysisError: null, trigger: "manual", tag: "legacy" },
        { home: home.dir },
      );
      const { checkpointId: _checkpointId, actor: _actor, ...legacy } = session;
      await writeFile(file, `${JSON.stringify(legacy, null, 2)}\n`, { mode: 0o600 });
      await writeFile(path.join(path.dirname(file), "0000-broken.json"), "{not json", {
        mode: 0o600,
      });

      // Without a repoId there is no proof the checkpoint belongs to this
      // repository's other worktrees, so it is found only from its own path.
      const own = (await run(repo.dir, ["list", "--all-worktrees"])).stdout;
      expect(own).toContain("legacy");
      expect((await run(repo.dir, ["list"])).stdout).toContain("legacy");
      const other = (await run(linked, ["list", "--all-worktrees"])).stdout;
      expect(other).not.toContain("legacy");
      const sessions = await listRepositorySessions(repo.dir, { home: home.dir });
      expect(sessions.map((s) => s.tag)).toEqual(["legacy"]);
    });

    it("13. discovery is read-only, private and makes no hosted request", async () => {
      const { repo, home, env, pause, addWorktree } = await setup();
      const linked = await addWorktree(path.join(home.dir, "linked"), "linked-branch");
      await pause(repo.dir, "alpha", "private note");
      const bucket = sessionsDir(repo.dir, home.dir);
      const root = path.join(home.dir, ".wherewasi");
      const before = await readdir(bucket);
      const rootBefore = (await readdir(root)).sort();

      // A configured hosted endpoint must not be contacted by a read command.
      const hostedEnv = {
        ...env,
        WHEREWASI_API_KEY: "synthetic-key",
        WHEREWASI_BASE_URL: "http://127.0.0.1:9/v1",
      };
      const { stdout, stderr } = await execFileAsync(CLI, [SOURCE, "list", "--all-worktrees"], {
        cwd: linked,
        env: hostedEnv,
      });
      expect(stdout).toContain("alpha");
      expect(stderr).toBe("");
      expect(await readdir(bucket)).toEqual(before);
      for (const name of before) {
        expect((await stat(path.join(bucket, name))).mode & 0o077).toBe(0);
      }
      expect((await stat(bucket)).mode & 0o077).toBe(0);
      // Reading creates nothing, including a hosted-consent record.
      expect((await readdir(root)).sort()).toEqual(rootBefore);
    });
  },
);
