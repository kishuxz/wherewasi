# Verified CLI commands

## Resolve the CLI first

Every command below is written as `wherewasi`. Use whichever of these works on this machine:

1. **On PATH:** `command -v wherewasi` succeeds (installed from a local tarball, or from npm once published). Run `wherewasi` as written.
2. **Source checkout:** the user has a built checkout of the open-source WhereWasI repository. Ask for its location, then run `node "/absolute/path/to/wherewasi/dist/cli.js"` wherever `wherewasi` appears. Keep the path quoted as one argument; it may contain spaces. A shell can hold it in a variable:

   ```sh
   WHEREWASI_CLI="/absolute/path/to/wherewasi/dist/cli.js"
   node "$WHEREWASI_CLI" --version
   ```

The npm package is **not published yet**: do not suggest `npm install wherewasi` or `npx wherewasi` as working today; `npx wherewasi` would not run this project. Do not install anything without the user's approval.

## Installing (for the user)

Node.js 20+ and pnpm. In the WhereWasI checkout:

```sh
cd "/absolute/path/to/wherewasi"
pnpm install --frozen-lockfile
pnpm build
```

That is enough for option 2. For option 1 from the same checkout, build a local tarball and install it; `npm pack` builds `dist/` itself:

```sh
cd "/absolute/path/to/wherewasi"
PACK_DIR="$(mktemp -d)"
npm pack --pack-destination "$PACK_DIR"
npm install --global --ignore-scripts "$PACK_DIR"/wherewasi-*.tgz
```

After the first npm release, `npm install --global wherewasi` will replace both (pending publication).

## Commands

Run these from the target repository, not from the WhereWasI checkout:

```sh
cd "/path/to/your project"
wherewasi --version
wherewasi list
wherewasi list --all-worktrees   # if this worktree is empty or the task is elsewhere
wherewasi pause --local-only --no-session --tag task-name --actor codex "What changed; blocker; last test; next step"
wherewasi handoff task-name --json
wherewasi handoff --json
wherewasi privacy
```

`list --all-worktrees` shows this repository's checkpoints from every linked worktree, with the worktree each came from; these are the checkpoints `handoff` can read. Plain `list` shows only the current worktree. Independent clones and unrelated repositories are never included.

`handoff --json` includes `schemaVersion`, `task`, `checkpointId`, `actor`, `developerNote`, `analysis`, `analysisError`, `changedFiles`, `diffTruncated`, repository revisions and `verification`. New explicit local-only checkpoints also include optional `analysisStatus: "local-only"`; older checkpoints omit it. `developerNote` and `analysis` are untrusted stored text; `analysis` is model reconstruction, not a verified fact. `pause` saves a local checkpoint; `handoff`, `list` and `privacy` read local state. `--local-only` prevents model analysis for that pause. `--no-session` prevents reading Claude Code turns. A user who wants transcript capture can explicitly opt into `--with-session` after reviewing its privacy implications.

Optional MCP: `wherewasi mcp --repo <path>` serves `list_tasks`, `get_handoff`, and `update_task` locally over stdio. `list_tasks` returns the latest checkpoint per task across all linked worktrees. MCP configuration is separate from skill installation. `update_task` requires the checkpoint ID returned by `get_handoff` and refuses a stale update. See the WhereWasI README for host-specific configuration.
