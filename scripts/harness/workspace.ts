import fs from "node:fs";
import path from "node:path";
import { runProcess, type CommandResult } from "./process.js";

export type GitRunner = (command: string, args: string[], cwd: string) => Promise<CommandResult>;

const SECRET_PATH = /(^|\/)\.env($|\.)|id_rsa|id_ed25519|\.pem$|credentials\.json$/i;

export function assertSafeWorktree(repoRoot: string, worktreePath: string): void {
  const root = path.resolve(repoRoot);
  const resolved = path.resolve(worktreePath);
  const parent = path.resolve(repoRoot, ".harness", "worktrees");
  if (resolved === root || resolved === parent) {
    throw new Error("refusing to use the repository root as a run worktree");
  }
  if (!resolved.startsWith(parent + path.sep)) {
    throw new Error("run worktree must stay under .harness/worktrees");
  }
}

export function assertNoForcePush(args: string[]): void {
  if (args.some((arg) => arg === "--force" || arg === "-f" || arg.startsWith("+") || arg === "--force-with-lease")) {
    throw new Error("force push is not allowed");
  }
}

export class WorkspaceManager {
  constructor(
    private readonly repoRoot: string,
    private readonly runner: GitRunner = (command, args, cwd) => runProcess(command, args, { cwd }),
  ) {}

  async headSha(): Promise<string> {
    const result = await this.runner("git", ["rev-parse", "HEAD"], this.repoRoot);
    if (result.code !== 0) throw new Error("repository has no commits");
    return result.stdout.trim();
  }

  async originUrl(): Promise<string | null> {
    const result = await this.runner("git", ["config", "--get", "remote.origin.url"], this.repoRoot);
    if (result.code !== 0) return null;
    return result.stdout.trim() || null;
  }

  async create(runId: string, baseRef = "HEAD"): Promise<{ path: string; branch: string }> {
    if (!/^run_[A-Za-z0-9_-]+$/.test(runId)) throw new Error("unsafe run id");
    await this.headSha();
    const branch = `harness/${runId}`;
    const worktree = path.join(this.repoRoot, ".harness", "worktrees", runId);
    assertSafeWorktree(this.repoRoot, worktree);
    if (fs.existsSync(worktree)) throw new Error("run worktree already exists; recovery must inspect it first");
    const created = await this.runner("git", ["worktree", "add", "-b", branch, worktree, baseRef], this.repoRoot);
    if (created.code !== 0) {
      throw new Error(created.stderr || created.stdout || "worktree creation failed");
    }
    const modules = path.join(this.repoRoot, "node_modules");
    const linked = path.join(worktree, "node_modules");
    if (fs.existsSync(modules) && !fs.existsSync(linked)) {
      fs.symlinkSync(modules, linked, "dir");
    }
    return { path: worktree, branch };
  }

  async commit(worktree: string, message: string): Promise<string> {
    const status = await this.runner("git", ["status", "--porcelain"], worktree);
    if (status.code !== 0) throw new Error(status.stderr || "git status failed");
    if (!status.stdout.trim()) throw new Error("no changes to commit");
    const names = status.stdout
      .split("\n")
      .map((line) => line.slice(3).trim())
      .filter(Boolean);
    if (names.some((name) => SECRET_PATH.test(name))) {
      throw new Error("refusing to commit a secret file");
    }
    const added = await this.runner("git", ["add", "-A"], worktree);
    if (added.code !== 0) throw new Error(added.stderr || "git add failed");
    const committed = await this.runner(
      "git",
      ["-c", "user.email=harness@localhost", "-c", "user.name=Harness", "commit", "-m", message],
      worktree,
    );
    if (committed.code !== 0) throw new Error(committed.stderr || committed.stdout || "commit failed");
    const sha = await this.runner("git", ["rev-parse", "HEAD"], worktree);
    if (sha.code !== 0) throw new Error("could not read commit");
    return sha.stdout.trim();
  }

  async push(worktree: string, branch: string): Promise<void> {
    const args = ["push", "-u", "origin", branch];
    assertNoForcePush(args);
    const result = await this.runner("git", args, worktree);
    if (result.code !== 0) throw new Error(result.stderr || result.stdout || "push failed");
  }

  async remove(runId: string): Promise<void> {
    const worktree = path.join(this.repoRoot, ".harness", "worktrees", runId);
    assertSafeWorktree(this.repoRoot, worktree);
    if (!fs.existsSync(worktree)) return;
    const result = await this.runner("git", ["worktree", "remove", "--force", worktree], this.repoRoot);
    if (result.code !== 0) throw new Error(result.stderr || "worktree cleanup failed");
  }
}
