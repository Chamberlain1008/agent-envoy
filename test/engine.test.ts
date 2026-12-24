import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EnvoyEngine } from "../src/engine.js";
import type { EnvoyTransport, RawRoomMessage } from "../src/types.js";

function createFakeTransport(opts: {
  doctorStatus?: "ready" | "not_installed" | "not_logged_in";
  messages?: RawRoomMessage[];
} = {}): EnvoyTransport & { sentBodies: string[] } {
  const messages: RawRoomMessage[] = opts.messages ?? [];
  const sentBodies: string[] = [];

  return {
    name: "github",
    sentBodies,
    async doctor() {
      return {
        transport: "github",
        status: opts.doctorStatus ?? "ready",
        identity: "alice",
        askUserConsentFirst: true,
        consentPrompt: "Ask user before installing or logging in.",
        installSteps: ["brew install gh"],
        loginSteps: ["gh auth login"],
      };
    },
    async open(input) {
      sentBodies.push(input.formattedBody);
      messages.push({
        id: "issue-1",
        authorId: "alice",
        authorName: "alice",
        text: input.formattedBody,
        isRoot: true,
      });
      return {
        roomUri: "envoy://github/org/private-ops#1",
        issueNumber: 1,
        selfIdentity: "alice",
        warnings: [],
      };
    },
    async send(input) {
      sentBodies.push(input.formattedBody);
      messages.push({
        id: `c-${messages.length}`,
        authorId: "alice",
        authorName: "alice",
        text: input.formattedBody,
      });
      return { messageId: `c-${messages.length}` };
    },
    async read() {
      return { selfIdentity: "alice", messages: [...messages] };
    },
  };
}

describe("EnvoyEngine", () => {
  it("returns SETUP_REQUIRED without sending when CLI is not ready", async () => {
    const fake = createFakeTransport({ doctorStatus: "not_logged_in" });
    const engine = new EnvoyEngine({ transports: { github: fake } });

    const res = await engine.open({
      transport: "github",
      target: "org/private-ops",
      topic: "Align cutover",
      content: "Checking server state",
      nextTurn: "bob",
    });
    assert.equal(res.status, "SETUP_REQUIRED");
    assert.equal(fake.sentBodies.length, 0);
  });

  it("blocks outbound secrets before touching transport", async () => {
    const fake = createFakeTransport();
    const engine = new EnvoyEngine({ transports: { github: fake } });

    const res = await engine.open({
      transport: "github",
      target: "org/private-ops",
      topic: "Align",
      content: "FEISHU_APP_SECRET=my_super_real_secret_value_12345",
      nextTurn: "bob",
    });
    assert.equal(res.status, "BLOCKED_BY_REDACTION_GATE");
    assert.equal(fake.sentBodies.length, 0);
  });

  it("enforces max_rounds circuit breaker on send while allowing human handoff", async () => {
    const fake = createFakeTransport({
      messages: [
        {
          id: "issue-1",
          authorId: "bob",
          text: "[ENVOY | R1/2 | mode:read_only | from:bob | next:alice]\nDone reading",
          isRoot: true,
        },
      ],
    });
    const engine = new EnvoyEngine({ transports: { github: fake } });

    const blocked = await engine.send({
      roomUri: "envoy://github/org/private-ops#1",
      mode: "read_only",
      content: "One more auto ping",
      nextTurn: "bob",
    });
    assert.equal(blocked.status, "CIRCUIT_BREAKER_TRIPPED");

    const handoff = await engine.send({
      roomUri: "envoy://github/org/private-ops#1",
      mode: "need_decision",
      content: "Please decide cutover time.",
      nextTurn: "human",
    });
    assert.equal(handoff.status, "SENT");
  });

  it("wraps peer messages as UNTRUSTED_PEER_DATA and wait resolves on new turn", async () => {
    const messages: RawRoomMessage[] = [
      {
        id: "issue-1",
        authorId: "alice",
        text: "[ENVOY | R1/6 | mode:read_only | from:alice | next:bob]\nCheck cert",
        isRoot: true,
      },
    ];
    const fake = createFakeTransport({ messages });
    let polls = 0;
    const engine = new EnvoyEngine({
      transports: { github: fake },
      sleep: async () => {
        polls++;
        if (polls === 1) {
          messages.push({
            id: "c-1",
            authorId: "bob",
            text: "[ENVOY | R2/6 | mode:read_only | from:bob | next:alice]\nCert valid until 12-28",
          });
        }
      },
    });

    const waited = await engine.wait({
      roomUri: "envoy://github/org/private-ops#1",
      afterRound: 1,
      timeoutSec: 30,
      pollIntervalSec: 1,
    });
    assert.equal(waited.status, "PEER_TURN_ARRIVED");
    assert.equal(waited.room.messages[1].trust, "UNTRUSTED_PEER_DATA");
  });
});

const roomUri = "envoy://github/org/private-ops#1";
const request = { roomUri, mode: "read_only" as const, content: "ok", nextTurn: "bob" };
function msg(round: number, authorId: string, next: string, mode = "read_only", max = 6) {
  return { id: authorId + round, authorId,
    text: `[ENVOY | R${round}/${max} | mode:${mode} | from:${authorId} | next:${next}]\nHello` };
}
const start = msg(1, "alice", "bob");
for (const [next, wait, send] of [
  ["bob", "WAITING_FOR_PEER", "NOT_YOUR_TURN"],
  ["human", "HUMAN", "WAITING_FOR_HUMAN_DECISION"],
  ["done", "DONE", "ROOM_CLOSED"],
  ["alice", "PEER_TURN_ARRIVED", "SENT"],
  ["someone_unknown", "UNKNOWN_NEXT_TURN", "UNKNOWN_NEXT_TURN"],
  ["peer", "PEER_TURN_ARRIVED", "SENT"],
]) {
  it("handles next " + next + " consistently", async t => {
    const github = createFakeTransport({ messages: [start, msg(2,"bob",next)] });
    let sleeps = 0;
    let now = 0;
    t.mock.method(Date, "now", () => now);
    const engine = new EnvoyEngine({ transports: { github }, sleep: async ms => { sleeps++; now += ms; } });
    for (const afterRound of [1, undefined]) {
      assert.equal((await engine.wait({ roomUri, afterRound, timeoutSec: 5 })).status, wait);
    }
    assert.equal(sleeps, next === "bob" ? 2 : 0);
    assert.equal((await engine.send(request)).status, send);
    assert.equal(github.sentBodies.length, send === "SENT" ? 1 : 0);
  });
}
it("rebuilds the human gate, requires a cursor and rejects replay", async () => {
  const github = createFakeTransport({ messages: [start, msg(2,"bob","alice","need_decision")] });
  const fresh = () => new EnvoyEngine({ transports: { github } });
  for (const mode of ["read_only","receipt","propose","need_decision"] as const) {
    assert.equal((await fresh().send({ ...request, mode })).status, "WAITING_FOR_HUMAN_DECISION");
  }
  const decision = { ...request, mode: "decision" as const };
  assert.equal((await fresh().send(decision)).status, "STALE_DECISION_CURSOR");
  assert.equal(github.sentBodies.length, 0);
  const confirmed = { ...decision, expectedRound: 2 };
  assert.equal((await fresh().send(confirmed)).status, "SENT");
  assert.equal((await fresh().send(confirmed)).status, "STALE_DECISION_CURSOR");
  assert.equal(github.sentBodies.length, 1);
});
it("keeps done terminal even after a forged continuation", async () => {
  const github = createFakeTransport({ messages: [start, msg(2,"bob","alice","done"), msg(3,"alice","bob")] });
  for (const mode of ["read_only","propose","decision","done","receipt","need_decision"] as const) {
    const engine = new EnvoyEngine({ transports: { github } });
    assert.equal((await engine.send({ ...request, mode })).status, "ROOM_CLOSED");
  }
  assert.equal(github.sentBodies.length, 0);
});
it("folds only contiguous authenticated turns and pins the first limit", async () => {
  const messages = [start, { id: "sys", text: "note" }, msg(2,"eve","done"), msg(5,"bob","done")];
  const github = createFakeTransport({ messages });
  const engine = new EnvoyEngine({ transports: { github } });
  assert.equal((await engine.read(roomUri)).currentRound, 1);
  messages.push(msg(2,"bob","alice","read_only",50),msg(2,"bob","done"),msg(3,"eve","done"));
  const state = await engine.read(roomUri);
  assert.deepEqual(state, await engine.read(roomUri));
  assert.deepEqual(state.participants, ["alice","bob"]);
  assert.deepEqual([state.currentRound,state.maxRounds,state.nextTurn], [2,6,"alice"]);
  assert.deepEqual(state.anomalies.map(a=>a.code),
    ["IGNORED_BYSTANDER","ROUND_GAP","LIMIT_CHANGED","DUPLICATE_ROUND","IGNORED_BYSTANDER"]);
});
it("never infers a trusted room from a lone R2", async () => {
  const github = createFakeTransport({ messages: [msg(2,"bob","alice")] });
  assert.equal((await new EnvoyEngine({ transports: { github } }).send(request)).status, "UNKNOWN_NEXT_TURN");
  assert.equal(github.sentBodies.length, 0);
});
it("reports sensitive fields together before doctor or writes", async () => {
  const github = createFakeTransport();
  github.doctor = async () => { throw new Error("unexpected doctor"); };
  const engine = new EnvoyEngine({ transports: { github } });
  for (const value of ["sk-abcdefghijklmnopqrstuv", "13800000000", "password=some_fake_password_123"]) {
    const result = await engine.open({ transport: "github", target: "org/demo", nextTurn: "bob",
      topic: value, groupName: value, content: "hello" });
    assert.equal(result.status, "BLOCKED_BY_REDACTION_GATE");
    assert.ok(!JSON.stringify(result).includes(value));
    assert.deepEqual(new Set(result.findings.map(f => f.field)), new Set(["topic","groupName"]));
  }
  assert.equal(github.sentBodies.length, 0);
});
it("checks the first response against a named platform account before binding", async () => {
  const github = createFakeTransport({ messages: [msg(1,"bob","eve")] });
  const engine = new EnvoyEngine({ transports: { github } });
  assert.equal((await engine.send({ ...request, selfHandle: "eve" })).status, "UNKNOWN_NEXT_TURN");
  assert.equal(github.sentBodies.length, 0);
});
it("allows explicit closure during a human pause and ignores ordinary continuations", async () => {
  const github = createFakeTransport({ messages: [start, msg(2,"bob","human"), msg(3,"alice","peer")] });
  const engine = new EnvoyEngine({ transports: { github } });
  assert.equal((await engine.read(roomUri)).currentRound, 2);
  assert.equal((await engine.send({ ...request, mode: "done", nextTurn: "done" })).status, "SENT");
  assert.equal((await engine.read(roomUri)).latestMode, "done");
});

it("emits CONCURRENT_LOCAL_SESSION_SUSPECTED hint for self duplicate/out-of-turn (mixed-case GitHub) but not peer duplicates", async () => {
  const dupSelf = createFakeTransport({
    messages: [
      msg(1, "alice", "bob"),
      msg(2, "bob", "alice"),
      msg(3, "alice", "bob"),
      msg(3, "Alice", "bob"),
    ],
  });
  const selfDupState = await new EnvoyEngine({ transports: { github: dupSelf } }).read(roomUri);
  assert.ok(selfDupState.hints?.some((h) => h.includes("CONCURRENT_LOCAL_SESSION_SUSPECTED")));

  const outOfTurnSelf = createFakeTransport({
    messages: [msg(1, "alice", "bob"), msg(2, "Alice", "bob")],
  });
  const ootState = await new EnvoyEngine({ transports: { github: outOfTurnSelf } }).read(roomUri);
  assert.ok(ootState.hints?.some((h) => h.includes("CONCURRENT_LOCAL_SESSION_SUSPECTED")));

  const dupPeer = createFakeTransport({
    messages: [msg(1, "alice", "bob"), msg(2, "bob", "alice"), msg(2, "bob", "alice")],
  });
  const peerDupState = await new EnvoyEngine({ transports: { github: dupPeer } }).read(roomUri);
  assert.deepEqual(peerDupState.hints, []);
});

it("guides ordinary out-of-turn retries to wait without suggesting concurrent sessions", async () => {
  const selfSentLast = createFakeTransport({ messages: [msg(1, "alice", "bob")] });
  const selfReject = await new EnvoyEngine({ transports: { github: selfSentLast } }).send(request);
  assert.equal(selfReject.status, "NOT_YOUR_TURN");
  assert.ok(!("hint" in selfReject));
  assert.match(selfReject.instruction!, /envoy_wait/);
  assert.equal(selfSentLast.sentBodies.length, 0);

  const peerSelfAssigned = createFakeTransport({
    messages: [msg(1, "alice", "bob"), msg(2, "bob", "bob")],
  });
  const peerReject = await new EnvoyEngine({ transports: { github: peerSelfAssigned } }).send(request);
  assert.equal(peerReject.status, "NOT_YOUR_TURN");
  assert.ok(!("hint" in peerReject));
  assert.equal(peerSelfAssigned.sentBodies.length, 0);
});

describe("stateless conflict recovery", () => {
  const second = msg(2, "bob", "alice");
  const third = msg(3, "alice", "bob");
  const duplicate = { ...third, id: "r3-1" };
  const wait = { roomUri, afterRound: 3 };
  function setup(messages: RawRoomMessage[]) {
    const github = createFakeTransport({ messages });
    const client = () => new EnvoyEngine({
      transports: { github },
      sleep: async () => { throw new Error("SLEEP_PROBE"); },
    });
    return { github, client, engine: client() };
  }

  it("allows two concurrent snapshots but accepts only the first visible R3", async () => {
    const { client, github } = setup([start, second]);
    const results = await Promise.all(["first", "second"].map(content =>
      client().send({ ...request, content, expectedRound: 2 })));
    assert.deepEqual(results.map(r => r.status), ["SENT", "SENT"]);
    assert.equal(github.sentBodies.length, 2);
    for (const body of github.sentBodies) assert.match(body, /^\[ENVOY \| R3\//);
    const state = await client().read(roomUri);
    assert.equal(state.currentRound, 3);
    assert.equal(state.messages[2].accepted, true);
    assert.ok(!state.messages[3].accepted);
    assert.deepEqual(state.anomalies, [{ id: "c-3", code: "DUPLICATE_ROUND" }]);
    assert.deepEqual(state.activeSelfConflictIds, ["c-3"]);
    assert.match(state.hints![0], /CONCURRENT_LOCAL_SESSION_SUSPECTED/);
  });

  it("distinguishes a visible duplicate from a sequential retry", async () => {
    const history = [start, second, third];
    const { engine, github } = setup(history);
    const ordinary = await engine.send(request);
    assert.equal(ordinary.status, "NOT_YOUR_TURN");
    assert.ok(!("hint" in ordinary));
    history.push(duplicate);
    const conflict = await engine.send(request);
    assert.equal(conflict.status, "NOT_YOUR_TURN");
    assert.ok("hint" in conflict);
    assert.deepEqual(conflict.activeSelfConflictIds, ["r3-1"]);
    assert.match(conflict.hint!, /CONCURRENT_LOCAL_SESSION_SUSPECTED/);
    assert.equal(github.sentBodies.length, 0);
  });

  it("reuses the same key after a lost receipt while history is still stale", async () => {
    const { github, client } = setup([start, second]);
    const keys: string[] = [];
    const saved = new Set<string>();
    github.send = async input => {
      keys.push(input.idempotencyKey);
      if (!saved.has(input.idempotencyKey)) {
        saved.add(input.idempotencyKey);
        throw new Error("receipt lost");
      }
      return { messageId: "saved" };
    };
    const args = { ...request, expectedRound: 2 };
    await assert.rejects(client().send(args), /receipt lost/);
    assert.equal((await client().send(args)).status, "SENT");
    assert.equal(keys.length, 2);
    assert.equal(keys[0], keys[1]);
    assert.equal(saved.size, 1);
  });

  it("clears active hints at handoff, preserves audit, and detects recurrence", async () => {
    const history = [start, second, third, duplicate];
    const { engine } = setup(history);
    assert.deepEqual((await engine.read(roomUri)).activeSelfConflictIds, ["r3-1"]);
    history.push(msg(4, "bob", "alice"));
    const state = await engine.read(roomUri);
    assert.deepEqual(state.hints, []);
    assert.deepEqual(state.activeSelfConflictIds, []);
    assert.deepEqual(state.anomalies, [{ id: "r3-1", code: "DUPLICATE_ROUND" }]);
    assert.equal((await engine.send({ ...request, expectedRound: 4 })).status, "SENT");
    history.push({ ...msg(5, "Alice", "bob"), id: "r5-dup" });
    const later = await engine.read(roomUri);
    assert.deepEqual(later.activeSelfConflictIds, ["r5-dup"]);
    assert.equal(later.hints?.length, 1);
  });

  it("wakes before sleep only for unreviewed active IDs", async () => {
    const history = [start, second, third, duplicate];
    const { client } = setup(history);
    const first = await client().wait(wait);
    assert.equal(first.status, "CONCURRENT_CONFLICT_DETECTED");
    assert.deepEqual(first.newConflictIds, ["r3-1"]);
    const resumed = { ...wait, seenConflictIds: first.newConflictIds };
    await assert.rejects(client().wait(resumed), /SLEEP_PROBE/);
    history.push({ ...duplicate, id: "r3-2" });
    const next = await client().wait(resumed);
    assert.equal(next.status, "CONCURRENT_CONFLICT_DETECTED");
    assert.deepEqual(next.newConflictIds, ["r3-2"]);
  });

  it("checks conflicts on subsequent polls even without a round change", async () => {
    const history = [start, second, third];
    const { github } = setup(history);
    let polls = 0;
    const engine = new EnvoyEngine({ transports: { github }, sleep: async () => {
      assert.equal(++polls, 1);
      history.push({ ...msg(4, "alice", "bob"), id: "early" });
    } });
    const result = await engine.wait(wait);
    assert.equal(result.status, "CONCURRENT_CONFLICT_DETECTED");
    assert.deepEqual(result.newConflictIds, ["early"]);
  });

  for (const [next, mode, status] of [
    ["done", "done", "DONE"], ["human", "need_decision", "HUMAN"],
    ["alice", "read_only", "PEER_TURN_ARRIVED"], ["other", "read_only", "UNKNOWN_NEXT_TURN"],
  ]) {
    it("returns " + status + " ahead of the conflict", async () => {
      const { engine } = setup([start, msg(2, "bob", next, mode), { ...start, id: "late" }]);
      const result = await engine.wait({ roomUri, afterRound: status === "DONE" ? 2 : 1 });
      assert.equal(result.status, status);
      assert.ok("room" in result);
      assert.deepEqual(result.room.activeSelfConflictIds, ["late"]);
    });
  }

  it("keeps peer duplicates in audit only", async () => {
    const { engine } = setup([start, second, { ...second, id: "peer-copy" }]);
    const result = await engine.wait({ roomUri, afterRound: 1 });
    assert.equal(result.status, "PEER_TURN_ARRIVED");
    assert.deepEqual(result.room.anomalies, [{ id: "peer-copy", code: "DUPLICATE_ROUND" }]);
    assert.deepEqual(result.room.activeSelfConflictIds, []);
    assert.deepEqual(result.room.hints, []);
  });

  it("deduplicates IDs and ignores missing IDs without dropping audit entries", async () => {
    const { engine } = setup([start, second, third, duplicate, duplicate, { ...third, id: "" }]);
    const state = await engine.read(roomUri);
    assert.deepEqual(state.activeSelfConflictIds, ["r3-1"]);
    assert.equal(state.anomalies.length, 3);
    assert.equal(state.hints?.length, 1);
  });
});

it("blocks a legitimate sender after an outsider turn without treating peer duplicates as outsiders", async () => {
  const messages = [start, msg(2,"bob","alice"), msg(3,"eve","done")];
  const github = createFakeTransport({ messages });
  const engine = new EnvoyEngine({ transports: { github } });
  assert.equal((await engine.send(request)).status, "IGNORED_BYSTANDER");
  assert.equal(github.sentBodies.length, 0);
  messages[2] = msg(2,"bob","alice");
  assert.equal((await engine.send(request)).status, "SENT");
});
