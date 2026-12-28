import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.js";
import { GitHubClient } from "./github.js";
import { HarnessOrchestrator } from "./orchestrator.js";
import { CliAgentProvider } from "./providers.js";
import { redactError } from "./redact.js";
import { verifyLocalConfig } from "./verification.js";

function rootDir(): string {
  return process.cwd();
}

function valueAfter(args: string[], flag: string): string | null {
  const index = args.indexOf(flag);
  if (index < 0) return null;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`);
  return value;
}

function boolFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

async function generateWrappers(root: string): Promise<number> {
  const sourceDir = path.join(root, ".harness", "agents");
  const targetDir = path.join(root, ".claude", "agents");
  fs.mkdirSync(targetDir, { recursive: true });
  let count = 0;
  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const role = entry.name.slice(0, -3);
    const content = fs.readFileSync(path.join(sourceDir, entry.name), "utf8");
    const wrapper = [
      "---",
      `name: ${role}`,
      `description: Shared Digital Wardrobe ${role} role contract`,
      "model: inherit",
      "---",
      "",
      content.trimEnd(),
      "",
    ].join("\n");
    fs.writeFileSync(path.join(targetDir, entry.name), wrapper);
    count += 1;
  }
  return count;
}

async function verifyProject(config: ReturnType<typeof loadConfig>): Promise<void> {
  const github = new GitHubClient(config);
  await github.assertAuthenticated();
  const project = await github.loadProject();
  const requiredFields = [config.fields.status, config.fields.execution_agent, "Priority", "Size", "Phase", "Area", "Execution Run", "Retry Count", "PR Link / failure summary"];
  const missing = requiredFields.filter((name) => !project.fields.some((field) => field.name === name));
  const status = project.fields.find((field) => field.name === config.fields.status);
  const missingStatuses = ["Blocked", "To Do", "Implement", "In Progress", "In Review", "Done"].filter((name) => !status?.options?.some((option) => option.name === name));
  const agent = project.fields.find((field) => field.name === config.fields.execution_agent);
  const missingAgents = ["Human", "Claude", "Codex"].filter((name) => !agent?.options?.some((option) => option.name === name));
  if (missing.length || missingStatuses.length || missingAgents.length) {
    throw new Error(`project configuration incomplete: fields=${missing.join(",")}; statuses=${missingStatuses.join(",")}; agents=${missingAgents.join(",")}`);
  }
  process.stdout.write(JSON.stringify({ projectId: project.id, fields: project.fields.length, items: project.items.length, valid: true }) + "\n");
}

async function verifyBranchProtection(config: ReturnType<typeof loadConfig>): Promise<void> {
  const github = new GitHubClient(config);
  const protection = await github.checkBranchProtection();
  const passed = protection.protected && (protection.requiredReviews ?? 0) >= 1 && protection.requiredChecks.length > 0;
  process.stdout.write(JSON.stringify({ base: config.pr.base_branch, ...protection, requiresReviewAndChecks: passed }) + "\n");
  if (!passed) throw new Error("base branch must require at least one approval and at least one required CI check before harness PRs are relied on");
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  const root = rootDir();
  const config = loadConfig(root);
  if (!command || command === "help" || command === "--help") {
    process.stdout.write([
      "Usage:",
      "  harness:verify [--providers]",
      "  harness:verify-project",
      "  harness:implement --issue <number> [--dry-run]",
      "  harness:poll [--once] [--dry-run] [--interval <seconds>]",
      "  harness:recover [--confirm-inactive]",
      "  harness:sync-merged",
      "  harness:generate-wrappers",
      "  harness:protect",
      "",
    ].join("\n"));
    return;
  }

  if (command === "verify") {
    const errors = verifyLocalConfig(config, root);
    if (boolFlag(args, "--providers")) {
      const providers = new CliAgentProvider(config);
      for (const provider of config.providers) await providers.verifyVersion(provider);
    }
    process.stdout.write(JSON.stringify({ valid: errors.length === 0, errors }) + "\n");
    if (errors.length) throw new Error("local harness verification failed");
    return;
  }
  if (command === "verify-project") {
    await verifyProject(config);
    return;
  }
  if (command === "generate-wrappers") {
    const count = await generateWrappers(root);
    process.stdout.write(`Generated ${count} Claude role wrappers.\n`);
    return;
  }
  if (command === "implement") {
    const issue = valueAfter(args, "--issue");
    if (!issue || !/^\d+$/.test(issue)) throw new Error("implement requires --issue <number>");
    const orchestrator = new HarnessOrchestrator(config, { root });
    try {
      const result = await orchestrator.runIssue(Number(issue), boolFlag(args, "--dry-run"));
      process.stdout.write(`${JSON.stringify(result)}\n`);
      if (!result.eligible && !result.dryRun) process.exitCode = 2;
    } finally {
      orchestrator.close();
    }
    return;
  }
  if (command === "poll") {
    const interval = valueAfter(args, "--interval");
    if (interval && (!/^\d+$/.test(interval) || Number(interval) < 30 || Number(interval) > 300)) {
      throw new Error("--interval must be between 30 and 300 seconds");
    }
    const orchestrator = new HarnessOrchestrator(config, { root });
    const controller = new AbortController();
    process.once("SIGINT", () => controller.abort());
    process.once("SIGTERM", () => controller.abort());
    try {
      await orchestrator.poll({ once: boolFlag(args, "--once"), dryRun: boolFlag(args, "--dry-run"), intervalSeconds: interval ? Number(interval) : undefined, signal: controller.signal });
    } finally {
      orchestrator.close();
    }
    return;
  }
  if (command === "recover") {
    const orchestrator = new HarnessOrchestrator(config, { root });
    try {
      const result = await orchestrator.recoverExpired(boolFlag(args, "--confirm-inactive"));
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } finally {
      orchestrator.close();
    }
    return;
  }
  if (command === "sync-merged") {
    const orchestrator = new HarnessOrchestrator(config, { root });
    try {
      const count = await orchestrator.syncMerged();
      process.stdout.write(`${JSON.stringify({ synced: count })}\n`);
    } finally {
      orchestrator.close();
    }
    return;
  }
  if (command === "configure-branch-protection") {
    await verifyBranchProtection(config);
    return;
  }
  throw new Error(`unknown harness command: ${command}`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${redactError(error)}\n`);
  process.exitCode = 1;
});
