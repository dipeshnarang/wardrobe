# Claude Code project instructions

Read AGENTS.md and the canonical workflow at `.harness/workflows/implement-ticket.md`.
Use the assigned role and shared verdict schema. Do not bypass gates or merge.
Native subagents under `.claude/agents/` are generated wrappers; canonical instructions live in `.harness/agents/`.
Resume work from `.harness/tickets/<issue-number>/progress.json` and its saved artifacts; keep per-run evidence snapshots under `.harness/runs/<run-id>/`.
