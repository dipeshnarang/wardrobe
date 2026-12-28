const ALLOWED: Record<string, string[]> = {
  Implement: ["In Progress"],
  "In Progress": ["In Review", "Blocked"],
  "In Review": ["Done"],
  Blocked: [],
  Done: [],
  "To Do": [],
};

export function assertTransition(from: string | null, to: string): void {
  const next = from ? ALLOWED[from] : undefined;
  if (!from || !next || !next.includes(to)) {
    throw new Error(`Illegal status transition ${from ?? "missing"} -> ${to}`);
  }
}
