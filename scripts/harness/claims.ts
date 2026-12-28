import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Claim = {
  projectItemId: string;
  runId: string;
  issueId: string | null;
  provider: string | null;
  state: "active" | "released";
  leaseExpiresAt: number;
  heartbeatAt: number;
  idempotencyKey: string;
  createdAt: number;
  releasedAt: number | null;
  prUrl: string | null;
  repository: string | null;
  branch: string | null;
  currentGate: string | null;
  retryCount: number;
  finalOutcome: "passed" | "blocked" | null;
  processId: number | null;
  workerHost: string | null;
};

export type ClaimAttempt = {
  acquired: boolean;
  resumed: boolean;
  reason?: "active-lease" | "stale-requires-recovery" | "concurrency-limit";
  claim?: Claim;
};

type ClaimInput = {
  projectItemId: string;
  runId: string;
  issueId: string | null;
  provider: string;
  idempotencyKey: string;
  leaseSeconds: number;
  now: number;
  repository: string;
  branch: string | null;
  concurrency: number;
  processId: number;
  workerHost: string;
};

type ClaimRow = {
  project_item_id: string;
  run_id: string;
  issue_id: string | null;
  provider: string | null;
  state: "active" | "released";
  lease_expires_at: number;
  heartbeat_at: number;
  idempotency_key: string;
  created_at: number;
  released_at: number | null;
  pr_url: string | null;
  repository: string | null;
  branch: string | null;
  current_gate: string | null;
  retry_count: number;
  final_outcome: "passed" | "blocked" | null;
  process_id: number | null;
  worker_host: string | null;
};

function asClaim(row: ClaimRow): Claim {
  return {
    projectItemId: row.project_item_id,
    runId: row.run_id,
    issueId: row.issue_id,
    provider: row.provider,
    state: row.state,
    leaseExpiresAt: row.lease_expires_at,
    heartbeatAt: row.heartbeat_at,
    idempotencyKey: row.idempotency_key,
    createdAt: row.created_at,
    releasedAt: row.released_at,
    prUrl: row.pr_url,
    repository: row.repository,
    branch: row.branch,
    currentGate: row.current_gate,
    retryCount: row.retry_count,
    finalOutcome: row.final_outcome,
    processId: row.process_id,
    workerHost: row.worker_host,
  };
}

export class ClaimStore {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS claims (
        project_item_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL UNIQUE,
        issue_id TEXT,
        provider TEXT,
        state TEXT NOT NULL CHECK (state IN ('active', 'released')),
        lease_expires_at INTEGER NOT NULL,
        heartbeat_at INTEGER NOT NULL,
        idempotency_key TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        released_at INTEGER,
        pr_url TEXT,
        repository TEXT,
        branch TEXT,
        current_gate TEXT,
        retry_count INTEGER NOT NULL DEFAULT 0,
        final_outcome TEXT CHECK (final_outcome IS NULL OR final_outcome IN ('passed', 'blocked')),
        process_id INTEGER,
        worker_host TEXT
      );
      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        project_item_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    this.ensureColumn("current_gate", "TEXT");
    this.ensureColumn("retry_count", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("final_outcome", "TEXT");
    this.ensureColumn("process_id", "INTEGER");
    this.ensureColumn("worker_host", "TEXT");
  }

  private ensureColumn(name: string, declaration: string): void {
    const columns = this.db.prepare("PRAGMA table_info(claims)").all() as { name: string }[];
    if (!columns.some((column) => column.name === name)) {
      this.db.exec(`ALTER TABLE claims ADD COLUMN ${name} ${declaration}`);
    }
  }

  close(): void {
    this.db.close();
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private read(projectItemId: string): ClaimRow | undefined {
    return this.db.prepare("SELECT * FROM claims WHERE project_item_id = ?").get(projectItemId) as ClaimRow | undefined;
  }

  tryClaim(input: ClaimInput): ClaimAttempt {
    if (!input.idempotencyKey.trim() || !input.runId.trim() || input.concurrency < 1) {
      throw new Error("claim requires a run id and idempotency key");
    }
    return this.transaction(() => {
      const existing = this.read(input.projectItemId);
      if (!existing) {
        if (this.countActive(input.now) >= input.concurrency) {
          return { acquired: false, resumed: false, reason: "concurrency-limit" };
        }
        this.insert(input);
        return { acquired: true, resumed: false, claim: asClaim(this.read(input.projectItemId) as ClaimRow) };
      }
      if (existing.state === "active" && existing.lease_expires_at > input.now) {
        if (existing.idempotency_key === input.idempotencyKey) {
          return { acquired: true, resumed: true, claim: asClaim(existing) };
        }
        return { acquired: false, resumed: false, reason: "active-lease", claim: asClaim(existing) };
      }
      if (existing.state === "active" && existing.lease_expires_at <= input.now) {
        return { acquired: false, resumed: false, reason: "stale-requires-recovery", claim: asClaim(existing) };
      }
      const activeCount = this.countActive(input.now);
      if (activeCount >= input.concurrency) return { acquired: false, resumed: false, reason: "concurrency-limit" };
      this.db
        .prepare(
          `UPDATE claims
           SET run_id = ?, issue_id = ?, provider = ?, state = 'active', lease_expires_at = ?, heartbeat_at = ?,
               idempotency_key = ?, created_at = ?, released_at = NULL, pr_url = NULL, repository = ?, branch = ?,
               current_gate = NULL, retry_count = 0, final_outcome = NULL, process_id = ?, worker_host = ?
           WHERE project_item_id = ?`,
        )
        .run(
          input.runId,
          input.issueId,
          input.provider,
          input.now + input.leaseSeconds * 1000,
          input.now,
          input.idempotencyKey,
          input.now,
          input.repository,
          input.branch,
          input.processId,
          input.workerHost,
          input.projectItemId,
        );
      return { acquired: true, resumed: false, claim: asClaim(this.read(input.projectItemId) as ClaimRow) };
    });
  }

  private insert(input: ClaimInput): void {
    this.db
      .prepare(
        `INSERT INTO claims (
          project_item_id, run_id, issue_id, provider, state, lease_expires_at, heartbeat_at,
          idempotency_key, created_at, repository, branch, current_gate, retry_count, final_outcome, process_id, worker_host
        ) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, NULL, 0, NULL, ?, ?)`,
      )
      .run(
        input.projectItemId,
        input.runId,
        input.issueId,
        input.provider,
        input.now + input.leaseSeconds * 1000,
        input.now,
        input.idempotencyKey,
        input.now,
        input.repository,
        input.branch,
        input.processId,
        input.workerHost,
      );
  }

  heartbeat(projectItemId: string, runId: string, now: number, leaseSeconds: number): void {
    const result = this.db
      .prepare(
        `UPDATE claims SET heartbeat_at = ?, lease_expires_at = ?
         WHERE project_item_id = ? AND run_id = ? AND state = 'active'`,
      )
      .run(now, now + leaseSeconds * 1000, projectItemId, runId);
    if (result.changes !== 1) throw new Error("lost claim lease");
  }

  release(projectItemId: string, runId: string, now: number): void {
    const result = this.db
      .prepare(
        `UPDATE claims SET state = 'released', released_at = ?
         WHERE project_item_id = ? AND run_id = ? AND state = 'active'`,
      )
      .run(now, projectItemId, runId);
    if (result.changes !== 1) throw new Error("claim release did not match the active run");
  }

  markPullRequest(projectItemId: string, runId: string, prUrl: string): void {
    const result = this.db
      .prepare("UPDATE claims SET pr_url = ? WHERE project_item_id = ? AND run_id = ? AND state = 'active'")
      .run(prUrl, projectItemId, runId);
    if (result.changes !== 1) throw new Error("could not record pull request on the active claim");
  }

  updateRun(
    projectItemId: string,
    runId: string,
    values: { currentGate?: string | null; retryCount?: number; finalOutcome?: "passed" | "blocked" | null; branch?: string | null },
  ): void {
    const fields: string[] = [];
    const params: (string | number | null)[] = [];
    if (values.currentGate !== undefined) {
      fields.push("current_gate = ?");
      params.push(values.currentGate);
    }
    if (values.retryCount !== undefined) {
      fields.push("retry_count = ?");
      params.push(values.retryCount);
    }
    if (values.finalOutcome !== undefined) {
      fields.push("final_outcome = ?");
      params.push(values.finalOutcome);
    }
    if (values.branch !== undefined) {
      fields.push("branch = ?");
      params.push(values.branch);
    }
    if (fields.length === 0) return;
    const result = this.db
      .prepare(`UPDATE claims SET ${fields.join(", ")} WHERE project_item_id = ? AND run_id = ? AND state = 'active'`)
      .run(...params, projectItemId, runId);
    if (result.changes !== 1) throw new Error("run metadata update did not match the active claim");
  }

  get(projectItemId: string): Claim | null {
    const row = this.read(projectItemId);
    return row ? asClaim(row) : null;
  }

  countActive(now: number): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM claims WHERE state = 'active' AND lease_expires_at > ?")
      .get(now) as { count: number };
    return row.count;
  }

  listExpired(now: number): Claim[] {
    const rows = this.db
      .prepare("SELECT * FROM claims WHERE state = 'active' AND lease_expires_at <= ?")
      .all(now) as ClaimRow[];
    return rows.map(asClaim);
  }

  listWithPullRequests(): Claim[] {
    const rows = this.db.prepare("SELECT * FROM claims WHERE pr_url IS NOT NULL").all() as ClaimRow[];
    return rows.map(asClaim);
  }

  recordAudit(runId: string, projectItemId: string, eventType: string, payload: string, now: number): void {
    this.db
      .prepare("INSERT INTO audit_events (run_id, project_item_id, event_type, payload, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(runId, projectItemId, eventType, payload, now);
  }
}
