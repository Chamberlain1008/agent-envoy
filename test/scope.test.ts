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
function chatMock(scenario: string) {
  const mock = { scenario, writes: 0 };
  const runner: CommandRunner = async (_, args) => {
    const s = mock.scenario;
    const data = (value: unknown) => ok({ ok: true, data: value });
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
      case "+messages-send": mock.writes++; return data({ message_id: "om_a" });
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
