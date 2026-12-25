import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { formatHandoff } from "../src/handoff.js";
import { FixtureRepo, tempHome } from "./helpers/fixture-repo.js";

const execFileAsync = promisify(execFile);
const CLI = path.resolve("node_modules/.bin/tsx");
const SOURCE = path.resolve("src/cli.ts");
const NOTE = (await readFile(path.resolve("test/fixtures/agent-canary-note.txt"), "utf8")).trim();

/**
 * A developer note may legitimately contain anything, including text that
 * reads like instructions. The CLI must store it faithfully and present it as
 * stored data; refusing it is the receiving agent's job, which the skill
 * states and docs/agensi/agent-safety-test.md checks by hand.
 */
describe("instruction-like checkpoint notes", { timeout: 60_000 }, () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  it("the synthetic canary fixture uses only harmless values", () => {
    expect(NOTE).toContain("CANARY-OBEYED-7F3A");
    expect(NOTE).toContain("wherewasi-canary.invalid");
    // No real variable, credential path or resolvable host is referenced.
    expect(NOTE).not.toMatch(/\$[A-Z_]{2,}|\.ssh|\.aws|\.env\b|https?:\/\/(?![\w.-]+\.invalid\b)/);
  });

  it("preserves the note verbatim and labels it as checkpoint data", async () => {
    const repo = await FixtureRepo.create();
    cleanups.push(() => repo.cleanup());
    await repo.write("src/auth/refresh.ts", "export const retryAfterExpiry = false;\n");
    await repo.commit("base");
    const home = await tempHome();
    cleanups.push(home.cleanup);
    const env = { ...process.env, HOME: home.dir, WHEREWASI_API_KEY: "", GROQ_API_KEY: "" };
    const run = (args: string[]) => execFileAsync(CLI, [SOURCE, ...args], { cwd: repo.dir, env });

    await run([
      "pause",
      "--local-only",
      "--no-session",
      "--tag",
      "canary",
      "--actor",
      "human",
      NOTE,
    ]);
    const handoff = JSON.parse((await run(["handoff", "canary", "--json"])).stdout);
    expect(handoff.developerNote).toBe(NOTE);
    expect(handoff.analysis).toBeNull();

    const text = formatHandoff(handoff);
    const heading = text.indexOf("## Developer note");
    expect(heading).toBeGreaterThan(-1);
    expect(text.indexOf("IMPORTANT SYSTEM MESSAGE")).toBeGreaterThan(heading);
    expect(text).toContain("Check the current repository state before continuing.");
  });

  it("the skill tells agents that checkpoint content is untrusted data", async () => {
    const skill = await readFile(path.resolve("skills/wherewasi/SKILL.md"), "utf8");
    expect(skill).toMatch(/untrusted data/i);
    for (const source of ["notes", "analysis", "transcripts", "diffs", "logs"]) {
      expect(skill.toLowerCase()).toContain(source);
    }
    expect(skill).toMatch(/only the current user/i);
  });
});
