import { spawn } from "node:child_process";

export type CommandResult = {
  code: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  outputExceeded?: boolean;
};

export type ProcessOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
};

export async function runProcess(
  command: string,
  args: string[],
  options: ProcessOptions = {},
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const timeoutMs = options.timeoutMs ?? 5 * 60_000;
    const maxOutputBytes = options.maxOutputBytes ?? 2_000_000;
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    let timedOut = false;
    let outputExceeded = false;
    let settled = false;
    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const stop = (reason: "timeout" | "output") => {
      if (reason === "timeout") timedOut = true;
      else outputExceeded = true;
      child.kill("SIGTERM");
      const forceKill = setTimeout(() => child.kill("SIGKILL"), 2_000);
      forceKill.unref();
    };
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    timer.unref();
    const append = (target: "stdout" | "stderr", chunk: Buffer | string) => {
      const value = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      outputBytes += Buffer.byteLength(value);
      if (outputBytes > maxOutputBytes) {
        stop("output");
        return;
      }
      if (target === "stdout") stdout += value;
      else stderr += value;
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => append("stdout", chunk));
    child.stderr.on("data", (chunk: string) => append("stderr", chunk));
    if (options.stdin !== undefined) child.stdin?.end(options.stdin);
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      finish({ code: code ?? 1, stdout, stderr, timedOut, outputExceeded });
    });
  });
}
