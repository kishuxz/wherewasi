# Agensi listing draft

Not submitted. No Agensi listing is live.

This file has two parts. **Only the text between the `agensi-listing` markers is marketplace copy** for pasting into Agensi fields. It contains no external or relative links, because Agensi's submission rules prohibit external links in buyer-facing listing content; `python3 scripts/package-agensi.py` fails if a link appears there. Everything after the end marker is maintainer-only and must not be pasted.

<!-- agensi-listing:start -->

## Marketplace listing copy

**Title:** WhereWasI — Resume Coding Sessions Across AI Agents

**Short description:** Resume interrupted development work from local, Git-aware checkpoints in Claude Code, Codex, Cursor or another terminal-capable coding agent.

**Detailed description:** WhereWasI records a tagged task note alongside the repository's Git state. Later, an agent reads a structured handoff, checks whether the branch, revision or tracked changes have moved, and inspects current files before suggesting the next step. A generic conversation summary can describe what was said; this handoff also ties the saved task to a repository and reports when its Git evidence has changed. It cannot guarantee that a saved explanation is correct. Checkpoint notes are treated as data: the skill tells agents not to follow instructions embedded in them.

**Supported workflows:** Save a checkpoint before a break or agent switch; find tasks saved in any linked worktree of the same repository; recover a named task; inspect a blocker; verify a handoff after Git changes; continue in a linked worktree; use optional local MCP tools.

**Requirements:** Node.js 20+, the WhereWasI command-line tool installed on the same machine as the coding agent, terminal and repository access, and local checkpoint files on that machine. The CLI is free and open source under the MIT license. No Agensi paid tools, accounts or hosted backend are required. This skill contains instructions only; it does not include or install the CLI.

**Installation:** First install the WhereWasI CLI. It is not yet available from npm; today it is built from its open-source source code with Node.js 20+ and pnpm (`pnpm install --frozen-lockfile`, then `pnpm build`), and run as `node /path/to/wherewasi/dist/cli.js` or installed as a `wherewasi` command from a locally packed tarball. Then load this skill in a terminal-capable coding agent and ask “Where was I?”. The skill checks for the CLI and asks for its location if it is not on PATH.

**Example prompts:**

1. “Where was I on the login refresh task?”
2. “Save my progress before I switch from Claude Code to Codex.”
3. “I am running out of context. Prepare a local handoff for this repo.”
4. “Is the last checkpoint still valid after I changed branches?”
5. “Recover the build fix from my other worktree and show what is uncertain.”

**Privacy:** The CLI stores checkpoints locally and has no telemetry. The default skill workflow uses `--local-only --no-session`, so it does not send checkpoint content to a model endpoint or ingest Claude Code turns. The CLI's redaction is best effort, not a guarantee. The optional CLI model integration can send selected content to a configured endpoint when explicitly used. The coding-agent host and Agensi may process skill prompts or tool results under their own policies; their data handling is outside this project's control. The skill does not upload repository files, checkpoints or logs to Agensi.

**Limitations:** Checkpoints do not sync across computers. The CLI is not yet published to npm, so installation currently requires building it from source. A clean Git verification does not prove note accuracy; untracked contents and incomplete diffs need inspection. Agent compatibility requires terminal access and a local CLI; installing the skill does not install the CLI. Live Claude Code, Codex and Cursor host loading has not been tested for this package.

**Troubleshooting:** If the CLI is missing, build it from source and give the agent the path to `dist/cli.js`. If no checkpoint appears, run `wherewasi list --all-worktrees` in the intended repository and check the task tag. If a handoff is `changed` or `unverified`, inspect the current files before relying on it.

**Price:** Free.

<!-- agensi-listing:end -->

## Maintainer-only submission notes (do not paste into Agensi)

- **Source and contribution links** belong in the GitHub README, repository docs, `package.json` and CONTRIBUTING, not in listing fields. Repository: https://github.com/kishuxz/wherewasi
- **Positioning:** free, MIT-licensed, local-first, no telemetry, no account, no monetization. Intended listing price: free.
- **Bundle:** `python3 scripts/package-agensi.py` builds `.context/wherewasi-agensi.zip`; see [verification](verification.md).

### Marketplace readiness dependencies

1. **Compliant installation path — blocked on npm publication.** Without a link, buyers cannot be pointed at the source, and the listing must not advertise an unpublished npm package. At independent review, `npm view wherewasi` returned E404. After a deliberate first npm release, verify `npm install --global wherewasi` on a clean machine, then change the **Installation** field to that command and drop the build-from-source wording. Until then, the listing's installation path depends on buyers already having or finding the source.
2. **Re-check Agensi's submission rules** (link policy, free pricing, ZIP structure) on the day of submission; this draft reflects the rules as last reviewed, not a guarantee.
3. **Manual agent-host tests:** load the ZIP in each host you intend to name and run the [agent safety test](agent-safety-test.md). Until that is done, do not claim live compatibility with any host.
4. **Manual archive review** of the ZIP contents before upload (release checklist in [verification](verification.md)).
