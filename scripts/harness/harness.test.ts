import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { parse as parseYaml } from "yaml";
import { ARTIFACT_HEADINGS, retryTarget } from "./roles.js";
import { ClaimStore } from "./claims.js";
import { loadConfig, parseConfig } from "./config.js";
import { evaluateEligibility, type ProjectItem } from "./eligibility.js";
import { GitHubClient } from "./github.js";
import { CliAgentProvider, type AgentInput } from "./providers.js";
import { runProcess, type CommandResult, type ProcessOptions } from "./process.js";
import { redact, redactError } from "./redact.js";
import { parseGitHubRepository, repositoryAllowed } from "./repo-identity.js";
import { assertTransition } from "./transitions.js";
import { assertPrBody, renderTemplate } from "./templates.js";
import { changedLineCoverage, meetsExclusiveThreshold, parseChangedLines, parseLcov } from "./diff-coverage.js";
import { failedVerdict, enforceSecurityPolicy, parseVerdictJson, validateVerdict } from "./verdict.js";
import { writeArtifact, checksumDirectory, missingHeadings } from "./artifacts.js";
import { assertNoForcePush, assertSafeWorktree, WorkspaceManager } from "./workspace.js";
import { runVerification, verifyLocalConfig } from "./verification.js";
import { HarnessOrchestrator } from "./orchestrator.js";

const tempDirs: string[] = [];
function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wardrobe-harness-test-"));
  tempDirs.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of tempDirs.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

const config = loadConfig();

function item(overrides: Partial<ProjectItem> = {}): ProjectItem {
  return {
    id: "PVTI_test",
    title: "Add a testable change",
    status: "Implement",
    executionAgent: "Codex",
    repository: "dipeshnarang/wardrobe",
    issueNumber: 12,
    issueState: "OPEN",
    body: "Acceptance criteria: the change works.",
    blockedBy: [],
    ...overrides,
  };
}

function rawConfig(): Record<string, unknown> {
  return parseYaml(fs.readFileSync(path.join(process.cwd(), ".harness/config.yml"), "utf8")) as Record<string, unknown>;
}

function setNested(raw: Record<string, unknown>, parent: string, key: string, value: unknown): void {
  const nested = raw[parent] as Record<string, unknown>;
  nested[key] = value;
}

function commandResult(output = "", code = 0): CommandResult {
  return { code, stdout: output, stderr: "" };
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function makeRemoteRepo(root: string): { repo: string; remote: string } {
  const remote = path.join(root, "remote.git");
  execFileSync("git", ["init", "--bare", remote], { stdio: "ignore" });
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.email", "harness-test@example.invalid"]);
  git(repo, ["config", "user.name", "Harness Test"]);
  git(repo, ["remote", "add", "origin", remote]);
  fs.writeFileSync(path.join(repo, "README.md"), "test repository\n");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".harness/tickets/\n");
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({
    name: "fixture",
    private: true,
    scripts: {
      lint: "node -e \"process.exit(0)\"",
      typecheck: "node -e \"process.exit(0)\"",
      test: "node -e \"process.exit(0)\"",
      "test:coverage": "node -e \"require('fs').mkdirSync('coverage',{recursive:true});require('fs').writeFileSync('coverage/coverage-summary.json',JSON.stringify({total:{lines:{pct:100},branches:{pct:100}}}));require('fs').writeFileSync('coverage/lcov.info','')\"",
      build: "node -e \"process.exit(0)\"",
      security: "node -e \"process.exit(0)\"",
    },
  }));
  git(repo, ["add", "README.md", ".gitignore", "package.json"]);
  git(repo, ["commit", "-m", "fixture"]);
  git(repo, ["push", "-u", "origin", "main"]);
  return { repo, remote };
}

function exposeFixtureAsGitHubRemote(repo: string, remote: string): void {
  git(repo, ["remote", "set-url", "origin", "https://github.com/dipeshnarang/wardrobe.git"]);
  git(repo, ["config", `url.${remote}.insteadOf`, "https://github.com/dipeshnarang/wardrobe.git"]);
}

function projectFields(): { id: string; name: string; options?: { id: string; name: string }[] }[] {
  return [
    { id: "status-field", name: "Status", options: ["Blocked", "To Do", "Implement", "In Progress", "In Review", "Done"].map((name, index) => ({ id: `s${index}`, name })) },
    { id: "agent-field", name: "Execution Agent", options: ["Human", "Claude", "Codex"].map((name, index) => ({ id: `a${index}`, name })) },
    { id: "run-field", name: "Execution Run" },
    { id: "retry-field", name: "Retry Count" },
    { id: "pr-field", name: "PR Link / failure summary" },
  ];
}

class FakeProject {
  item = item();
  statuses: string[] = [];
  texts = new Map<string, string>();
  numbers = new Map<string, number>();
  comments: string[] = [];
  async assertAuthenticated(): Promise<void> {}
  async loadProject() {
    return { id: "PVT_project", fields: projectFields(), items: [{ ...this.item, blockedBy: [...this.item.blockedBy] }] };
  }
  async setStatus(_id: string, status: string): Promise<void> {
    this.item.status = status;
    this.statuses.push(status);
  }
  async setText(_id: string, field: string, text: string): Promise<void> { this.texts.set(field, text); }
  async setNumber(_id: string, field: string, number: number): Promise<void> { this.numbers.set(field, number); }
  async addIssueComment(_issue: number, body: string): Promise<void> { this.comments.push(body); }
  async pullRequestState(number: number): Promise<{ state: string; mergedAt: string | null; url: string }> {
    return { state: "MERGED", mergedAt: "2026-12-28T00:00:00Z", url: `https://github.com/dipeshnarang/wardrobe/pull/${number}` };
  }
  async createDraftPullRequest(_input: { title: string; body: string; branch: string }): Promise<string> {
    return `https://github.com/dipeshnarang/wardrobe/pull/100`;
  }
}

function fakeProvider(failRole?: string): { run: (provider: "claude" | "codex", input: AgentInput) => Promise<ReturnType<typeof failedVerdict>>; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    run: async (_provider, input) => {
      calls.push(input.role);
      const content = input.role === "pr-agent"
        ? `Closes #${input.issueNumber}\n\n${ARTIFACT_HEADINGS[input.role].join("\n")}`
        : ARTIFACT_HEADINGS[input.role].join("\n");
      fs.mkdirSync(input.runDirectory, { recursive: true });
      fs.writeFileSync(path.join(input.runDirectory, `${input.role === "spec-agent" ? "spec" : input.role === "spec-reviewer" ? "spec-review" : input.role === "planner" ? "plan" : input.role === "plan-reviewer" ? "plan-review" : input.role === "maker" ? "implementation" : input.role === "test-writer" ? "test-plan" : input.role === "test-checker" ? "test-review" : input.role === "code-checker" ? "code-review" : input.role === "security-reviewer" ? "security-review" : "pr"}.md`), content);
      if (input.role === "maker") fs.writeFileSync(path.join(input.worktree, "harness-result.txt"), "implemented\n");
      if (input.role === failRole) return failedVerdict(input.role, input.runId, "review rejected", new Date().toISOString());
      return {
        role: input.role,
        runId: input.runId,
        verdict: "PASS",
        summary: "gate passed",
        evidence: [{ source: "test", detail: "verified" }],
        findings: [],
        timestamp: new Date().toISOString(),
      };
    },
  };
}

describe("config and eligibility", () => {
  it("loads the configured thresholds and rejects a changed trigger", () => {
    expect(config.github.project_number).toBe(1);
    expect(config.coverage.overall_branches_min_exclusive).toBe(60);
    expect(() => parseConfig({ ...rawConfig(), trigger_status: "To Do" })).toThrow(/trigger_status/);
    expect(() => parseConfig(null)).toThrow(/config must be a mapping/);
  });

  it.each([
    ["project name", (raw: Record<string, unknown>) => { raw.project = "other"; }, /digital-wardrobe/],
    ["provider list", (raw: Record<string, unknown>) => { raw.providers = "codex"; }, /providers must list/],
    ["provider values", (raw: Record<string, unknown>) => { raw.providers = ["claude", "other"]; }, /providers must list/],
    ["coverage mapping", (raw: Record<string, unknown>) => { raw.coverage = null; }, /coverage is required/],
    ["line threshold", (raw: Record<string, unknown>) => setNested(raw, "coverage", "overall_lines_min_exclusive", 59), /overall_lines_min_exclusive/],
    ["branch threshold", (raw: Record<string, unknown>) => setNested(raw, "coverage", "overall_branches_min_exclusive", 59), /overall_branches_min_exclusive/],
    ["changed threshold", (raw: Record<string, unknown>) => setNested(raw, "coverage", "changed_lines_min_exclusive", 59), /changed_lines_min_exclusive/],
    ["baseline object", (raw: Record<string, unknown>) => setNested(raw, "coverage", "baseline_exception", null), /baseline_exception is required/],
    ["baseline bool", (raw: Record<string, unknown>) => setNested(raw, "coverage", "baseline_exception", { approved: "true", reason: "", expires: "" }), /approved must be boolean/],
    ["baseline strings", (raw: Record<string, unknown>) => setNested(raw, "coverage", "baseline_exception", { approved: false, reason: 1, expires: "" }), /reason and expires/],
    ["approved exception details", (raw: Record<string, unknown>) => setNested(raw, "coverage", "baseline_exception", { approved: true, reason: "", expires: "" }), /needs a reason and expiry/],
    ["approved exception date", (raw: Record<string, unknown>) => setNested(raw, "coverage", "baseline_exception", { approved: true, reason: "approved", expires: "soon" }), /expiry is not a date/],
    ["security mapping", (raw: Record<string, unknown>) => { raw.security = null; }, /security is required/],
    ["critical threshold", (raw: Record<string, unknown>) => setNested(raw, "security", "unresolved_critical", 1), /unresolved_critical/],
    ["pull request mapping", (raw: Record<string, unknown>) => { raw.pr = null; }, /pr is required/],
    ["draft setting", (raw: Record<string, unknown>) => setNested(raw, "pr", "draft", false), /draft/],
    ["auto merge setting", (raw: Record<string, unknown>) => setNested(raw, "pr", "auto_merge", true), /auto_merge/],
    ["base branch", (raw: Record<string, unknown>) => setNested(raw, "pr", "base_branch", " "), /non-empty string/],
    ["repository allowlist", (raw: Record<string, unknown>) => { raw.repository_allowlist = "repo"; }, /repository_allowlist/],
    ["repository entry type", (raw: Record<string, unknown>) => { raw.repository_allowlist = [1]; }, /repository_allowlist/],
    ["fields mapping", (raw: Record<string, unknown>) => { raw.fields = null; }, /fields is required/],
    ["github mapping", (raw: Record<string, unknown>) => { raw.github = null; }, /github is required/],
    ["owner type", (raw: Record<string, unknown>) => setNested(raw, "github", "owner_type", "team"), /owner_type/],
    ["owner strings", (raw: Record<string, unknown>) => setNested(raw, "github", "owner", 1), /owner and repository/],
    ["project number", (raw: Record<string, unknown>) => setNested(raw, "github", "project_number", -1), /project_number/],
    ["claim mapping", (raw: Record<string, unknown>) => { raw.claim = null; }, /claim is required/],
    ["claim lease", (raw: Record<string, unknown>) => setNested(raw, "claim", "lease_seconds", 29), /lease_seconds/],
    ["claim heartbeat", (raw: Record<string, unknown>) => setNested(raw, "claim", "heartbeat_seconds", 4), /heartbeat_seconds/],
    ["state", (raw: Record<string, unknown>) => { raw.state = {}; }, /state.database is required/],
    ["poll interval", (raw: Record<string, unknown>) => { raw.poll_seconds = 10; }, /poll_seconds/],
    ["provider timeout", (raw: Record<string, unknown>) => { raw.provider_timeout_seconds = 59; }, /provider_timeout_seconds/],
    ["output limit", (raw: Record<string, unknown>) => { raw.max_process_output_bytes = 100; }, /max_process_output_bytes/],
    ["provider CLI map", (raw: Record<string, unknown>) => { raw.providers_cli = null; }, /providers_cli is required/],
    ["provider CLI value", (raw: Record<string, unknown>) => setNested(raw, "providers_cli", "codex", {}), /codex needs command and version/],
    ["retry count", (raw: Record<string, unknown>) => { raw.max_retries = 3; }, /max_retries/],
    ["concurrency", (raw: Record<string, unknown>) => { raw.concurrency = 2; }, /concurrency/],
  ] as [string, (raw: Record<string, unknown>) => void, RegExp][]) (
    "rejects invalid config: %s",
    (_name, mutate, expected) => {
      const raw = structuredClone(rawConfig());
      mutate(raw);
      expect(() => parseConfig(raw)).toThrow(expected);
    },
  );

  it("rejects ineligible statuses, providers, dependencies, repositories, closed issues and active runs", () => {
    expect(evaluateEligibility(item(), { config, phase: "pick", activeRun: false, repository: "dipeshnarang/wardrobe" }).eligible).toBe(true);
    const result = evaluateEligibility(item({ status: "To Do", executionAgent: "Human", issueState: "CLOSED", blockedBy: [{ number: 2, state: "OPEN" }] }), {
      config, phase: "pick", activeRun: true, repository: "elsewhere/repo",
    });
    expect(result.reasons).toEqual(expect.arrayContaining([
      "ignored-status", "status-not-implement", "issue-not-open", "execution-agent-not-allowed",
      "dependency-open", "active-run", "repository-not-allowlisted", "repository-mismatch",
    ]));
    expect(evaluateEligibility(item({ executionAgent: null }), { config, phase: "pick", activeRun: false, repository: "dipeshnarang/wardrobe" }).reasons).toContain("execution-agent-missing");
  });
});

describe("claims", () => {
  it("serializes claims, enforces concurrency, heartbeats, records run data and releases", () => {
    const store = new ClaimStore(":memory:");
    const base = { projectItemId: "item1", runId: "run_one", issueId: "12", provider: "codex", idempotencyKey: "key1", leaseSeconds: 90, now: 1000, repository: "dipeshnarang/wardrobe", branch: null, concurrency: 1, processId: process.pid, workerHost: os.hostname() };
    const first = store.tryClaim(base);
    expect(first.acquired).toBe(true);
    expect(store.tryClaim(base).resumed).toBe(true);
    expect(store.tryClaim({ ...base, runId: "run_two", idempotencyKey: "key2" }).reason).toBe("active-lease");
    expect(store.tryClaim({ ...base, projectItemId: "item2", runId: "run_three" }).reason).toBe("concurrency-limit");
    store.heartbeat("item1", "run_one", 2000, 90);
    store.updateRun("item1", "run_one", { currentGate: "maker", retryCount: 1, branch: "feature/12" });
    store.markPullRequest("item1", "run_one", "https://github.com/dipeshnarang/wardrobe/pull/99");
    expect(store.get("item1")).toMatchObject({ currentGate: "maker", retryCount: 1, branch: "feature/12", prUrl: expect.stringContaining("/99") });
    expect(store.countActive(2000)).toBe(1);
    store.release("item1", "run_one", 3000);
    expect(store.countActive(3000)).toBe(0);
    expect(store.tryClaim({ ...base, runId: "run_four", idempotencyKey: "key4" }).acquired).toBe(true);
    store.close();
  });

  it("blocks expired claims until recovery inspects them", () => {
    const store = new ClaimStore(":memory:");
    const input = { projectItemId: "item", runId: "run_expired", issueId: "3", provider: "claude", idempotencyKey: "expired", leaseSeconds: 30, now: 0, repository: "dipeshnarang/wardrobe", branch: null, concurrency: 1, processId: 42, workerHost: "elsewhere" };
    expect(store.tryClaim(input).acquired).toBe(true);
    expect(store.listExpired(30_001)).toHaveLength(1);
    expect(store.tryClaim({ ...input, runId: "run_new", now: 30_001 }).reason).toBe("stale-requires-recovery");
    store.close();
  });
});

describe("GitHub identity, transitions and roles", () => {
  it("parses supported GitHub remotes and enforces exact allowlist matches", () => {
    expect(parseGitHubRepository("git@github.com:owner/repo.git")).toBe("owner/repo");
    expect(parseGitHubRepository("https://github.com/owner/repo")).toBe("owner/repo");
    expect(parseGitHubRepository("ssh://github.com/owner/repo")).toBeNull();
    expect(repositoryAllowed("Owner/Repo", ["owner/repo"])).toBe(true);
    expect(repositoryAllowed(null, ["owner/repo"])).toBe(false);
  });

  it("accepts only the documented status transitions and routes retries", () => {
    expect(() => assertTransition("Implement", "In Progress")).not.toThrow();
    expect(() => assertTransition("In Progress", "Blocked")).not.toThrow();
    expect(() => assertTransition("To Do", "In Progress")).toThrow(/Illegal status transition/);
    expect(retryTarget("test-checker", ["implementation"])).toBe("maker");
    expect(retryTarget("test-checker", ["tests"])).toBe("test-writer");
    expect(retryTarget("maker", [])).toBe("maker");
  });
});

describe("artifacts, templates, verdicts and redaction", () => {
  it("writes artifacts, finds missing headings and creates stable checksums", () => {
    const directory = temporaryDirectory();
    const full = ARTIFACT_HEADINGS["spec-agent"].join("\n");
    const file = writeArtifact(directory, "spec-agent", full);
    expect(missingHeadings("spec-agent", full)).toEqual([]);
    expect(missingHeadings("spec-agent", "# Issue specification")).toContain("## Acceptance criteria");
    expect(checksumDirectory(directory)).toEqual([{ path: "spec.md", sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }]);
    expect(fs.readFileSync(file, "utf8")).toContain("# Issue specification");
  });

  it("renders complete templates and requires PR closure and review sections", () => {
    const fields = Object.fromEntries(["issue_and_objective", "acceptance_criteria", "in_scope", "out_of_scope", "affected_files", "data_ownership_privacy", "edge_cases", "test_scenarios", "open_questions"].map((key) => [key, key]));
    expect(renderTemplate("spec.md", fields)).toContain("## Acceptance criteria");
    expect(() => renderTemplate("spec.md", { ...fields, open_questions: "" })).toThrow(/missing open_questions/);
    const body = "Closes #12\n## Changes\n## Acceptance criteria mapping\n## Tests and coverage\n## Security review\n## Known limitations\n## Human review checklist";
    expect(assertPrBody(body, 12)).toEqual([]);
    expect(assertPrBody("", 12)).toContain("Closes");
  });

  it("validates verdicts, parses wrappers, applies the security limit, and redacts secrets", () => {
    const verdict = { role: "security-reviewer", runId: "run_test", verdict: "PASS", summary: "ok", evidence: [{ source: "test", detail: "passed" }], findings: [], timestamp: new Date().toISOString() };
    expect(validateVerdict(verdict).ok).toBe(true);
    expect(validateVerdict({ ...verdict, verdict: "BLOCKED" }).ok).toBe(false);
    expect(parseVerdictJson(JSON.stringify({ structured_output: verdict })).ok).toBe(true);
    expect(parseVerdictJson("not json").ok).toBe(false);
    expect(failedVerdict("maker", "run_test", "failed").verdict).toBe("FAIL");
    expect(enforceSecurityPolicy({ ...verdict, verdict: "PASS", findings: [{ severity: "high", location: "api", message: "issue", code: null }] }, { unresolved_critical: 0, unresolved_high: 0 }).verdict).toBe("FAIL");
    expect(redact("token=abc123 and ghp_abcdefghijklmnopqrstuvwxyz0123456789")).not.toContain("abc123");
    expect(redactError(new Error("Bearer a-long-secret-token"))).toContain("[REDACTED]");
  });
});

describe("coverage helpers", () => {
  it("parses changed lines and lcov and enforces strict exclusive thresholds", () => {
    const diff = "+++ b/scripts/harness/file.ts\n@@ -2 +2,2 @@\n+const x=1;\n+const y=2;\n";
    const lcov = "SF:scripts/harness/file.ts\nDA:2,1\nDA:3,1\nend_of_record\n";
    expect(parseChangedLines(diff).get("scripts/harness/file.ts")).toEqual(new Set([2, 3]));
    expect(parseLcov(lcov).get("scripts/harness/file.ts")?.get(3)).toBe(1);
    expect(changedLineCoverage(diff, lcov)).toMatchObject({ covered: 2, total: 2 });
    expect(meetsExclusiveThreshold(80, 100, 80)).toBe(false);
    expect(meetsExclusiveThreshold(81, 100, 80)).toBe(true);
    expect(changedLineCoverage(diff, lcov, () => false).total).toBe(0);
  });
});

describe("bounded subprocesses", () => {
  it("captures output and terminates on timeout or output limit", async () => {
    const normal = await runProcess(process.execPath, ["-e", "process.stdout.write('ok')"], { timeoutMs: 1000, maxOutputBytes: 100 });
    expect(normal).toMatchObject({ code: 0, stdout: "ok", timedOut: false });
    const timeout = await runProcess(process.execPath, ["-e", "setTimeout(()=>{},10000)"], { timeoutMs: 50, maxOutputBytes: 100 });
    expect(timeout.timedOut).toBe(true);
    const limited = await runProcess(process.execPath, ["-e", "process.stdout.write('0123456789')"], { timeoutMs: 1000, maxOutputBytes: 4 });
    expect(limited.outputExceeded).toBe(true);
  });
});

describe("workspace safety", () => {
  it("creates, commits, pushes and removes an isolated worktree and rejects force pushes", async () => {
    const root = temporaryDirectory();
    const { repo, remote } = makeRemoteRepo(root);
    expect(remote).toContain("remote.git");
    const manager = new WorkspaceManager(repo);
    const created = await manager.create("run_workspace", "origin/main");
    fs.writeFileSync(path.join(created.path, "change.txt"), "updated\n");
    const commit = await manager.commit(created.path, "test harness commit");
    expect(commit).toMatch(/^[a-f0-9]{40}$/);
    await manager.push(created.path, created.branch);
    await manager.remove("run_workspace");
    expect(fs.existsSync(created.path)).toBe(false);
    expect(() => assertNoForcePush(["push", "--force"])).toThrow(/force push/);
    expect(() => assertSafeWorktree(repo, path.join(root, "outside"))).toThrow(/stay under/);
  });

  it("refuses to commit a secret file and refuses an existing worktree path", async () => {
    const root = temporaryDirectory();
    const { repo, remote } = makeRemoteRepo(root);
    exposeFixtureAsGitHubRemote(repo, remote);
    const manager = new WorkspaceManager(repo);
    const created = await manager.create("run_secret", "origin/main");
    await expect(manager.create("run_secret", "origin/main")).rejects.toThrow(/already exists/);
    fs.writeFileSync(path.join(created.path, ".env.test"), "secret\n");
    await expect(manager.commit(created.path, "unsafe")).rejects.toThrow(/secret file/);
    await manager.remove("run_secret");
  });
});

describe("GitHub client", () => {
  it("loads project fields/items and performs status, metadata, comment, PR and protection operations", async () => {
    const calls: string[][] = [];
    const runner = async (_command: string, args: string[], _options?: ProcessOptions): Promise<CommandResult> => {
      calls.push(args);
      if (args[1] === "user") return commandResult("dipeshnarang");
      if (args[1] === "graphql") {
        const query = args.find((arg) => arg.startsWith("query=") || arg.startsWith("mutation{")) ?? "";
        if (query.includes("pullRequest(number:")) return commandResult(JSON.stringify({ data: { repository: { pullRequest: { state: "MERGED", mergedAt: "2026-01-01T00:00:00Z", url: "https://github.com/dipeshnarang/wardrobe/pull/9" } } } }));
        if (query.includes("updateProjectV2ItemFieldValue")) return commandResult(JSON.stringify({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "item1" } } } }));
        return commandResult(JSON.stringify({ data: { user: { projectV2: {
          id: "project1",
          fields: { nodes: projectFields() },
          items: { nodes: [{
            id: "item1",
            content: { id: "issue1", number: 12, title: "Test", body: "scope", state: "OPEN", url: "https://github.com/dipeshnarang/wardrobe/issues/12", repository: { name: "wardrobe", owner: { login: "dipeshnarang" } }, blockedBy: { nodes: [{ number: 3, state: "CLOSED" }] } },
            fieldValues: { nodes: [
              { name: "Implement", field: { name: "Status" } },
              { name: "Codex", field: { name: "Execution Agent" } },
              { text: "run_1", field: { name: "Execution Run" } },
              { number: 2, field: { name: "Retry Count" } },
              { text: "", field: { name: "PR Link / failure summary" } },
            ] },
          }], pageInfo: { hasNextPage: false, endCursor: null } },
        } } } }));
      }
      if (args[1]?.includes("/comments")) return commandResult("{}\n");
      if (args[1]?.includes("/protection")) return commandResult(JSON.stringify({ required_pull_request_reviews: { required_approving_review_count: 1 }, required_status_checks: { contexts: ["verify"] } }));
      if (args[0] === "pr") return commandResult("https://github.com/dipeshnarang/wardrobe/pull/10\n");
      return commandResult("{}\n");
    };
    const client = new GitHubClient(config, runner);
    await client.assertAuthenticated();
    const project = await client.loadProject();
    expect(project.items[0]).toMatchObject({ issueNumber: 12, status: "Implement", executionAgent: "Codex", issueState: "OPEN", retryCount: 2, blockedBy: [{ number: 3, state: "CLOSED" }] });
    await client.setStatus("item1", "In Progress");
    await client.setText("item1", "Execution Run", "run_2");
    await client.setNumber("item1", "Retry Count", 1);
    await client.addIssueComment(12, "sanitized report");
    expect(await client.pullRequestState(9)).toMatchObject({ state: "MERGED", mergedAt: expect.any(String) });
    expect(await client.createDraftPullRequest({ title: "Test", body: "Closes #12", branch: "harness/run_2" })).toContain("/pull/10");
    expect(await client.checkBranchProtection()).toMatchObject({ protected: true, requiredReviews: 1, requiredChecks: ["verify"] });
    expect(calls.some((args) => args.includes("In Progress"))).toBe(false);
    expect(calls.length).toBeGreaterThan(5);
  });

  it("rejects missing project fields and reports missing branch protection", async () => {
    const runner = async (_command: string, args: string[]): Promise<CommandResult> => {
      if (args[1] === "graphql") return commandResult(JSON.stringify({ data: { user: { projectV2: { id: "project", fields: { nodes: [] }, items: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } }));
      return commandResult("Not Found", 1);
    };
    const client = new GitHubClient(config, runner);
    await client.loadProject();
    await expect(client.setStatus("item", "To Do")).rejects.toThrow(/missing the 'Status' field/);
    await expect(client.checkBranchProtection()).resolves.toMatchObject({ protected: false, requiredReviews: null });
  });
});

describe("provider adapters", () => {
  function providerFixture(): { root: string; input: AgentInput } {
    const root = temporaryDirectory();
    const worktree = path.join(root, "worktree");
    const runDirectory = path.join(worktree, ".harness", "runs", "run_provider");
    fs.mkdirSync(path.join(worktree, ".harness", "agents"), { recursive: true });
    fs.mkdirSync(path.join(worktree, ".harness", "schemas"), { recursive: true });
    fs.writeFileSync(path.join(worktree, ".harness", "agents", "spec-agent.md"), "Role contract");
    fs.copyFileSync(path.join(process.cwd(), ".harness/schemas/verdict.schema.json"), path.join(worktree, ".harness/schemas/verdict.schema.json"));
    return { root, input: { role: "spec-agent", runId: "run_provider", issueNumber: 12, issueTitle: "Test", issueBody: "body", worktree, runDirectory, context: "repo" } };
  }

  it("checks the configured Claude version, enforces the artifact contract and parses structured output", async () => {
    const fixture = providerFixture();
    const runner = async (_command: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "--version") return commandResult("2.1.121 (Claude Code)");
      const prompt = args.at(-1) ?? "";
      const artifact = /Artifact path: (.+)/.exec(prompt)?.[1];
      if (artifact) fs.writeFileSync(artifact, ARTIFACT_HEADINGS["spec-agent"].join("\n"));
      const verdict = { role: "spec-agent", runId: "run_provider", verdict: "PASS", summary: "ok", evidence: [{ source: "test", detail: "ok" }], findings: [], timestamp: new Date().toISOString() };
      return commandResult(JSON.stringify({ structured_output: verdict }));
    };
    const adapter = new CliAgentProvider(config, runner);
    expect((await adapter.run("claude", fixture.input)).verdict).toBe("PASS");
    await adapter.verifyVersion("claude");
  });

  it("rejects CLI version drift and missing role artifacts", async () => {
    const fixture = providerFixture();
    const mismatch = new CliAgentProvider(config, async () => commandResult("Claude 0.0.1"));
    await expect(mismatch.run("claude", fixture.input)).rejects.toThrow(/does not match configured/);
    const missing = new CliAgentProvider(config, async (_command, args) => {
      if (args[0] === "--version") return commandResult("2.1.121");
      return commandResult(JSON.stringify({ structured_output: { role: "spec-agent", runId: "run_provider", verdict: "PASS", summary: "ok", evidence: [], findings: [], timestamp: new Date().toISOString() } }));
    });
    await expect(missing.run("claude", fixture.input)).rejects.toThrow(/did not write its required artifact/);
  });
});

describe("verification and local runner", () => {
  it("runs each deterministic check and applies line, branch and changed-line gates", async () => {
    const root = temporaryDirectory();
    fs.mkdirSync(path.join(root, "coverage"), { recursive: true });
    fs.writeFileSync(path.join(root, "coverage", "coverage-summary.json"), JSON.stringify({ total: { lines: { pct: 100 }, branches: { pct: 100 } } }));
    fs.writeFileSync(path.join(root, "coverage", "lcov.info"), "SF:scripts/harness/example.ts\nDA:1,1\nend_of_record\n");
    const runner = async (_command: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "diff") return commandResult("+++ b/scripts/harness/example.ts\n@@ -0,0 +1 @@\n+const value = 1;\n");
      return commandResult();
    };
    const result = await runVerification(config, { cwd: root, runDirectory: path.join(root, ".harness/runs/run_test"), baseRef: "origin/main", runner: runner as typeof runProcess });
    expect(result.passed).toBe(true);
    expect(result.checks).toHaveLength(7);
    expect(fs.existsSync(path.join(root, ".harness/runs/run_test/verification.md"))).toBe(true);
  });

  it("flags command and coverage failures and checks required local harness files", async () => {
    const root = temporaryDirectory();
    fs.mkdirSync(path.join(root, "coverage"), { recursive: true });
    fs.writeFileSync(path.join(root, "coverage", "coverage-summary.json"), JSON.stringify({ total: { lines: { pct: 80 }, branches: { pct: 70 } } }));
    fs.writeFileSync(path.join(root, "coverage", "lcov.info"), "SF:scripts/harness/example.ts\nDA:1,0\nend_of_record\n");
    const runner = async (_command: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "diff") return commandResult("+++ b/scripts/harness/example.ts\n@@ -0,0 +1 @@\n+const value = 1;\n");
      if (args[0] === "test") return commandResult("test failed", 1);
      return commandResult();
    };
    const result = await runVerification(config, { cwd: root, runDirectory: path.join(root, "runs"), baseRef: "origin/main", runner: runner as typeof runProcess });
    expect(result.passed).toBe(false);
    expect(result.checks.some((check) => check.name === "overall-line-coverage" && !check.passed)).toBe(true);
    expect(verifyLocalConfig(config, process.cwd())).toEqual([]);
  });
});

describe("end-to-end harness routing", () => {
  it("dry-runs without claiming and runs eligible work through draft PR review", async () => {
    const root = temporaryDirectory();
    const { repo, remote } = makeRemoteRepo(root);
    exposeFixtureAsGitHubRemote(repo, remote);
    const github = new FakeProject();
    const provider = fakeProvider();
    const claims = new ClaimStore(":memory:");
    const orchestrator = new HarnessOrchestrator(config, { root: repo, github: github as unknown as GitHubClient, providers: provider as unknown as CliAgentProvider, claims });
    const dry = await orchestrator.runIssue(12, true);
    expect(dry.eligible).toBe(true);
    expect(claims.countActive(Date.now())).toBe(0);
    const result = await orchestrator.runIssue(12);
    expect(result.pullRequest).toContain("/pull/100");
    expect(github.statuses).toEqual(["In Progress", "In Review"]);
    expect(provider.calls).toContain("security-reviewer");
    expect(git(repo, ["branch", "--list", "harness/ticket-*"]).trim()).toBe("harness/ticket-12");
    orchestrator.close();
  });

  it("blocks an implementation after two failed review corrections", async () => {
    const root = temporaryDirectory();
    const { repo, remote } = makeRemoteRepo(root);
    exposeFixtureAsGitHubRemote(repo, remote);
    const github = new FakeProject();
    const provider = fakeProvider("spec-reviewer");
    const claims = new ClaimStore(":memory:");
    const orchestrator = new HarnessOrchestrator(config, { root: repo, github: github as unknown as GitHubClient, providers: provider as unknown as CliAgentProvider, claims });
    const result = await orchestrator.runIssue(12);
    expect(result.reasons[0]).toContain("failed after 2 corrections");
    expect(github.statuses).toEqual(["In Progress", "Blocked"]);
    expect(github.comments[0]).toContain("is blocked");
    expect(provider.calls.filter((role) => role === "spec-reviewer")).toHaveLength(3);
    orchestrator.close();
  });

  it("inspects, polls, recovers stale claims and syncs merged pull requests", async () => {
    const root = temporaryDirectory();
    const { repo, remote } = makeRemoteRepo(root);
    exposeFixtureAsGitHubRemote(repo, remote);
    const github = new FakeProject();
    const claims = new ClaimStore(":memory:");
    const provider = fakeProvider();
    const orchestrator = new HarnessOrchestrator(config, { root: repo, github: github as unknown as GitHubClient, providers: provider as unknown as CliAgentProvider, claims });

    const inspected = await orchestrator.inspectIssue(12, true);
    expect(inspected).toMatchObject([{ eligible: true, dryRun: true }]);
    const dryPoll = await orchestrator.pollOnce(true);
    expect(dryPoll).toMatchObject([{ eligible: true, dryRun: true }]);
    await orchestrator.poll({ once: true, dryRun: true });

    const old = claims.tryClaim({ projectItemId: "stale", runId: "run_stale", issueId: "13", provider: "codex", idempotencyKey: "stale", leaseSeconds: 30, now: 1, repository: "dipeshnarang/wardrobe", branch: null, concurrency: 1, processId: 0, workerHost: "" });
    expect(old.acquired).toBe(true);
    expect(await orchestrator.recoverExpired(false)).toEqual({ recovered: 0, deferred: 1 });
    expect(await orchestrator.recoverExpired(true)).toEqual({ recovered: 1, deferred: 0 });
    expect(claims.get("stale")?.state).toBe("released");

    github.item.status = "In Review";
    github.item.prLink = "https://github.com/dipeshnarang/wardrobe/pull/7";
    expect(await orchestrator.syncMerged()).toBe(1);
    expect(github.statuses.at(-1)).toBe("Done");
    orchestrator.close();
  });

  it("rejects missing project issues and defers recovery while a same-host worker is alive", async () => {
    const root = temporaryDirectory();
    const { repo, remote } = makeRemoteRepo(root);
    exposeFixtureAsGitHubRemote(repo, remote);
    const github = new FakeProject();
    const claims = new ClaimStore(":memory:");
    const orchestrator = new HarnessOrchestrator(config, { root: repo, github: github as unknown as GitHubClient, providers: fakeProvider() as unknown as CliAgentProvider, claims });
    await expect(orchestrator.runIssue(999, true)).rejects.toThrow(/not in the configured project/);
    claims.tryClaim({ projectItemId: "alive", runId: "run_alive", issueId: "14", provider: "codex", idempotencyKey: "alive", leaseSeconds: 30, now: 1, repository: "dipeshnarang/wardrobe", branch: null, concurrency: 1, processId: process.pid, workerHost: os.hostname() });
    expect(await orchestrator.recoverExpired(true)).toEqual({ recovered: 0, deferred: 1 });
    orchestrator.close();
  });
});
