import { formatEnvelope } from "../src/protocol.js";
import { EnvoyEngine } from "../src/engine.js";
import { it } from "node:test";
import assert from "node:assert/strict";
import { FeishuTransport } from "../src/transports/feishu.js";
import { GitHubTransport } from "../src/transports/github.js";
import type { CommandRunner } from "../src/types.js";

const opening = { target: "org/demo", topic: "Test", formattedBody: "sample", idempotencyKey: "demo-1" };
const reply = { ...opening, room: { transport: "github" as const, owner: "org", repo: "demo", issueNumber: 1 } };
const ok = (data: unknown) => ({ exitCode: 0, stderr: "", stdout: JSON.stringify(data) });
const fail = { exitCode: 1, stdout: "", stderr: "timeout" };

function gitMock(visibility: string) {
  const comments: { user: { login: string }; body: string; html_url: string }[] = [];
  const mock = { visibility, writes: 0, comments };
  const runner: CommandRunner = async (_, args, opts) => {
    if (args[0] === "--version") return ok({});
    if (args[0] === "repo") {
      if (mock.visibility === "timeout") throw new Error("timeout");
      if (mock.visibility === "failed") return fail;
      return { ...ok({}), stdout: mock.visibility };
    }
    if (args.includes("--paginate")) return ok([[], comments]);
    if (args[0] === "api") return { ...ok({}), stdout: "alice" };
    if (args[0] !== "issue") throw new Error("unexpected command");
    if (args[1] === "list") return ok([]);
    if (args[1] === "view") return ok({ state: "OPEN" });
    mock.writes++;
    if (args[1] === "create") return { ...ok({}), stdout: "https://github.com/org/demo/issues/1" };
    comments.push({ user: { login: "alice" }, body: opts!.stdin!, html_url: "#comment" });
    return fail;
  };
  return { mock, gh: new GitHubTransport({ binary: "gh", runner }) };
}
const privateRepo = '{"isPrivate":true}';
const publicRepo = '{"isPrivate":false}';
for (const vis of [publicRepo,"timeout","failed","{","{}",'{"isPrivate":"true"}']) {
  it("blocks GitHub creation and comment for " + vis, async () => {
    const { mock, gh } = gitMock(vis);
    await assert.rejects(gh.open(opening), /PRIVATE_REPO_REQUIRED/);
    await assert.rejects(gh.send(reply), /PRIVATE_REPO_REQUIRED/);
    assert.equal(mock.writes, 0);
  });
}
it("checks visibility again after opening and warns on override", async () => {
  const { mock, gh } = gitMock(privateRepo);
  assert.match((await gh.open(opening)).warnings.join(), /collaborators/);
  mock.visibility = publicRepo;
  await assert.rejects(gh.send(reply), /PRIVATE_REPO_REQUIRED/);
  assert.equal(mock.writes, 1);
  assert.match((await gh.send({ ...reply, allowPublic: true })).warnings!.join(), /PUBLIC/);
});
it("reconciles timed out comments by author and marker across pages", async () => {
  const { mock, gh } = gitMock(privateRepo);
  const marker = "<!-- envoy-idempotency:demo-1 -->";
  mock.comments.push({ user: { login: "eve" }, body: marker, html_url: "#other" });
  for (let i = 0; i < 2; i++) assert.equal((await gh.send(reply)).url, "#comment");
  assert.equal(mock.writes, 1);
  assert.equal(mock.comments[1].body, "sample\n\n" + marker);
});

const larkOpen = { ...opening, target: "ou_peer" };
const larkReply = { ...opening, room: { transport: "feishu" as const, chatId: "oc_a", rootMessageId: "om_a" } };
function chatMock(scenario: string, peers: Record<string, string>[] = []) {
  const sent: { args: string[]; stdin?: string }[] = [];
  const mock = { scenario, writes: 0, sent };
  const runner: CommandRunner = async (_, args, opts) => {
    const s = mock.scenario;
    const data = (value: unknown) => ok({ ok: true, data: value });
    if (args[0] === "contact" && args.includes("--query")) return data({ users: peers });
    if (args[0] === "contact") return data({ users: s === "missing" ? [] : [{ open_id: "ou_self" }] });
    switch (args[1]) {
      case "+chat-search": return data({ items: (s === "two" ? ["oc_a","oc_b"] : ["oc_a"])
        .map(chat_id => ({ chat_id, name: "Agent Envoy" })) });
      case "chats": return data({ chat_type: s === "public" ? "public" : "private", external: s === "external" });
      case "+chat-members-list": return data({
        users: ["ou_self",s === "wrong" ? "ou_other" : "ou_peer", ...(s === "three" ? ["ou_other"] : [])]
          .map(member_id => ({ member_id })),
        bots: s === "bot" ? [{}] : [], truncations: s === "partial" ? [{}] : [],
        has_more: s === "more",
      });
      case "+messages-mget": return data({ messages: [{ message_id: "om_a", chat_id: s === "mismatch" ? "oc_b" : "oc_a" }] });
      case "+messages-reply":
      case "+messages-send": sent.push({ args, stdin: opts?.stdin }); mock.writes++; return data({ message_id: "om_a" });
      case "+chat-create": throw new Error("unexpected create");
      default: return data({});
    }
  };
  return { mock, lark: new FeishuTransport({ binary: "lark-cli", runner }) };
}
for (const s of ["three","bot","partial","two","missing","public","external","wrong","more"]) {
  it("blocks unverified Feishu candidate " + s, async () => {
    const { mock, lark } = chatMock(s);
    await assert.rejects(lark.open(larkOpen), s === "two" ? /oc_a, oc_b/ : /./);
    assert.equal(mock.writes, 0);
  });
}
it("rechecks recipients and root chat before replies", async () => {
  const { mock, lark } = chatMock("ok");
  assert.equal((await lark.open(larkOpen)).reusedChat, true);
  await lark.send(larkReply);
  for (const s of ["three","mismatch","partial","public"]) {
    mock.scenario = s;
    await assert.rejects(lark.send(larkReply));
  }
  assert.equal(mock.writes, 2);
});
it("requires explicit exception for specified multi-user chat", async () => {
  const { mock, lark } = chatMock("three");
  const direct = { ...opening, target: "oc_a" };
  await assert.rejects(lark.open(direct));
  assert.equal(mock.writes, 0);
  assert.ok((await lark.open({ ...direct, allowMultiMember: true })).warnings.length);
  assert.ok((await lark.send({ ...larkReply, allowMultiMember: true })).warnings?.length);
  mock.scenario = "partial";
  await assert.rejects(lark.send({ ...larkReply, allowMultiMember: true }));
  assert.equal(mock.writes, 2);
});

it("recovers a lost Issue receipt and reuses only the active author's marker", async () => {
  const marker = "<!-- envoy-idempotency:demo-1 -->";
  const issues = [{ number: 9, author: { login: "eve" }, body: marker }];
  let creates = 0;
  const runner: CommandRunner = async (_, args, opts) => {
    if (args[0] === "auth") return { ...ok({}), stdout: "Logged in to github.com account eve" };
    if (args[0] === "api") return { ...ok({}), stdout: "alice" };
    if (args[0] === "repo") return ok({ isPrivate: true });
    if (args[1] === "list") {
      assert.ok(args.includes("alice") && args.includes("all"));
      return ok(issues);
    }
    if (args[1] === "create") {
      creates++;
      issues.push({ number: 10, author: { login: "Alice" }, body: opts!.stdin! });
      throw Error("timeout");
    }
    return ok({});
  };
  const gh = new GitHubTransport({ binary: "gh", runner });
  assert.equal((await gh.doctor()).identity, "alice");
  for (let i = 0; i < 2; i++) {
    const result = await gh.open(opening);
    assert.equal(result.roomUri, "envoy://github/org/demo#10");
    assert.equal(result.selfIdentity, "alice");
  }
  assert.equal(creates, 1);
  assert.equal(issues[1].body, "sample\n\n" + marker);
});

it("does not infer an active account from gh status when API identity is unavailable", async () => {
  let writes = 0;
  const runner: CommandRunner = async (_, args) => {
    if (args[0] === "api") return fail;
    if (args[0] === "auth") return { ...ok({}), stdout: "Logged in to github.com account eve" };
    if (args[0] === "issue") writes++;
    return ok({ isPrivate: true });
  };
  const gh = new GitHubTransport({ binary: "gh", runner });
  assert.equal((await gh.doctor()).status, "error");
  await assert.rejects(gh.open(opening), /identity unknown/);
  assert.equal(writes, 0);
});

it("reports platform closure after folding history and refuses both engine and direct writes", async () => {
  let writes = 0;
  const runner: CommandRunner = async (_, args) => {
    if (args.includes("--paginate")) return ok([[]]);
    if (args[0] === "api") return { ...ok({}), stdout: "alice" };
    if (args[1] === "comment") writes++;
    if (args[0] === "repo") return ok({ isPrivate: true });
    return ok({ state: "CLOSED", author: { login: "bob" },
      body: "[ENVOY | R1/6 | mode:read_only | from:bob | next:alice]\nHi" });
  };
  const github = new GitHubTransport({ binary: "gh", runner });
  const engine = new EnvoyEngine({ transports: { github } });
  const roomUri = "envoy://github/org/demo#1";
  const room = await engine.read(roomUri);
  assert.equal(room.platformClosed, true);
  assert.equal(room.currentRound, 1);
  assert.equal((await engine.wait({ roomUri })).status, "DONE");
  assert.equal((await engine.send({ roomUri, content: "hi", mode: "read_only", nextTurn: "bob" })).status, "ROOM_CLOSED");
  await assert.rejects(github.send(reply), /ROOM_CLOSED/);
  assert.equal(writes, 0);
});

it("keeps sanitized GitHub write diagnostics even when reconciliation fails", async () => {
  let reads = 0;
  const runner: CommandRunner = async (_, args) => {
    if (args.includes("--paginate")) return ++reads === 1 ? ok([[]]) : fail;
    if (args[0] === "api") return { ...ok({}), stdout: "alice" };
    if (args[1] === "comment") return { ...fail, exitCode: 17, stderr: "rate limited ghp_ABCDEFGHIJKLMNOPQRSTUV" };
    return ok({ isPrivate: true, state: "OPEN" });
  };
  const gh = new GitHubTransport({ binary: "gh", runner });
  await assert.rejects(gh.send(reply), e => /exit 17.*envoy_read.*rate limited/.test(String(e)) && !String(e).includes("ghp_"));
  assert.equal(reads, 2);
});

it("rejects missing and cross-chat roots from either thread listing or direct fetch", async () => {
  for (const source of ["+threads-messages-list", "+messages-mget"]) {
    for (const chat_id of [undefined, "oc_other"]) {
      const runner: CommandRunner = async (_, args) => ok({ ok: true, data: {
        users: [{ open_id: "ou_self" }], messages: args[1] === source ? [{ chat_id, message_id: "om_a" }] : [],
      } });
      const lark = new FeishuTransport({ binary: "fake", runner });
      await assert.rejects(lark.read(larkReply.room), /bind root/);
    }
  }
});

it("preserves the Feishu contact failure code and hint without exposing credentials", async () => {
  const runner: CommandRunner = async () => ok({ ok: false, error: {
    code: 403, message: "denied u-ABCDEFGHIJKLMNOPQRSTUV", hint: "grant contact read",
  } });
  const lark = new FeishuTransport({ binary: "fake", runner });
  await assert.rejects(lark.read(larkReply.room), e =>
    /403.*denied.*grant contact read/.test(String(e)) && !String(e).includes("ABCDEFGHIJKLMNOP"));
});

it("stops after a single unconfirmed GitHub creation and sanitizes its diagnostic", async () => {
  let creates = 0, lists = 0;
  const runner: CommandRunner = async (_, args) => {
    if (args[0] === "api") return { ...ok({}), stdout: "alice" };
    if (args[1] === "list") { lists++; return ok([]); }
    if (args[1] === "create") {
      creates++;
      return { ...fail, stderr: 'timeout {"access_token":"fakevalue"}' };
    }
    return ok({ isPrivate: true });
  };
  const gh = new GitHubTransport({ binary: "gh", runner });
  await assert.rejects(gh.open(opening), e => /unconfirmed.*timeout/.test(String(e)) && !String(e).includes("fakevalue"));
  assert.deepEqual([creates, lists], [1, 2]);
});

it("binds an incomplete listed root by mget once, then reuses only a verified cache", async () => {
  let gets = 0;
  let chat_id: string | undefined;
  const runner: CommandRunner = async (_, args) => {
    const fetch = args[1] === "+messages-mget";
    if (fetch) gets++;
    return ok({ ok: true, data: { users: [{ open_id: "ou_self" }],
      messages: [{ message_id: "om_a", chat_id: fetch ? "oc_a" : chat_id, text: fetch ? "verified" : "unverified" }] } });
  };
  const lark = new FeishuTransport({ binary: "fake", runner });
  const waitCache = {};
  for (let i = 0; i < 2; i++) {
    assert.equal((await lark.read(larkReply.room, { waitCache })).messages[0].text, "verified");
  }
  chat_id = "oc_other";
  await assert.rejects(lark.read(larkReply.room, { waitCache }), /bind root/);
  assert.equal(gets, 1);
});

it("rejects unbound mget responses after an incomplete thread listing", async () => {
  for (const messages of [[], [{ message_id: "om_a" }], [{ message_id: "om_a", chat_id: "oc_other" }]]) {
    const runner: CommandRunner = async (_, args) => ok({ ok: true, data: { users: [{ open_id: "ou_self" }],
      messages: args[1] === "+messages-mget" ? messages : [{ message_id: "om_a" }] } });
    await assert.rejects(new FeishuTransport({ runner }).read(larkReply.room), /bind root/);
  }
});

it("rejects malformed GitHub state without exposing the response or writing", async () => {
  let writes = 0;
  const runner: CommandRunner = async (_, args) => {
    if (args.includes("--paginate")) return ok([[]]);
    if (args[0] === "api") return { ...ok({}), stdout: "alice" };
    if (args[0] === "issue" && args[1] === "view") return { ...ok({}), stdout: "sensitive" };
    if (args[1] === "comment") writes++;
    return ok({ isPrivate: true });
  };
  await assert.rejects(new GitHubTransport({ runner }).send(reply), e =>
    /invalid JSON/.test(String(e)) && !String(e).includes("sensitive"));
  assert.equal(writes, 0);
});

it("warns about first responder binding on GitHub human handoffs", async () => {
  const { gh } = gitMock(privateRepo);
  const opened = await gh.open({ ...opening, formattedBody: "[ENVOY | R1/6 | mode:need_decision | from:alice | next:human]\nHi" });
  assert.match(opened.warnings.join(), /first valid peer/);
});

for (const operation of ["list", "view"]) {
  it("sanitizes GitHub " + operation + " failures before writing or exposing parser output", async () => {
    let writes = 0;
    const runner: CommandRunner = async (_, args) => {
      if (args.includes("--paginate")) return ok([[]]);
      if (args[0] === "api") return { ...ok({}), stdout: "alice" };
      if (args[0] === "issue" && args[1] === operation) {
        return { exitCode: operation === "list" ? 0 : 17, stdout: operation === "list" ? "SENSITIVE response" : "",
          stderr: "denied app_secret=abc1234567890" };
      }
      if (args[0] === "issue") writes++;
      return ok({ isPrivate: true });
    };
    const gh = new GitHubTransport({ runner, binary: "fake" });
    await assert.rejects(operation === "list" ? gh.open(opening) : gh.send(reply), error => {
      const text = String(error);
      assert.match(text, /denied/);
      assert.doesNotMatch(text, /SENSITIVE|SyntaxError|abc1234567890/);
      if (operation === "list") assert.match(text, /invalid JSON/);
      else {
        assert.match(text, /exit 17/);
        assert.doesNotMatch(text, /invalid JSON/);
      }
      return true;
    });
    assert.equal(writes, 0);
  });
}

it("disambiguates both Feishu email and name fields and displays localized names", async () => {
  const { lark } = chatMock("ok", [
    { open_id: "ou_other", localized_name: "  ", name: "Other" },
    { open_id: " ou_peer ", localized_name: " 小波 ", name: " Bob ", email: " Bob@a.test ", enterprise_email: "Bob@b.test" },
  ]);
  for (const target of [" 小波 ", "Bob", " bob@A.test ", "bob@B.test"]) {
    assert.equal((await lark.open({ ...larkOpen, target })).peerIdentity, "小波");
  }
  await assert.rejects(lark.open({ ...larkOpen, target: "bob" }), /Other \(ou_other\), 小波 \(\s*ou_peer\s*\)/);
});

it("sends the exact bound Feishu envelope and multiline body as plain text on both commands", async () => {
  const { mock, lark } = chatMock("ok");
  const envelope = (round: number) => formatEnvelope({
    round, maxRounds: 6, mode: "read_only", from: "ou_self", next: "ou_peer",
  }, "# 标题\n\n## Detail\n*literal*  \nlast line");
  await lark.open({ ...larkOpen, formattedBody: envelope(1) });
  await lark.send({ ...larkReply, formattedBody: envelope(2), idempotencyKey: "demo-2" });
  assert.deepEqual(mock.sent.map(({ args }) => args[1]), ["+messages-send", "+messages-reply"]);
  for (const [index, { args, stdin }] of mock.sent.entries()) {
    const start = args.indexOf("--text");
    assert.deepEqual(args.slice(start, start + 4), ["--text", "-", "--idempotency-key", "demo-" + (index + 1)]);
    assert.ok(!args.includes("--markdown"));
    assert.equal(stdin, envelope(index + 1));
  }
});

for (const [first, second] of [
  ["localized_name", "localized_name"], ["name", "name"], ["localized_name", "name"],
  ["email", "email"], ["enterprise_email", "enterprise_email"], ["email", "enterprise_email"],
]) {
  it(`rejects duplicate exact Feishu matches in ${first} and ${second} before posting`, async () => {
    const target = first.includes("email") ? "bob@example.test" : "小波";
    const { mock, lark } = chatMock("ok", [
      ...Array.from({ length: 5 }, (_, i) => ({ open_id: "ou_" + i, name: "Other" })),
      { open_id: "ou_peer", [first]: target },
      { open_id: "ou_other", [second]: " " + target.toUpperCase() + " " },
    ]);
    await assert.rejects(lark.open({ ...larkOpen, target }),
      /Multiple Feishu users matched .*\(ou_peer\).*\(ou_other\).*Ask your user which open_id to use/);
    assert.equal(mock.writes, 0);
  });
}

it("rejects blank Feishu targets and blank peer IDs without posting", async () => {
  const blank = chatMock("ok", [{ open_id: "ou_peer", name: "  " }]);
  await assert.rejects(blank.lark.open({ ...larkOpen, target: "  " }), /target must not be blank/);
  assert.equal(blank.mock.writes, 0);
  const invalid = { open_id: "  ", name: "Bob" };
  for (const peers of [[invalid], [invalid, { open_id: "ou_other", name: "Other" }]]) {
    const { mock, lark } = chatMock("ok", peers);
    await assert.rejects(lark.open({ ...larkOpen, target: "Bob" }), /missing open_id|Multiple Feishu users/);
    assert.equal(mock.writes, 0);
  }
});

it("trims the sole Feishu contact's ID and fallback name", async () => {
  const { lark } = chatMock("ok", [{ open_id: " ou_peer ", localized_name: "  ", name: " Bob " }]);
  assert.equal((await lark.open({ ...larkOpen, target: "Bob" })).peerIdentity, "Bob");
});
