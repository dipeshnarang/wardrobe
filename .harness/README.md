# AI engineering harness operations

## Requirements

- Node.js 24.12.0 (the `node:sqlite` claim store requires Node.js 22 or newer).
- GitHub CLI authenticated as the configured project owner, with the `project` OAuth scope.
- The exact Claude Code and Codex CLI versions recorded in `.harness/config.yml`.
- A clean committed clone of `dipeshnarang/wardrobe`, with the configured base branch available from `origin`.

Run `npm ci`, then `npm run harness:verify -- --providers` and `npm run harness:verify-project` before enabling the poller. Provider credentials stay in their respective CLI profiles. The harness filters the provider environment and never passes the GitHub CLI token to a provider.

## Run modes

```sh
# Report eligibility without claiming, changing a project field, or starting a provider
npm run harness:implement -- --issue 12 --dry-run
npm run harness:poll -- --once --dry-run

# Start the foreground poller (60 second default)
npm run harness:poll

# Poll once and run at most one eligible issue
npm run harness:poll -- --once

# Recover expired same-host runs after verifying their process is no longer present
npm run harness:recover -- --confirm-inactive

# Move In Review items to Done after the linked PR is merged
npm run harness:sync-merged

# Check that the base branch requires approval and CI checks
npm run harness:protect
```

The poller only picks open issues already in Project #1 when Status is `Implement`, Execution Agent is `Claude` or `Codex`, dependencies are closed, the repository is allowlisted, no active claim exists, and configured concurrency is available. `To Do` is not an execution trigger. `Ctrl+C` or SIGTERM stops the poll loop cleanly.

Run the poller under a user-managed service manager on the intended ThinkPad. Do not run it in the wardrobe photo worker process. Keep `.harness/state.sqlite` on persistent local storage and back it up with the rest of the harness operational state. Do not put provider tokens, GitHub tokens, production application secrets, or photos in the repository or issue artifacts.

## GitHub Project

Project #1 has the six status options and the `Execution Agent`, `Priority`, `Size`, `Phase`, `Area`, `Execution Run`, `Retry Count`, and `PR Link / failure summary` fields. It also has Board by Status, AI Ready, Active Runs, Review Queue, Blocked, Roadmap by Phase, and My Tickets views. The Roadmap by Phase view is a table; GitHub's current view mutation API does not expose grouping controls, so group it by Phase in the UI if desired.

For the scheduled merged-PR sync workflow, add a repository secret named `HARNESS_GH_TOKEN` for the `dipeshnarang` account with the minimum repository and Projects permissions needed to read PRs and update Project #1. Never paste that token into chat or commit it. The workflow runs on merged PRs and on a ten minute schedule.

## Failure and recovery

Canonical artifacts and `progress.json` are stored in `.harness/tickets/<issue-number>/`; each run also writes a snapshot to `.harness/runs/<run-id>/`. The harness creates or reuses one isolated worktree and branch per ticket. When a Blocked ticket is moved back to Implement, it reads the checkpoint, skips passed gates, and resumes the incomplete gate with saved feedback. Failed worktrees remain available for resume; completed worktrees are removed after the draft PR is recorded. Claims are stored in `.harness/state.sqlite`. Recovery requires `--confirm-inactive`; same-host live PIDs are always deferred, and the operator must verify workers on other hosts are stopped before confirming. Inspect and resolve stale claims before retrying.

Harness-created PRs are always drafts. The harness never merges or closes issues. `npm run harness:protect` checks for at least one required review and one required status check; it does not silently change repository protection settings.
