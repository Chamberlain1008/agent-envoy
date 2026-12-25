import { sameIdentity, sanitizeHandle } from "./protocol.js";
import type { RoomReadResult } from "./types.js";

export const CONCURRENT_SESSION_HINT =
  "CONCURRENT_LOCAL_SESSION_SUSPECTED: Duplicate or out-of-turn messages from your own account appeared after the latest accepted turn (possibly multiple local sessions or devices using the same account). Keep one primary spokesperson conversation per room, stop any extra envoy_wait loops, and pass seen_conflict_ids to resume waiting once verified.";

export function isParticipant(state: RoomReadResult, id?: string) {
  return state.participants.some(p => sameIdentity(state.transport, p, id));
}

export function hasBystander(state: RoomReadResult) {
  return state.transport !== "local" && state.anomalies.some(a => a.code === "IGNORED_BYSTANDER");
}

// Check both replayed history and proposed sends, including decisions during a pause.
export function canJoin(state: RoomReadResult, id: string) {
  const binding = state.localBinding;
  if (state.transport === "local" && binding && binding.expectedPeer !== "peer"
    && id !== binding.opener && id !== binding.expectedPeer) return false;
  if (isParticipant(state, id)) return true;
  if (state.participants.length === 2) return false;
  const next = state.nextTurn;
  return state.transport === "feishu" || !next || ["peer", "human", "done"].includes(next)
    || sameIdentity(state.transport, next, id);
}

function outOfTurn(state: RoomReadResult, author: string) {
  const { transport, nextTurn: next, lastAuthorId, lastHandle } = state;
  const previous = sameIdentity(transport, author, lastAuthorId);
  if (next === "peer") return previous;
  if (sameIdentity(transport, next, author)) return false;
  if (isParticipant(state, next ?? undefined)) return true;
  if (sameIdentity(transport, next, lastHandle)) return !previous;
  return previous;
}

export function canWithdrawUnansweredR1(
  state: RoomReadResult,
  author: string | undefined,
  mode: string,
  next: string,
) {
  return state.transport === "local"
    && state.currentRound === 1
    && (state.nextTurn === "peer"
      || Boolean(state.localBinding?.expectedPeer && state.nextTurn === state.localBinding.expectedPeer))
    && mode === "done"
    && next === "done"
    && sameIdentity("local", author, state.lastAuthorId);
}

export function fold(state: RoomReadResult) {
  const { participants, anomalies, selfIdentity } = state;
  const activeConflicts = new Set<string>();
  for (const msg of state.messages) {
    const h = msg.header;
    if (!h) continue;
    const note = (code: string) => {
      anomalies.push({ id: msg.id, code });
      if ((code === "DUPLICATE_ROUND" || code === "OUT_OF_TURN") &&
          msg.id && sameIdentity(state.transport, msg.authorId, selfIdentity)) {
        activeConflicts.add(msg.id);
      }
    };
    const author = msg.authorId;
    if (!author) { note("MISSING_AUTHOR"); continue; }
    if (!canJoin(state, author)) {
      note("IGNORED_BYSTANDER");
      continue;
    }
    if (h.round !== state.currentRound + 1) {
      note(h.round <= state.currentRound ? "DUPLICATE_ROUND" : "ROUND_GAP");
      continue;
    }
    if (!participants.length) {
      if (!Number.isSafeInteger(h.maxRounds) || h.maxRounds < 1) {
        note("INVALID_LIMIT");
        continue;
      }
      state.maxRounds = Math.min(h.maxRounds, 20);
    } else {
      if (h.maxRounds !== state.maxRounds) note("LIMIT_CHANGED");
      const gate = evaluateTurn(state);
      if (gate === "DONE" || (gate === "HUMAN" && !["decision", "done"].includes(h.mode))) {
        note("INVALID_TRANSITION");
        continue;
      }
      // The exact next round is the wire cursor for an emergency close by an existing participant
      // or an explicit withdrawal of an unanswered local R1 room by its original opener.
      const closing = (h.mode === "done" && h.next === "done" && hasBystander(state) && isParticipant(state, author))
        || canWithdrawUnansweredR1(state, author, h.mode, h.next);
      if (gate !== "HUMAN" && !closing && outOfTurn(state, author)) {
        note("OUT_OF_TURN");
        continue;
      }
    }
    if (!isParticipant(state, author)) participants.push(author);
    state.currentRound = h.round;
    state.latestMode = h.mode;
    state.nextTurn = h.next;
    state.lastAuthorId = author;
    state.lastHandle = h.from;
    msg.accepted = true;
    activeConflicts.clear();
  }
  if (!state.currentRound) anomalies.push({ id: "", code: "MISSING_R1" });
  if (participants.length === 2 && !isParticipant(state, selfIdentity)) {
    anomalies.push({ id: "", code: "NOT_PARTICIPANT" });
  }
  state.activeSelfConflictIds = [...activeConflicts];
  if (activeConflicts.size) {
    state.hints = state.hints ?? [];
    if (!state.hints.includes(CONCURRENT_SESSION_HINT)) {
      state.hints.push(CONCURRENT_SESSION_HINT);
    }
  }
  return state;
}

export function evaluateTurn(state: RoomReadResult, handle?: string) {
  const { transport, nextTurn: next, latestMode, selfIdentity: self, lastAuthorId: author } = state;
  if (state.platformClosed || latestMode === "done" || next === "done") return "DONE";
  if (latestMode === "need_decision" || next === "human") return "HUMAN";
  if (!self || !author || !next || !canJoin(state, self)) return "UNKNOWN_NEXT_TURN";
  const previous = sameIdentity(transport, self, author);
  if (next === "peer") return previous ? "PEER_TURN" : "SELF_TURN";
  if (sameIdentity(transport, next, self)) return "SELF_TURN";
  if (isParticipant(state, next)) return "PEER_TURN";
  if (sameIdentity(transport, next, state.lastHandle)) return previous ? "SELF_TURN" : "PEER_TURN";
  if (handle && sameIdentity(transport, next, sanitizeHandle(handle, ""))) return "SELF_TURN";
  return previous ? "PEER_TURN" : "UNKNOWN_NEXT_TURN";
}
