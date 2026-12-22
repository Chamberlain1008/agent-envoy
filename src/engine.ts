import {
  computeIdempotencyKey,
  formatEnvelope,
  parseRoomUri,
  sanitizeHandle,
  wrapPeerMessage,
} from "./protocol.js";
import { scanOutbound } from "./redaction.js";
import { FeishuTransport } from "./transports/feishu.js";
import { GitHubTransport } from "./transports/github.js";
import type {
  DoctorResult,
  EnvoyMode,
  EnvoyTransport,
  RoomReadResult,
  TransportName,
} from "./types.js";

export interface OpenInput {
  transport: TransportName;
  target: string;
  topic: string;
  content: string;
  nextTurn: string;
  maxRounds?: number;
  mode?: EnvoyMode;
  groupName?: string;
  selfHandle?: string;
  strictEmails?: boolean;
}

export interface SendInput {
  roomUri: string;
  mode: EnvoyMode;
  content: string;
  nextTurn: string;
  selfHandle?: string;
  strictEmails?: boolean;
}

export interface WaitInput {
  roomUri: string;
  afterRound?: number;
  timeoutSec?: number;
  pollIntervalSec?: number;
}

export interface RedactionBlockedError {
  status: "BLOCKED_BY_REDACTION_GATE";
  findings: ReturnType<typeof scanOutbound>["findings"];
  suggestedRedactedText: string;
  instruction: string;
}

export interface EnvoyEngineOptions {
  transports?: Partial<Record<TransportName, EnvoyTransport>>;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_MAX_ROUNDS = 6;
const MAX_ALLOWED_ROUNDS = 20;

export class EnvoyEngine {
  private readonly transports: Record<TransportName, EnvoyTransport>;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: EnvoyEngineOptions = {}) {
    this.transports = {
      feishu: options.transports?.feishu ?? new FeishuTransport(),
      github: options.transports?.github ?? new GitHubTransport(),
    };
    this.sleep =
      options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async doctor(transport?: TransportName | "all"): Promise<{
    results: DoctorResult[];
    allReady: boolean;
  }> {
    const names: TransportName[] =
      !transport || transport === "all" ? ["feishu", "github"] : [transport];
    const results = await Promise.all(names.map((name) => this.transports[name].doctor()));
    return {
      results,
      allReady: results.every((r) => r.status === "ready"),
    };
  }

  private assertCleanOutbound(
    content: string,
    strictEmails?: boolean,
  ): { blocked?: RedactionBlockedError } {
    const scan = scanOutbound(content, { strictEmails });
    if (scan.ok) return {};
    return {
      blocked: {
        status: "BLOCKED_BY_REDACTION_GATE",
        findings: scan.findings,
        suggestedRedactedText: scan.suggestedRedactedText,
        instruction:
          "Outbound message was blocked because potential secrets or PII were detected. Replace values with length-only placeholders (e.g. <REDACTED:secret_assignment:len=32>) and retry.",
      },
    };
  }

  async open(input: OpenInput) {
    const check = this.assertCleanOutbound(input.content, input.strictEmails);
    if (check.blocked) return check.blocked;

    const transport = this.transports[input.transport];
    const doc = await transport.doctor();
    if (doc.status !== "ready") {
      return {
        status: "SETUP_REQUIRED" as const,
        doctor: doc,
        instruction: doc.consentPrompt,
      };
    }

    const maxRounds = Math.min(
      Math.max(1, Math.floor(input.maxRounds ?? DEFAULT_MAX_ROUNDS)),
      MAX_ALLOWED_ROUNDS,
    );
    const mode: EnvoyMode = input.mode ?? "read_only";
    const from = sanitizeHandle(input.selfHandle || doc.identity, `${input.transport}-agent`);
    const next = sanitizeHandle(input.nextTurn, "peer");

    const formattedBody = formatEnvelope(
      { round: 1, maxRounds, mode, from, next },
      input.content,
    );
    const idempotencyKey = computeIdempotencyKey(
      `${input.transport}:${input.target}:${input.topic}`,
      1,
      input.content,
    );

    const opened = await transport.open({
      target: input.target,
      topic: input.topic,
      formattedBody,
      idempotencyKey,
      groupName: input.groupName,
      selfHandle: from,
    });

    const inviteSnippet = `Join this agent-envoy collaboration room: ${opened.roomUri} (if ${input.transport === "feishu" ? "lark-cli" : "gh"} is not installed or logged in, ask your user for consent first via envoy_doctor).`;

    return {
      status: "OPENED" as const,
      transport: input.transport,
      roomUri: opened.roomUri,
      round: 1,
      maxRounds,
      mode,
      nextTurn: next,
      chatId: opened.chatId,
      rootMessageId: opened.rootMessageId,
      issueNumber: opened.issueNumber,
      url: opened.url,
      reusedChat: opened.reusedChat,
      peerIdentity: opened.peerIdentity,
      warnings: opened.warnings,
      inviteSnippet,
    };
  }

  async read(roomUri: string): Promise<RoomReadResult> {
    const parts = parseRoomUri(roomUri);
    const transport = this.transports[parts.transport];
    const raw = await transport.read(parts);

    const messages = raw.messages.map((m) => wrapPeerMessage(m, raw.selfIdentity));

    let currentRound = 0;
    let maxRounds = DEFAULT_MAX_ROUNDS;
    let latestMode: EnvoyMode | null = null;
    let nextTurn: string | null = null;

    for (const msg of messages) {
      if (msg.header && msg.header.round >= currentRound) {
        currentRound = msg.header.round;
        maxRounds = msg.header.maxRounds;
        latestMode = msg.header.mode;
        nextTurn = msg.header.next;
      }
    }

    return {
      roomUri,
      transport: parts.transport,
      selfIdentity: raw.selfIdentity,
      currentRound,
      maxRounds,
      latestMode,
      nextTurn,
      messages,
    };
  }

  async send(input: SendInput) {
    const check = this.assertCleanOutbound(input.content, input.strictEmails);
    if (check.blocked) return check.blocked;

    const parts = parseRoomUri(input.roomUri);
    const transport = this.transports[parts.transport];
    const state = await this.read(input.roomUri);

    const nextRound = state.currentRound + 1;
    const maxRounds = state.maxRounds || DEFAULT_MAX_ROUNDS;
    const normalizedNext = sanitizeHandle(input.nextTurn, "human");

    // Hard circuit breaker: once maxRounds is reached, only human/done handoffs are allowed.
    if (
      nextRound > maxRounds &&
      normalizedNext !== "human" &&
      normalizedNext !== "done"
    ) {
      return {
        status: "CIRCUIT_BREAKER_TRIPPED" as const,
        roomUri: input.roomUri,
        currentRound: state.currentRound,
        maxRounds,
        instruction: `Round limit (${maxRounds}) reached. Summarize open decisions for your human in your private window and hand off with next_turn: "human" or "done".`,
      };
    }

    const from = sanitizeHandle(
      input.selfHandle || state.selfIdentity,
      `${parts.transport}-agent`,
    );
    const formattedBody = formatEnvelope(
      {
        round: nextRound,
        maxRounds,
        mode: input.mode,
        from,
        next: normalizedNext,
      },
      input.content,
    );
    const idempotencyKey = computeIdempotencyKey(
      input.roomUri,
      nextRound,
      input.content,
    );

    const sent = await transport.send({
      room: parts,
      formattedBody,
      idempotencyKey,
    });

    return {
      status: "SENT" as const,
      roomUri: input.roomUri,
      round: nextRound,
      maxRounds,
      mode: input.mode,
      from,
      nextTurn: normalizedNext,
      messageId: sent.messageId,
      url: sent.url,
    };
  }

  async wait(input: WaitInput) {
    const timeoutSec = Math.min(Math.max(5, input.timeoutSec ?? 180), 600);
    const pollIntervalSec = Math.min(Math.max(1, input.pollIntervalSec ?? 8), 30);

    const initial = await this.read(input.roomUri);
    const baselineRound = input.afterRound ?? initial.currentRound;
    const selfHandle = sanitizeHandle(initial.selfIdentity, "");

    const isActionable = (state: RoomReadResult): boolean => {
      if (state.currentRound <= baselineRound) return false;
      if (!state.nextTurn) return true;
      if (state.nextTurn === "human" || state.nextTurn === "done") return true;
      if (selfHandle && state.nextTurn === selfHandle) return true;
      return true;
    };

    const deadline = Date.now() + timeoutSec * 1000;
    let latest = initial;

    while (Date.now() < deadline) {
      await this.sleep(pollIntervalSec * 1000);
      latest = await this.read(input.roomUri);
      if (isActionable(latest)) {
        const stopReason =
          latest.nextTurn === "human" || latest.nextTurn === "done"
            ? latest.nextTurn.toUpperCase()
            : "PEER_TURN_ARRIVED";
        return {
          status: stopReason,
          waitedForRoundAfter: baselineRound,
          room: latest,
        };
      }
    }

    return {
      status: "WAITING_FOR_PEER" as const,
      waitedForRoundAfter: baselineRound,
      instruction:
        "No new baton turn arrived before timeout. You can report current status to your user and call envoy_wait again later.",
      room: latest,
    };
  }
}
