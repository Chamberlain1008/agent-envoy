import { safeDiagnostic } from "../redaction.js";
import { commandFailure, larkCliCandidates, TransportCli, runCommand } from "../exec.js";
import { feishuNext, formatEnvelope, formatRoomUri, parseEnvelope } from "../protocol.js";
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

interface LarkEnvelope {
  ok?: boolean;
  truncations?: unknown;
  meta?: { pagination?: { complete?: boolean } };
  data?: Record<string, unknown>;
  error?: {
    code?: number | string;
    message?: string;
    hint?: string;
    [k: string]: unknown;
  };
}

// Bind the wire header only after the platform has verified the chat and sender.
function bindEnvelope(text: string, self: string, peer?: string) {
  const { header, body } = parseEnvelope(text);
  if (!header) return { text, nextTurn: undefined };
  const nextTurn = feishuNext(header.next, peer);
  return { text: formatEnvelope({ ...header, from: self, next: nextTurn }, body), nextTurn };
}

function parseJsonObject(raw: string): LarkEnvelope | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as LarkEnvelope;
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1)) as LarkEnvelope;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function isEnvelopeOk(exitCode: number, env: LarkEnvelope | null): boolean {
  if (env && typeof env.ok === "boolean") {
    return env.ok;
  }
  return exitCode === 0 && env !== null;
}

function extractMessageText(msg: Record<string, unknown>): string {
  const directContent = msg.content;
  if (typeof directContent === "string") {
    const trimmed = directContent.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (typeof parsed.text === "string") return parsed.text;
        return flattenPostContent(parsed);
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  }
  if (directContent && typeof directContent === "object") {
    const obj = directContent as Record<string, unknown>;
    if (typeof obj.text === "string") return obj.text;
    return flattenPostContent(obj);
  }
  const body = msg.body as Record<string, unknown> | undefined;
  if (body && typeof body.content === "string") {
    return extractMessageText({ content: body.content });
  }
  if (typeof msg.text === "string") return msg.text;
  return "";
}

function flattenPostContent(obj: Record<string, unknown>): string {
  const lines: string[] = [];
  const visitContent = (rows: unknown): void => {
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      if (!Array.isArray(row)) continue;
      const parts: string[] = [];
      for (const el of row) {
        if (!el || typeof el !== "object") continue;
        const node = el as Record<string, unknown>;
        if (typeof node.text === "string") parts.push(node.text);
        else if (typeof node.href === "string") parts.push(node.href);
        else if (node.tag === "md" && typeof node.text === "string") parts.push(node.text);
      }
      if (parts.length > 0) lines.push(parts.join(""));
    }
  };

  if (typeof obj.title === "string" && obj.title.trim()) {
    lines.push(obj.title.trim());
  }
  if (Array.isArray(obj.content)) {
    visitContent(obj.content);
  } else {
    for (const val of Object.values(obj)) {
      if (val && typeof val === "object") {
        const locale = val as Record<string, unknown>;
        if (typeof locale.title === "string" && locale.title.trim()) {
          lines.push(locale.title.trim());
        }
        visitContent(locale.content);
        if (lines.length > 0) break;
      }
    }
  }
  return lines.join("\n").trim() || JSON.stringify(obj);
}

function normalizeLarkMessage(
  item: Record<string, unknown>,
  rootMessageId: string,
): RawRoomMessage | null {
  const id = typeof item.message_id === "string" ? item.message_id : "";
  if (!id) return null;
  const sender = (item.sender as Record<string, unknown> | undefined) ?? {};
  const authorId =
    typeof sender.id === "string"
      ? sender.id
      : typeof item.sender_id === "string"
        ? item.sender_id
        : undefined;
  const authorName =
    typeof sender.name === "string"
      ? sender.name
      : typeof item.sender_name === "string"
        ? item.sender_name
        : undefined;
  const createdAt =
    typeof item.create_time === "string" || typeof item.create_time === "number"
      ? String(item.create_time)
      : undefined;
  const text = extractMessageText(item);
  return {
    id,
    authorId,
    authorName,
    createdAt,
    text,
    isRoot: id === rootMessageId,
  };
}

function formatLarkError(prefix: string, env: LarkEnvelope | null, stderr: string): string {
  const errCode = env?.error?.code !== undefined ? ` (code ${String(env.error.code)})` : "";
  const errMsg = env?.error?.message || stderr.trim() || "Unknown lark-cli error";
  const hint = env?.error?.hint ? ` Hint: ${env.error.hint}` : "";
  return `${prefix}: ${safeDiagnostic((errCode + " " + errMsg + hint).trim())}`;
}

export class FeishuTransport implements EnvoyTransport {
  readonly name = "feishu" as const;
  private readonly runner: CommandRunner;
  private readonly cli: TransportCli;

  constructor(options: { runner?: CommandRunner; binary?: string } = {}) {
    this.cli = new TransportCli("lark-cli", larkCliCandidates, options.runner ?? runCommand, options.binary);
    this.runner = this.cli.run;
  }

  async doctor(): Promise<DoctorResult> {
    const cliPath = await this.cli.binary();
    const installSteps = [
      "Install official lark-cli following https://github.com/larksuite/cli",
      "Verify installation with: lark-cli --version",
    ];
    const loginSteps = [
      "First-time setup: lark-cli config init --new (shows a URL & QR code — ask user to open/scan and approve scopes)",
      "If already configured: lark-cli auth login --domain im,contact",
      "Verify login with: lark-cli auth status --json",
    ];

    if (!cliPath) {
      return {
        transport: "feishu",
        status: "not_installed",
        askUserConsentFirst: true,
        consentPrompt:
          "lark-cli is not installed on this machine. Ask your user for explicit permission before installing lark-cli and initiating Feishu OAuth login.",
        installSteps,
        loginSteps,
      };
    }

    const res = await this.runner(cliPath, ["auth", "status", "--json"], {
      timeoutMs: 10_000,
    });
    const env = parseJsonObject(res.stdout);
    const data = env?.data ?? {};
    const rawAny = (env ?? {}) as Record<string, unknown>;
    const identities = (rawAny.identities ?? data.identities) as
      | Record<string, Record<string, unknown>>
      | undefined;
    const userIdentity = identities?.user;

    const userStatus =
      typeof userIdentity?.status === "string" ? userIdentity.status : undefined;
    const hasUserIdentity =
      userIdentity?.available === true ||
      userStatus === "ready";

    const loggedIn =
      isEnvelopeOk(res.exitCode, env) &&
      (hasUserIdentity ||
        data.authenticated === true ||
        data.user_authenticated === true ||
        data.logged_in === true ||
        typeof data.user_name === "string" ||
        typeof data.user_open_id === "string" ||
        rawAny.authenticated === true ||
        rawAny.loggedIn === true);

    const identity =
      (typeof userIdentity?.userName === "string" && userIdentity.userName) ||
      (typeof userIdentity?.openId === "string" && userIdentity.openId) ||
      (typeof data.user_name === "string" && data.user_name) ||
      (typeof data.user_open_id === "string" && data.user_open_id) ||
      (typeof rawAny.userName === "string" && rawAny.userName) ||
      (typeof rawAny.openId === "string" && rawAny.openId) ||
      undefined;

    const scopeStr =
      typeof userIdentity?.scope === "string"
        ? userIdentity.scope
        : typeof data.scope === "string"
          ? data.scope
          : "";
    const scopes = new Set(scopeStr.split(/[\s,]+/));
    const missingRecommendedScopes = [
      ["im:chat:create_by_user"], ["im:message"],
      ["contact:user:search", "contact:user.basic_profile:readonly", "contact:user.base:readonly", "contact:user:readonly", "contact:contact:readonly"],
      ["im:chat:read", "im:chat:readonly", "im:chat"],
      ["im:chat.members:read", "im:chat.members:readonly", "im:chat", "im:chat:readonly"],
      ["im:message.send_as_user"],
    ].filter(group => !group.some(scope => scopes.has(scope))).map(group => group[0]);
    const statuses = [userIdentity?.tokenStatus, data.tokenStatus, rawAny.tokenStatus,
      userIdentity?.userTokenStatus, data.userTokenStatus, rawAny.userTokenStatus, userStatus]
      .filter((status): status is string => typeof status === "string");
    const invalid = statuses.find(status =>
      /^(expired|revoked|invalid|missing|unavailable|not_logged_in|unauthorized|error)$/i.test(status));
    const needsRefresh = statuses.some(status => /^needs_refresh$/i.test(status));
    const refreshExpiresAt = userIdentity?.refreshExpiresAt ?? data.refreshExpiresAt ?? rawAny.refreshExpiresAt;
    const canRefresh = userIdentity?.available === true && scopes.has("offline_access") &&
      typeof refreshExpiresAt === "string" && Date.parse(refreshExpiresAt) > Date.now();
    const unavailable = invalid ?? (needsRefresh && !canRefresh ? "needs_refresh" :
      userIdentity?.available === false ? "unavailable" : undefined);
    if (unavailable) {
      return {
        transport: "feishu", status: "not_logged_in", cliPath, identity, askUserConsentFirst: true,
        consentPrompt: "Feishu user token needs refresh. Ask permission before reauthorizing im and contact scopes.",
        installSteps: [], loginSteps, details: { userTokenStatus: unavailable, missingRecommendedScopes },
      };
    }

    if (!loggedIn) {
      return {
        transport: "feishu",
        status: "not_logged_in",
        cliPath,
        askUserConsentFirst: true,
        consentPrompt:
          "lark-cli is installed but not logged in. Ask your user for explicit permission before running `lark-cli config init --new` or `lark-cli auth login`.",
        installSteps: [],
        loginSteps,
        details: { userStatus, error: formatLarkError("Authentication failed", env, res.stderr) },
      };
    }

    const tokenStatus = needsRefresh ? "needs_refresh" : userStatus;
    return {
      transport: "feishu",
      status: "ready",
      cliPath,
      identity,
      askUserConsentFirst: true,
      consentPrompt: missingRecommendedScopes.length
        ? "Check missing or unverified scopes before proceeding: " + missingRecommendedScopes.join(", ")
        : "lark-cli is ready. Only proceed with actions authorized by your user.",
      installSteps: [],
      loginSteps: [],
      ...(tokenStatus || missingRecommendedScopes.length > 0
        ? {
            details: {
              ...(tokenStatus ? { userTokenStatus: tokenStatus } : {}),
              ...(missingRecommendedScopes.length > 0
                ? { missingRecommendedScopes }
                : {}),
            },
          }
        : {}),
    };
  }

  private async resolveSelf(cliPath: string, run = this.runner): Promise<{ openId?: string; name?: string }> {
    const res = await run(
      cliPath,
      ["contact", "+search-user", "--user-ids", "me", "--as", "user", "--format", "json"],
      { timeoutMs: 10_000 },
    ).catch(commandFailure);
    const env = parseJsonObject(res.stdout);
    const me = extractUserArray(env?.data)[0];
    if (res.exitCode !== 0 || env?.ok !== true || !me?.open_id || typeof me.open_id !== "string") {
      throw new Error(formatLarkError(`Missing Feishu identity (exit ${res.exitCode}). Check contact read permission`,
        env, res.stderr || "No open_id returned"));
    }
    return {
      openId: typeof me.open_id === "string" ? me.open_id : undefined,
      name: contactName(me),
    };
  }

  private async resolvePeerOpenId(
    cliPath: string,
    target: string,
  ): Promise<{ openId: string; name?: string }> {
    const normalizedTarget = target.trim();
    if (!normalizedTarget) throw new Error("Feishu peer target must not be blank.");
    if (normalizedTarget.startsWith("ou_")) {
      return { openId: normalizedTarget };
    }
    const res = await this.runner(
      cliPath,
      ["contact", "+search-user", "--query", normalizedTarget, "--as", "user", "--format", "json"],
      { timeoutMs: 10_000 },
    );
    const env = parseJsonObject(res.stdout);
    if (!isEnvelopeOk(res.exitCode, env)) {
      throw new Error(formatLarkError("Failed to look up Feishu peer user", env, res.stderr));
    }
    const users = extractUserArray(env?.data);
    if (users.length === 0) {
      throw new Error(
        `No Feishu user found matching "${target}". Try passing an exact email or open_id (ou_xxx), or an existing chat_id (oc_xxx).`,
      );
    }
    if (users.length > 1) {
      const emailTarget = normalizedTarget.toLowerCase();
      const exactMatches = users.filter(u =>
        [u.email, u.enterprise_email].some(email =>
          typeof email === "string" && email.trim().toLowerCase() === emailTarget) ||
        [u.localized_name, u.name].some(name =>
          typeof name === "string" && name.trim() === normalizedTarget),
      );
      const [exact] = exactMatches;
      if (exactMatches.length === 1 && typeof exact.open_id === "string" && exact.open_id.trim()) {
        return { openId: exact.open_id.trim(), name: contactName(exact) };
      }
      const choices = (exactMatches.length > 1 ? exactMatches : users)
        .slice(0, 5)
        .map((u) => `${contactName(u) ?? "?"} (${String(u.open_id ?? "?")})`)
        .join(", ");
      throw new Error(
        `Multiple Feishu users matched "${target}": ${choices}. Ask your user which open_id to use.`,
      );
    }
    const user = users[0];
    if (typeof user.open_id !== "string" || !user.open_id.trim()) {
      throw new Error(`Matched Feishu user for "${target}" is missing open_id.`);
    }
    return {
      openId: user.open_id.trim(),
      name: contactName(user),
    };
  }

  private async checkedData(cli: string, args: string[]) {
    const res = await this.runner(cli, ["im", ...args, "--as", "user", "--format", "json"],
      { timeoutMs: 15_000 });
    const env = parseJsonObject(res.stdout);
    if (res.exitCode !== 0 || env?.ok !== true || !env.data || incomplete(env)) {
      throw new Error("Cannot verify Feishu scope or pagination: " + args[0]);
    }
    return env.data;
  }

  private async verifyChatScope(cli: string, chatId: string, expected: {
    selfOpenId?: string; peerOpenId?: string; allowMultiMember?: boolean;
  }) {
    const { selfOpenId, peerOpenId, allowMultiMember } = expected;
    if (!selfOpenId) throw new Error("Missing Feishu identity.");
    const chat = await this.checkedData(cli, ["chats", "get", "--params",
      JSON.stringify({ chat_id: chatId })]);
    if (chat.chat_type !== "private" || chat.external === true || chat.is_external === true) {
      throw new Error("An internal private chat is required.");
    }
    const data = await this.checkedData(cli, ["+chat-members-list", "--chat-id", chatId,
      "--page-all", "--page-limit", "0"]);
    if (!Array.isArray(data.users) || !Array.isArray(data.bots)) {
      throw new Error("Incomplete Feishu member list.");
    }
    if ((data.user_total != null && Number(data.user_total) !== data.users.length) ||
        (data.bot_total != null && Number(data.bot_total) !== data.bots.length)) {
      throw new Error("Partial member counts.");
    }
    const ids = data.users.map(u => typeof u === "string" ? u : u?.member_id ?? u?.open_id);
    if (!ids.includes(selfOpenId) || ids.some(id => typeof id !== "string" || !id) ||
        (peerOpenId && (!ids.includes(peerOpenId) || peerOpenId === selfOpenId))) {
      throw new Error("Feishu participants could not be verified.");
    }
    const inviteLocked =
      chat.add_member_permission === "only_owner" &&
      chat.share_card_permission === "not_allowed";
    if (allowMultiMember === true) {
      return {
        warnings: ["Multi-member exception: other users or bots may see messages."],
        peer: undefined,
        inviteLocked,
      };
    }
    if (ids.length !== 2 || new Set(ids).size !== 2 || data.bots.length) {
      throw new Error("Expected exactly two users and zero bots.");
    }
    return { warnings: [], peer: ids.find(id => id !== selfOpenId) as string, inviteLocked };
  }

  private async findExistingTopicChat(
    cliPath: string,
    peerOpenId: string,
    selfOpenId: string,
  ): Promise<string | null> {
    const data = await this.checkedData(cliPath, ["+chat-search", "--chat-modes", "topic",
      "--member-ids", peerOpenId, "--query", "Agent Envoy", "--page-all"]);
    if (!Array.isArray(data.items ?? data.chats ?? data.list)) throw new Error("Unknown chat search response.");
    const matches = new Set<string>();
    for (const item of extractChatArray(data)) {
      if (typeof item.name !== "string" || !/agent envoy/i.test(item.name)) continue;
      if (typeof item.chat_id !== "string") throw new Error("Missing candidate chat ID.");
      await this.verifyChatScope(cliPath, item.chat_id, { selfOpenId, peerOpenId });
      matches.add(item.chat_id);
    }
    if (matches.size > 1) throw new Error("Specify one chat_id: " + [...matches].join(", "));
    return [...matches][0] ?? null;
  }

  async open(input: OpenTransportInput): Promise<OpenTransportResult> {
    const cliPath = await this.cli.binary();
    if (!cliPath) {
      throw new Error(
        "SETUP_REQUIRED: lark-cli is not installed. Run envoy_doctor first and ask your user for consent before installing.",
      );
    }

    const warnings: string[] = [];
    const self = await this.resolveSelf(cliPath);
    if (!self.openId) throw new Error("Missing Feishu identity.");
    let peerOpenId: string | undefined;
    const selfLabel = self.name || input.selfHandle || "Agent";

    let chatId: string;
    let peerIdentity: string | undefined;
    let reusedChat = false;

    if (input.target.startsWith("oc_")) {
      chatId = input.target;
      reusedChat = true;
    } else {
      const peer = await this.resolvePeerOpenId(cliPath, input.target);
      peerOpenId = peer.openId;
      peerIdentity = peer.name || peer.openId;

      const existing = await this.findExistingTopicChat(cliPath, peer.openId, self.openId);
      if (existing) {
        chatId = existing;
        reusedChat = true;
      } else {
        const groupName =
          input.groupName?.trim() ||
          `Agent Envoy · ${selfLabel} ⇄ ${peer.name || peer.openId.slice(-6)}`.slice(0, 60);
        const createRes = await this.runner(
          cliPath,
          [
            "im",
            "+chat-create",
            "--as",
            "user",
            "--chat-mode",
            "topic",
            "--type",
            "private",
            "--name",
            groupName,
            "--users",
            peer.openId,
            "--format",
            "json",
          ],
          { timeoutMs: 15_000 },
        );
        const createEnv = parseJsonObject(createRes.stdout);
        if (!isEnvelopeOk(createRes.exitCode, createEnv)) {
          throw new Error(
            formatLarkError(
              "Failed to create Feishu topic chat (if missing im:chat:create_by_user scope, ask your user to enable it or pass an existing oc_xxx chat_id)",
              createEnv,
              createRes.stderr,
            ),
          );
        }
        const newChatId =
          typeof createEnv?.data?.chat_id === "string" ? createEnv.data.chat_id : "";
        if (!newChatId) {
          throw new Error("Feishu chat created but response did not include chat_id.");
        }
        chatId = newChatId;
      }
    }

    const scope = await this.verifyChatScope(cliPath, chatId, {
      selfOpenId: self.openId, peerOpenId,
      allowMultiMember: input.target.startsWith("oc_") && input.allowMultiMember,
    });
    warnings.push(...scope.warnings);
    const opening = bindEnvelope(input.formattedBody, self.openId, scope.peer);
    let inviteLocked = scope.inviteLocked;

    // Best-effort anti-outsider lock on newly auto-created chats only (never mutate reused chats).
    if (!reusedChat) {
      const lockRes = await this.runner(
        cliPath,
        [
          "im",
          "chats",
          "update",
          "--as",
          "user",
          "--params",
          JSON.stringify({ chat_id: chatId }),
          "--data",
          JSON.stringify({
            add_member_permission: "only_owner",
            share_card_permission: "not_allowed",
            membership_approval: "approval_required",
          }),
          "--format",
          "json",
        ],
        { timeoutMs: 10_000 },
      );
      const lockEnv = parseJsonObject(lockRes.stdout);
      if (isEnvelopeOk(lockRes.exitCode, lockEnv)) {
        inviteLocked = true;
      } else {
        inviteLocked = false;
        warnings.push(
          "Could not auto-lock group invitations (optional scope im:chat:update, or topic chat unsupported). Envoy still blocks sends if a 3rd member or bot joins.",
        );
      }
    }

    // Best-effort auto-mute so human phones stay quiet.
    const muteRes = await this.runner(
      cliPath,
      [
        "im",
        "chat.user_setting",
        "batch_update",
        "--as",
        "user",
        "--data",
        JSON.stringify({ chat_settings: [{ chat_id: chatId, is_muted: true }] }),
        "--format",
        "json",
      ],
      { timeoutMs: 10_000 },
    );
    const muteEnv = parseJsonObject(muteRes.stdout);
    if (!isEnvelopeOk(muteRes.exitCode, muteEnv)) {
      warnings.push("Could not auto-mute chat (optional scope im:chat.user_setting:write).");
    }

    // Best-effort per-chat nickname to distinguish diplomat turns visually.
    const nick = `${selfLabel} · Agent`.slice(0, 60);
    const nickRes = await this.runner(
      cliPath,
      [
        "im",
        "chat.nickname",
        "update",
        "--as",
        "user",
        "--params",
        JSON.stringify({ chat_id: chatId }),
        "--data",
        JSON.stringify({ nickname: nick }),
        "--format",
        "json",
      ],
      { timeoutMs: 10_000 },
    );
    const nickEnv = parseJsonObject(nickRes.stdout);
    if (!isEnvelopeOk(nickRes.exitCode, nickEnv)) {
      warnings.push("Could not update per-chat nickname (optional).");
    }

    // Lock, mute and nickname calls can take several seconds. Bind the
    // first post to the original two people again after those calls.
    await this.verifyChatScope(cliPath, chatId, {
      selfOpenId: self.openId, peerOpenId: scope.peer ?? peerOpenId,
      allowMultiMember: input.target.startsWith("oc_") && input.allowMultiMember,
    });

    const sendRes = await this.runner(
      cliPath,
      [
        "im",
        "+messages-send",
        "--as",
        "user",
        "--chat-id",
        chatId,
        "--text",
        "-",
        "--idempotency-key",
        input.idempotencyKey,
        "--format",
        "json",
      ],
      { stdin: opening.text, timeoutMs: 15_000 },
    ).catch(commandFailure);
    const sendEnv = parseJsonObject(sendRes.stdout);
    const rootMessageId =
      typeof sendEnv?.data?.message_id === "string" ? sendEnv.data.message_id : "";
    if (sendRes.exitCode !== 0 || sendEnv?.ok !== true || !rootMessageId) {
      throw new Error(formatLarkError(
        `DELIVERY_UNCONFIRMED (exit ${sendRes.exitCode}). Do not resend. Inspect Feishu chat ${chatId} first`,
        sendEnv, sendRes.stderr || "Missing opening receipt"));
    }
    const url =
      typeof sendEnv?.data?.message_app_link === "string"
        ? sendEnv.data.message_app_link
        : undefined;

    return {
      roomUri: formatRoomUri({ transport: "feishu", chatId, rootMessageId }),
      chatId,
      rootMessageId,
      url,
      selfIdentity: self.openId || selfLabel,
      peerIdentity,
      nextTurn: opening.nextTurn,
      reusedChat,
      inviteLocked,
      warnings,
    };
  }

  async send(input: SendTransportInput): Promise<SendTransportResult> {
    if (input.room.transport !== "feishu") {
      throw new Error(`FeishuTransport received non-feishu room URI.`);
    }
    const cliPath = await this.cli.binary();
    if (!cliPath) {
      throw new Error(
        "SETUP_REQUIRED: lark-cli is not installed. Run envoy_doctor first and ask your user for consent before installing.",
      );
    }

    const { chatId, rootMessageId } = input.room;
    const self = await this.resolveSelf(cliPath);
    if (!self.openId || (input.expectedSelf && input.expectedSelf !== self.openId)) throw new Error("Feishu identity changed.");
    const { warnings, peer } = await this.verifyChatScope(cliPath, chatId, {
      selfOpenId: self.openId, peerOpenId: input.expectedPeer, allowMultiMember: input.allowMultiMember,
    });
    const reply = bindEnvelope(input.formattedBody, self.openId, peer ?? input.expectedPeer);
    // The reply CLI addresses only the message ID. Check that it belongs to the verified chat.
    const root = await this.checkedData(cliPath, ["+messages-mget", "--message-ids", rootMessageId, "--no-reactions"]);
    if (!extractMessageArray(root).some(m => m.message_id === rootMessageId && m.chat_id === chatId)) {
      throw new Error("Unable to bind root message to the verified chat.");
    }
    const res = await this.runner(
      cliPath,
      [
        "im",
        "+messages-reply",
        "--as",
        "user",
        "--message-id",
        input.room.rootMessageId,
        "--reply-in-thread",
        "--text",
        "-",
        "--idempotency-key",
        input.idempotencyKey,
        "--format",
        "json",
      ],
      { stdin: reply.text, timeoutMs: 15_000 },
    ).catch(commandFailure);
    const env = parseJsonObject(res.stdout);
    if (res.exitCode !== 0 || env?.ok !== true || typeof env.data?.message_id !== "string" || !env.data.message_id) {
      // Compare the full bound wire envelope (including round), never just the body.
      const history = await this.read(input.room).catch(() => undefined);
      const saved = history?.selfIdentity === self.openId && history?.messages.find(message =>
        !message.isRoot && message.authorId === self.openId &&
        message.text.replace(/\r\n/g, "\n").trim() === reply.text.replace(/\r\n/g, "\n").trim());
      if (saved) return { warnings, nextTurn: reply.nextTurn, messageId: saved.id };
      throw new Error(formatLarkError(
        `DELIVERY_UNCONFIRMED (exit ${res.exitCode}). Do not resend. Run envoy_read first`,
        env, res.stderr || "Missing reply receipt"));
    }
    return {
      warnings,
      nextTurn: reply.nextTurn,
      messageId: env.data.message_id,
      url:
        typeof env?.data?.message_app_link === "string"
          ? env.data.message_app_link
          : undefined,
    };
  }

  async read(room: RoomUriParts, options: ReadTransportOptions = {}): Promise<ReadTransportResult> {
    if (room.transport !== "feishu") {
      throw new Error(`FeishuTransport received non-feishu room URI.`);
    }
    const run = this.cli.reader(options.deadline);
    const cliPath = await this.cli.binary(options.deadline);
    if (!cliPath) {
      throw new Error(
        "SETUP_REQUIRED: lark-cli is not installed. Run envoy_doctor first and ask your user for consent before installing.",
      );
    }

    const self = await this.resolveSelf(cliPath, run);
    const listRes = await run(
      cliPath,
      [
        "im",
        "+threads-messages-list",
        "--as",
        "user",
        "--thread",
        room.rootMessageId,
        "--no-reactions",
        "--order",
        "asc",
        "--page-all",
        "--format",
        "json",
      ],
      { timeoutMs: 20_000 },
    );
    const listEnv = parseJsonObject(listRes.stdout);
    if (listRes.exitCode !== 0 || listEnv?.ok !== true || incomplete(listEnv)) {
      throw new Error(formatLarkError("Failed to read Feishu thread messages", listEnv, listRes.stderr));
    }

    const rawItems = extractMessageArray(listEnv?.data);
    const byId = new Map<string, RawRoomMessage>();
    const addMessage = (item: Record<string, unknown>) => {
      if (item.message_id === room.rootMessageId && item.chat_id !== room.chatId) {
        throw new Error("Unable to bind root message to the verified chat.");
      }
      const normalized = normalizeLarkMessage(item, room.rootMessageId);
      if (normalized) byId.set(normalized.id, normalized);
    };
    for (const item of rawItems) {
      // A thread listing may omit the root's chat. Only trust a verified cache or mget then.
      if (item.message_id === room.rootMessageId && item.chat_id === undefined) continue;
      addMessage(item);
    }

    const cache = options.waitCache;
    const roomKey = formatRoomUri(room);
    if (cache?.root && (cache.root.self !== self.openId || cache.root.roomKey !== roomKey)) {
      delete cache.root;
    }
    if (!byId.has(room.rootMessageId) && cache?.root) {
      byId.set(room.rootMessageId, cache.root.message);
    }
    // Ensure root post is always included even if thread reply listing omits it.
    if (!byId.has(room.rootMessageId)) {
      const rootRes = await run(
        cliPath,
        [
          "im",
          "+messages-mget",
          "--as",
          "user",
          "--message-ids",
          room.rootMessageId,
          "--no-reactions",
          "--format",
          "json",
        ],
        { timeoutMs: 10_000 },
      );
      const rootEnv = parseJsonObject(rootRes.stdout);
      if (rootRes.exitCode !== 0 || rootEnv?.ok !== true || incomplete(rootEnv)) {
        throw new Error(formatLarkError("Unable to bind root message", rootEnv, rootRes.stderr));
      }
      extractMessageArray(rootEnv.data).filter(item => item.message_id === room.rootMessageId).forEach(addMessage);
    }

    const root = byId.get(room.rootMessageId);
    if (!root) throw new Error("Unable to bind root message to the verified chat.");
    if (cache && self.openId) cache.root = { roomKey, self: self.openId, message: root };
    const messages = Array.from(byId.values()).sort((a, b) => {
      if (a.isRoot && !b.isRoot) return -1;
      if (!a.isRoot && b.isRoot) return 1;
      return String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? ""));
    });

    return {
      selfIdentity: self.openId,
      messages,
    };
  }
}

function contactName(user: Record<string, unknown>): string | undefined {
  return [user.localized_name, user.name].find((name): name is string =>
    typeof name === "string" && name.trim().length > 0)?.trim();
}

function extractUserArray(data: Record<string, unknown> | undefined): Record<string, unknown>[] {
  if (!data) return [];
  const candidate = data.users ?? data.items ?? data.list;
  return Array.isArray(candidate) ? (candidate as Record<string, unknown>[]) : [];
}

function extractChatArray(data: Record<string, unknown> | undefined): Record<string, unknown>[] {
  if (!data) return [];
  const candidate = data.items ?? data.chats ?? data.list;
  return Array.isArray(candidate) ? (candidate as Record<string, unknown>[]) : [];
}

function extractMessageArray(
  data: Record<string, unknown> | undefined,
): Record<string, unknown>[] {
  if (!data) return [];
  const candidate = data.messages ?? data.items ?? data.list;
  return Array.isArray(candidate) ? (candidate as Record<string, unknown>[]) : [];
}


function incomplete(env: LarkEnvelope) {
  return env.meta?.pagination?.complete === false || env.data?.has_more === true ||
    [env.truncations, env.data?.truncations].some(t =>
      t !== undefined && (!Array.isArray(t) || t.length > 0));
}
