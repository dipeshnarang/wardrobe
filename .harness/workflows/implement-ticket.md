# Implement ticket workflow

1. Poll GitHub Projects for Status=Implement and Execution Agent=Claude or Codex.
2. Check dependencies, active run, permissions and repository allowlist.
3. Acquire a durable unique claim keyed by project item ID. Re-read eligibility.
4. Move to In Progress; create run ID and isolated branch/worktree.
5. Run spec-agent -> spec-reviewer. FAIL returns to spec-agent (max 2 retries).
6. Run planner -> plan-reviewer. FAIL returns to planner (max 2 retries).
7. Run maker -> test-writer -> test-checker -> code-checker -> security-reviewer.
8. Failed implementation gates return to maker/test-writer as appropriate, max 2 retries.
9. Run deterministic lint, typecheck, tests, coverage, build and security checks independently.
10. Only after all gates pass, run pr-agent and create a draft PR.
11. Move ticket to In Review; record run ID, branch, PR and evidence.
12. On unrecoverable failure, move to Blocked and post a sanitized report.
13. On human merge, move to Done; release claim and retain audit metadata.

Never auto-merge. Do not pick To Do, Blocked, In Progress, In Review or Done tickets.

Manual invocation uses the same eligibility and claim checks. `--dry-run` reports the decision and does not claim, change status, or open a pull request.
