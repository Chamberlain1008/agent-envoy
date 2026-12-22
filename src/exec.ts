import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CommandOptions, CommandResult, CommandRunner } from "./types.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_BUFFER_BYTES = 10 * 1024 * 1024;

export const runCommand: CommandRunner = (
  cmd: string,
  args: string[],
  options: CommandOptions = {},
): Promise<CommandResult> => {
  return new Promise((resolve) => {
    const child = execFile(
      cmd,
      args,
      {
        timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER_BYTES,
        env: options.env ?? process.env,
        shell: false,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout: stdout ?? "", stderr: stderr ?? "", exitCode: 0 });
          return;
        }
        const errCode = (error as { code?: unknown }).code;
        const code = typeof errCode === "number" ? errCode : errCode === "ENOENT" ? 127 : 1;
        resolve({
          stdout: stdout ?? "",
          stderr: stderr || error.message || "",
          exitCode: code,
        });
      },
    );

    if (options.stdin !== undefined && child.stdin) {
      child.stdin.write(options.stdin);
      child.stdin.end();
    }
  });
};

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function resolveBinary(
  name: string,
  extraCandidates: string[] = [],
  runner: CommandRunner = runCommand,
): Promise<string | null> {
  const probe = await runner(name, ["--version"], { timeoutMs: 5_000 });
  if (probe.exitCode !== 127) {
    return name;
  }
  for (const candidate of extraCandidates) {
    if (await isExecutable(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function larkCliCandidates(): string[] {
  const home = homedir();
  return [
    join(home, ".local", "bin", "lark-cli"),
    "/opt/homebrew/bin/lark-cli",
    "/usr/local/bin/lark-cli",
  ];
}

export function ghCliCandidates(): string[] {
  const home = homedir();
  return [
    "/opt/homebrew/bin/gh",
    "/usr/local/bin/gh",
    join(home, ".local", "bin", "gh"),
  ];
}
