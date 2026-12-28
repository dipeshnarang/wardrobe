import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { harnessDir, packageRoot } from "./paths.js";

export type ProviderName = "claude" | "codex";

export type HarnessConfig = {
  project: string;
  providers: ProviderName[];
  trigger_status: "Implement";
  active_status: "In Progress";
  review_status: "In Review";
  failure_status: "Blocked";
  done_status: "Done";
  max_retries: 2;
  concurrency: 1;
  coverage: {
    overall_lines_min_exclusive: 80;
    overall_branches_min_exclusive: 80;
    changed_lines_min_exclusive: 80;
    baseline_exception: {
      approved: boolean;
      reason: string;
      expires: string;
    };
  };
  security: {
    unresolved_critical: 0;
    unresolved_high: 0;
  };
  pr: {
    draft: true;
    auto_merge: false;
    base_branch: string;
  };
  repository_allowlist: string[];
  fields: {
    status: string;
    execution_agent: string;
  };
  github: {
    owner: string;
    owner_type: "user" | "organization";
    project_number: number;
    repository: string;
  };
  claim: {
    lease_seconds: number;
    heartbeat_seconds: number;
  };
  poll_seconds: number;
  provider_timeout_seconds: number;
  max_process_output_bytes: number;
  state: {
    database: string;
  };
  providers_cli: Record<ProviderName, { command: string; version: string }>;
};

const IGNORED_STATUSES = ["To Do", "Blocked", "In Progress", "In Review", "Done"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expectString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`config.${key} must be a non-empty string`);
  }
  return value;
}

function expectExact<T extends string | number | boolean>(
  record: Record<string, unknown>,
  key: string,
  expected: T,
): T {
  const value = record[key];
  if (value !== expected) {
    throw new Error(`config.${key} must be ${String(expected)}`);
  }
  return expected;
}

export function parseConfig(raw: unknown): HarnessConfig {
  if (!isRecord(raw)) throw new Error("config must be a mapping");
  if (raw.project !== "digital-wardrobe") {
    throw new Error("config.project must be digital-wardrobe");
  }
  if (!Array.isArray(raw.providers) || raw.providers.length !== 2) {
    throw new Error("config.providers must list claude and codex");
  }
  const providers = [...raw.providers].map(String).sort();
  if (providers[0] !== "claude" || providers[1] !== "codex") {
    throw new Error("config.providers must list claude and codex");
  }
  const trigger = expectExact(raw, "trigger_status", "Implement");
  if (IGNORED_STATUSES.includes(trigger)) {
    throw new Error("trigger status is not eligible");
  }
  if (!isRecord(raw.coverage)) throw new Error("config.coverage is required");
  expectExact(raw.coverage, "overall_lines_min_exclusive", 80);
  expectExact(raw.coverage, "overall_branches_min_exclusive", 80);
  expectExact(raw.coverage, "changed_lines_min_exclusive", 80);
  if (!isRecord(raw.coverage.baseline_exception)) {
    throw new Error("config.coverage.baseline_exception is required");
  }
  const exception = raw.coverage.baseline_exception;
  if (typeof exception.approved !== "boolean") {
    throw new Error("config.coverage.baseline_exception.approved must be boolean");
  }
  if (typeof exception.reason !== "string" || typeof exception.expires !== "string") {
    throw new Error("baseline exception reason and expires must be strings");
  }
  if (exception.approved && (exception.reason.trim() === "" || exception.expires.trim() === "")) {
    throw new Error("an approved coverage exception needs a reason and expiry");
  }
  if (exception.approved && Number.isNaN(Date.parse(exception.expires))) {
    throw new Error("coverage exception expiry is not a date");
  }
  if (!isRecord(raw.security)) throw new Error("config.security is required");
  expectExact(raw.security, "unresolved_critical", 0);
  expectExact(raw.security, "unresolved_high", 0);
  if (!isRecord(raw.pr)) throw new Error("config.pr is required");
  expectExact(raw.pr, "draft", true);
  expectExact(raw.pr, "auto_merge", false);
  const baseBranch = expectString(raw.pr, "base_branch");
  if (!Array.isArray(raw.repository_allowlist) || raw.repository_allowlist.some((item) => typeof item !== "string")) {
    throw new Error("config.repository_allowlist must be a string list");
  }
  if (!isRecord(raw.fields)) throw new Error("config.fields is required");
  if (!isRecord(raw.github)) throw new Error("config.github is required");
  const ownerType = raw.github.owner_type;
  if (ownerType !== "user" && ownerType !== "organization") {
    throw new Error("config.github.owner_type must be user or organization");
  }
  if (typeof raw.github.owner !== "string" || typeof raw.github.repository !== "string") {
    throw new Error("config.github.owner and repository must be strings");
  }
  if (typeof raw.github.project_number !== "number" || raw.github.project_number < 0) {
    throw new Error("config.github.project_number must be a non-negative number");
  }
  if (!isRecord(raw.claim)) throw new Error("config.claim is required");
  if (typeof raw.claim.lease_seconds !== "number" || raw.claim.lease_seconds < 30) {
    throw new Error("config.claim.lease_seconds must be at least 30");
  }
  if (typeof raw.claim.heartbeat_seconds !== "number" || raw.claim.heartbeat_seconds < 5) {
    throw new Error("config.claim.heartbeat_seconds must be at least 5");
  }
  if (!isRecord(raw.state) || typeof raw.state.database !== "string" || raw.state.database.trim() === "") {
    throw new Error("config.state.database is required");
  }
  if (typeof raw.poll_seconds !== "number" || raw.poll_seconds < 30 || raw.poll_seconds > 300) {
    throw new Error("config.poll_seconds must be between 30 and 300");
  }
  if (typeof raw.provider_timeout_seconds !== "number" || raw.provider_timeout_seconds < 60) {
    throw new Error("config.provider_timeout_seconds must be at least 60");
  }
  if (typeof raw.max_process_output_bytes !== "number" || raw.max_process_output_bytes < 1024) {
    throw new Error("config.max_process_output_bytes must be at least 1024");
  }
  if (!isRecord(raw.providers_cli)) throw new Error("config.providers_cli is required");
  for (const name of ["claude", "codex"] as const) {
    const cli = raw.providers_cli[name];
    if (!isRecord(cli) || typeof cli.command !== "string" || typeof cli.version !== "string") {
      throw new Error(`config.providers_cli.${name} needs command and version`);
    }
    if (cli.command.trim() === "" || cli.version.trim() === "") {
      throw new Error(`config.providers_cli.${name} is empty`);
    }
  }
  expectExact(raw, "max_retries", 2);
  expectExact(raw, "concurrency", 1);
  const cli = raw.providers_cli as Record<string, { command: string; version: string }>;
  return {
    project: "digital-wardrobe",
    providers: ["claude", "codex"],
    trigger_status: "Implement",
    active_status: expectExact(raw, "active_status", "In Progress"),
    review_status: expectExact(raw, "review_status", "In Review"),
    failure_status: expectExact(raw, "failure_status", "Blocked"),
    done_status: expectExact(raw, "done_status", "Done"),
    max_retries: 2,
    concurrency: 1,
    coverage: {
      overall_lines_min_exclusive: 80,
      overall_branches_min_exclusive: 80,
      changed_lines_min_exclusive: 80,
      baseline_exception: {
        approved: exception.approved,
        reason: exception.reason,
        expires: exception.expires,
      },
    },
    security: { unresolved_critical: 0, unresolved_high: 0 },
    pr: { draft: true, auto_merge: false, base_branch: baseBranch },
    repository_allowlist: raw.repository_allowlist as string[],
    fields: {
      status: expectString(raw.fields, "status"),
      execution_agent: expectString(raw.fields, "execution_agent"),
    },
    github: {
      owner: raw.github.owner,
      owner_type: ownerType,
      project_number: raw.github.project_number,
      repository: raw.github.repository,
    },
    claim: {
      lease_seconds: raw.claim.lease_seconds,
      heartbeat_seconds: raw.claim.heartbeat_seconds,
    },
    poll_seconds: raw.poll_seconds,
    provider_timeout_seconds: raw.provider_timeout_seconds,
    max_process_output_bytes: raw.max_process_output_bytes,
    state: { database: raw.state.database },
    providers_cli: {
      claude: { command: cli.claude.command, version: cli.claude.version },
      codex: { command: cli.codex.command, version: cli.codex.version },
    },
  };
}

export function loadConfig(root = packageRoot()): HarnessConfig {
  const file = path.join(harnessDir(root), "config.yml");
  const parsed = parse(fs.readFileSync(file, "utf8"));
  return parseConfig(parsed);
}

export function assertAutoMergeDisabled(config: HarnessConfig): void {
  if (config.pr.auto_merge !== false || config.pr.draft !== true) {
    throw new Error("pull requests must be drafts and auto-merge must stay off");
  }
}
