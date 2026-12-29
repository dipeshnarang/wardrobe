import fs from "node:fs";
import path from "node:path";
import type { HarnessConfig } from "./config.js";
import { changedLineCoverage, meetsExclusiveThreshold } from "./diff-coverage.js";
import { redact } from "./redact.js";
import { runProcess, type ProcessOptions } from "./process.js";

export type CheckResult = {
  name: string;
  command: string[];
  passed: boolean;
  exitCode: number;
  summary: string;
  environmental?: boolean;
};

export type VerificationResult = {
  passed: boolean;
  checks: CheckResult[];
  coverage: { lines: number | null; branches: number | null; changedLines: number | null; changedTotal: number | null };
};

const COMMANDS: [string, string[]][] = [
  ["lint", ["run", "lint"]],
  ["typecheck", ["run", "typecheck"]],
  ["tests", ["test"]],
  ["coverage", ["run", "test:coverage"]],
  ["build", ["run", "build"]],
  ["security", ["run", "security"]],
];

type Runner = typeof runProcess;

function pct(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isRegistryUnavailable(output: string): boolean {
  return /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|network is unreachable|could not resolve host|registry\.npmjs\.org/i.test(output);
}

export async function runVerification(
  config: HarnessConfig,
  input: { cwd: string; runDirectory: string; baseRef: string; runner?: Runner },
): Promise<VerificationResult> {
  const runner = input.runner ?? runProcess;
  const checks: CheckResult[] = [];
  const options: ProcessOptions = { cwd: input.cwd, timeoutMs: 10 * 60_000, maxOutputBytes: config.max_process_output_bytes };
  for (const [name, command] of COMMANDS) {
    const result = await runner("npm", command, options);
    const timedOut = result.timedOut === true;
    const outputExceeded = result.outputExceeded === true;
    const passed = result.code === 0 && !timedOut && !outputExceeded;
    const summary = timedOut
      ? "command timed out"
      : outputExceeded
        ? "command output exceeded the configured limit"
        : redact(`${result.stdout}\n${result.stderr}`).trim().slice(-6000);
    const environmental = name === "security" && !passed && isRegistryUnavailable(summary);
    checks.push({ name, command: ["npm", ...command], passed, exitCode: result.code, summary, ...(environmental ? { environmental: true } : {}) });
  }

  let lines: number | null = null;
  let branches: number | null = null;
  let changedLines: number | null = null;
  let changedTotal: number | null = null;
  const summaryFile = path.join(input.cwd, "coverage", "coverage-summary.json");
  const lcovFile = path.join(input.cwd, "coverage", "lcov.info");
  if (fs.existsSync(summaryFile)) {
    try {
      const summary = JSON.parse(fs.readFileSync(summaryFile, "utf8")) as Record<string, { lines?: { pct?: number }; branches?: { pct?: number } }>;
      const total = summary.total;
      lines = pct(total?.lines?.pct);
      branches = pct(total?.branches?.pct);
    } catch {
      checks.push({ name: "coverage-summary", command: [], passed: false, exitCode: 1, summary: "coverage summary is invalid JSON" });
    }
  }
  if (lines === null || !meetsExclusiveThreshold(lines, 100, config.coverage.overall_lines_min_exclusive)) {
    checks.push({ name: "overall-line-coverage", command: [], passed: false, exitCode: 1, summary: `line coverage ${lines ?? "unavailable"}% must be > ${config.coverage.overall_lines_min_exclusive}%` });
  }
  if (branches === null || !meetsExclusiveThreshold(branches, 100, config.coverage.overall_branches_min_exclusive)) {
    checks.push({ name: "overall-branch-coverage", command: [], passed: false, exitCode: 1, summary: `branch coverage ${branches ?? "unavailable"}% must be > ${config.coverage.overall_branches_min_exclusive}%` });
  }
  if (fs.existsSync(lcovFile)) {
    const diffArgs = ["diff", "--cached", "--unified=0", input.baseRef];
    const diff = await runner("git", diffArgs, options);
    if (diff.code === 0) {
      const changed = changedLineCoverage(diff.stdout, fs.readFileSync(lcovFile, "utf8"));
      changedLines = changed.total === 0 ? null : (changed.covered / changed.total) * 100;
      changedTotal = changed.total;
      checks.push({
        name: "changed-line-coverage",
        command: ["git", ...diffArgs],
        passed: changed.total === 0 || (changedLines !== null && changedLines > config.coverage.changed_lines_min_exclusive),
        exitCode: changed.total === 0 || (changedLines !== null && changedLines > config.coverage.changed_lines_min_exclusive) ? 0 : 1,
        summary: changed.total === 0
          ? "not applicable; no measured production source lines changed"
          : `changed source lines covered: ${changed.covered}/${changed.total} (${changedLines?.toFixed(2) ?? "unavailable"}%), required > ${config.coverage.changed_lines_min_exclusive}%`,
      });
    } else {
      checks.push({ name: "changed-line-coverage", command: ["git", ...diffArgs], passed: false, exitCode: diff.code, summary: redact(diff.stderr || "could not diff against base branch") });
    }
  } else {
    checks.push({ name: "changed-line-coverage", command: [], passed: false, exitCode: 1, summary: "coverage/lcov.info is missing" });
  }
  const result: VerificationResult = {
    passed: checks.every((check) => check.passed),
    checks,
    coverage: { lines, branches, changedLines, changedTotal },
  };
  fs.mkdirSync(input.runDirectory, { recursive: true });
  fs.writeFileSync(path.join(input.runDirectory, "verification.json"), `${JSON.stringify(result, null, 2)}\n`);
  fs.writeFileSync(path.join(input.runDirectory, "verification.md"), [
    `# Deterministic verification: ${result.passed ? "PASS" : "FAIL"}`,
    "",
    `Coverage: lines ${lines ?? "unavailable"}%, branches ${branches ?? "unavailable"}%, changed lines ${changedLines?.toFixed(2) ?? "unavailable"}% (${changedTotal ?? 0} measured).`,
    "",
    ...checks.map((check) => `- ${check.passed ? "PASS" : check.environmental ? "BLOCKED (environment)" : "FAIL"} ${check.name}: ${check.summary || "ok"}`),
    "",
  ].join("\n"));
  return result;
}

export function verifyLocalConfig(config: HarnessConfig, root: string): string[] {
  const errors: string[] = [];
  for (const file of [
    "AGENTS.md",
    ".harness/workflows/implement-ticket.md",
    ".harness/schemas/verdict.schema.json",
    "scripts/harness/cli.ts",
    "package-lock.json",
  ]) {
    if (!fs.existsSync(path.join(root, file))) errors.push(`missing ${file}`);
  }
  if (config.pr.auto_merge || !config.pr.draft) errors.push("PR policy must keep drafts enabled and auto-merge disabled");
  if (!config.repository_allowlist.includes(`${config.github.owner}/${config.github.repository}`)) errors.push("configured repository is not allowlisted");
  return errors;
}
