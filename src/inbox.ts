import { formatRoomUri, UNTRUSTED_WARNING } from "./protocol.js";
import { scanOutbound } from "./redaction.js";
import { canJoin, evaluateTurn, isParticipant } from "./turn.js";
import type { LocalStore } from "./transports/local-store.js";
import type { RoomReadResult } from "./types.js";

// Discovery only. Never extend parseRoomUri to turn an inbox into a send destination.
export const LOCAL_INBOX = "envoy://local/inbox";

export interface InboxCandidate {
  roomUri: string;
  topic: string;
  opener: string;
  currentRound: number;
  updatedAt?: string;
  turn: "SELF_TURN" | "HUMAN" | "CONCURRENT_CONFLICT_DETECTED";
}

export interface InboxMatch {
  room: RoomReadResult;
  roomUri: string;
  topic: string;
  untrustedWarning: string;
}

export type InboxResult =
  | { status: "INBOX_SCAN_FAILED"; isError: true; instruction: string }
  | { status: "INBOX_EMPTY"; candidates: InboxCandidate[] }
  | { status: "AMBIGUOUS_INBOX"; candidates: InboxCandidate[]; instruction: string; untrustedWarning: string }
  | (InboxMatch & { status: "PEER_TURN_ARRIVED" | "HUMAN" })
  | (InboxMatch & { status: "CONCURRENT_CONFLICT_DETECTED"; newConflictIds: string[] });

function scanFailure(): InboxResult {
  return { status: "INBOX_SCAN_FAILED", isError: true,
    instruction: "Check local permissions and room integrity. Retry or read a known room URI." };
}

function label(value: string) {
  return scanOutbound(value, { strictEmails: true }).ok
    ? value.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 100) : "[redacted]";
}

export async function discoverInbox(store: LocalStore, self: string,
  read: (uri: string) => Promise<RoomReadResult>, deadline?: number): Promise<InboxResult> {
  // Only remember inactive append-only logs for the lifetime of this wait.
  const inactive = new Map<string, number>();
  while (true) {
    const candidates: InboxCandidate[] = [];
    let match: RoomReadResult | undefined;
    try {
      for await (const meta of store.inboxRooms(self, inactive)) {
        const roomUri = formatRoomUri({ transport: "local", roomId: meta.roomId });
        const room = await read(roomUri);
        const binding = room.localBinding;
        if (!binding || binding.opener !== meta.opener || binding.expectedPeer !== meta.expectedPeer ||
            !room.messages[0]?.accepted || room.selfIdentity !== self) throw new Error("INVALID_INBOX_ROOM");
        const turn = evaluateTurn(room, self);
        // A wildcard invitation needs an explicit URI until a second role has joined.
        const member = isParticipant(room, self) || binding.expectedPeer === self;
        const action = turn === "PEER_TURN" && room.activeSelfConflictIds.length
          ? "CONCURRENT_CONFLICT_DETECTED" : turn;
        if (!member || !canJoin(room, self) || action === "PEER_TURN" ||
            action === "UNKNOWN_NEXT_TURN" || action === "DONE") {
          inactive.set(meta.roomId, room.messages.length);
          continue;
        }
        match = room;
        const stamp = room.messages.filter(m => m.accepted).at(-1)?.createdAt;
        const updatedAt = typeof stamp === "string" && Number.isFinite(Date.parse(stamp))
          ? new Date(stamp).toISOString() : undefined;
        candidates.push({ roomUri, topic: label(meta.topic), opener: label(meta.opener),
          currentRound: room.currentRound, updatedAt, turn: action });
      }
    } catch {
      // Do not guess a unique target after a partial scan or expose filesystem errors.
      return scanFailure();
    }
    if (candidates.length > 1) return { status: "AMBIGUOUS_INBOX", candidates,
      untrustedWarning: UNTRUSTED_WARNING, instruction: "Ask which room to read. Do not choose by recency." };
    if (match) {
      const entry = candidates[0];
      const found = { roomUri: match.roomUri, room: match, topic: entry.topic, untrustedWarning: UNTRUSTED_WARNING };
      if (entry.turn === "CONCURRENT_CONFLICT_DETECTED") {
        return { ...found, status: entry.turn, newConflictIds: match.activeSelfConflictIds };
      }
      return { ...found, status: entry.turn === "SELF_TURN" ? "PEER_TURN_ARRIVED" : entry.turn };
    }
    if (!deadline || Date.now() >= deadline) return { status: "INBOX_EMPTY", candidates };
    try { await store.waitForInbox(Math.min(1000, deadline - Date.now())); }
    catch { return scanFailure(); }
  }
}
