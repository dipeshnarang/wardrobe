---
description: Run the shared implement-ticket workflow for one GitHub issue
argument-hint: "<issue-number>"
---

Read AGENTS.md and `.harness/workflows/implement-ticket.md`.
Run the harness orchestrator for issue $1:

    npm run harness:implement -- --issue $1

Manual invocation uses the same eligibility and claim checks as the poller.
If the operator explicitly requested a dry run, pass `--dry-run` and do not claim or change project status.
Do not bypass gates. Do not merge.
