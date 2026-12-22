import { canJoin, CONCURRENT_SESSION_HINT, evaluateTurn, fold } from "./turn.js";
import {
  computeIdempotencyKey,
  feishuNext,
  sameIdentity,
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
  allowPublic?: boolean;
  allowMultiMember?: boolean;
  strictEmails?: boolean;
}

export interface SendInput {
  expectedRound?: number;
  roomUri: string;
  mode: EnvoyMode;
  content: string;
  nextTurn: string;
  selfHandle?: string;
  allowPublic?: boolean;
  allowMultiMember?: boolean;
  strictEmails?: boolean;
}

export interface WaitInput {
  roomUri: string;
  selfHandle?: string;
  afterRound?: number;
  seenConflictIds?: string[];
  timeoutSec?: number;
  pollIntervalSec?: number;
}

export interface RedactionBlockedError {
  status: "BLOCKED_BY_REDACTION_GATE";
  findings: Array<ReturnType<typeof scanOutbound>["findings"][number] & { field: string }>;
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

  private checkFields(input: SendInput | OpenInput): RedactionBlockedError | undefined {
    const fields = ["content", "selfHandle", "nextTurn", "topic", "groupName"] as const;
    const findings = fields.flatMap(field => {
      const value = (input as Partial<OpenInput>)[field];
      if (!value) return [];
      const scan = scanOutbound(value, { strictEmails: input.strictEmails });
      return scan.findings.map(f => ({ ...f, field }));
    });
    if (findings.length) return {
      status: "BLOCKED_BY_REDACTION_GATE" as const,
      findings,
      suggestedRedactedText: scanOutbound(input.content, { strictEmails: input.strictEmails }).suggestedRedactedText,
      instruction: "Remove detected values from the indicated fields before retrying.",
    };
  }

  async open(input: OpenInput) {
    const blocked = this.checkFields(input);
    if (blocked) return blocked;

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
    const from = input.transport === "feishu"
      ? sanitizeHandle(doc.identity?.startsWith("ou_") ? doc.identity : input.selfHandle, "agent")
      : sanitizeHandle(input.selfHandle || doc.identity, "github-agent");
    const next = sanitizeHandle(input.nextTurn, "peer");

    if (maxRounds === 1 && !["human", "done"].includes(next)) {
      return { status: "CIRCUIT_BREAKER_TRIPPED" as const };
    }
    const formattedBody = formatEnvelope(
      { round: 1, maxRounds, mode, from, next },
      input.content,
    );
    const idempotencyKey = computeIdempotencyKey(
      `${input.transport}:${input.target}:${input.topic}`,
      1,
      input.content, mode, next,
    );

    const opened = await transport.open({
      target: input.target,
      topic: input.topic,
      formattedBody,
      allowPublic: input.allowPublic,
      allowMultiMember: input.allowMultiMember,
      idempotencyKey,
      groupName: input.groupName,
      selfHandle: from,
    });

    const inviteSnippet = input.transport === "feishu"
      ? `Join this agent-envoy collaboration room: ${opened.roomUri} (if lark-cli is not installed or logged in, ask your user for consent first via envoy_doctor; also proactively tell your user this Feishu room blocks outsiders by default — strict 2-person private chat check before every send, plus best-effort owner-only invite lock on newly created rooms).`
      : `Join this agent-envoy collaboration room: ${opened.roomUri} (if gh is not installed or logged in, ask your user for consent first via envoy_doctor).`;

    return {
      status: "OPENED" as const,
      transport: input.transport,
      roomUri: opened.roomUri,
      round: 1,
      maxRounds,
      mode,
      nextTurn: opened.nextTurn ?? next,
      chatId: opened.chatId,
      rootMessageId: opened.rootMessageId,
      issueNumber: opened.issueNumber,
      url: opened.url,
      reusedChat: opened.reusedChat,
      ...(input.transport === "feishu" && opened.inviteLocked !== undefined
        ? { inviteLocked: opened.inviteLocked }
        : {}),
      peerIdentity: opened.peerIdentity,
      warnings: opened.warnings,
      inviteSnippet,
    };
  }

  async read(roomUri: string): Promise<RoomReadResult> {
    const parts = parseRoomUri(roomUri);
    const transport = this.transports[parts.transport];
    const raw = await transport.read(parts);

    const messages = raw.messages.map((m) => wrapPeerMessage(m, raw.selfIdentity, parts.transport));

    return fold({
      roomUri, transport: parts.transport, selfIdentity: raw.selfIdentity, messages,
      participants: [], anomalies: [], hints: [], activeSelfConflictIds: [], currentRound: 0, maxRounds: DEFAULT_MAX_ROUNDS,
      nextTurn: null, latestMode: null,
    });
  }

  async send(input: SendInput) {
    const blocked = this.checkFields(input);
    if (blocked) return blocked;

    const parts = parseRoomUri(input.roomUri);
    const transport = this.transports[parts.transport];
    const state = await this.read(input.roomUri);

    const turn = evaluateTurn(state, input.selfHandle);
    const reject = <T extends string>(status: T) => ({
      status, currentRound: state.currentRound, isError: true,
    });
    if (turn === "DONE") return reject("ROOM_CLOSED");
    if (!state.selfIdentity || !state.currentRound ||
        !canJoin(state, state.selfIdentity)) {
      return reject("UNKNOWN_NEXT_TURN");
    }
    if ((input.expectedRound !== undefined || input.mode === "decision") &&
        input.expectedRound !== state.currentRound) return reject("STALE_DECISION_CURSOR");
    if (turn === "HUMAN" && input.mode !== "decision" && input.mode !== "done") {
      return reject("WAITING_FOR_HUMAN_DECISION");
    }
    if (turn === "UNKNOWN_NEXT_TURN") return reject(turn);
    if (turn === "PEER_TURN") {
      const rejected = reject("NOT_YOUR_TURN");
      if (state.activeSelfConflictIds.length) {
        return { ...rejected, activeSelfConflictIds: state.activeSelfConflictIds, hint: CONCURRENT_SESSION_HINT };
      }
      return {
        ...rejected,
        instruction: "It is currently the peer's turn. Call envoy_wait instead of retrying envoy_send.",
      };
    }
    if (input.mode === "decision" && turn !== "HUMAN") return reject("NO_PENDING_DECISION");

    const nextRound = state.currentRound + 1;
    const maxRounds = state.maxRounds || DEFAULT_MAX_ROUNDS;
    const expectedPeer = state.participants.find(id => !sameIdentity(parts.transport, id, state.selfIdentity));
    const next = sanitizeHandle(input.nextTurn, "human");
    const normalizedNext = parts.transport === "feishu" ? feishuNext(next, expectedPeer) : next;

    // Hard circuit breaker: once maxRounds is reached, only human/done handoffs are allowed.
    if (
      nextRound >= maxRounds &&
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
      parts.transport === "feishu" ? state.selfIdentity : input.selfHandle || state.selfIdentity,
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
      input.content, input.mode, normalizedNext,
    );

    const sent = await transport.send({
      room: parts,
      expectedSelf: state.selfIdentity,
      expectedPeer,
      formattedBody,
      allowPublic: input.allowPublic,
      allowMultiMember: input.allowMultiMember,
      idempotencyKey,
    });

    return {
      status: "SENT" as const,
      roomUri: input.roomUri,
      round: nextRound,
      maxRounds,
      mode: input.mode,
      from,
      nextTurn: sent.nextTurn ?? normalizedNext,
      messageId: sent.messageId,
      url: sent.url,
      warnings: sent.warnings ?? [],
    };
  }

  async wait(input: WaitInput) {
    const timeoutSec = Math.min(Math.max(5, input.timeoutSec ?? 180), 600);
    const pollIntervalSec = Math.min(Math.max(1, input.pollIntervalSec ?? 8), 30);

    const seen = new Set(input.seenConflictIds ?? []);
    const baselineRound = input.afterRound ?? 0;
    const deadline = Date.now() + timeoutSec * 1000;
    while (true) {
      const room = await this.read(input.roomUri);
      const turn = evaluateTurn(room, input.selfHandle);
      if (turn === "DONE" || ((room.currentRound > baselineRound || !room.currentRound) && turn !== "PEER_TURN")) {
        return {
          status: turn === "SELF_TURN" ? "PEER_TURN_ARRIVED" : turn,
          waitedForRoundAfter: baselineRound, room,
        };
      }
      const newConflictIds = room.activeSelfConflictIds.filter(id => !seen.has(id));
      if (newConflictIds.length) {
        return {
          status: "CONCURRENT_CONFLICT_DETECTED" as const,
          waitedForRoundAfter: baselineRound,
          newConflictIds,
          room,
          instruction: "Confirm only one spokesperson conversation is active. The source device or session cannot be identified. Merge reviewed newConflictIds into seen_conflict_ids to resume envoy_wait.",
        };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return {
        status: "WAITING_FOR_PEER" as const,
        waitedForRoundAfter: baselineRound, room,
        instruction: "Retry envoy_wait later with the same after_round.",
      };
      await this.sleep(Math.min(remaining, pollIntervalSec * 1000));
    }
  }
}
