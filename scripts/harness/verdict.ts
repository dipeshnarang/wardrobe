import fs from "node:fs";
import path from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import * as addFormatsModule from "ajv-formats";
import type { ErrorObject, ValidateFunction } from "ajv";
import { harnessDir, packageRoot } from "./paths.js";
import type { Role } from "./roles.js";

export type Finding = {
  severity: "critical" | "high" | "medium" | "low" | "info";
  location: string;
  message: string;
  code: "implementation" | "tests" | null;
};

export type Verdict = {
  role: string;
  runId: string;
  verdict: "PASS" | "FAIL";
  summary: string;
  evidence: { source: string; detail: string }[];
  findings: Finding[];
  timestamp: string;
};

let validator: ValidateFunction | undefined;

export function verdictValidator(root = packageRoot()): ValidateFunction {
  const cached = validator;
  if (cached) return cached;
  {
    const ajv = new Ajv2020({ allErrors: true, strict: true });
    const addFormats = addFormatsModule.default as unknown as (instance: Ajv2020) => void;
    addFormats(ajv);
    const schemaPath = path.join(harnessDir(root), "schemas", "verdict.schema.json");
    const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8")) as object;
    validator = ajv.compile(schema);
  }
  return validator as ValidateFunction;
}

export function resetVerdictValidator(): void {
  validator = undefined;
}

export function validateVerdict(input: unknown, root = packageRoot()): { ok: true; verdict: Verdict } | { ok: false; errors: string } {
  const validate = verdictValidator(root);
  if (validate(input)) {
    return { ok: true, verdict: input as Verdict };
  }
  const errors = (validate.errors ?? []).map((error: ErrorObject) => `${error.instancePath || "/"} ${error.message}`).join("; ");
  return { ok: false, errors: errors || "invalid verdict" };
}

export function parseVerdictJson(raw: string, root = packageRoot()): { ok: true; verdict: Verdict } | { ok: false; errors: string } {
  const candidates: unknown[] = [];
  try {
    candidates.push(JSON.parse(raw));
  } catch {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        candidates.push(JSON.parse(raw.slice(start, end + 1)));
      } catch {
        return { ok: false, errors: "verdict output is not json" };
      }
    } else {
      return { ok: false, errors: "verdict output is not json" };
    }
  }
  for (const candidate of candidates) {
    if (candidate && typeof candidate === "object" && "structured_output" in candidate) {
      const structured = (candidate as { structured_output: unknown }).structured_output;
      const validated = validateVerdict(structured, root);
      if (validated.ok) return validated;
    }
    if (candidate && typeof candidate === "object" && "result" in candidate && typeof (candidate as { result: unknown }).result === "string") {
      const nested = parseVerdictJson((candidate as { result: string }).result, root);
      if (nested.ok) return nested;
    }
    const validated = validateVerdict(candidate, root);
    if (validated.ok) return validated;
  }
  return { ok: false, errors: "verdict did not match schema" };
}

export function failedVerdict(role: Role, runId: string, summary: string, timestamp = new Date().toISOString()): Verdict {
  return {
    role,
    runId,
    verdict: "FAIL",
    summary,
    evidence: [{ source: "harness", detail: summary }],
    findings: [{ severity: "high", location: role, message: summary, code: null }],
    timestamp,
  };
}

export function enforceSecurityPolicy(
  verdict: Verdict,
  limits: { unresolved_critical: number; unresolved_high: number },
): Verdict {
  if (verdict.role !== "security-reviewer") return verdict;
  const critical = verdict.findings.filter((finding) => finding.severity === "critical").length;
  const high = verdict.findings.filter((finding) => finding.severity === "high").length;
  if (critical > limits.unresolved_critical || high > limits.unresolved_high) {
    return {
      ...verdict,
      verdict: "FAIL",
      summary: `${verdict.summary} Unresolved security findings exceed the gate.`,
    };
  }
  return verdict;
}
