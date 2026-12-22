import { ghCliCandidates, resolveBinary, runCommand } from "../exec.js";
import { formatRoomUri, sameIdentity } from "../protocol.js";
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
        details: { exitCode: res.exitCode },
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

  private async comments(cli: string, repo: string, number: number) {
    const res = await this.runner(cli, [
      "api", "repos/" + repo + "/issues/" + number + "/comments?per_page=100",
      "--paginate", "--slurp",
    ], { timeoutMs: 20_000 });
    if (res.exitCode !== 0) throw new Error("Unable to verify complete issue history.");
    const pages = JSON.parse(res.stdout);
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

    const warnings = await this.assertPrivateRepo(cliPath, fullRepo, input.allowPublic);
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
    const res = await this.runner(cliPath,
      ["issue", "comment", String(number), "--repo", fullRepo, "--body-file", "-"],
      { stdin: input.formattedBody + "\n\n" + marker, timeoutMs: 15_000 }
    ).catch(() => null);
    if (res?.exitCode === 0) return { url: res.stdout.trim().split(/\s+/).find(s => /^https?:\/\//.test(s)), warnings };
    const saved = await find();
    if (saved) return { url: saved.url, warnings };
    throw new Error("Comment unconfirmed. Re-read the issue before retrying.");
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
        "number,title,body,author,createdAt,state,url",
      ],
      { timeoutMs: 15_000 },
    );
    if (res.exitCode !== 0) {
      throw new Error(
        `Failed to read ${fullRepo}#${room.issueNumber}: ${res.stderr.trim() || res.stdout.trim()}`,
      );
    }

    const issue = JSON.parse(res.stdout) as GhIssueView;
    issue.comments = await this.comments(cliPath, fullRepo, room.issueNumber);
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
