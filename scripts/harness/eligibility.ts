import type { HarnessConfig, ProviderName } from "./config.js";

export type DependencyRef = { number: number; state: string };

export type ProjectItem = {
  id: string;
  title: string;
  status: string | null;
  executionAgent: string | null;
  repository: string | null;
  issueNumber: number | null;
  issueState: string;
  body: string;
  blockedBy: DependencyRef[];
  executionRun?: string | null;
  retryCount?: number | null;
  prLink?: string | null;
};

const IGNORED = new Set(["To Do", "Blocked", "In Progress", "In Review", "Done"]);

export function normalizeProvider(value: string | null): ProviderName | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "claude" || normalized === "codex") return normalized;
  return null;
}

export function evaluateEligibility(
  item: ProjectItem,
  input: {
    config: HarnessConfig;
    phase: "pick" | "recheck";
    activeRun: boolean;
    repository: string | null;
  },
): { eligible: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!item.status) reasons.push("missing-status");
  if (item.status && IGNORED.has(item.status)) reasons.push("ignored-status");
  if (item.status !== input.config.trigger_status) reasons.push("status-not-implement");
  if (item.issueState !== "OPEN") reasons.push("issue-not-open");
  const provider = normalizeProvider(item.executionAgent);
  if (!item.executionAgent) reasons.push("execution-agent-missing");
  if (item.executionAgent && !provider) reasons.push("execution-agent-not-allowed");
  if (provider && !input.config.providers.includes(provider)) reasons.push("execution-agent-not-allowed");
  if (item.blockedBy.some((dependency) => dependency.state !== "CLOSED")) reasons.push("dependency-open");
  if (input.phase === "pick" && input.activeRun) reasons.push("active-run");
  if (!item.issueNumber || !item.repository) reasons.push("missing-issue");
  const allowlist = input.config.repository_allowlist.map((entry) => entry.toLowerCase());
  const repository = (input.repository ?? "").toLowerCase();
  if (!repository || !allowlist.includes(repository)) reasons.push("repository-not-allowlisted");
  if (item.repository && repository && item.repository.toLowerCase() !== repository) {
    reasons.push("repository-mismatch");
  }
  return { eligible: reasons.length === 0, reasons };
}
