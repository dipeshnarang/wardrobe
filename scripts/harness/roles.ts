export const ROLES = [
  "spec-agent",
  "spec-reviewer",
  "planner",
  "plan-reviewer",
  "maker",
  "test-writer",
  "test-checker",
  "code-checker",
  "security-reviewer",
  "pr-agent",
] as const;

export type Role = (typeof ROLES)[number];

export const ARTIFACT_NAME: Record<Role, string> = {
  "spec-agent": "spec.md",
  "spec-reviewer": "spec-review.md",
  planner: "plan.md",
  "plan-reviewer": "plan-review.md",
  maker: "implementation.md",
  "test-writer": "test-plan.md",
  "test-checker": "test-review.md",
  "code-checker": "code-review.md",
  "security-reviewer": "security-review.md",
  "pr-agent": "pr.md",
};

const REVIEW_HEADINGS = [
  "## Verdict:",
  "## Evidence",
  "## Blocking findings",
  "## Non-blocking findings",
  "## Required corrections",
];

export const ARTIFACT_HEADINGS: Record<Role, string[]> = {
  "spec-agent": [
    "# Issue specification",
    "## Issue and objective",
    "## Acceptance criteria",
    "## In scope / out of scope",
    "## Affected files and interfaces",
    "## Data, ownership and privacy",
    "## Edge cases and failure behavior",
    "## Test scenarios",
    "## Open questions and assumptions",
  ],
  "spec-reviewer": ["# Specification review", ...REVIEW_HEADINGS],
  planner: [
    "# Implementation plan",
    "## Requirement-to-file mapping",
    "## Ordered steps",
    "## Data migrations and rollback",
    "## Tests and verification commands",
    "## Risks and dependencies",
    "## Scope exclusions",
  ],
  "plan-reviewer": ["# Plan review", ...REVIEW_HEADINGS],
  maker: ["# Implementation"],
  "test-writer": ["# Test plan"],
  "test-checker": ["# Test review", ...REVIEW_HEADINGS],
  "code-checker": ["# Code review", ...REVIEW_HEADINGS],
  "security-reviewer": ["# Security review", ...REVIEW_HEADINGS],
  "pr-agent": [
    "## Issue",
    "## Changes",
    "## Acceptance criteria mapping",
    "## Tests and coverage",
    "## Security review",
    "## Known limitations",
    "## Human review checklist",
  ],
};

export function isRole(value: string): value is Role {
  return (ROLES as readonly string[]).includes(value);
}

export function retryTarget(role: Role, codes: string[]): Role {
  if (role === "test-writer") return "test-writer";
  if (role === "test-checker") {
    return codes.includes("implementation") ? "maker" : "test-writer";
  }
  return "maker";
}

export const SPEC_PAIR = ["spec-agent", "spec-reviewer"] as const;
export const PLAN_PAIR = ["planner", "plan-reviewer"] as const;
export const IMPLEMENTATION_SEQUENCE: Role[] = [
  "maker",
  "test-writer",
  "test-checker",
  "code-checker",
  "security-reviewer",
];
