import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ARTIFACT_NAME, ROLES, type Role } from "./roles.js";
import type { ProjectItem } from "./eligibility.js";
import { redact } from "./redact.js";

export type TicketProgress = {
  version: 1;
  issueFingerprint: string;
  completedRoles: Role[];
  pendingRole: Role | null;
  pendingFeedback: string | null;
  lastRunId: string | null;
  branch: string | null;
  commitSha: string | null;
  pullRequest: string | null;
};

type SavedVerdict = { role: Role; verdict: "PASS" | "FAIL"; summary: string };

export function ticketFingerprint(item: ProjectItem): string {
  return crypto.createHash("sha256").update(JSON.stringify({ number: item.issueNumber, title: item.title, body: item.body })).digest("hex");
}

function emptyProgress(item: ProjectItem): TicketProgress {
  return {
    version: 1,
    issueFingerprint: ticketFingerprint(item),
    completedRoles: [],
    pendingRole: null,
    pendingFeedback: null,
    lastRunId: null,
    branch: null,
    commitSha: null,
    pullRequest: null,
  };
}

function savedVerdict(file: string): SavedVerdict | null {
  if (!fs.existsSync(file)) return null;
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    if (
      typeof value.role === "string" && ROLES.includes(value.role as Role)
      && (value.verdict === "PASS" || value.verdict === "FAIL")
      && typeof value.summary === "string"
    ) {
      return { role: value.role as Role, verdict: value.verdict, summary: redact(value.summary).slice(0, 4000) };
    }
  } catch {
    return null;
  }
  return null;
}

function priorRoleVerdict(directory: string, role: Role): SavedVerdict | null {
  const output = savedVerdict(path.join(directory, `${role}-codex-output.json`));
  if (output?.role === role) return output;
  const artifact = path.join(directory, ARTIFACT_NAME[role]);
  if (!fs.existsSync(artifact)) return null;
  const content = fs.readFileSync(artifact, "utf8");
  const match = /^## Verdict:\s*(PASS|FAIL)\b[^\n]*$/m.exec(content);
  if (!match) return null;
  return {
    role,
    verdict: match[1] as "PASS" | "FAIL",
    summary: redact(content).slice(0, 4000),
  };
}

function priorRun(root: string, item: ProjectItem): string | null {
  const runsRoot = path.join(root, ".harness", "runs");
  if (!fs.existsSync(runsRoot) || item.issueNumber === null) return null;
  const marker = new RegExp(`Issue #${item.issueNumber}(?:\\D|$)`);
  const candidates = fs.readdirSync(runsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("run_"))
    .map((entry) => path.join(runsRoot, entry.name))
    .filter((directory) => fs.existsSync(path.join(directory, "spec.md")) && marker.test(fs.readFileSync(path.join(directory, "spec.md"), "utf8")))
    .sort((left, right) => fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs);
  return candidates[0] ?? null;
}

function seedFromPriorRun(root: string, item: ProjectItem, target: string): TicketProgress {
  const progress = emptyProgress(item);
  const source = priorRun(root, item);
  if (!source) return progress;

  fs.mkdirSync(target, { recursive: true });
  for (const name of fs.readdirSync(source)) {
    if (!name.endsWith(".md") && !name.endsWith(".json")) continue;
    fs.copyFileSync(path.join(source, name), path.join(target, name));
  }

  const verdicts = new Map<Role, SavedVerdict>();
  for (const role of ROLES) {
    const verdict = priorRoleVerdict(target, role);
    if (verdict) verdicts.set(role, verdict);
  }
  for (const role of ROLES) {
    const verdict = verdicts.get(role);
    if (verdict?.verdict === "PASS") {
      progress.completedRoles.push(role);
    } else if (verdict?.verdict === "FAIL") {
      progress.pendingRole = role;
      progress.pendingFeedback = verdict.summary;
    }
  }
  for (const [reviewer, producer] of [["spec-reviewer", "spec-agent"], ["plan-reviewer", "planner"]] as const) {
    const verdict = verdicts.get(reviewer);
    if (!verdict || verdict.verdict === "PASS") continue;
    progress.completedRoles = progress.completedRoles.filter((role) => role !== producer && role !== reviewer);
    progress.pendingRole = producer;
    progress.pendingFeedback = verdict.summary;
  }
  progress.lastRunId = path.basename(source);
  return progress;
}

export function loadTicketProgress(root: string, directory: string, item: ProjectItem): TicketProgress {
  const file = path.join(directory, "progress.json");
  if (fs.existsSync(file)) {
    try {
      const value = JSON.parse(fs.readFileSync(file, "utf8")) as TicketProgress;
      if (value.version === 1 && value.issueFingerprint === ticketFingerprint(item) && Array.isArray(value.completedRoles)) {
        value.completedRoles = value.completedRoles.filter((role) => ROLES.includes(role));
        value.pendingRole = value.pendingRole && ROLES.includes(value.pendingRole) ? value.pendingRole : null;
        value.pendingFeedback = typeof value.pendingFeedback === "string" ? redact(value.pendingFeedback).slice(0, 4000) : null;
        value.lastRunId = typeof value.lastRunId === "string" ? value.lastRunId : null;
        value.branch = typeof value.branch === "string" ? value.branch : null;
        value.commitSha = typeof value.commitSha === "string" ? value.commitSha : null;
        value.pullRequest = typeof value.pullRequest === "string" ? value.pullRequest : null;
        return value;
      }
    } catch {
      // A malformed checkpoint is treated as an incomplete ticket, not as proof of passed gates.
    }
    fs.rmSync(directory, { recursive: true, force: true });
    return emptyProgress(item);
  }
  return seedFromPriorRun(root, item, directory);
}

export function saveTicketProgress(directory: string, progress: TicketProgress): void {
  fs.mkdirSync(directory, { recursive: true });
  const target = path.join(directory, "progress.json");
  const temporary = `${target}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(progress, null, 2)}\n`);
  fs.renameSync(temporary, target);
}
