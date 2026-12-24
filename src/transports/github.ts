import { safeDiagnostic } from "../redaction.js";
import { commandFailure, ghCliCandidates, TransportCli, runCommand } from "../exec.js";
import { formatRoomUri, parseEnvelope, sameIdentity } from "../protocol.js";
import type {
  CommandRunner,
  DoctorResult,
  EnvoyTransport,
  OpenTransportInput,
  OpenTransportResult,
  RawRoomMessage,
  ReadTransportOptions,
  ReadTransportResult,
  RoomUriParts,
  SendTransportInput,
  SendTransportResult,
} from "../types.js";

const REPO_PATTERN = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;

interface GhIssueView {
  number?: number;
  title?: string;
  body?: string;
  url?: string;
  state?: string;
  createdAt?: string;
  author?: { login?: string };
  comments?: Array<{
    id?: string;
    body?: string;
    createdAt?: string;
    author?: { login?: string };
  }>;
}

export class GitHubTransport implements EnvoyTransport {
  readonly name = "github" as const;
  private readonly runner: CommandRunner;
  private readonly cli: TransportCli;

  constructor(options: { runner?: CommandRunner; binary?: string } = {}) {
    this.cli = new TransportCli("gh", ghCliCandidates, options.runner ?? runCommand, options.binary);
    this.runner = this.cli.run;
  }

  async doctor(): Promise<DoctorResult> {
    const cliPath = await this.cli.binary();
    const installSteps = [
      "macOS: brew install gh",
      "Other OS: https://cli.github.com/",
      "Verify installation with: gh --version",
    ];
    const loginSteps = [
      "Login with: gh auth login",
      "Verify login with: gh auth status",
    ];

    if (!cliPath) {
      return {
        transport: "github",
        status: "not_installed",
        askUserConsentFirst: true,
        consentPrompt:
          "GitHub CLI (gh) is not installed. Ask your user for explicit permission before installing gh and logging in.",
        installSteps,
        loginSteps,
      };
    }

    const identity = await this.getSelfLogin(cliPath).catch(() => undefined);
    if (!identity) {
      const auth = await this.runner(cliPath, ["auth", "status"], { timeoutMs: 10_000 }).catch(commandFailure);
      return {
        transport: "github", status: auth.exitCode === 0 ? "error" : "not_logged_in",
        cliPath, askUserConsentFirst: true,
        consentPrompt: "Cannot verify the active GitHub account. Check connectivity and gh auth status. Ask permission before login.",
        installSteps: [], loginSteps, details: { exitCode: auth.exitCode },
      };
    }

    return {
      transport: "github",
      status: "ready",
      cliPath,
      identity,
      askUserConsentFirst: true,
      consentPrompt: "GitHub CLI (gh) is ready. Prefer a PRIVATE repository for agent collaboration.",
      installSteps: [],
      loginSteps: [],
    };
  }

  private async getSelfLogin(cliPath: string, run = this.runner): Promise<string | undefined> {
    const res = await run(cliPath, ["api", "user", "--jq", ".login"], {
      timeoutMs: 10_000,
    });
    if (res.exitCode !== 0) return undefined;
    const login = res.stdout.trim();
    return /^[A-Za-z0-9_-]+$/.test(login) ? login : undefined;
  }

  private async assertPrivateRepo(cli: string, repo: string, allowPublic = false) {
    if (allowPublic === true) return ["PUBLIC visibility allowed. Anyone may see this issue."];
    const res = await this.runner(cli, ["repo", "view", repo, "--json", "isPrivate"],
      { timeoutMs: 10_000 }).catch(() => null);
    if (res?.exitCode === 0) {
      try {
        if (JSON.parse(res.stdout)?.isPrivate === true) {
          return ["Other collaborators with read access to this private repository can see this issue."];
        }
      } catch { /* Unknown visibility must block writes. */ }
    }
    throw new Error("PRIVATE_REPO_REQUIRED: public or unverified repository. No write attempted.");
  }

  private async comments(cli: string, repo: string, number: number, run = this.runner) {
    const res = await run(cli, [
      "api", "repos/" + repo + "/issues/" + number + "/comments?per_page=100",
      "--paginate", "--slurp",
    ], { timeoutMs: 20_000 }).catch(commandFailure);
    if (res.exitCode !== 0) throw new Error("Unable to verify complete issue history. " + safeDiagnostic(res.stderr));
    let pages: unknown;
    try {
      pages = JSON.parse(res.stdout);
    } catch {
      throw new Error("Invalid GitHub comment history.");
    }
    if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray)) {
      throw new Error("Incomplete GitHub comments.");
    }
    return pages.flat().map(c => ({
      id: String(c.id), author: c.user as { login?: string } | undefined,
      body: String(c.body ?? ""), url: c.html_url as string | undefined,
      createdAt: c.created_at as string | undefined,
    }));
  }

  async open(input: OpenTransportInput): Promise<OpenTransportResult> {
    const cliPath = await this.cli.binary();
    if (!cliPath) {
      throw new Error(
        "SETUP_REQUIRED: gh CLI is not installed. Run envoy_doctor first and ask your user for consent before installing.",
      );
    }
    const repoMatch = REPO_PATTERN.exec(input.target.trim());
    if (!repoMatch) {
      throw new Error(
        `Invalid GitHub target "${input.target}". Expected "owner/repo" (preferably a private repository).`,
      );
    }
    const owner = repoMatch[1];
    const repo = repoMatch[2];
    const fullRepo = `${owner}/${repo}`;

    const warnings = await this.assertPrivateRepo(cliPath, fullRepo, input.allowPublic);
    const selfIdentity = await this.getSelfLogin(cliPath).catch(() => undefined);
    if (!selfIdentity) throw new Error("GitHub identity unknown. No write attempted.");
    if (["peer", "human"].includes(parseEnvelope(input.formattedBody).header?.next ?? "")) {
      warnings.push("Any repository commenter can bind as the first valid peer. Use a specific GitHub login in shared repositories.");
    }
    const marker = `<!-- envoy-idempotency:${input.idempotencyKey} -->`;
    const result = (issueNumber: number, url?: string): OpenTransportResult => ({
      roomUri: formatRoomUri({ transport: "github", owner, repo, issueNumber }),
      issueNumber, url, selfIdentity, warnings,
    });
    const find = async () => {
      const list = await this.runner(cliPath, [
        "issue", "list", "--repo", fullRepo, "--author", selfIdentity, "--state", "all",
        "--limit", "100", "--json", "number,url,author,body",
      ], { timeoutMs: 15_000 }).catch(commandFailure);
      if (list.exitCode !== 0) throw new Error(`Issue lookup failed (exit ${list.exitCode}): ${safeDiagnostic(list.stderr)}`);
      let issues: GhIssueView[];
      try {
        issues = JSON.parse(list.stdout);
      } catch {
        throw new Error("Invalid GitHub issue list (invalid JSON). " + safeDiagnostic(list.stderr));
      }
      if (!Array.isArray(issues)) throw new Error("Invalid GitHub issue list.");
      const match = issues.find(i => sameIdentity("github", i.author?.login, selfIdentity)
        && i.body?.trimEnd().endsWith(marker));
      if (!match) return;
      if (!match.number || !Number.isSafeInteger(match.number)) throw new Error("Missing GitHub issue number.");
      return result(match.number, match.url);
    };
    const existing = await find();
    if (existing) return existing;
    const title = `[agent-envoy] ${input.topic}`.slice(0, 120);
    const created = await this.runner(
      cliPath,
      ["issue", "create", "--repo", fullRepo, "--title", title, "--body-file", "-"],
      { stdin: input.formattedBody + "\n\n" + marker, timeoutMs: 15_000 },
    ).catch(commandFailure);
    const url = created.stdout.trim().split(/\s+/).find(s => /^https?:\/\//.test(s));
    const number = url?.match(/\/issues\/(\d+)/)?.[1];
    if (created.exitCode === 0 && number) return result(Number(number), url);
    const saved = await find().catch(() => undefined);
    if (saved) return saved;
    throw new Error(`Issue creation unconfirmed (exit ${created.exitCode}). Inspect recent issues before retrying. ${safeDiagnostic(created.stderr || "No issue URL")}`);
  }

  async send(input: SendTransportInput): Promise<SendTransportResult> {
    if (input.room.transport !== "github") {
      throw new Error("GitHubTransport received non-github room URI.");
    }
    const cliPath = await this.cli.binary();
    if (!cliPath) {
      throw new Error(
        "SETUP_REQUIRED: gh CLI is not installed. Run envoy_doctor first and ask your user for consent before installing.",
      );
    }
    const fullRepo = `${input.room.owner}/${input.room.repo}`;
    const warnings = await this.assertPrivateRepo(cliPath, fullRepo, input.allowPublic);
    const login = await this.getSelfLogin(cliPath);
    if (!login || (input.expectedSelf && !sameIdentity("github", input.expectedSelf, login))) {
      throw new Error("GitHub identity unknown or changed.");
    }
    const marker = "<!-- envoy-idempotency:" + input.idempotencyKey + " -->";
    const number = input.room.issueNumber;
    const find = async () => (await this.comments(cliPath, fullRepo, number))
      .find(c => sameIdentity("github", c.author?.login, login) && c.body.includes(marker));
    const existing = await find();
    if (existing) return { url: existing.url, warnings };
    const state = await this.runner(cliPath,
      ["issue", "view", String(number), "--repo", fullRepo, "--json", "state"], { timeoutMs: 10_000 });
    if (state.exitCode !== 0) {
      throw new Error("Cannot verify GitHub issue state (exit " + state.exitCode +
        "). No write attempted. " + safeDiagnostic(state.stderr));
    }
    let issueState: unknown;
    try {
      issueState = JSON.parse(state.stdout)?.state;
    } catch {
      throw new Error("Cannot verify GitHub issue state (invalid JSON). No write attempted.");
    }
    if (issueState !== "OPEN") {
      throw new Error("ROOM_CLOSED or unverified GitHub issue state. No write attempted.");
    }
    const res = await this.runner(cliPath,
      ["issue", "comment", String(number), "--repo", fullRepo, "--body-file", "-"],
      { stdin: input.formattedBody + "\n\n" + marker, timeoutMs: 15_000 }
    ).catch(commandFailure);
    if (res.exitCode === 0) return { url: res.stdout.trim().split(/\s+/).find(s => /^https?:\/\//.test(s)), warnings };
    const saved = await find().catch(() => undefined);
    if (saved) return { url: saved.url, warnings };
    throw new Error(`Comment unconfirmed (exit ${res.exitCode}). Run envoy_read before retrying. ${safeDiagnostic(res.stderr || res.stdout)}`);
  }

  async read(room: RoomUriParts, options: ReadTransportOptions = {}): Promise<ReadTransportResult> {
    if (room.transport !== "github") {
      throw new Error("GitHubTransport received non-github room URI.");
    }
    const run = this.cli.reader(options.deadline);
    const cliPath = await this.cli.binary(options.deadline);
    if (!cliPath) {
      throw new Error(
        "SETUP_REQUIRED: gh CLI is not installed. Run envoy_doctor first and ask your user for consent before installing.",
      );
    }
    const fullRepo = `${room.owner}/${room.repo}`;
    const selfIdentity = await this.getSelfLogin(cliPath, run).catch(error => {
      throw new Error("GitHub identity lookup failed. " + safeDiagnostic(commandFailure(error).stderr));
    });
    const res = await run(
      cliPath,
      [
        "issue",
        "view",
        String(room.issueNumber),
        "--repo",
        fullRepo,
        "--json",
        "number,title,body,author,createdAt,state,url",
      ],
      { timeoutMs: 15_000 },
    ).catch(commandFailure);
    if (res.exitCode !== 0) {
      throw new Error(
        `Failed to read ${fullRepo}#${room.issueNumber}: ${safeDiagnostic(res.stderr.trim() || res.stdout.trim())}`,
      );
    }

    let issue: GhIssueView;
    try {
      issue = JSON.parse(res.stdout);
    } catch {
      throw new Error("Invalid GitHub issue response.");
    }
    issue.comments = await this.comments(cliPath, fullRepo, room.issueNumber, run);
    const messages: RawRoomMessage[] = [
      {
        id: `issue-${issue.number ?? room.issueNumber}`,
        authorId: issue.author?.login,
        authorName: issue.author?.login,
        createdAt: issue.createdAt,
        text: issue.body ?? "",
        isRoot: true,
      },
    ];
    for (let i = 0; i < (issue.comments?.length ?? 0); i++) {
      const c = issue.comments![i];
      messages.push({
        id: c.id ?? `comment-${i + 1}`,
        authorId: c.author?.login,
        authorName: c.author?.login,
        createdAt: c.createdAt,
        text: c.body ?? "",
        isRoot: false,
      });
    }

    return { selfIdentity, messages, platformClosed: issue.state === "CLOSED" };
  }
}
