import { it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, chmod, lstat, readdir, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EnvoyEngine } from "../src/engine.js";
import { LocalStore } from "../src/transports/local-store.js";
import { defaultLocalBase, LocalTransport } from "../src/transports/local.js";
import { parseRoomUri, formatRoomUri, formatEnvelope } from "../src/protocol.js";
import type { EnvoyTransport } from "../src/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createEnvoyServer } from "../src/server.js";

const invite = { transport: "local" as const, selfHandle: "codex", target: "agy",
  nextTurn: "peer", topic: "Review", content: "Review the diff." };
const reply = { mode: "read_only" as const, selfHandle: "agy", nextTurn: "peer", content: "Reviewed." };

async function hosts(t: TestContext) {
  const old = process.env.ENVOY_SELF_HANDLE;
  delete process.env.ENVOY_SELF_HANDLE;
  const base = await mkdtemp(join(tmpdir(), "envoy-test-"));
  t.after(async () => {
    if (old === undefined) delete process.env.ENVOY_SELF_HANDLE;
    else process.env.ENVOY_SELF_HANDLE = old;
    await rm(base, { recursive: true, force: true });
  });
  const remote = new Proxy({} as EnvoyTransport, { get() { throw new Error("unexpected remote call"); } });
  const client = (local = new LocalTransport(base)) =>
    new EnvoyEngine({ transports: { local, github: remote, feishu: remote } });
  const a = client(), b = client();
  async function start(overrides = {}) {
    const out = await a.open({ ...invite, ...overrides });
    assert.equal(out.status, "OPENED");
    assert.ok(!("inviteLocked" in out));
    const room = parseRoomUri(out.roomUri);
    assert.equal(room.transport, "local");
    assert.equal(formatRoomUri(room), out.roomUri);
    return { roomUri: out.roomUri, room, dir: join(base, "rooms", room.roomId) };
  }
  return { base, client, a, b, start };
}

it("two independent engines share a room, pause, require a current decision and close", async t => {
  const { a, b, start, client } = await hosts(t);
  const { roomUri, dir } = await start();
  const recovered = await client().read(roomUri, { selfHandle: "agy" });
  assert.equal(recovered.messages.length, 1);
  assert.equal(recovered.messages[0].trust, "UNTRUSTED_PEER_DATA");
  assert.equal((await lstat(dir)).mode & 0o777, 0o700);
  assert.equal((await lstat(join(dir, "room.json"))).mode & 0o777, 0o600);
  assert.equal((await b.send({ roomUri, ...reply })).status, "SENT");
  const send = { ...reply, roomUri, selfHandle: "codex" };
  assert.equal((await a.send({ ...send, mode: "need_decision", nextTurn: "human", content: "A or B?" })).status, "SENT");
  const pause = await b.wait({ roomUri, afterRound: 2, selfHandle: "agy", responseMode: "compact" });
  assert.equal(pause.status, "HUMAN");
  assert.equal(pause.room.messages[0].body, "A or B?");
  assert.equal((await b.send({ roomUri, ...reply })).status, "WAITING_FOR_HUMAN_DECISION");
  assert.equal((await b.send({ roomUri, ...reply, mode: "decision", expectedRound: 2 })).status, "STALE_DECISION_CURSOR");
  assert.equal((await b.send({ roomUri, ...reply, mode: "decision", expectedRound: 3 })).status, "SENT");
  assert.equal((await a.send({ ...send, mode: "done", nextTurn: "done" })).status, "SENT");
  assert.equal((await b.wait({ roomUri, selfHandle: "agy", afterRound: 5 })).status, "DONE");
  assert.equal((await a.send(send)).status, "ROOM_CLOSED");
  assert.deepEqual(await readdir(join(dir, "tmp")), []);
});

it("missing/reserved handles fail closed, anonymous reads preserve distrust, env is a fallback", async t => {
  const { a, start } = await hosts(t);
  const { roomUri } = await start();
  for (const selfHandle of [undefined, " ", "peer", "human", "done"]) {
    assert.equal((await a.open({ ...invite, selfHandle })).status, "MISSING_SELF_HANDLE");
    assert.equal((await a.send({ ...reply, roomUri, selfHandle })).status, "MISSING_SELF_HANDLE");
    assert.equal((await a.wait({ roomUri, selfHandle })).status, "MISSING_SELF_HANDLE");
  }
  for (const target of ["codex", "done", "human"]) {
    assert.equal((await a.open({ ...invite, target })).status, "INVALID_LOCAL_TARGET");
  }
  const unknown = await a.read(roomUri);
  assert.equal(unknown.selfIdentity, undefined);
  assert.equal(unknown.messages[0].trust, "UNTRUSTED_PEER_DATA");
  assert.ok(unknown.hints?.length);
  process.env.ENVOY_SELF_HANDLE = "codex";
  assert.equal((await a.read(roomUri)).messages[0].trust, "SELF");
  assert.equal((await a.read(roomUri, { selfHandle: "agy" })).selfIdentity, "agy");
});

it("named target persists through peer/human control turns and case changes", async t => {
  const { b, start } = await hosts(t);
  for (const nextTurn of ["peer", "human", "agy"]) {
    const { roomUri, dir } = await start({ nextTurn });
    for (const selfHandle of ["claude", "AGY"]) {
      assert.equal((await b.send({ ...reply, selfHandle, roomUri, mode: "decision", expectedRound: 1 })).status, "UNKNOWN_NEXT_TURN");
    }
    const path = join(dir, "messages", "000001.json");
    const record = JSON.parse(await readFile(path, "utf8"));
    await writeFile(join(dir, "messages", "000002.json"), JSON.stringify({
      ...record, seq: 2, id: "lm_000002", isRoot: false, authorId: "claude", idempotencyKey: "synthetic",
    }), { mode: 0o600 });
    assert.equal((await b.read(roomUri)).anomalies[0].code, "IGNORED_BYSTANDER");
  }
});

it("peer binds the first responder and rejects the next bystander", async t => {
  const { b, start } = await hosts(t);
  const { roomUri } = await start({ target: "peer" });
  assert.equal((await b.send({ ...reply, roomUri })).status, "SENT");
  assert.equal((await b.send({ ...reply, roomUri, selfHandle: "claude" })).status, "UNKNOWN_NEXT_TURN");
});

it("same-round racers publish distinct sequence numbers, only the author gets a conflict", async t => {
  const { a, b, start, client, base } = await hosts(t);
  const { roomUri } = await start();
  await b.send({ ...reply, roomUri });
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  let entered = 0;
  class Racing extends LocalTransport {
    override async send(input: Parameters<LocalTransport["send"]>[0]) {
      if (++entered === 2) release();
      await barrier;
      return super.send(input);
    }
  }
  const results = await Promise.all(["first", "second"].map(content =>
    client(new Racing(base)).send({ ...reply, roomUri, content, selfHandle: "codex" })));
  assert.ok(results.every(r => r.status === "SENT"));
  for (const selfHandle of ["codex", "agy"]) {
    const state = await a.read(roomUri, { selfHandle });
    assert.equal(state.currentRound, 3);
    assert.equal(state.messages[2].id, "lm_000003");
    assert.equal(state.messages[2].accepted, true);
    assert.deepEqual(state.anomalies, [{ code: "DUPLICATE_ROUND", id: "lm_000004" }]);
    assert.deepEqual(state.activeSelfConflictIds, selfHandle === "agy" ? [] : ["lm_000004"]);
  }
});

it("concurrent identical keys dedupe even across a missing index and fresh process state", async t => {
  const { base, start, a } = await hosts(t);
  const { room, roomUri, dir } = await start();
  const formattedBody = formatEnvelope({ round: 2, maxRounds: 6, mode: "read_only", from: "agy", next: "peer" }, "ok");
  const input = { room, expectedSelf: "agy", formattedBody, idempotencyKey: "retry" };
  const send = () => new LocalTransport(base).send(input);
  const results = await Promise.all(Array.from({ length: 6 }, send));
  assert.deepEqual([...new Set(results.map(r => r.messageId))], ["lm_000002"]);
  const index = join(dir, "idempotency", "retry.json");
  await unlink(index); // simulate interruption after publishing the message
  assert.equal((await send()).messageId, "lm_000002");
  assert.equal(JSON.parse(await readFile(index, "utf8")).seq, 2);
  await assert.rejects(new LocalTransport(base).send({ ...input, formattedBody: formattedBody + "!" }), /IDEMPOTENCY_CONFLICT/);
  assert.equal((await a.read(roomUri)).messages.length, 2);
});

it("rejects traversal, unsafe permissions and symlinks at directory and message boundaries", async t => {
  const { a, base, start } = await hosts(t);
  for (const suffix of ["../../etc/passwd", "rm_bad", "rm_0123456789abcdef/.."]) {
    await assert.rejects(a.read("envoy://local/" + suffix), /Invalid room URI/);
  }
  const { roomUri, dir } = await start();
  await chmod(dir, 0o755);
  await assert.rejects(a.read(roomUri), /UNSAFE_LOCAL_PATH/);
  await chmod(dir, 0o700);
  for (const part of [join(dir, "messages", "000001.json"), join(dir, "messages"), join(base, "rooms")]) {
    await rename(part, part + ".saved");
    await symlink(part + ".saved", part);
    await assert.rejects(a.read(roomUri), /UNSAFE_LOCAL_PATH/);
    await unlink(part);
    await rename(part + ".saved", part);
  }
});

it("blocks outbound secrets without opening a room or writing a reply", async t => {
  const { base, a, start } = await hosts(t);
  const content = "sk-" + "x".repeat(25);
  assert.equal((await a.open({ ...invite, content })).status, "BLOCKED_BY_REDACTION_GATE");
  assert.deepEqual(await readdir(base), []);
  const { roomUri } = await start();
  assert.equal((await a.send({ roomUri, ...reply, content })).status, "BLOCKED_BY_REDACTION_GATE");
  assert.equal((await a.read(roomUri)).messages.length, 1);
});

it("watches live changes, closes missed-event window and cleans up on timeout", async t => {
  const { base, a, b, start } = await hosts(t);
  const { roomUri, room } = await start();
  const begin = Date.now();
  const waiting = a.wait({ roomUri, selfHandle: "codex", afterRound: 1, timeoutSec: 5 });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal((await b.send({ roomUri, ...reply })).status, "SENT");
  assert.equal((await waiting).status, "PEER_TURN_ARRIVED");
  const local = new LocalTransport(base);
  await local.waitForChange(room, 3000, 1);
  assert.ok(Date.now() - begin < 1500);
  await local.waitForChange(room, 30, 2);
});

it("local doctor is explicit, read-only and excluded from all", async t => {
  const { base, a, start } = await hosts(t);
  await mkdir(join(base, "extra"));
  const remote = { doctor: async () => ({ status: "ready" }) } as EnvoyTransport;
  const engine = new EnvoyEngine({ transports: { github: remote, feishu: remote } });
  assert.equal((await engine.doctor("all")).results.length, 2);
  assert.equal((await a.doctor("local")).results[0].details?.roomCount, 0);
  assert.deepEqual(await readdir(base), ["extra"]);
  await start();
  assert.equal((await a.doctor("local")).results[0].details?.roomCount, 1);
});

it("rejects a symlink in the index before publishing and detects a corrupted message", async t => {
  const { base, start, a } = await hosts(t);
  const { room, roomUri, dir } = await start();
  const index = join(dir, "idempotency", "test.json");
  await symlink(join(dir, "room.json"), index);
  const formattedBody = formatEnvelope({ round: 2, maxRounds: 6, mode: "read_only", from: "agy", next: "peer" }, "ok");
  await assert.rejects(new LocalTransport(base).send({
    room, expectedSelf: "agy", formattedBody, idempotencyKey: "test",
  }), /UNSAFE_LOCAL_PATH/);
  const file = join(dir, "messages", "000001.json");
  assert.deepEqual(await readdir(join(dir, "messages")), ["000001.json"]);
  const original = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...original, text: "changed" }));
  await assert.rejects(a.read(roomUri), /INVALID_LOCAL_MESSAGE/);
});

it("rechecks even when a local reply arrives near the deadline", async t => {
  const { base, b, start } = await hosts(t);
  const { roomUri } = await start();
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const a = new EnvoyEngine({ transports: { local: new LocalTransport(base) }, sleep: async delay => {
    await b.send({ roomUri, ...reply });
    now += delay;
  } });
  const out = await a.wait({ roomUri, selfHandle: "codex", afterRound: 1, timeoutSec: 5 });
  assert.equal(out.status, "PEER_TURN_ARRIVED");
});

for (const nextTurn of ["peer", "human"]) {
  it(`rejects the wrong local waiter before sleeping, including a stale cursor (${nextTurn})`, async t => {
    const { base, start } = await hosts(t);
    const { roomUri } = await start({ nextTurn });
    const engine = new EnvoyEngine({ transports: { local: new LocalTransport(base) },
      sleep: async () => assert.fail("identity errors must never sleep") });
    for (const selfHandle of ["AGY", "claude"]) {
      for (const afterRound of [0, 1, 2]) {
        const result = await engine.wait({ roomUri, selfHandle, afterRound, timeoutSec: 180 });
        assert.equal(result.status, "UNKNOWN_NEXT_TURN");
      }
    }
  });
}

it("a valid waiter can stay at a human pause and receive the decision", async t => {
  const { b, base, start } = await hosts(t);
  const { roomUri } = await start({ nextTurn: "human", mode: "need_decision" });
  let sleeps = 0;
  const engine = new EnvoyEngine({ transports: { local: new LocalTransport(base) }, sleep: async () => {
    assert.equal(++sleeps, 1);
    const result = await b.send({ ...reply, roomUri, mode: "decision", expectedRound: 1 });
    assert.equal(result.status, "SENT");
  } });
  const out = await engine.wait({ roomUri, selfHandle: "codex", afterRound: 1 });
  assert.equal(out.status, "PEER_TURN_ARRIVED");
  assert.equal(out.room.latestMode, "decision");
});

it("scans raw fields before target, identity and URI validation", async t => {
  const { a, base } = await hosts(t);
  const content = "sk-" + "x".repeat(24);
  const blocked = "BLOCKED_BY_REDACTION_GATE";
  assert.equal((await a.open({ ...invite, target: "bad@name", content })).status, blocked);
  assert.equal((await a.open({ ...invite, target: "https://" + "user:example" + "@example.invalid" })).status, blocked);
  assert.equal((await a.open({ ...invite, target: "bad@name" })).status, "INVALID_LOCAL_TARGET");
  assert.equal((await a.open({ ...invite, nextTurn: "bad@name" })).status, "INVALID_LOCAL_TARGET");
  assert.equal((await a.send({ ...reply, roomUri: "bad", content })).status, blocked);
  assert.deepEqual(await readdir(base), []);
});

it("invalid send fields return structured statuses without persisting a turn", async t => {
  const { b, start } = await hosts(t);
  const { roomUri } = await start();
  const invalid = { ...reply, roomUri, selfHandle: "agy@mac" };
  assert.equal((await b.send({ ...invalid, content: "sk-" + "x".repeat(24) })).status, "BLOCKED_BY_REDACTION_GATE");
  assert.equal((await b.send(invalid)).status, "MISSING_SELF_HANDLE");
  assert.equal((await b.send({ ...reply, roomUri, nextTurn: "bad@name" })).status, "INVALID_LOCAL_TARGET");
  assert.equal((await b.read(roomUri)).messages.length, 1);
});

it("scans the effective local role when using an environment fallback", async t => {
  const { a, start } = await hosts(t);
  const { roomUri } = await start();
  process.env.ENVOY_SELF_HANDLE = "sk-" + "x".repeat(24);
  for (const out of [
    await a.open({ ...invite, selfHandle: undefined }),
    await a.send({ ...reply, roomUri, selfHandle: "   " }),
  ]) {
    assert.equal(out.status, "BLOCKED_BY_REDACTION_GATE");
    assert.ok(out.findings.some(f => f.field === "selfHandle"));
    assert.ok(!JSON.stringify(out).includes(process.env.ENVOY_SELF_HANDLE));
  }
  const diagnosis = await a.doctor("local");
  assert.equal(diagnosis.allReady, false);
  assert.ok(!JSON.stringify(diagnosis).includes(process.env.ENVOY_SELF_HANDLE));
  assert.equal((await a.read(roomUri)).selfIdentity, undefined);
  assert.equal((await a.read(roomUri, { selfHandle: "codex" })).messages.length, 1);
});

for (const value of ["peer", "codex@mac"]) {
  it(`reports an invalid environment role with directory details and respects explicit overrides (${value})`, async t => {
    const { a, base, start } = await hosts(t);
    const { roomUri } = await start();
    process.env.ENVOY_SELF_HANDLE = value;
    const result = await a.doctor("local");
    const [doc] = result.results;
    assert.equal(result.allReady, false);
    assert.equal(doc.status, "error");
    assert.equal(doc.details?.invalidEnvHandle, true);
    assert.equal(doc.details?.handleConfigured, false);
    assert.equal(doc.details?.path, base);
    assert.equal(doc.details?.roomCount, 1);
    assert.equal((await a.open({ ...invite, selfHandle: undefined })).status, "MISSING_SELF_HANDLE");
    assert.equal((await a.send({ ...reply, roomUri, selfHandle: undefined })).status, "MISSING_SELF_HANDLE");
    assert.equal((await a.wait({ roomUri })).status, "MISSING_SELF_HANDLE");
    const anonymous = await a.read(roomUri);
    assert.equal(anonymous.selfIdentity, undefined);
    assert.equal(anonymous.messages[0].trust, "UNTRUSTED_PEER_DATA");
    await start();
    assert.equal((await a.wait({ roomUri, selfHandle: "agy" })).status, "PEER_TURN_ARRIVED");
    assert.equal((await a.send({ ...reply, roomUri })).status, "SENT");
    assert.equal((await a.doctor("local")).allReady, false);
    await chmod(base, 0o755);
    assert.equal((await a.open(invite)).status, "SETUP_REQUIRED");
  });
}

it("an explicit invalid role never falls back to a valid environment identity", async t => {
  const { a, start } = await hosts(t);
  const { roomUri } = await start();
  process.env.ENVOY_SELF_HANDLE = "agy";
  const selfHandle = "bad@name";
  assert.equal((await a.read(roomUri, { selfHandle })).selfIdentity, undefined);
  assert.equal((await a.wait({ roomUri, selfHandle })).status, "MISSING_SELF_HANDLE");
  assert.equal((await a.send({ ...reply, roomUri, selfHandle })).status, "MISSING_SELF_HANDLE");
});

it("transport rejects a malformed author or recipient without creating another room or turn", async t => {
  const { base, start, a } = await hosts(t);
  const { roomUri, room } = await start();
  const local = new LocalTransport(base);
  process.env.ENVOY_SELF_HANDLE = "agy";
  const formattedBody = formatEnvelope({ from: "agy", next: "peer", mode: "read_only", round: 2, maxRounds: 6 }, "ok");
  const input = { room, expectedSelf: "agy", formattedBody, idempotencyKey: "fixture" };
  await assert.rejects(local.open({ ...input, topic: "review", selfHandle: "agy", target: "bad@name",
    formattedBody: formattedBody.replace("R2/6", "R1/6") }), /INVALID_LOCAL_TARGET/);
  await assert.rejects(local.send({ ...input, expectedSelf: "bad@name" }), /INVALID_LOCAL_AUTHOR/);
  await assert.rejects(local.send({ ...input, formattedBody: formattedBody.replace("next:peer", "next:bad@name") }),
    /INVALID_LOCAL_TARGET/);
  assert.equal((await a.doctor("local")).results[0].details?.roomCount, 1);
  assert.equal((await a.read(roomUri)).messages.length, 1);
});

const inbox = "envoy://local/inbox";

it("inbox: no setup writes, explicit role wins, open wildcard is not a broadcast", async t => {
  const { a, base, start, client } = await hosts(t);
  assert.deepEqual(await a.inbox({ selfHandle: "agy" }), { status: "INBOX_EMPTY", candidates: [] });
  assert.deepEqual(await readdir(base), []);
  assert.equal((await a.inbox({})).status, "MISSING_SELF_HANDLE");
  assert.equal((await a.wait({ roomUri: inbox, selfHandle: "peer" })).status, "MISSING_SELF_HANDLE");
  const { roomUri } = await start({ target: "peer" });
  process.env.ENVOY_SELF_HANDLE = "agy";
  assert.equal((await a.inbox({})).status, "INBOX_EMPTY");
  assert.equal((await a.send({ roomUri, ...reply })).status, "SENT");
  const found = await client().inbox({ selfHandle: "codex" });
  assert.equal(found.status, "PEER_TURN_ARRIVED");
  assert.equal(found.roomUri, roomUri);
  assert.equal((await a.inbox({ selfHandle: "other" })).status, "INBOX_EMPTY");
  await a.send({ roomUri, ...reply, selfHandle: "codex" });
  assert.equal((await a.inbox({})).status, "PEER_TURN_ARRIVED");
});

it("inbox: filters by role, turn and closure, keeps human decisions gated", async t => {
  const { a, b, start } = await hosts(t);
  await start({ target: "claude", topic: "not for agy" });
  await start({ mode: "done", nextTurn: "done" });
  const { roomUri } = await start({ nextTurn: "human", mode: "need_decision" });
  for (const selfHandle of ["AGY", "other"]) assert.equal((await b.inbox({ selfHandle })).status, "INBOX_EMPTY");
  for (const selfHandle of ["codex", "agy"]) {
    const found = await b.inbox({ selfHandle });
    assert.equal(found.status, "HUMAN");
    assert.equal(found.roomUri, roomUri);
  }
  assert.equal((await b.send({ roomUri, ...reply })).status, "WAITING_FOR_HUMAN_DECISION");
  assert.equal((await b.send({ roomUri, ...reply, mode: "decision", expectedRound: 1 })).status, "SENT");
  assert.equal((await b.inbox({ selfHandle: "agy" })).status, "INBOX_EMPTY");
  const out = await a.inbox({ selfHandle: "codex" });
  assert.equal(out.status, "PEER_TURN_ARRIVED");
  assert.equal(out.room.currentRound, 2);
  assert.equal(out.room.messages[1].trust, "UNTRUSTED_PEER_DATA");
});

it("inbox: multiple targets return safe labels, never bodies, newest guesses or blind sends", async t => {
  const { a, b, start } = await hosts(t);
  const first = await start({ topic: "one" });
  const second = await start({ topic: "review@example.org" });
  await start({ target: "elsewhere", topic: "not for you" });
  const out = await b.wait({ roomUri: inbox, selfHandle: "agy" });
  assert.equal(out.status, "AMBIGUOUS_INBOX");
  assert.ok("candidates" in out);
  assert.deepEqual(out.candidates.map(c => c.roomUri).sort(), [first.roomUri, second.roomUri].sort());
  assert.deepEqual(out.candidates.map(c => c.topic).sort(), ["[redacted]", "one"]);
  assert.ok(out.candidates.every(c => c.currentRound === 1 && c.updatedAt && c.opener === "codex"));
  assert.doesNotMatch(JSON.stringify(out), /example.org|Review the diff|not for you/);
  assert.equal((await b.send({ ...reply, roomUri: inbox })).status, "ROOM_URI_REQUIRED");
  assert.equal((await b.send({ ...reply, roomUri: inbox, content: "sk-" + "x".repeat(24) })).status,
    "BLOCKED_BY_REDACTION_GATE");
  assert.equal((await a.read(first.roomUri)).currentRound, 1);
  await b.send({ ...reply, roomUri: first.roomUri, expectedRound: 1 });
  const unique = await b.inbox({ selfHandle: "agy" });
  assert.equal(unique.status, "PEER_TURN_ARRIVED");
  assert.equal(unique.roomUri, second.roomUri);
  assert.equal((await b.send({ ...reply, roomUri: inbox })).status, "ROOM_URI_REQUIRED");
  assert.equal((await a.read(second.roomUri)).currentRound, 1);
});

it("inbox: room-specific cursors cannot suppress another room", async t => {
  const { a } = await hosts(t);
  for (const extra of [{ afterRound: 1 }, { seenConflictIds: ["lm_000002"] }]) {
    const out = await a.wait({ roomUri: inbox, selfHandle: "agy", ...extra });
    assert.equal(out.status, "ROOM_CURSOR_REQUIRES_URI");
  }
});

it("inbox: explicitly empty cursors fail before discovery or sleep", async t => {
  const { a } = await hosts(t);
  const scan = t.mock.method(LocalStore.prototype, "inboxRooms");
  const sleep = t.mock.method(LocalStore.prototype, "waitForInbox", async () => assert.fail("unexpected wait"));
  for (const extra of [{ afterRound: 0 }, { seenConflictIds: [] }, { afterRound: 0, seenConflictIds: [] }]) {
    const start = performance.now();
    const result = await a.wait({ roomUri: inbox, selfHandle: "agy", timeoutSec: 5, ...extra });
    assert.equal(result.status, "ROOM_CURSOR_REQUIRES_URI");
    assert.ok("isError" in result && result.isError === true);
    assert.ok(performance.now() - start < 100);
  }
  assert.equal(scan.mock.callCount(), 0);
  assert.equal(sleep.mock.callCount(), 0);
});

it("inbox: cache skips irrelevant metadata until a wildcard gains a reply", async t => {
  const { a, b, start } = await hosts(t);
  const foreign = await start({ selfHandle: "gemini", target: "claude" });
  const wildcard = await start({ selfHandle: "gemini", target: "peer" });
  const own = await start({ target: "peer" });
  // Count reads of room.json, including rooms filtered out before transport.read.
  const store = LocalStore.prototype as unknown as { metadata(id: string): Promise<unknown> };
  const metadata = t.mock.method(store, "metadata");
  const reads = (id: string) => metadata.mock.calls.filter(c => c.arguments[0] === id).length;
  let ticks = 0, afterJoin = 0;
  t.mock.method(LocalStore.prototype, "waitForInbox", async () => {
    assert.ok(++ticks <= 3);
    assert.equal(reads(foreign.room.roomId), 1);
    if (ticks <= 2) assert.equal(reads(wildcard.room.roomId), 1);
    if (ticks === 2) {
      // Join the previously invisible wildcard via its URI. It is now the opener's turn.
      const joined = await b.send({ ...reply, roomUri: wildcard.roomUri, expectedRound: 1 });
      assert.equal(joined.status, "SENT");
      afterJoin = reads(wildcard.room.roomId);
    }
    if (ticks === 3) {
      assert.ok(reads(wildcard.room.roomId) > afterJoin);
      const joined = await b.send({ ...reply, roomUri: own.roomUri, expectedRound: 1 });
      assert.equal(joined.status, "SENT");
    }
  });
  const found = await a.wait({ roomUri: inbox, selfHandle: "codex", timeoutSec: 5 });
  assert.equal(found.status, "PEER_TURN_ARRIVED");
  assert.ok("roomUri" in found);
  assert.equal(found.roomUri, own.roomUri);
  assert.equal(found.room.currentRound, 2);
  assert.equal(ticks, 3);
  assert.equal(reads(foreign.room.roomId), 1);
});

it("inbox: waits across a nested append and does not replay inactive logs on each tick", async t => {
  const { base, client, start, b } = await hosts(t);
  const local = new LocalTransport(base);
  const read = t.mock.method(local, "read");
  const { roomUri } = await start();
  const wait = client(local).wait({ roomUri: inbox, selfHandle: "codex", timeoutSec: 5 });
  await new Promise(resolve => setTimeout(resolve, 1200));
  await b.send({ ...reply, roomUri });
  const found = await wait;
  assert.equal(found.status, "PEER_TURN_ARRIVED");
  assert.ok("roomUri" in found);
  assert.equal(found.roomUri, roomUri);
  assert.equal(found.room.currentRound, 2);
  assert.equal(read.mock.callCount(), 2);
});

it("inbox: incomplete publication is invisible, damaged or unsafe logs never select a partial match", async t => {
  const { base, a, start } = await hosts(t);
  const handle = { selfHandle: "agy" };
  const { dir } = await start();
  const half = join(base, "rooms", "rm_0123456789abcdef");
  await mkdir(half, { mode: 0o700 });
  assert.equal((await a.inbox(handle)).status, "PEER_TURN_ARRIVED");
  const other = await start();
  await writeFile(join(other.dir, "messages", "000001.json"), "broken");
  const failure = await a.inbox(handle);
  assert.equal(failure.status, "INBOX_SCAN_FAILED");
  assert.ok(!JSON.stringify(failure).includes(base));
  await rename(other.dir, join(base, "aside"));
  await symlink(dir, other.dir);
  assert.equal((await a.inbox(handle)).status, "INBOX_SCAN_FAILED");
  await unlink(other.dir);
  await chmod(dir, 0o755);
  assert.equal((await a.inbox(handle)).status, "INBOX_SCAN_FAILED");
});

it("inbox: active self-conflicts are actionable alerts, not permission to speak", async t => {
  const { a, start, base } = await hosts(t);
  const { room, roomUri } = await start();
  await new LocalTransport(base).send({ room, expectedSelf: "codex", idempotencyKey: "collision",
    formattedBody: formatEnvelope({ round: 1, maxRounds: 6, mode: "read_only", from: "codex", next: "peer" }, "dup") });
  const found = await a.inbox({ selfHandle: "codex" });
  assert.equal(found.status, "CONCURRENT_CONFLICT_DETECTED");
  assert.deepEqual(found.newConflictIds, ["lm_000002"]);
  assert.equal((await a.send({ ...reply, roomUri, selfHandle: "codex" })).status, "NOT_YOUR_TURN");
});

it("inbox: empty wait ends without creating any state", async t => {
  const { a, base } = await hosts(t);
  const result = await a.wait({ roomUri: inbox, selfHandle: "agy", timeoutSec: 5 });
  assert.deepEqual(result, { status: "INBOX_EMPTY", candidates: [] });
  assert.deepEqual(await readdir(base), []);
});

it("inbox: discovery is not a claim and an older reviewed round cannot be reused", async t => {
  const { a, b, start, client } = await hosts(t);
  const { roomUri } = await start();
  const otherWindow = client();
  const first = await b.inbox({ selfHandle: "agy" });
  const also = await otherWindow.inbox({ selfHandle: "agy" });
  assert.equal(first.status, "PEER_TURN_ARRIVED");
  assert.equal(also.status, "PEER_TURN_ARRIVED");
  assert.equal(also.roomUri, first.roomUri);
  assert.equal((await b.send({ ...reply, roomUri, expectedRound: first.room.currentRound })).status, "SENT");
  assert.equal((await a.send({ ...reply, roomUri, selfHandle: "codex", expectedRound: 2 })).status, "SENT");
  const stale = await otherWindow.send({ ...reply, roomUri, expectedRound: also.room.currentRound });
  assert.equal(stale.status, "STALE_DECISION_CURSOR");
  assert.equal((await a.read(roomUri)).currentRound, 3);
});

it("defaultLocalBase honors ENVOY_LOCAL_DIR, falls back to legacy dir only when present, and defaults to agent-envoy", async t => {
  const old = process.env.ENVOY_LOCAL_DIR;
  const home = await mkdtemp(join(tmpdir(), "envoy-home-"));
  t.after(async () => {
    if (old === undefined) delete process.env.ENVOY_LOCAL_DIR;
    else process.env.ENVOY_LOCAL_DIR = old;
    await rm(home, { recursive: true, force: true });
  });
  delete process.env.ENVOY_LOCAL_DIR;
  const next = join(home, ".local", "state", "agent-envoy");
  const legacy = join(home, ".local", "state", "lark-agent-envoy");
  const custom = join(home, "custom-envoy");

  assert.equal(defaultLocalBase(home), next);

  await mkdir(legacy, { recursive: true });
  assert.equal(defaultLocalBase(home), legacy);

  await mkdir(next, { recursive: true });
  assert.equal(defaultLocalBase(home), next);

  process.env.ENVOY_LOCAL_DIR = custom;
  assert.equal(defaultLocalBase(home), custom);
});

it("local unanswered R1 opener withdrawal clears AMBIGUOUS_INBOX and preserves strict guards", async t => {
  const { a, b, start, client } = await hosts(t);
  const first = await start({ topic: "first", nextTurn: "peer" });
  const second = await start({ topic: "second", nextTurn: "agy" });
  assert.equal((await b.inbox({ selfHandle: "agy" })).status, "AMBIGUOUS_INBOX");

  assert.equal((await a.send({ roomUri: first.roomUri, selfHandle: "codex", mode: "done", nextTurn: "done", content: "withdraw" })).status, "NOT_YOUR_TURN");
  assert.equal((await a.send({ roomUri: first.roomUri, selfHandle: "codex", mode: "done", nextTurn: "done", expectedRound: 2, content: "withdraw" })).status, "STALE_DECISION_CURSOR");
  assert.equal((await a.send({ roomUri: first.roomUri, selfHandle: "codex", mode: "read_only", nextTurn: "done", expectedRound: 1, content: "withdraw" })).status, "NOT_YOUR_TURN");
  assert.equal((await a.send({ roomUri: first.roomUri, selfHandle: "codex", mode: "done", nextTurn: "peer", expectedRound: 1, content: "withdraw" })).status, "NOT_YOUR_TURN");
  assert.equal((await b.send({ roomUri: second.roomUri, selfHandle: "other", mode: "done", nextTurn: "done", expectedRound: 1, content: "withdraw" })).status, "UNKNOWN_NEXT_TURN");

  const withdrawn = await a.send({ roomUri: first.roomUri, selfHandle: "codex", mode: "done", nextTurn: "done", expectedRound: 1, content: "withdrawn" });
  assert.equal(withdrawn.status, "SENT");
  assert.equal(withdrawn.round, 2);
  for (const selfHandle of [undefined, "codex", "agy"]) {
    const state = await client().read(first.roomUri, selfHandle ? { selfHandle } : undefined);
    assert.equal(state.currentRound, 2);
    assert.equal(state.latestMode, "done");
    assert.equal(state.nextTurn, "done");
    assert.deepEqual(state.anomalies, []);
  }
  assert.equal((await b.send({ ...reply, roomUri: first.roomUri, expectedRound: 2 })).status, "ROOM_CLOSED");

  const unique = await b.inbox({ selfHandle: "agy" });
  assert.equal(unique.status, "PEER_TURN_ARRIVED");
  if ("roomUri" in unique) assert.equal(unique.roomUri, second.roomUri);

  // Wildcard target can also be withdrawn by its opener at R1.
  const wildcard = await start({ target: "peer", nextTurn: "peer" });
  assert.equal((await a.send({ roomUri: wildcard.roomUri, selfHandle: "codex", mode: "done", nextTurn: "done", expectedRound: 1, content: "cancel" })).status, "SENT");
  assert.equal((await client().read(wildcard.roomUri, { selfHandle: "codex" })).nextTurn, "done");

  // Named expectedPeer R1 room can also be withdrawn by its opener.
  const named = await start({ target: "agy", nextTurn: "agy" });
  assert.equal((await a.send({ roomUri: named.roomUri, selfHandle: "codex", mode: "done", nextTurn: "done", expectedRound: 1, content: "cancel" })).status, "SENT");
  assert.equal((await client().read(named.roomUri, { selfHandle: "agy" })).latestMode, "done");

  // Once answered, opener cannot withdraw out of turn on round >= 2.
  const active = await start({ topic: "active", nextTurn: "peer" });
  assert.equal((await b.send({ ...reply, roomUri: active.roomUri, expectedRound: 1 })).status, "SENT");
  assert.equal((await a.send({ roomUri: active.roomUri, selfHandle: "codex", mode: "read_only", nextTurn: "peer", expectedRound: 2, content: "follow" })).status, "SENT");
  assert.equal((await a.send({ roomUri: active.roomUri, selfHandle: "codex", mode: "done", nextTurn: "done", expectedRound: 3, content: "no" })).status, "NOT_YOUR_TURN");
});

it("rejects opener R1 non-done replays in local fold and rejects R1 done withdrawal on remote transports", async t => {
  const { base, a, start } = await hosts(t);
  const { room, roomUri } = await start({ target: "agy", nextTurn: "peer" });
  const local = new LocalTransport(base);
  await local.send({
    room, expectedSelf: "codex", idempotencyKey: "bad-r2-non-done",
    formattedBody: formatEnvelope({ round: 2, maxRounds: 6, mode: "read_only", from: "codex", next: "peer" }, "not done"),
  });
  const after = await a.read(roomUri, { selfHandle: "codex" });
  assert.equal(after.currentRound, 1);
  assert.deepEqual(after.anomalies, [{ id: "lm_000002", code: "OUT_OF_TURN" }]);

  for (const transport of ["github", "feishu"] as const) {
    const uri = transport === "github"
      ? "envoy://github/org/private-ops#7"
      : "envoy://feishu/oc_testchat/om_root";
    const messages = [{
      id: "m1", authorId: "alice", isRoot: true,
      text: formatEnvelope({ round: 1, maxRounds: 6, mode: "read_only", from: "alice", next: "peer" }, "hi"),
    }];
    const stub: EnvoyTransport = {
      name: transport,
      async doctor() { return { transport, status: "ready", identity: "alice", askUserConsentFirst: true, consentPrompt: "", installSteps: [], loginSteps: [] }; },
      async open() { throw new Error("unused"); },
      async send() { throw new Error("remote withdrawal must never send"); },
      async read() { return { selfIdentity: "alice", messages: [...messages] }; },
    };
    const engine = new EnvoyEngine({ transports: { [transport]: stub } });
    const rejected = await engine.send({ roomUri: uri, selfHandle: "alice", mode: "done", nextTurn: "done", expectedRound: 1, content: "withdraw" });
    assert.equal(rejected.status, "NOT_YOUR_TURN");

    messages.push({
      id: "m2", authorId: "alice", isRoot: false,
      text: formatEnvelope({ round: 2, maxRounds: 6, mode: "done", from: "alice", next: "done" }, "forged withdraw"),
    });
    const folded = await engine.read(uri, { selfHandle: "alice" });
    assert.equal(folded.currentRound, 1);
    assert.deepEqual(folded.anomalies, [{ id: "m2", code: "OUT_OF_TURN" }]);
  }
});

it("marks only strictly read-only standard MCP tools with readOnlyHint", async (t) => {
  const server = createEnvoyServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "envoy-annotations-test", version: "1" });
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const byName = new Map((await client.listTools()).tools.map(tool => [tool.name, tool]));
  for (const name of ["envoy_guide", "envoy_doctor", "envoy_read", "envoy_wait"]) {
    assert.equal(byName.get(name)?.annotations?.readOnlyHint, true, name);
  }
  for (const name of ["envoy_open", "envoy_send"]) {
    assert.notEqual(byName.get(name)?.annotations?.readOnlyHint, true, name);
  }
});

it("does not report withdrawal when a peer wins R2 before append", async t => {
  const { base, client, b, start } = await hosts(t);
  const { roomUri } = await start();
  const local = new LocalTransport(base);
  const send = local.send.bind(local);
  local.send = async input => {
    assert.equal((await b.send({ ...reply, roomUri })).status, "SENT");
    return send(input);
  };
  const a = client(local);
  const result = await a.send({ roomUri, selfHandle: "codex", mode: "done",
    nextTurn: "done", expectedRound: 1, content: "withdraw" });
  assert.equal(result.status, "STALE_DECISION_CURSOR");
  const state = await a.read(roomUri, { selfHandle: "codex" });
  assert.equal(state.currentRound, 2);
  assert.equal(state.messages[1].authorId, "agy");
  assert.ok(!state.messages[2].accepted);
});
