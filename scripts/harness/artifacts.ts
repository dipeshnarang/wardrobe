import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ARTIFACT_HEADINGS, ARTIFACT_NAME, type Role } from "./roles.js";

export function missingHeadings(role: Role, content: string): string[] {
  return ARTIFACT_HEADINGS[role].filter((heading) => !content.includes(heading));
}

export function writeArtifact(directory: string, role: Role, content: string): string {
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, ARTIFACT_NAME[role]);
  fs.writeFileSync(file, content);
  return file;
}

export function checksumFile(file: string): string {
  const data = fs.readFileSync(file);
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function checksumDirectory(directory: string): { path: string; sha256: string }[] {
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory)
    .filter((name) => name.endsWith(".md") || name.endsWith(".json"))
    .sort()
    .map((name) => {
      const file = path.join(directory, name);
      return { path: name, sha256: checksumFile(file) };
    });
}
