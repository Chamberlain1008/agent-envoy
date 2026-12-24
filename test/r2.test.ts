import assert from "node:assert/strict";
import { it } from "node:test";
import { EnvoyEngine } from "../src/engine.js";
import { computeIdempotencyKey, formatEnvelope, parseEnvelope, sanitizeHandle, wrapPeerMessage } from "../src/protocol.js";
import { FeishuTransport } from "../src/transports/feishu.js";
import { GitHubTransport } from "../src/transports/github.js";
import type { CommandRunner, EnvoyMode, RawRoomMessage } from "../src/types.js";

const roomUri = "envoy://github/org/demo#1";
const chatUri = "envoy://feishu/oc_a/om_1";
const request = { roomUri, content: "ok", mode: "read_only" as const, nextTurn: "peer" };
const response = (value: unknown) => ({ stdout: JSON.stringify(value), stderr: "", exitCode: 0 });
function message(round: number, authorId: string, next: string, mode: EnvoyMode = "read_only", from = authorId) {
  return { id: String(round), authorId, text: formatEnvelope({ round, maxRounds: 6, mode, from, next }, "ok") };
}
function local(messages: RawRoomMessage[], selfIdentity: string) {
  const calls = { writes: 0, sleeps: 0 };
  const transport = Object.assign(new GitHubTransport(), {
    read: async () => ({ messages, selfIdentity }),
    send: async () => { calls.writes++; return {}; },
  });
  const engine = new EnvoyEngine({
    transports: { github: transport, feishu: transport },
    sleep: async () => { calls.sleeps++; throw Error("unexpected sleep"); },
  });
  return { engine, calls };
}

function chat(truncated = "") {
  const messages: { message_id: string; content: string; sender: { id: string } }[] = [];
  function client(me: string) {
    const runner: CommandRunner = async (_, args, opts) => {
      const data = (value: unknown) => response({
        ok: true, data: value, meta: { pagination: { complete: args[1] !== truncated } },
      });
      if (args[0] === "auth") return response({ identities: { user: { available: true, openId: me, userName: "测试" } } });
      if (args[0] === "contact") return data({ users: [{ open_id: args.includes("me") ? me : "ou_bob" }] });
      switch (args[1]) {
        case "+chat-search": return data({ items: [{ name: "Agent Envoy", chat_id: "oc_a" }] });
        case "chats": return data({ chat_type: "private", external: false });
        case "+chat-members-list": return data({
          users: ["ou_alice", "ou_bob"].map(member_id => ({ member_id })),
          bots: [], truncations: [], has_more: false,
        });
        case "+messages-mget": return data({ messages: messages.slice(0, 1).map(m => ({ ...m, chat_id: "oc_a" })) });
        case "+threads-messages-list": return data({ messages });
        case "+messages-send":
        case "+messages-reply": {
          const message_id = "om_" + (messages.length + 1);
          messages.push({ message_id, content: opts!.stdin!, sender: { id: me } });
          return data({ message_id });
        }
        default: return data({});
      }
    };
    return new EnvoyEngine({ transports: { feishu: new FeishuTransport({ runner, binary: "lark-cli" }) },
      sleep: async () => { throw Error("unexpected sleep"); } });
  }
  return { messages, alice: client("ou_alice"), bob: client("ou_bob") };
}

const opening = { transport: "feishu" as const, topic: "check", content: "start", selfHandle: "小甲" };
for (const name of ["bob", "张三"]) {
  it("routes Feishu display name without self_handle: " + name, async () => {
    const { alice, bob, messages } = chat();
    const opened = await alice.open({ ...opening, target: name, nextTurn: name });
    assert.equal(opened.status, "OPENED");
    assert.equal(opened.nextTurn, "ou_bob");
    const first = parseEnvelope(messages[0].content).header!;
    assert.deepEqual([first.from, first.next], ["ou_alice","ou_bob"]);
    assert.equal((await bob.wait({ roomUri: chatUri })).status, "PEER_TURN_ARRIVED");
    assert.equal((await bob.send({ ...request, roomUri: chatUri, nextTurn: "小甲" })).status, "SENT");
    const second = parseEnvelope(messages[1].content).header!;
    assert.deepEqual([second.from, second.next], ["ou_bob","ou_alice"]);
    assert.equal((await alice.wait({ roomUri: chatUri, afterRound: 1 })).status, "PEER_TURN_ARRIVED");
  });
}
it("preserves Chinese handles and refuses ambiguous control syntax", () => {
  const header = parseEnvelope(message(1,"小甲","张三").text).header!;
  assert.deepEqual([header.from, header.next], ["小甲","张三"]);
  for (const invalid of [" ", "|", "]", "a\nb", "🤖"]) {
    assert.throws(() => sanitizeHandle(invalid, "human"), /INVALID_HANDLE/);
  }
  assert.equal(wrapPeerMessage(message(1,"ou_Bob","peer"), "ou_bob", "feishu").trust, "UNTRUSTED_PEER_DATA");
});
it("keeps Feishu control words on opening", async () => {
  for (const nextTurn of ["peer","human","done"]) {
    const { alice, messages } = chat();
    await alice.open({ ...opening, target: "oc_a", nextTurn });
    assert.equal(parseEnvelope(messages[0].content).header?.next, nextTurn);
  }
});
it("blocks a bystander decision both on send and on replay", async () => {
  const messages = [message(1,"alice","bob","need_decision")];
  const { engine, calls } = local(messages, "eve");
  const decision = { ...request, mode: "decision" as const, expectedRound: 1 };
  assert.notEqual((await engine.send(decision)).status, "SENT");
  assert.equal(calls.writes, 0);
  messages.push(message(2,"eve","alice","decision"));
  const state = await engine.read(roomUri);
  assert.deepEqual(state.participants, ["alice"]);
  assert.equal(state.currentRound, 1);
  assert.equal(state.anomalies[0].code, "IGNORED_BYSTANDER");
  const bob = local(messages, "Bob").engine;
  assert.equal((await bob.send(decision)).status, "IGNORED_BYSTANDER");
  messages.push(message(2,"Bob","alice","decision"));
  assert.deepEqual((await bob.read(roomUri)).participants, ["alice", "Bob"]);
});
it("matches GitHub login case across later rounds, trust and participant checks", async () => {
  const messages = [message(1,"Chamberlain1008","bob"), message(2,"Bob","chamberlain1008")];
  const { engine } = local(messages, "Chamberlain1008");
  assert.equal((await engine.wait({ roomUri })).status,"PEER_TURN_ARRIVED");
  assert.equal((await engine.send(request)).status,"SENT");
  messages.push(message(3,"CHAMBERLAIN1008","bob"));
  const state = await engine.read(roomUri);
  assert.equal(state.currentRound, 3);
  assert.equal(state.messages[2].trust, "SELF");
  assert.deepEqual(state.participants, ["Chamberlain1008","Bob"]);
});
it("rejects a Feishu interruption when the previous speaker selected their own alias", async () => {
  const messages = [message(1,"ou_alice","ou_bob"), message(2,"ou_bob","bob","read_only","bob"),
    message(3,"ou_alice","done")];
  const state = await local(messages,"ou_alice").engine.read(chatUri);
  assert.equal(state.currentRound, 2);
  assert.equal(state.anomalies[0].code,"OUT_OF_TURN");
});
for (const command of ["+chat-search","+chat-members-list","+threads-messages-list"]) {
  it("blocks incomplete top-level pagination for " + command, async () => {
    const { alice, messages } = chat(command);
    if (command === "+threads-messages-list") {
      await alice.open({ ...opening, target: "bob", nextTurn: "bob" });
      await assert.rejects(alice.read(chatUri), /thread messages/);
    } else {
      await assert.rejects(alice.open({ ...opening, target: "bob", nextTurn: "bob" }), /pagination/);
      assert.equal(messages.length, 0);
    }
  });
}
it("returns DONE without polling even at or beyond the terminal cursor", async () => {
  const { engine, calls } = local([message(1,"alice","bob"),message(2,"bob","done","done")],"alice");
  for (const afterRound of [2,3]) assert.equal((await engine.wait({ roomUri, afterRound })).status,"DONE");
  assert.equal(calls.sleeps,0);
});
it("extracts a clean comment URL and deduplicates mixed-case author logins", async () => {
  const url = "https://github.com/org/repo/issues/1#issuecomment-99";
  const comments: unknown[] = [];
  const runner: CommandRunner = async (_, args, opts) => {
    if (args[0] === "repo") return response({ isPrivate: true });
    if (args.includes("--paginate")) return response([comments]);
    if (args[1] === "view") return response({ state: "OPEN" });
    if (args[0] === "issue") {
      comments.push({ user: { login: "Alice" }, body: opts!.stdin, html_url: url });
      return { ...response({}), stdout: "Created comment " + url + " successfully" };
    }
    return { ...response({}), stdout: "alice" };
  };
  const gh = new GitHubTransport({ binary: "gh", runner });
  for (let i = 0; i < 2; i++) {
    const res = await gh.send({ room: { transport: "github", owner: "org", repo: "repo", issueNumber: 1 },
      expectedSelf: "ALICE", formattedBody: "ok", idempotencyKey: "demo" });
    assert.equal(res.url, url);
  }
  assert.equal(comments.length, 1);
});
it("separates mode and next recipient in short idempotency keys", () => {
  const keys = [computeIdempotencyKey(roomUri,2,"ok","propose","bob"),
    computeIdempotencyKey(roomUri,2,"ok","receipt","bob"),
    computeIdempotencyKey(roomUri,2,"ok","receipt","alice")];
  assert.equal(new Set(keys).size,3);
  for (const key of keys) assert.match(key,/^envoy-[a-f0-9]{32}$/);
});
it("resolves the peer from verified membership when the opener answers a decision before R2", async () => {
  const { alice, bob, messages } = chat();
  await alice.open({ ...opening, target: "oc_a", nextTurn: "human", mode: "need_decision" });
  const sent = await alice.send({ ...request, roomUri: chatUri, mode: "decision", expectedRound: 1, nextTurn: "张三" });
  assert.equal(sent.status, "SENT");
  assert.equal(sent.nextTurn, "ou_bob");
  assert.equal(parseEnvelope(messages[1].content).header?.next, "ou_bob");
  assert.equal((await bob.wait({ roomUri: chatUri })).status, "PEER_TURN_ARRIVED");
});

for (const uri of [roomUri, chatUri]) {
  it("wakes on a bystander and accepts a reviewed close from the waiting participant in " + uri, async () => {
    const messages = [message(1,"alice","bob"), message(2,"bob","alice"), message(3,"eve","done","done")];
    const { engine, calls } = local(messages, "bob");
    const wait = await engine.wait({ roomUri: uri, afterRound: 2, responseMode: "compact" });
    assert.equal(wait.status, "IGNORED_BYSTANDER");
    assert.equal(calls.sleeps, 0);
    const close = { ...request, roomUri: uri, mode: "done" as const, nextTurn: "done" };
    assert.equal((await engine.send(close)).status, "IGNORED_BYSTANDER");
    assert.equal((await engine.send({ ...close, expectedRound: 1 })).status, "STALE_DECISION_CURSOR");
    assert.equal((await engine.send({ ...close, nextTurn: "peer", expectedRound: 2 })).status, "IGNORED_BYSTANDER");
    assert.equal((await local(messages,"eve").engine.send({ ...close, expectedRound: 2 })).status, "UNKNOWN_NEXT_TURN");
    assert.equal(calls.writes, 0);
    assert.equal((await engine.send({ ...close, expectedRound: 2 })).status, "SENT");
    messages.push(message(3,"bob","done","done"));
    assert.equal((await local(messages,"alice").engine.wait({ roomUri: uri })).status, "DONE");
    assert.equal((await engine.send({ ...close, expectedRound: 3 })).status, "ROOM_CLOSED");
  });
}
