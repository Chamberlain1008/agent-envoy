import { LOCAL_INBOX } from "./inbox.js";
import { ReadDeadlineExceeded } from "./exec.js";
import { canJoin, canWithdrawUnansweredR1, CONCURRENT_SESSION_HINT, evaluateTurn, fold, hasBystander, isParticipant } from "./turn.js";
import {
  computeIdempotencyKey,
  feishuNext,
  sameIdentity,
  formatEnvelope,
  isValidHandle,
  parseRoomUri,
  sanitizeHandle,
  wrapPeerMessage,
} from "./protocol.js";
import { scanOutbound } from "./redaction.js";
import { FeishuTransport } from "./transports/feishu.js";
import { LocalTransport, localHandle, localHandleCandidate, validTarget } from "./transports/local.js";
import { GitHubTransport } from "./transports/github.js";
import type {
  DoctorResult,
  EnvoyMode,
  EnvoyTransport,
  RoomReadResult,
  ReadTransportOptions,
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
  responseMode?: "compact" | "full";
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

const BYSTANDER_HINT = "Verify participants with your user and move to a new room. Existing participants may close with mode and next_turn done at the reviewed expected_round.";
const DEFAULT_MAX_ROUNDS = 6;
const MAX_ALLOWED_ROUNDS = 20;

export function formatWaitRoom(room: RoomReadResult, status: string, baseline: number,
  mode: WaitInput["responseMode"] = "full"): RoomReadResult {
  if (mode === "full") return room;
  const conflicts = new Set(room.activeSelfConflictIds);
  const messages = status === "WAITING_FOR_PEER" ? [] : room.messages.filter(m =>
    (m.accepted && m.header && (m.header.round > baseline || m.header.round === room.currentRound))
    || (m.id && conflicts.has(m.id)));
  return { ...room, messages, omittedMessageCount: room.messages.length - messages.length };
}

function missingSelf() {
  return {
    status: "MISSING_SELF_HANDLE" as const,
    isError: true,
    instruction: "Set a distinct self_handle or ENVOY_SELF_HANDLE per local host (e.g. codex, agy).",
  };
}

export class EnvoyEngine {
  private readonly hasCustomSleep: boolean;
  private readonly transports: Record<TransportName, EnvoyTransport>;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: EnvoyEngineOptions = {}) {
    this.transports = {
      feishu: options.transports?.feishu ?? new FeishuTransport(),
      local: options.transports?.local ?? new LocalTransport(),
      github: options.transports?.github ?? new GitHubTransport(),
    };
    this.hasCustomSleep = !!options.sleep;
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

  private checkFields(
    input: SendInput | OpenInput,
    fields: Array<keyof OpenInput> = ["content", "selfHandle", "nextTurn", "topic", "groupName", "target"],
  ): RedactionBlockedError | undefined {
    const findings = fields.flatMap(field => {
      if (field === "target" && (!("transport" in input) || input.transport !== "local")) return [];
      const value = (input as Partial<OpenInput>)[field];
      if (typeof value !== "string" || !value) return [];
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

  private localSender(input: SendInput | OpenInput) {
    // Raw input was scanned first. Also scan the role we will actually put on disk.
    const selfHandle = localHandleCandidate(input.selfHandle);
    if (selfHandle && selfHandle !== input.selfHandle) {
      const blocked = this.checkFields({ ...input, selfHandle }, ["selfHandle"]);
      if (blocked) return blocked;
    }
    return localHandle(selfHandle) ?? missingSelf();
  }

  async open(input: OpenInput) {
    const blocked = this.checkFields(input);
    if (blocked) return blocked;

    if (input.transport === "local") {
      const selfHandle = this.localSender(input);
      if (typeof selfHandle !== "string") return selfHandle;
      input = { ...input, selfHandle, target: input.target.trim() };
      if (!validTarget(input.target, selfHandle, input.nextTurn)) {
        return { status: "INVALID_LOCAL_TARGET" as const, isError: true };
      }
    }
    const transport = this.transports[input.transport];
    const doc = await transport.doctor(input.transport === "local" ? input.selfHandle : undefined);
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
      : input.transport === "local" ? input.selfHandle!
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

    const inviteSnippet = input.transport === "local"
      ? `Join ${opened.roomUri} with a distinct self_handle on this Mac. Same-user plaintext, no strong isolation. Use envoy_read with this URI to resume.${input.target === "peer" ? "" : " The named recipient can also check envoy://local/inbox."}`
      : input.transport === "feishu"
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

  async read(roomUri: string, options?: ReadTransportOptions): Promise<RoomReadResult> {
    const parts = parseRoomUri(roomUri);
    const transport = this.transports[parts.transport];
    const raw = await transport.read(parts, options);

    const messages = raw.messages.map((m) => wrapPeerMessage(m, raw.selfIdentity, parts.transport));

    const state = fold({
      ...(raw.localBinding && { localBinding: raw.localBinding }),
      roomUri, transport: parts.transport, selfIdentity: raw.selfIdentity, messages,
      participants: [], anomalies: [],
      hints: parts.transport === "local" && !raw.selfIdentity ? ["Pass self_handle for local turn and trust attribution."] : [],
      activeSelfConflictIds: [], currentRound: 0, maxRounds: DEFAULT_MAX_ROUNDS,
      nextTurn: null, latestMode: null,
    });
    // Apply platform closure only after folding the accepted historical turns.
    if (raw.platformClosed) state.platformClosed = true;
    return state;
  }

  async inbox(input: Pick<WaitInput, "selfHandle" | "timeoutSec" | "afterRound" | "seenConflictIds">) {
    const selfHandle = localHandle(input.selfHandle);
    if (!selfHandle) return missingSelf();
    if (input.afterRound !== undefined || input.seenConflictIds !== undefined) {
      return { status: "ROOM_CURSOR_REQUIRES_URI" as const, isError: true,
        instruction: "Use after_round and seen_conflict_ids only with the concrete room URI." };
    }
    const local = this.transports.local;
    if (!(local instanceof LocalTransport)) throw new Error("LOCAL_INBOX_UNAVAILABLE");
    const deadline = input.timeoutSec === undefined ? undefined :
      Date.now() + Math.min(600, Math.max(5, input.timeoutSec)) * 1000;
    return local.inbox(selfHandle, uri => this.read(uri, { selfHandle }), deadline);
  }

  async send(input: SendInput) {
    const blocked = this.checkFields(input);
    if (blocked) return blocked;

    if (input.roomUri.trim() === LOCAL_INBOX) {
      return { status: "ROOM_URI_REQUIRED" as const, isError: true,
        instruction: "Inbox discovery is read-only. Send to a concrete room URI with expected_round." };
    }
    const parts = parseRoomUri(input.roomUri);
    if (parts.transport === "local") {
      const selfHandle = this.localSender(input);
      if (typeof selfHandle !== "string") return selfHandle;
      if (!isValidHandle(input.nextTurn)) return { status: "INVALID_LOCAL_TARGET" as const, isError: true };
      input = { ...input, selfHandle };
    }

    const transport = this.transports[parts.transport];
    const state = await this.read(input.roomUri, { selfHandle: input.selfHandle });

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
    const emergencyClose = hasBystander(state) && isParticipant(state, state.selfIdentity) &&
      input.mode === "done" && input.nextTurn === "done" && input.expectedRound === state.currentRound;
    const withdrawClose = input.expectedRound === 1 &&
      canWithdrawUnansweredR1(state, state.selfIdentity, input.mode, input.nextTurn);
    if (hasBystander(state) && !emergencyClose) {
      return { ...reject("IGNORED_BYSTANDER"), instruction: BYSTANDER_HINT };
    }
    if (turn === "HUMAN" && input.mode !== "decision" && input.mode !== "done") {
      return reject("WAITING_FOR_HUMAN_DECISION");
    }
    if (!emergencyClose && turn === "UNKNOWN_NEXT_TURN") return reject(turn);
    if (!emergencyClose && !withdrawClose && turn === "PEER_TURN") {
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
    if (parts.transport === "local" && (next === state.selfIdentity ||
        !["peer", "human", "done", expectedPeer, state.localBinding?.expectedPeer].includes(next))) {
      return reject("INVALID_LOCAL_TARGET");
    }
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
      parts.transport === "local" ? JSON.stringify([input.roomUri.trim(), from]) : input.roomUri,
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

    // A competing R2 may have won the log slot after our initial read.
    if (withdrawClose && parts.transport === "local") {
      const replay = await this.read(input.roomUri, { selfHandle: input.selfHandle });
      if (!replay.messages.some(m => m.id === sent.messageId && m.accepted)) {
        return { ...reject("STALE_DECISION_CURSOR"), currentRound: replay.currentRound };
      }
    }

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
    if (input.roomUri.trim() === LOCAL_INBOX) return this.inbox({ ...input, timeoutSec: input.timeoutSec ?? 180 });
    const parts = parseRoomUri(input.roomUri);
    const transport = this.transports[parts.transport];
    const selfHandle = parts.transport === "local" ? localHandle(input.selfHandle) : input.selfHandle;
    if (parts.transport === "local" && !selfHandle) return missingSelf();
    const timeoutSec = Math.min(Math.max(5, input.timeoutSec ?? 180), 600);
    const pollIntervalSec = Math.min(Math.max(1, input.pollIntervalSec ?? 8), 30);

    const seen = new Set(input.seenConflictIds ?? []);
    const baselineRound = input.afterRound ?? 0;
    const deadline = Date.now() + timeoutSec * 1000;
    const options: ReadTransportOptions = { deadline, waitCache: {}, selfHandle };
    const minRemaining = parts.transport === "local" ? 1 : 1500;
    const format = (room: RoomReadResult, status: string) =>
      formatWaitRoom(room, status, baselineRound, input.responseMode);
    let last: RoomReadResult | undefined;
    while (true) {
      // A final local read is cheap and catches a write just before the watch timed out.
      if (last && parts.transport !== "local" && deadline - Date.now() < minRemaining) break;
      let room: RoomReadResult;
      try {
        room = await this.read(input.roomUri, options);
      } catch (error) {
        if (last && error instanceof ReadDeadlineExceeded) break;
        throw error;
      }
      last = room;
      // HUMAN describes the shared history. Only an eligible caller can wait for its decision.
      const state = evaluateTurn(room, selfHandle);
      const turn = state === "HUMAN" && (!room.selfIdentity || !canJoin(room, room.selfIdentity))
        ? "UNKNOWN_NEXT_TURN" : state;
      if (turn !== "DONE" && hasBystander(room)) {
        return { status: "IGNORED_BYSTANDER" as const, instruction: BYSTANDER_HINT,
          waitedForRoundAfter: baselineRound, room: format(room, "IGNORED_BYSTANDER") };
      }
      if (turn === "DONE" || turn === "UNKNOWN_NEXT_TURN" ||
          (room.currentRound > baselineRound && turn !== "PEER_TURN")) {
        return {
          status: turn === "SELF_TURN" ? "PEER_TURN_ARRIVED" : turn,
          waitedForRoundAfter: baselineRound, room: format(room, turn),
        };
      }
      const newConflictIds = room.activeSelfConflictIds.filter(id => !seen.has(id));
      if (newConflictIds.length) {
        return {
          status: "CONCURRENT_CONFLICT_DETECTED" as const,
          waitedForRoundAfter: baselineRound,
          newConflictIds,
          room: format(room, "CONCURRENT_CONFLICT_DETECTED"),
          instruction: "Confirm only one spokesperson conversation is active. The source device or session cannot be identified. Merge reviewed newConflictIds into seen_conflict_ids to resume envoy_wait.",
        };
      }
      const remaining = deadline - Date.now();
      if (remaining < minRemaining) break;
      const delay = Math.min(remaining, pollIntervalSec * 1000);
      if (!this.hasCustomSleep && transport.waitForChange) {
        await transport.waitForChange(parts, delay, room.messages.length);
      } else {
        await this.sleep(delay);
      }
    }
    return {
      status: "WAITING_FOR_PEER" as const,
      waitedForRoundAfter: baselineRound,
      room: format(last, "WAITING_FOR_PEER"),
      instruction: "Retry envoy_wait later with the same after_round.",
    };
  }
}
