import type { HarnessConfig } from "./config.js";
import { redactError } from "./redact.js";
import { runProcess, type CommandResult, type ProcessOptions } from "./process.js";
import type { DependencyRef, ProjectItem } from "./eligibility.js";

type Runner = (command: string, args: string[], options?: ProcessOptions) => Promise<CommandResult>;

type Option = { id: string; name: string };
type Field = { id: string; name: string; options?: Option[] };
type ProjectSnapshot = { id: string; fields: Field[]; items: ProjectItem[] };
type RawItem = {
  id: string;
  content?: {
    id: string;
    number: number;
    title: string;
    body: string;
    state: string;
    url: string;
    repository: { name: string; owner: { login: string } };
    blockedBy: { nodes: { number: number; state: string }[] };
  } | null;
  fieldValues: { nodes: ({ name: string; field: { name: string } } | { text: string; field: { name: string } } | { number: number; field: { name: string } })[] };
};

const PROJECT_QUERY = `query($owner:String!,$number:Int!,$cursor:String){
  OWNER_LOOKUP(login:$owner){projectV2(number:$number){id
    fields(first:100){nodes{... on ProjectV2Field{id name} ... on ProjectV2SingleSelectField{id name options{id name}}}}
    items(first:100,after:$cursor){pageInfo{hasNextPage endCursor} nodes{id content{
      ... on Issue{id number title body state url repository{name owner{login}} blockedBy(first:100){nodes{number state}}}
    } fieldValues(first:100){nodes{
      ... on ProjectV2ItemFieldSingleSelectValue{name field{... on ProjectV2SingleSelectField{name}}}
      ... on ProjectV2ItemFieldTextValue{text field{... on ProjectV2Field{name}}}
      ... on ProjectV2ItemFieldNumberValue{number field{... on ProjectV2Field{name}}}
    }}}
  }}}
}`;

function assertObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`GitHub returned invalid ${label}`);
  return value as Record<string, unknown>;
}

function stringValue(value: unknown, label: string): string {
  if (typeof value !== "string") throw new Error(`GitHub returned invalid ${label}`);
  return value;
}

export class GitHubClient {
  private readonly runner: Runner;
  private snapshot: ProjectSnapshot | null = null;

  constructor(private readonly config: HarnessConfig, runner: Runner = runProcess) {
    this.runner = runner;
  }

  private async gh(args: string[], options: ProcessOptions = {}): Promise<string> {
    const result = await this.runner("gh", args, {
      timeoutMs: 30_000,
      maxOutputBytes: this.config.max_process_output_bytes,
      ...options,
    });
    if (result.timedOut) throw new Error("GitHub CLI command timed out");
    if (result.outputExceeded) throw new Error("GitHub CLI output exceeded the configured limit");
    if (result.code !== 0) throw new Error(redactError(result.stderr || result.stdout || "GitHub CLI command failed"));
    return result.stdout.trim();
  }

  private async graphql(query: string, variables: Record<string, string | number | null>): Promise<unknown> {
    const args = ["api", "graphql", "-f", `query=${query}`];
    for (const [key, value] of Object.entries(variables)) {
      if (value === null) continue;
      args.push("-F", `${key}=${value}`);
    }
    const raw = await this.gh(args);
    const payload = assertObject(JSON.parse(raw) as unknown, "GraphQL response");
    if (Array.isArray(payload.errors) && payload.errors.length > 0) {
      throw new Error(redactError(JSON.stringify(payload.errors)));
    }
    return payload.data;
  }

  private ownerTypeQuery(): string {
    return PROJECT_QUERY.replace("OWNER_LOOKUP", this.config.github.owner_type === "user" ? "user" : "organization");
  }

  async assertAuthenticated(): Promise<void> {
    const login = await this.gh(["api", "user", "--jq", ".login"]);
    if (login.toLowerCase() !== this.config.github.owner.toLowerCase()) {
      throw new Error(`GitHub CLI is authenticated as ${login}, expected ${this.config.github.owner}`);
    }
  }

  async loadProject(): Promise<ProjectSnapshot> {
    const items: ProjectItem[] = [];
    const fields: Field[] = [];
    let projectId = "";
    let cursor: string | null = null;
    let hasNextPage = true;
    while (hasNextPage) {
      const data = assertObject(await this.graphql(this.ownerTypeQuery(), {
        owner: this.config.github.owner,
        number: this.config.github.project_number,
        cursor,
      }), "project data");
      const owner = assertObject(data[this.config.github.owner_type], "project owner");
      const project = assertObject(owner.projectV2, "project");
      projectId = stringValue(project.id, "project id");
      const fieldNodes = assertObject(project.fields, "project fields").nodes;
      if (!Array.isArray(fieldNodes)) throw new Error("GitHub returned invalid project fields");
      if (fields.length === 0) {
        for (const rawField of fieldNodes) {
          if (!rawField || typeof rawField !== "object") continue;
          const field = rawField as Record<string, unknown>;
          if (typeof field.id !== "string" || typeof field.name !== "string") continue;
          const options = Array.isArray(field.options)
            ? field.options.filter((option): option is Option => Boolean(option && typeof option === "object" && typeof (option as Option).id === "string" && typeof (option as Option).name === "string"))
            : undefined;
          fields.push({ id: field.id, name: field.name, options });
        }
      }
      const itemConnection = assertObject(project.items, "project items");
      const nodes = itemConnection.nodes;
      const pageInfo = assertObject(itemConnection.pageInfo, "project page info");
      if (!Array.isArray(nodes)) throw new Error("GitHub returned invalid project items");
      for (const rawNode of nodes as RawItem[]) {
        const issue = rawNode.content;
        if (!issue || typeof issue.number !== "number") continue;
        const selections = new Map<string, string>();
        for (const value of rawNode.fieldValues.nodes) {
          if ("name" in value && value.field?.name) selections.set(value.field.name, value.name);
          else if ("text" in value && value.field?.name) selections.set(value.field.name, value.text);
        }
        items.push({
          id: rawNode.id,
          title: issue.title,
          status: selections.get(this.config.fields.status) ?? null,
          executionAgent: selections.get(this.config.fields.execution_agent) ?? null,
          repository: `${issue.repository.owner.login}/${issue.repository.name}`,
          issueNumber: issue.number,
          issueState: issue.state,
          body: issue.body ?? "",
          blockedBy: issue.blockedBy.nodes.map((dependency) => ({ number: dependency.number, state: dependency.state })),
          executionRun: selections.get("Execution Run") ?? null,
          retryCount: (() => {
            const value = rawNode.fieldValues.nodes.find((entry) => "number" in entry && entry.field?.name === "Retry Count");
            return value && "number" in value ? value.number : null;
          })(),
          prLink: selections.get("PR Link / failure summary") ?? null,
        });
      }
      hasNextPage = pageInfo.hasNextPage === true;
      cursor = typeof pageInfo.endCursor === "string" ? pageInfo.endCursor : null;
      if (hasNextPage && !cursor) throw new Error("GitHub pagination did not return a cursor");
    }
    const snapshot = { id: projectId, fields, items };
    this.snapshot = snapshot;
    return snapshot;
  }

  private field(name: string): Field {
    const field = this.snapshot?.fields.find((candidate) => candidate.name === name);
    if (!field) throw new Error(`GitHub Project is missing the '${name}' field`);
    return field;
  }

  private async updateField(itemId: string, fieldName: string, value: { singleSelectOptionId: string } | { text: string } | { number: number }): Promise<void> {
    const projectId = this.snapshot?.id;
    if (!projectId) throw new Error("GitHub project has not been loaded");
    const fieldId = this.field(fieldName).id;
    const graphqlValue = "singleSelectOptionId" in value
      ? `{singleSelectOptionId:${JSON.stringify(value.singleSelectOptionId)}}`
      : "text" in value
        ? `{text:${JSON.stringify(value.text)}}`
        : `{number:${value.number}}`;
    const query = `mutation{updateProjectV2ItemFieldValue(input:{projectId:${JSON.stringify(projectId)},itemId:${JSON.stringify(itemId)},fieldId:${JSON.stringify(fieldId)},value:${graphqlValue}}){projectV2Item{id}}}`;
    await this.graphql(query, {});
  }

  async setStatus(itemId: string, status: string): Promise<void> {
    const field = this.field(this.config.fields.status);
    const option = field.options?.find((candidate) => candidate.name === status);
    if (!option) throw new Error(`GitHub Project Status option '${status}' does not exist`);
    await this.updateField(itemId, field.name, { singleSelectOptionId: option.id });
  }

  async setText(itemId: string, fieldName: string, text: string): Promise<void> {
    await this.updateField(itemId, fieldName, { text });
  }

  async setNumber(itemId: string, fieldName: string, number: number): Promise<void> {
    await this.updateField(itemId, fieldName, { number });
  }

  async addIssueComment(issueNumber: number, body: string): Promise<void> {
    await this.gh(["api", `repos/${this.config.github.owner}/${this.config.github.repository}/issues/${issueNumber}/comments`, "-f", `body=${body}`]);
  }

  async pullRequestState(number: number): Promise<{ state: string; mergedAt: string | null; url: string }> {
    const query = `query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){state mergedAt url}}}`;
    const data = assertObject(await this.graphql(query, { owner: this.config.github.owner, repo: this.config.github.repository, number }), "pull request data");
    const repository = assertObject(data.repository, "repository");
    const pr = assertObject(repository.pullRequest, "pull request");
    return { state: stringValue(pr.state, "pull request state"), mergedAt: typeof pr.mergedAt === "string" ? pr.mergedAt : null, url: stringValue(pr.url, "pull request URL") };
  }

  async createDraftPullRequest(input: { title: string; body: string; branch: string }): Promise<string> {
    return this.gh([
      "pr", "create", "--draft", "--repo", `${this.config.github.owner}/${this.config.github.repository}`,
      "--base", this.config.pr.base_branch, "--head", input.branch, "--title", input.title, "--body", input.body,
    ], { timeoutMs: 120_000 });
  }

  async checkBranchProtection(): Promise<{ protected: boolean; requiredReviews: number | null; requiredChecks: string[] }> {
    const result = await this.runner("gh", ["api", `repos/${this.config.github.owner}/${this.config.github.repository}/branches/${this.config.pr.base_branch}/protection`], {
      timeoutMs: 30_000,
      maxOutputBytes: this.config.max_process_output_bytes,
    });
    if (result.code !== 0) {
      const message = result.stderr || result.stdout || "branch protection query failed";
      if (/HTTP 404|Not Found/i.test(message)) return { protected: false, requiredReviews: null, requiredChecks: [] };
      throw new Error(redactError(message));
    }
    const protection = assertObject(JSON.parse(result.stdout) as unknown, "branch protection");
    const reviews = protection.required_pull_request_reviews && typeof protection.required_pull_request_reviews === "object"
      ? protection.required_pull_request_reviews as Record<string, unknown>
      : null;
    const checks = protection.required_status_checks && typeof protection.required_status_checks === "object"
      ? protection.required_status_checks as Record<string, unknown>
      : null;
    return {
      protected: true,
      requiredReviews: typeof reviews?.required_approving_review_count === "number" ? reviews.required_approving_review_count : 0,
      requiredChecks: Array.isArray(checks?.contexts) ? checks.contexts.filter((item): item is string => typeof item === "string") : [],
    };
  }
}

export function issueDependencies(item: ProjectItem): DependencyRef[] {
  return item.blockedBy;
}
