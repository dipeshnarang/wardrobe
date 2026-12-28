import path from "node:path";
import { fileURLToPath } from "node:url";

export function packageRoot(): string {
  return path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
}

export function harnessDir(root = packageRoot()): string {
  return path.join(root, ".harness");
}
