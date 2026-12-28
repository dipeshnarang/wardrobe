export type ChangedCoverage = {
  covered: number;
  total: number;
  uncovered: { file: string; line: number }[];
};

export function meetsExclusiveThreshold(covered: number, total: number, minimumExclusive: number): boolean {
  if (total <= 0) return false;
  return (covered / total) * 100 > minimumExclusive;
}

export function isMeasuredSource(file: string): boolean {
  const normalized = file.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!/\.(ts|tsx|js|jsx|py)$/.test(normalized)) return false;
  if (normalized.includes("/__tests__/") || /\.test\.(ts|tsx|js|jsx)$/.test(normalized)) return false;
  if (normalized.startsWith("dist/") || normalized.startsWith("coverage/")) return false;
  if (normalized === "scripts/harness/cli.ts") return false;
  return true;
}

type LineHits = Map<string, Map<number, number>>;

export function parseLcov(lcov: string): LineHits {
  const files: LineHits = new Map();
  let current: Map<number, number> | undefined;
  let currentFile = "";
  for (const line of lcov.split("\n")) {
    if (line.startsWith("SF:")) {
      currentFile = normalizeFile(line.slice(3).trim());
      current = files.get(currentFile) ?? new Map();
      files.set(currentFile, current);
    } else if (line.startsWith("DA:") && current) {
      const [lineNo, hits] = line.slice(3).split(",");
      current.set(Number(lineNo), Number(hits));
    }
  }
  return files;
}

function normalizeFile(file: string): string {
  return file.replaceAll("\\", "/").replace(/^\.\//, "");
}

export function parseChangedLines(diff: string): Map<string, Set<number>> {
  const files = new Map<string, Set<number>>();
  let file = "";
  let newLine = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      const raw = line.slice(4).trim();
      file = raw === "/dev/null" ? "" : normalizeFile(raw.replace(/^b\//, ""));
      if (file && !files.has(file)) files.set(file, new Set());
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (!file) continue;
    if (line.startsWith("+")) {
      files.get(file)?.add(newLine);
      newLine += 1;
    } else if (line.startsWith("-")) {
      continue;
    } else if (line.startsWith("\\")) {
      continue;
    } else {
      newLine += 1;
    }
  }
  return files;
}

export function changedLineCoverage(diff: string, lcov: string, include: (file: string) => boolean = isMeasuredSource): ChangedCoverage {
  const hits = parseLcov(lcov);
  const changed = parseChangedLines(diff);
  let covered = 0;
  let total = 0;
  const uncovered: { file: string; line: number }[] = [];
  for (const [file, lines] of changed) {
    if (!include(file)) continue;
    const records = hits.get(file);
    if (!records || records.size === 0) {
      for (const line of [...lines].sort((a, b) => a - b)) {
        total += 1;
        uncovered.push({ file, line });
      }
      continue;
    }
    for (const line of [...lines].sort((a, b) => a - b)) {
      if (!records.has(line)) continue;
      total += 1;
      if ((records.get(line) ?? 0) > 0) covered += 1;
      else uncovered.push({ file, line });
    }
  }
  return { covered, total, uncovered };
}

export function diffForNewFile(file: string, lineCount: number): string {
  const body = [`diff --git a/${file} b/${file}`, `+++ b/${file}`, `@@ -0,0 +1,${lineCount} @@`];
  for (let index = 0; index < lineCount; index += 1) body.push("+line");
  return body.join("\n");
}
