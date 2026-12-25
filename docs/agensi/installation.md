# Local installation and quickstart

The Agensi ZIP delivers skill text only. It does not install the CLI or npm dependencies, start MCP or make scripts executable. The npm package is **not published yet**. Node.js 20+ is required for every path below.

Every command block below was run as written in an isolated directory whose paths contained spaces, with a throwaway `HOME` and no `wherewasi` on PATH (see [verification](verification.md)).

## A. Run from a source checkout

Needs Git and pnpm. Builds once; nothing is installed globally.

```sh
git clone https://github.com/kishuxz/wherewasi.git
cd wherewasi
pnpm install --frozen-lockfile
pnpm build
export WHEREWASI_CLI="$PWD/dist/cli.js"
node "$WHEREWASI_CLI" --version
```

`WHEREWASI_CLI` holds the absolute path to the built CLI. Always quote it: a checkout path may contain spaces. In a new shell, set it again to the checkout's absolute path:

```sh
export WHEREWASI_CLI="/absolute/path/to/wherewasi/dist/cli.js"
```

Then work from your own repository, not from the WhereWasI checkout:

```sh
cd "/path/to/your project"
node "$WHEREWASI_CLI" pause --local-only --no-session --tag login-fix "Investigating login refresh; next inspect token expiry"
node "$WHEREWASI_CLI" list --all-worktrees
node "$WHEREWASI_CLI" handoff login-fix --json
```

## B. Install a local tarball as the `wherewasi` command

From the checkout after `pnpm install --frozen-lockfile`. `npm pack` runs the build itself and refuses to pack if the build tools are missing or the output is incomplete. `--ignore-scripts` is safe: the package has no install-time scripts and needs no compilation on install.

```sh
cd "/absolute/path/to/wherewasi"
PACK_DIR="$(mktemp -d)"
npm pack --pack-destination "$PACK_DIR"
npm install --global --ignore-scripts "$PACK_DIR"/wherewasi-*.tgz
wherewasi --version
```

```sh
cd "/path/to/your project"
wherewasi pause --local-only --no-session --tag login-fix "Investigating login refresh; next inspect token expiry"
wherewasi list --all-worktrees
wherewasi handoff login-fix --json
```

Remove it with `npm uninstall --global wherewasi`.

## C. From npm — pending publication

Not available yet; `npm install wherewasi` currently fails. After the first release:

```sh
npm install --global wherewasi
```

## Load the skill

Load the packaged skill in an agent that can run terminal commands. It uses `wherewasi` when that command is on PATH and otherwise asks for the path to `dist/cli.js`. It needs the checkpoint store on the same machine. Optional local MCP setup is documented in the repository README. Claude Code, Codex and Cursor host loading was not tested as part of this package.
