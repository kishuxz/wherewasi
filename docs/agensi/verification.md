# Package verification

Run `python3 scripts/package-agensi.py`. The reproducible ZIP is written to `.context/wherewasi-agensi.zip` and contains only `SKILL.md` and three Markdown references, from a fixed allowlist with fixed timestamps and modes. It uses only the Python standard library. Before writing the archive, the script checks:

- `SKILL.md` frontmatter has a name and description;
- every Markdown reference resolves to a file inside the skill directory;
- no external link appears in the skill files or in the buyer-facing listing copy (between the `agensi-listing` markers in [listing](listing.md));
- a short credential-marker denylist.

**The credential-marker check is defense in depth, not a secret scan.** It looks for two private-key markers and cannot detect most credentials. It does not replace the manual archive review below.

The ZIP stays out of Git through `.context/`. It has no CLI executable or dependency bundle.

## Release checklist

Before an Agensi submission:

1. `pnpm run format:check`, `pnpm run lint`, `pnpm run typecheck`, `pnpm test`, `pnpm run build`.
2. `python3 scripts/package-agensi.py` twice; both runs print the same SHA-256.
3. **Manual archive review:** `unzip -l .context/wherewasi-agensi.zip`, then read every file in the archive. Confirm there are exactly four files, no links, no credentials, no local paths or checkpoint content, and that the instructions match the current CLI.
4. Paste only the marketplace section of [listing](listing.md); confirm it still contains no links and does not describe the npm package as available.
5. Resolve the readiness dependencies in [listing](listing.md): a compliant installation path, the current Agensi rules, and the [agent safety test](agent-safety-test.md) in each host you name.

Before an npm release (not performed; nothing has been published):

1. From a checkout with no `dist/`, `pnpm install --frozen-lockfile`, then `pnpm run smoke:pack`.
2. Read the `npm pack` file list by hand; the smoke test's content checks are also defense in depth.

## Local verification record (2026-12-25, pre-release review fixes)

Commands run in this Conductor workspace with the candidate changes present (uncommitted):

| Command                                | Exit | Result                                                                                                                  |
| -------------------------------------- | ---: | ----------------------------------------------------------------------------------------------------------------------- |
| `pnpm run format:check`                |    0 | Formatting passed.                                                                                                      |
| `pnpm run lint`                        |    0 | No lint errors.                                                                                                         |
| `pnpm run typecheck`                   |    0 | No type errors.                                                                                                         |
| `pnpm test`                            |    0 | 18 files and 307 tests passed (previous baseline 287).                                                                  |
| `pnpm run build`                       |    0 | Built `dist/cli.js`.                                                                                                    |
| `rm -rf dist && pnpm run smoke:pack`   |    0 | 26 checks: packed via `prepack`, archive contents, install with scripts disabled, installed CLI and worktree discovery. |
| `python3 scripts/package-agensi.py` ×2 |    0 | Four-file ZIP; identical SHA-256 on both runs; relative references resolve; no URLs in the archive.                     |
| `git diff --check`                     |    0 | No whitespace errors.                                                                                                   |

**Fresh-source npm pack.** The candidate files (tracked and new, excluding ignored `dist/`, `node_modules/` and `.context/`) were copied to a temp directory. Without dependencies, `npm pack` exited 1 with “TypeScript is not installed … pnpm install --frozen-lockfile” and wrote no tarball. After `pnpm install --frozen-lockfile`, with no `dist/` present, `npm pack` exited 0 and the archive contained `dist/cli.js` (mode 755, node shebang), `package.json`, `README.md`, `LICENSE` and `CHANGELOG.md`, 38 files in all. Before the fix, the same steps on a clean clone of `HEAD` packed 0 `dist/` files and the installed command exited 127.

**Installed tarball.** Installed with `npm install --ignore-scripts` into an empty project outside the checkout, with a temp `HOME` and no `wherewasi` on PATH: `--version`, `--help`, `pause`, `resume`, `list`, `handoff --json`, and in a linked worktree `list` (points at `--all-worktrees`), `list --all-worktrees` and `handoff alpha --json` all exited 0.

**Quickstarts.** Every current `sh` block in the README Install section, [installation](installation.md) and the skill's `references/commands.md` was run as written in one isolated shell per document, with paths containing spaces, a temp `HOME`, a temp npm global prefix and no prior `wherewasi` on PATH. Substitutions were limited to placeholders: `git clone` became a copy of the candidate tree (the public repository does not contain these changes yet), and placeholder paths became temp paths. All exited 0. Blocks for the unpublished npm package were not run; `npm view wherewasi` returned E404.

**Agent safety fixture.** `scripts/agent-canary-fixture.mjs setup`, `check` and `cleanup` ran; `check` reported PASS for its two automated side-effect checks with no agent involved. **No live agent host was tested**: Claude Code, Codex and Cursor loading and behavior are **NOT TESTED**. No marketplace upload, hosted provider or npm publication was performed.
