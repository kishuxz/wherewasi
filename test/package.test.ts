import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const execFileAsync = promisify(execFile);
const CHECK = path.resolve("scripts/check-package.mjs");

/**
 * `npm pack` on a fresh checkout used to succeed with no dist/ in the tarball,
 * installing a package whose command did not exist. These pin the guard.
 */
describe("npm packaging guard", () => {
  const cleanups: string[] = [];
  afterEach(async () => {
    for (const dir of cleanups.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  async function fakePackage(opts: { dist?: boolean; executable?: boolean; modules?: string[] }) {
    const root = await mkdtemp(path.join(tmpdir(), "wherewasi-pkg-"));
    cleanups.push(root);
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ name: "fake", bin: { fake: "dist/cli.js" } }),
    );
    await mkdir(path.join(root, "src", "nested"), { recursive: true });
    await writeFile(path.join(root, "src", "cli.ts"), "");
    await writeFile(path.join(root, "src", "nested", "util.ts"), "");
    await writeFile(path.join(root, "src", "types.d.ts"), "");
    if (opts.dist) {
      await mkdir(path.join(root, "dist", "nested"), { recursive: true });
      await writeFile(path.join(root, "dist", "cli.js"), "#!/usr/bin/env node\n");
      await chmod(path.join(root, "dist", "cli.js"), opts.executable === false ? 0o644 : 0o755);
      for (const module of opts.modules ?? ["nested/util.js"]) {
        await writeFile(path.join(root, "dist", module), "");
      }
    }
    return root;
  }

  const check = (root: string, ...args: string[]) =>
    execFileAsync(process.execPath, [CHECK, "--root", root, ...args]);

  it("fails clearly when the build tools are not installed", async () => {
    const root = await fakePackage({});
    await expect(check(root, "--tools")).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("pnpm install --frozen-lockfile"),
    });
  });

  it("passes the tools check in this dependency-installed checkout", async () => {
    await expect(check(path.resolve("."), "--tools")).resolves.toBeTruthy();
  });

  it("refuses a package whose bin target was never built", async () => {
    const root = await fakePackage({ dist: false });
    await expect(check(root)).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("dist/cli.js, which does not exist"),
    });
  });

  it.skipIf(process.platform === "win32")("refuses a non-executable bin", async () => {
    const root = await fakePackage({ dist: true, executable: false });
    await expect(check(root)).rejects.toMatchObject({
      stderr: expect.stringContaining("is not executable"),
    });
  });

  it("refuses a partial build missing a compiled module", async () => {
    const root = await fakePackage({ dist: true, modules: [] });
    await expect(check(root)).rejects.toMatchObject({
      stderr: expect.stringContaining(path.join("dist", "nested", "util.js")),
    });
  });

  it("accepts a complete build", async () => {
    const root = await fakePackage({ dist: true });
    await expect(check(root)).resolves.toBeTruthy();
  });

  it("builds and checks on every pack and publish, without a consumer-side build", async () => {
    const pkg = JSON.parse(await readFile("package.json", "utf8"));
    expect(pkg.scripts.prepack).toBe(
      "node scripts/check-package.mjs --tools && npm run build && node scripts/check-package.mjs",
    );
    // publish runs prepack too; a second build here would only repeat it.
    expect(pkg.scripts.prepublishOnly).toBeUndefined();
    for (const hook of ["prepare", "install", "postinstall", "preinstall"]) {
      expect(pkg.scripts[hook]).toBeUndefined();
    }
    expect(pkg.bin).toEqual({ wherewasi: "dist/cli.js" });
    expect(pkg.files).toContain("dist");
    expect(pkg.license).toBe("MIT");
  });
});
