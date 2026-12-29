# Implement ticket workflow

1. Poll GitHub Projects for Status=Implement and Execution Agent=Claude or Codex.
2. Check dependencies, active run, permissions and repository allowlist.
3. Acquire a durable unique claim keyed by project item ID. Re-read eligibility.
4. Move to In Progress; create a run ID and create or reuse the ticket's isolated branch/worktree. On reuse, checkpoint any uncommitted ticket work, then merge the freshly fetched configured base branch before agents read policy or continue implementation. If this merge conflicts, preserve the checkpoint and block with the conflict details.
5. Read `.harness/tickets/<issue-number>/progress.json` and saved artifacts. Skip gates recorded as passed; resume the first incomplete gate with its saved reviewer feedback. Seed this directory from the latest matching run artifacts when migrating an existing ticket.
6. Run spec-agent -> spec-reviewer. FAIL returns to spec-agent (max 2 retries).
7. Run planner -> plan-reviewer. FAIL returns to planner (max 2 retries).
8. Run maker -> test-writer -> test-checker -> code-checker -> security-reviewer.
9. Failed implementation gates return to maker/test-writer as appropriate, max 2 retries.
10. Run deterministic lint, typecheck, tests, coverage, build and security checks independently.
11. Only after all gates pass, run pr-agent and create a draft PR.
12. Move ticket to In Review; record run ID, branch, PR and evidence.
13. On unrecoverable failure, move to Blocked, retain the ticket worktree and artifacts for resume, and post a sanitized report.
14. On human merge, move to Done; release claim and retain audit metadata.

Never auto-merge. Do not pick To Do, Blocked, In Progress, In Review or Done tickets.

Manual invocation uses the same eligibility and claim checks. `--dry-run` reports the decision and does not claim, change status, or open a pull request. Moving a Blocked ticket back to Implement starts a new run ID and resumes from saved per-ticket progress; it does not restart passed gates.

Ticket worktrees are full Git checkouts so the app, harness policy, scripts, lockfile, and deterministic checks stay available together. They are not app-only source directories. The per-ticket branch contains the ticket's app and harness changes; merging the latest base branch on every reuse refreshes repository rules and tooling.
