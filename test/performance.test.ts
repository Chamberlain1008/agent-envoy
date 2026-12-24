import { it } from "node:test";
import assert from "node:assert/strict";
import { EnvoyEngine } from "../src/engine.js";
import { TransportCli, ReadDeadlineExceeded } from "../src/exec.js";
import { FeishuTransport } from "../src/transports/feishu.js";
import { GitHubTransport } from "../src/transports/github.js";
import type { CommandRunner, RawRoomMessage } from "../src/types.js";

const roomUri = "envoy://feishu/oc_a/om_1";
const githubUri = "envoy://github/org/demo#1";
const ok = (stdout: string, exitCode = 0) => ({ exitCode, stdout, stderr: "" });
const data = Array.from({ length: 5 }, (_, i) => {
  const id = i % 2 ? "ou_b" : "ou_a";
  return { message_id: "om_" + (i + 1), sender: { id }, chat_id: "oc_a",
    content: `[ENVOY | R${i+1}/6 | mode:read_only | from:${id} | next:peer]\n` + "a".repeat(2048) };
});

for (const variant of ["root", "missing", "github"]) {
  for (const responseMode of ["full", "compact"] as const) {
    it(`180s idle, five 2KiB bodies: ${variant} ${responseMode}`, async t => {
      let now = 0;
      t.mock.method(Date, "now", () => now);
      const calls: string[] = [];
      const gh = variant === "github";
      const runner: CommandRunner = async (_, args) => {
        const name = args[1] ?? args[0];
        calls.push(name);
        if (gh) {
          if (name === "user") return ok("ou_a");
          if (name === "view") return ok(JSON.stringify({ number: 1, author: { login: "ou_a" }, body: data[0].content }));
          return ok(JSON.stringify([data.slice(1).map(m => ({
            id: m.message_id, user: { login: m.sender.id }, body: m.content,
          }))]));
        }
        const messages = name === "+messages-mget" ? data.slice(0, 1) : data.slice(variant === "missing" ? 1 : 0);
        return ok(JSON.stringify({ ok: true, data: { users: [{ open_id: "ou_a" }], messages } }));
      };
      const engine = new EnvoyEngine({ sleep: async ms => { now += ms; }, transports: gh
        ? { github: new GitHubTransport({ runner, binary: "gh" }) }
        : { feishu: new FeishuTransport({ runner, binary: "lark-cli" }) } });
      const out = await engine.wait({ roomUri: gh ? githubUri : roomUri, afterRound: 5, responseMode });
      assert.equal(out.status, "WAITING_FOR_PEER");
      assert.equal(now, 180000);
      assert.equal(calls.filter(c => c === "--version").length, 1);
      assert.equal(calls.filter(c => c === (gh ? "user" : "+search-user")).length, 23);
      assert.equal(calls.length, gh ? 70 : variant === "missing" ? 48 : 47);
      if (responseMode === "full") {
        assert.equal(out.room.messages.length, 5);
        assert.equal(out.room.omittedMessageCount, undefined);
      } else {
        assert.equal(out.room.messages.length, 0);
        assert.equal(out.room.omittedMessageCount, 5);
        assert.ok(JSON.stringify(out, null, 2).length < 1000);
      }
    });
  }
}

it("root cache expires per wait and on account change, never reused by read or send", async t => {
  let now = 0, roots = 0, self = "ou_a";
  t.mock.method(Date, "now", () => now);
  const runner: CommandRunner = async (_, args) => {
    const root = args[1] === "+messages-mget";
    if (root) roots++;
    return ok(JSON.stringify({ ok: true, data: { users: [{ open_id: self }], messages: root ? [data[0]] : [] } }));
  };
  const engine = new EnvoyEngine({ transports: { feishu: new FeishuTransport({ runner }) },
    sleep: async ms => { now += ms; self = "ou_b"; } });
  const result = await engine.wait({ roomUri });
  assert.equal(result.status, "PEER_TURN_ARRIVED");
  assert.equal(result.room.selfIdentity, "ou_b");
  assert.equal(roots, 2);
  await engine.wait({ roomUri });
  await engine.read(roomUri);
  self = "ou_a";
  assert.equal((await engine.send({ roomUri, mode: "read_only", nextTurn: "peer", content: "hi" })).status, "NOT_YOUR_TURN");
  assert.equal(roots, 5);
});

it("never caches missing CLI, probes again on 127, never retries writes", async () => {
  let probes = 0, reads = 0, writes = 0;
  const cli = new TransportCli("mock", () => [], async (_, [cmd]) => {
    if (cmd === "--version") return ok("", ++probes === 1 ? 127 : 0);
    if (cmd === "read") return ok("", ++reads === 1 ? 127 : 0);
    writes++;
    return ok("", 127);
  });
  assert.equal(await cli.binary(), null);
  assert.equal(await cli.binary(), "mock");
  assert.equal((await cli.reader()("mock", ["read"])).exitCode, 0);
  assert.equal(reads, 2);
  assert.equal(probes, 3);
  assert.equal((await cli.run("mock", ["write"])).exitCode, 127);
  assert.equal(writes, 1);
  await cli.binary();
  assert.equal(probes, 4);
});

it("bounds every subprocess by the remaining deadline and skips the last short poll", async t => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const budgets: number[] = [];
  const runner: CommandRunner = async (_, args, opts) => {
    budgets.push(opts!.timeoutMs!);
    now += 200;
    return ok(JSON.stringify({ ok: true, data: { users: [{ open_id: "ou_a" }], messages: data } }));
  };
  const engine = new EnvoyEngine({ transports: { feishu: new FeishuTransport({ runner }) },
    sleep: async ms => { now += ms; } });
  await engine.wait({ roomUri, timeoutSec: 5, pollIntervalSec: 3 });
  assert.deepEqual(budgets, [5000, 4800, 4600]);
  await assert.rejects(new TransportCli("x", () => [], runner).reader(now)("x", []), ReadDeadlineExceeded);
});

for (const size of [0, 1, 5, 20, "human", "conflict"] as const) {
  it("compact preserves full turn semantics: " + size, async () => {
    const messages: RawRoomMessage[] = Array.from({ length: typeof size === "number" ? size : 4 }, (_, i) => {
      const authorId = i % 2 ? "b" : "a";
      const next = size === 20 && i === 19 ? "done" : size === "human" && i === 3 ? "human" : "peer";
      return { authorId, id: String(i), text: `[ENVOY | R${i+1}/20 | mode:read_only | from:${authorId} | next:${next}]\nA or B?` };
    });
    if (size === "conflict") messages.push({ ...messages[2], id: "late" });
    const github = new GitHubTransport();
    github.read = async () => ({ messages, selfIdentity: size === "conflict" ? "a" : "b" });
    const engine = new EnvoyEngine({ transports: { github }, sleep: async () => assert.fail("unexpected sleep") });
    const input = { roomUri: githubUri, afterRound: size === "conflict" ? 4 : Math.max(0, messages.length - 1) };
    const full = await engine.wait(input);
    const compact = await engine.wait({ ...input, responseMode: "compact" });
    assert.ok("room" in compact && "room" in full);
    const { messages: kept, omittedMessageCount, ...meta } = compact.room;
    assert.deepEqual({ ...compact, room: { ...meta, messages: full.room.messages } }, full);
    assert.equal(kept.length + omittedMessageCount!, messages.length);
    if (size === "human") assert.equal(kept[0].body, "A or B?");
    if (size === "conflict") assert.deepEqual(kept.map(m => m.id), ["3", "late"]);
  });
}

for (const next of ["peer", "human"]) {
  it(`Feishu wait stops on the first foreign account poll, even at the cursor (${next})`, async t => {
    let now = 0, polls = 0;
    t.mock.method(Date, "now", () => now);
    const messages = data.slice(0, 3).map((m, i) => i !== 2 ? m : {
      ...m, content: m.content.replace("next:peer", "next:" + next),
    });
    const runner: CommandRunner = async (_, args) => {
      if (args[1] === "+threads-messages-list") polls++;
      return ok(JSON.stringify({ ok: true, data: {
        users: [{ open_id: now ? "ou_c" : "ou_a" }], messages,
      } }));
    };
    const engine = new EnvoyEngine({ transports: { feishu: new FeishuTransport({ runner }) },
      sleep: async ms => { now += ms; } });
    const out = await engine.wait({ roomUri, afterRound: 3, timeoutSec: 180, responseMode: "compact" });
    assert.equal(out.status, "UNKNOWN_NEXT_TURN");
    assert.ok(out.room.anomalies.some(a => a.code === "NOT_PARTICIPANT"));
    assert.equal(out.room.currentRound, 3);
    assert.equal(polls, 2);
    assert.equal(now, 8000);
  });
}
