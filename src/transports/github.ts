import { ghCliCandidates, resolveBinary, runCommand } from "../exec.js";
import { formatRoomUri } from "../protocol.js";
import type {
  CommandRunner,
  DoctorResult,
  EnvoyTransport,
  OpenTransportInput,
  OpenTransportResult,
  RawRoomMessage,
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
  private readonly binOverride?: string;

  constructor(options: { runner?: CommandRunner; binary?: string } = {}) {
    this.runner = options.runner ?? runCommand;
    this.binOverride = options.binary;
  }

  private async getBinary(): Promise<string | null> {
    if (this.binOverride) {
      const probe = await this.runner(this.binOverride, ["--version"], { timeoutMs: 5_000 });
      return probe.exitCode === 127 ? null : this.binOverride;
    }
    return resolveBinary("gh", ghCliCandidates(), this.runner);
  }

  async doctor(): Promise<DoctorResult> {
    const cliPath = await this.getBinary();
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

    const res = await this.runner(cliPath, ["auth", "status"], { timeoutMs: 10_000 });
    const combined = `${res.stdout}\n${res.stderr}`.trim();
    if (res.exitCode !== 0) {
      return {
        transport: "github",
        status: "not_logged_in",
        cliPath,
        askUserConsentFirst: true,
        consentPrompt:
          "GitHub CLI (gh) is installed but not logged in. Ask your user for explicit permission before running `gh auth login`.",
        installSteps: [],
        loginSteps,
        details: { output: combined.slice(0, 400) },
      };
    }

    const userMatch = /Logged in to [^\s]+ account ([A-Za-z0-9-]+)/i.exec(combined);
    return {
      transport: "github",
      status: "ready",
      cliPath,
      identity: userMatch?.[1],
      askUserConsentFirst: true,
      consentPrompt: "GitHub CLI (gh) is ready. Prefer a PRIVATE repository for agent collaboration.",
      installSteps: [],
      loginSteps: [],
    };
  }

  private async getSelfLogin(cliPath: string): Promise<string | undefined> {
    const res = await this.runner(cliPath, ["api", "user", "--jq", ".login"], {
      timeoutMs: 10_000,
    });
    if (res.exitCode !== 0) return undefined;
    const login = res.stdout.trim();
    return login || undefined;
  }

  async open(input: OpenTransportInput): Promise<OpenTransportResult> {
    const cliPath = await this.getBinary();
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

    const warnings: string[] = [];
    const visRes = await this.runner(
      cliPath,
      ["repo", "view", fullRepo, "--json", "isPrivate"],
      { timeoutMs: 10_000 },
    );
    if (visRes.exitCode === 0) {
      try {
        const vis = JSON.parse(visRes.stdout) as { isPrivate?: boolean };
        if (vis.isPrivate === false) {
          warnings.push(
            `Repository ${fullRepo} is PUBLIC. Consider using a private repo for internal alignment.`,
          );
        }
      } catch {
        // Ignore parse failure on visibility hint.
      }
    }

    const title = `[agent-envoy] ${input.topic}`.slice(0, 120);
    const createRes = await this.runner(
      cliPath,
      ["issue", "create", "--repo", fullRepo, "--title", title, "--body-file", "-"],
      { stdin: input.formattedBody, timeoutMs: 15_000 },
    );
    if (createRes.exitCode !== 0) {
      throw new Error(
        `Failed to create GitHub issue in ${fullRepo}: ${createRes.stderr.trim() || createRes.stdout.trim()}`,
      );
    }

    const url = createRes.stdout.trim().split(/\s+/).find((s) => /^https?:\/\//.test(s)) ?? "";
    const numMatch = /\/issues\/(\d+)/.exec(url);
    if (!numMatch) {
      throw new Error(
        `GitHub issue created, but could not parse issue number from output: "${createRes.stdout.trim()}".`,
      );
    }
    const issueNumber = Number(numMatch[1]);
    const selfIdentity = await this.getSelfLogin(cliPath);

    return {
      roomUri: formatRoomUri({ transport: "github", owner, repo, issueNumber }),
      issueNumber,
      url: url || undefined,
      selfIdentity,
      warnings,
    };
  }

  async send(input: SendTransportInput): Promise<SendTransportResult> {
    if (input.room.transport !== "github") {
      throw new Error("GitHubTransport received non-github room URI.");
    }
    const cliPath = await this.getBinary();
    if (!cliPath) {
      throw new Error(
        "SETUP_REQUIRED: gh CLI is not installed. Run envoy_doctor first and ask your user for consent before installing.",
      );
    }
    const fullRepo = `${input.room.owner}/${input.room.repo}`;
    const res = await this.runner(
      cliPath,
      [
        "issue",
        "comment",
        String(input.room.issueNumber),
        "--repo",
        fullRepo,
        "--body-file",
        "-",
      ],
      { stdin: input.formattedBody, timeoutMs: 15_000 },
    );
    if (res.exitCode !== 0) {
      throw new Error(
        `Failed to post comment on ${fullRepo}#${input.room.issueNumber}: ${res.stderr.trim() || res.stdout.trim()}`,
      );
    }
    const url = res.stdout.trim().split(/\s+/).find((s) => /^https?:\/\//.test(s));
    return { url };
  }

  async read(room: RoomUriParts): Promise<ReadTransportResult> {
    if (room.transport !== "github") {
      throw new Error("GitHubTransport received non-github room URI.");
    }
    const cliPath = await this.getBinary();
    if (!cliPath) {
      throw new Error(
        "SETUP_REQUIRED: gh CLI is not installed. Run envoy_doctor first and ask your user for consent before installing.",
      );
    }
    const fullRepo = `${room.owner}/${room.repo}`;
    const selfIdentity = await this.getSelfLogin(cliPath);
    const res = await this.runner(
      cliPath,
      [
        "issue",
        "view",
        String(room.issueNumber),
        "--repo",
        fullRepo,
        "--json",
        "number,title,body,author,createdAt,state,url,comments",
      ],
      { timeoutMs: 15_000 },
    );
    if (res.exitCode !== 0) {
      throw new Error(
        `Failed to read ${fullRepo}#${room.issueNumber}: ${res.stderr.trim() || res.stdout.trim()}`,
      );
    }

    const issue = JSON.parse(res.stdout) as GhIssueView;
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

    return { selfIdentity, messages };
  }
}
