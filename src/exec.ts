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

// Preserve rejected runner diagnostics without ever retrying the operation.
export function commandFailure(error: unknown): CommandResult {
  if (error instanceof ReadDeadlineExceeded) throw error;
  return { exitCode: -1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
}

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

// A wait deadline is shared by all subprocesses of one poll, including probes.
export class ReadDeadlineExceeded extends Error {}

function bounded(run: CommandRunner, deadline?: number): CommandRunner {
  if (deadline === undefined) return run;
  return async (path, args, options = {}) => {
    const left = deadline - Date.now();
    if (left <= 0) throw new ReadDeadlineExceeded("Wait deadline reached");
    const result = await run(path, args, {
      ...options, timeoutMs: Math.min(left, options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    if (result.exitCode !== 0 && Date.now() >= deadline) {
      throw new ReadDeadlineExceeded("Wait deadline reached");
    }
    return result;
  };
}

/** Cache successful executable discovery only. Never replay a possible write. */
export class TransportCli {
  private cachedBinary: string | null = null;
  constructor(
    private readonly name: string,
    private readonly candidates: () => string[],
    private readonly execute: CommandRunner,
    private readonly override?: string,
  ) {}

  async binary(deadline?: number): Promise<string | null> {
    if (this.cachedBinary) return this.cachedBinary;
    const path = await resolveBinary(this.override || this.name,
      this.override ? [] : this.candidates(), bounded(this.execute, deadline));
    if (path) this.cachedBinary = path;
    return path;
  }

  readonly run: CommandRunner = async (path, args, options) => {
    const result = await this.execute(path, args, options);
    if (result.exitCode === 127 && this.cachedBinary === path) this.cachedBinary = null;
    return result;
  };

  // Only used in transport.read, never halfway through a send/open.
  reader(deadline?: number): CommandRunner {
    const run = bounded(this.run, deadline);
    return async (path, args, options) => {
      const result = await run(this.cachedBinary ?? path, args, options);
      if (result.exitCode !== 127) return result;
      const fresh = await this.binary(deadline);
      return fresh ? run(fresh, args, options) : result;
    };
  }
}
