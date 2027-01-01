#!/usr/bin/env node
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { EnvoyEngine } from "./engine.js";
import { scanOutbound } from "./redaction.js";
import { createEnvoyServer, PACKAGE_VERSION } from "./server.js";
import type { TransportName } from "./types.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const BUNDLED_SKILL_PATH = resolve(__dirname, "..", "SKILL.md");

function printHelp(): void {
  process.stdout.write(`agent-envoy v${PACKAGE_VERSION}

Stop being a meat proxy. Zero-server MCP for AI agents to collaborate across
local desktop apps (Codex & Antigravity) or across people via Feishu (lark-cli),
GitHub Issues (gh), or a private local directory.

Usage:
  agent-envoy mcp                                      Start MCP stdio server
  agent-envoy desktop <subcommand> [options]           macOS Desktop pairing CLI (doctor|install|upgrade|link-bin|uninstall|recover|status|reload|chats|pair|helper|approve|access|start|pause)
  agent-envoy desktop upgrade [--yes] [--no-reload] [--force] [--json]
  envoy-pair [--lead codex|agy] [--name <name>] [--preview [on|off]|--no-preview] [--repo]      One-command macOS Desktop bind for the current window + latest peer
  agent-envoy doctor [feishu|github|local|all] [--json] Check CLI & auth readiness
  agent-envoy install-skill [--target <dir>] [--agent antigravity|claude|codex] [--dry-run]
  agent-envoy redact-check [--strict-emails]           Scan stdin for secrets/PII
  agent-envoy --version                                Print version
  agent-envoy --help                                   Show this help
`);
}

function defaultSkillTarget(agent?: string): string {
  const home = homedir();
  switch ((agent ?? "").toLowerCase()) {
    case "claude":
    case "claude-code":
      return join(home, ".claude", "skills", "agent-envoy");
    case "codex":
      return join(home, ".codex", "skills", "agent-envoy");
    case "antigravity":
    default:
      return join(home, ".gemini", "config", "skills", "agent-envoy");
  }
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function cmdDoctor(args: string[]): Promise<void> {
  const asJson = args.includes("--json");
  const pos = args.find((a) => !a.startsWith("-"));
  const transport = (pos ?? "all") as TransportName | "all";
  if (!["feishu", "github", "local", "all"].includes(transport)) {
    throw new Error(`Invalid transport "${transport}". Use feishu, github, local, or all.`);
  }
  const engine = new EnvoyEngine();
  const res = await engine.doctor(transport);

  if (asJson) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  for (const r of res.results) {
    const icon = r.status === "ready" ? "OK" : "SETUP_REQUIRED";
    process.stdout.write(`[${icon}] ${r.transport}: ${r.status}`);
    if (r.cliPath) process.stdout.write(` (cli: ${r.cliPath})`);
    if (r.identity) process.stdout.write(` (identity: ${r.identity})`);
    process.stdout.write("\n");
    if (r.status !== "ready") {
      process.stdout.write(`  Note: ${r.consentPrompt}\n`);
      for (const step of [...r.installSteps, ...r.loginSteps]) {
        process.stdout.write(`  - ${step}\n`);
      }
    }
  }
}

async function cmdInstallSkill(args: string[]): Promise<void> {
  const dryRun = args.includes("--dry-run");
  const targetFlag = getFlagValue(args, "--target");
  const agentFlag = getFlagValue(args, "--agent");
  const targetDir = resolve(targetFlag ?? defaultSkillTarget(agentFlag));
  const destFile = join(targetDir, "SKILL.md");

  await readFile(BUNDLED_SKILL_PATH, "utf8");

  if (dryRun) {
    process.stdout.write(`[dry-run] Would copy ${BUNDLED_SKILL_PATH} -> ${destFile}\n`);
    return;
  }
  await mkdir(targetDir, { recursive: true });
  await copyFile(BUNDLED_SKILL_PATH, destFile);
  process.stdout.write(`Installed SKILL.md to ${destFile}\n`);
}

async function cmdRedactCheck(args: string[]): Promise<void> {
  const strictEmails = args.includes("--strict-emails");
  const input = await readStdin();
  const res = scanOutbound(input, { strictEmails });
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  if (!res.ok) process.exit(2);
}

function printPairAliasHelp(): void {
  process.stdout.write(`envoy-pair v${PACKAGE_VERSION}

One-command macOS Desktop bind (run on ONE side only).
Auto-detects the current Codex or Antigravity window and binds it to the latest unpaired peer.

Usage:
  envoy-pair [--lead codex|agy] [--name <name>] [--preview [on|off]|--no-preview] [--repo] [--no-reverse] [--no-start] [--codex <id|self|latest>] [--agy <id|self|latest>] [--json]
  envoy-pair --version
  envoy-pair --help

New pairs use the initiating side as lead (fallback codex). Saved pairs retain their lead.
Switch via agent-envoy desktop access <group> --lead codex|agy or the dashboard.
Read-only local preview defaults on. Local code access defaults off.
Optional tip: choose "Always allow" once for envoy-pair and agent_envoy_local in your client.
After upgrading to v0.3.0 refresh both MCP connections once for envoy_preview.
`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const invokedAs = basename(process.argv[1] ?? "").replace(/\.m?js$/i, "");
  const isPairAlias = invokedAs === "envoy-pair" || process.env.ENVOY_CLI_ALIAS === "envoy-pair";

  if (isPairAlias) {
    const first = args[0];
    if (first === "-v" || first === "--version") {
      process.stdout.write(`${PACKAGE_VERSION}\n`);
      return;
    }
    if (first === "-h" || first === "--help" || first === "help") {
      printPairAliasHelp();
      return;
    }
    const desktopCliUrl = new URL("../desktop/cli.mjs", import.meta.url).href;
    const mod = (await import(desktopCliUrl)) as {
      runDesktopCli: (desktopArgs: string[]) => Promise<void>;
    };
    const pairArgs = args.includes("--auto") ? args : ["--auto", ...args];
    await mod.runDesktopCli(["pair", ...pairArgs]);
    return;
  }

  const cmd = args[0];

  if (!cmd) {
    if (!process.stdin.isTTY) {
      const server = createEnvoyServer();
      await server.connect(new StdioServerTransport());
      return;
    }
    printHelp();
    return;
  }

  switch (cmd) {
    case "mcp": {
      const server = createEnvoyServer();
      await server.connect(new StdioServerTransport());
      return;
    }
    case "desktop": {
      const desktopCliUrl = new URL("../desktop/cli.mjs", import.meta.url).href;
      const mod = (await import(desktopCliUrl)) as {
        runDesktopCli: (desktopArgs: string[]) => Promise<void>;
      };
      await mod.runDesktopCli(args.slice(1));
      return;
    }
    case "doctor":
      await cmdDoctor(args.slice(1));
      return;
    case "install-skill":
      await cmdInstallSkill(args.slice(1));
      return;
    case "redact-check":
      await cmdRedactCheck(args.slice(1));
      return;
    case "-v":
    case "--version":
      process.stdout.write(`${PACKAGE_VERSION}\n`);
      return;
    case "-h":
    case "--help":
      printHelp();
      return;
    default:
      throw new Error(`Unknown command "${cmd}". Run "agent-envoy --help".`);
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
