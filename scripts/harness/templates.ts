import fs from "node:fs";
import path from "node:path";
import { harnessDir, packageRoot } from "./paths.js";

const TEMPLATE_FIELDS: Record<string, string[]> = {
  "spec.md": [
    "issue_and_objective",
    "acceptance_criteria",
    "in_scope",
    "out_of_scope",
    "affected_files",
    "data_ownership_privacy",
    "edge_cases",
    "test_scenarios",
    "open_questions",
  ],
  "plan.md": ["requirement_mapping", "ordered_steps", "migrations", "tests", "risks", "scope_exclusions"],
  "review.md": ["role", "verdict", "evidence", "blocking_findings", "non_blocking_findings", "required_corrections"],
  "pr.md": [
    "issue_number",
    "changes",
    "acceptance_criteria",
    "tests_and_coverage",
    "security_review",
    "known_limitations",
    "human_review_notes",
  ],
};

export function renderTemplate(name: string, fields: Record<string, string>, root = packageRoot()): string {
  const required = TEMPLATE_FIELDS[name];
  if (!required) throw new Error(`unknown template ${name}`);
  for (const key of required) {
    const value = fields[key];
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(`template ${name} is missing ${key}`);
    }
  }
  const file = path.join(harnessDir(root), "templates", name);
  let body = fs.readFileSync(file, "utf8");
  for (const [key, value] of Object.entries(fields)) {
    body = body.replaceAll(`{{${key}}}`, value);
  }
  if (body.includes("{{")) {
    throw new Error(`template ${name} has unresolved fields`);
  }
  return body;
}

export function assertPrBody(body: string, issueNumber: number): string[] {
  const missing: string[] = [];
  if (!body.includes(`Closes #${issueNumber}`)) missing.push("Closes");
  for (const heading of [
    "## Changes",
    "## Acceptance criteria mapping",
    "## Tests and coverage",
    "## Security review",
    "## Known limitations",
    "## Human review checklist",
  ]) {
    if (!body.includes(heading)) missing.push(heading);
  }
  return missing;
}
