import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FeishuTransport } from "../src/transports/feishu.js";
import { GitHubTransport } from "../src/transports/github.js";
import type { CommandResult, CommandRunner } from "../src/types.js";

function mockRunner(
  handler: (cmd: string, args: string[], stdin?: string) => CommandResult,
): CommandRunner {
  return async (cmd, args, opts) => handler(cmd, args, opts?.stdin);
}

describe("FeishuTransport", () => {
  it("reports not_installed with consent prompt when lark-cli is missing", async () => {
    const transport = new FeishuTransport({
      binary: "/nonexistent/lark-cli",
      runner: mockRunner(() => ({ stdout: "", stderr: "not found", exitCode: 127 })),
    });
    const doc = await transport.doctor();
    assert.equal(doc.status, "not_installed");
    assert.equal(doc.askUserConsentFirst, true);
    assert.ok(doc.consentPrompt.toLowerCase().includes("permission"));
  });

  it("checks ok === true contract and rejects code === 0 without ok", async () => {
    const transport = new FeishuTransport({
      binary: "lark-cli",
      runner: mockRunner((_cmd, args) => {
        if (args[0] === "--version") return { stdout: "1.0.0", stderr: "", exitCode: 0 };
        if (args[0] === "auth") {
          return {
            stdout: JSON.stringify({ ok: false, error: { code: 401, message: "not logged in" } }),
            stderr: "",
            exitCode: 1,
          };
        }
        return { stdout: "{}", stderr: "", exitCode: 0 };
      }),
    });
    const doc = await transport.doctor();
    assert.equal(doc.status, "not_logged_in");
  });

  it("parses real lark-cli auth status --json identities.user schema", async () => {
    const transport = new FeishuTransport({
      binary: "lark-cli",
      runner: mockRunner((_cmd, args) => {
        if (args[0] === "--version") return { stdout: "1.0.0", stderr: "", exitCode: 0 };
        if (args[0] === "auth") {
          return {
            stdout: JSON.stringify({
              identities: {
                user: {
                  status: "needs_refresh",
                  tokenStatus: "needs_refresh",
                  refreshExpiresAt: new Date(Date.now() + 3600000).toISOString(),
                  available: true,
                  openId: "ou_test123",
                  userName: "Alice",
                  scope: "offline_access im:message im:chat:create_by_user",
                },
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "{}", stderr: "", exitCode: 0 };
      }),
    });
    const doc = await transport.doctor();
    assert.equal(doc.status, "ready");
    assert.deepEqual(doc.details?.missingRecommendedScopes, ["contact:user:search", "im:chat:read", "im:chat.members:read", "im:message.send_as_user"]);
    assert.equal(doc.identity, "Alice");
    assert.equal(doc.details?.userTokenStatus, "needs_refresh");
  });

  it("creates private topic chat, mutes, sets nickname, sends R1, and reads thread", async () => {
    const calls: string[] = [];
    const transport = new FeishuTransport({
      binary: "lark-cli",
      runner: mockRunner((_cmd, args, stdin) => {
        calls.push(args.slice(0, 3).join(" "));
        if (args[0] === "--version") return { stdout: "1.0.0", stderr: "", exitCode: 0 };
        if (args[0] === "contact" && args.includes("me")) {
          return {
            stdout: JSON.stringify({
              ok: true,
              data: { users: [{ open_id: "ou_me", localized_name: "小艾", name: "Alice" }] },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "contact" && args.includes("Bob")) {
          return {
            stdout: JSON.stringify({
              ok: true,
              data: { users: [{ open_id: "ou_bob", localized_name: "小波" }] },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[1] === "+chat-search") {
          return { stdout: JSON.stringify({ ok: true, data: { items: [] } }), stderr: "", exitCode: 0 };
        }
        if (args[1] === "chats" || args[1] === "+chat-members-list") {
          const data = args[1] === "chats" ? { chat_type: "private" }
            : { users: [{ member_id: "ou_me" }, { member_id: "ou_bob" }], bots: [], truncations: [] };
          return { stdout: JSON.stringify({ ok: true, data }), stderr: "", exitCode: 0 };
        }
        if (args[1] === "+chat-create") {
          assert.ok(args.includes("Agent Envoy · 小艾 ⇄ 小波"));
          assert.ok(args.includes("topic"));
          assert.ok(args.includes("private"));
          return {
            stdout: JSON.stringify({ ok: true, data: { chat_id: "oc_topic_1" } }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[1] === "chat.user_setting") {
          return { stdout: JSON.stringify({ ok: true, data: {} }), stderr: "", exitCode: 0 };
        }
        if (args[1] === "chat.nickname") {
          return { stdout: JSON.stringify({ ok: true, data: {} }), stderr: "", exitCode: 0 };
        }
        if (args[1] === "+messages-send") {
          assert.ok(stdin?.includes("[ENVOY | R1/6"));
          return {
            stdout: JSON.stringify({
              ok: true,
              data: { message_id: "om_root_1", message_app_link: "https://applink.feishu.cn/x" },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[1] === "+threads-messages-list") {
          return {
            stdout: JSON.stringify({
              ok: true,
              data: {
                messages: [
                  {
                    message_id: "om_reply_2",
                    create_time: "200",
                    sender: { id: "ou_bob", name: "Bob" },
                    content: JSON.stringify({
                      text: "[ENVOY | R2/6 | mode:read_only | from:bob | next:alice]\nIP ready",
                    }),
                  },
                ],
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[1] === "+messages-mget") {
          return {
            stdout: JSON.stringify({
              ok: true,
              data: {
                messages: [
                  {
                    message_id: "om_root_1", chat_id: "oc_topic_1",
                    create_time: "100",
                    sender: { id: "ou_me", name: "Alice" },
                    content: JSON.stringify({
                      text: "[ENVOY | R1/6 | mode:read_only | from:alice | next:bob]\nHello Bob",
                    }),
                  },
                ],
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: JSON.stringify({ ok: true, data: {} }), stderr: "", exitCode: 0 };
      }),
    });

    const opened = await transport.open({
      target: "Bob",
      topic: "Cutover check",
      formattedBody: "[ENVOY | R1/6 | mode:read_only | from:alice | next:bob]\nHello Bob",
      idempotencyKey: "envoy-1234",
    });
    assert.equal(opened.roomUri, "envoy://feishu/oc_topic_1/om_root_1");
    assert.equal(opened.reusedChat, false);
    assert.ok(calls.some((c) => c.includes("chat.user_setting")));
    assert.ok(calls.some((c) => c.includes("chat.nickname")));

    const read = await transport.read({
      transport: "feishu",
      chatId: "oc_topic_1",
      rootMessageId: "om_root_1",
    });
    assert.equal(read.messages.length, 2);
    assert.equal(read.messages[0].id, "om_root_1");
    assert.equal(read.messages[1].id, "om_reply_2");
  });

  it("applies best-effort anti-outsider lock on newly created chat only", async () => {
    const run = async (opts: { lockOk: boolean; reuse: boolean }) => {
      const updatePayloads: unknown[] = [];
      const transport = new FeishuTransport({
        binary: "lark-cli",
        runner: mockRunner((_cmd, args) => {
          if (args[0] === "--version") return { stdout: "1.0.0", stderr: "", exitCode: 0 };
          if (args[0] === "contact" && args.includes("me")) {
            return { stdout: JSON.stringify({ ok: true, data: { users: [{ open_id: "ou_me", name: "Alice" }] } }), stderr: "", exitCode: 0 };
          }
          if (args[0] === "contact" && args.includes("Bob")) {
            return { stdout: JSON.stringify({ ok: true, data: { users: [{ open_id: "ou_bob", name: "Bob" }] } }), stderr: "", exitCode: 0 };
          }
          if (args[1] === "+chat-search") {
            return {
              stdout: JSON.stringify({ ok: true, data: { items: opts.reuse ? [{ chat_id: "oc_existing", name: "Agent Envoy · Alice" }] : [] } }),
              stderr: "", exitCode: 0,
            };
          }
          if (args[1] === "+chat-create") {
            return { stdout: JSON.stringify({ ok: true, data: { chat_id: "oc_new" } }), stderr: "", exitCode: 0 };
          }
          if (args[1] === "chats" && args[2] === "get") {
            return {
              stdout: JSON.stringify({
                ok: true,
                data: {
                  chat_type: "private",
                  external: false,
                  add_member_permission: opts.reuse ? "only_owner" : "all_members",
                  share_card_permission: opts.reuse ? "not_allowed" : "allowed",
                },
              }),
              stderr: "", exitCode: 0,
            };
          }
          if (args[1] === "+chat-members-list") {
            return { stdout: JSON.stringify({ ok: true, data: { users: [{ member_id: "ou_me" }, { member_id: "ou_bob" }], bots: [], truncations: [] } }), stderr: "", exitCode: 0 };
          }
          if (args[1] === "chats" && args[2] === "update") {
            const dataIdx = args.indexOf("--data");
            updatePayloads.push(dataIdx >= 0 ? JSON.parse(args[dataIdx + 1]) : null);
            return opts.lockOk
              ? { stdout: JSON.stringify({ ok: true, data: {} }), stderr: "", exitCode: 0 }
              : { stdout: JSON.stringify({ ok: false, error: { code: 99991679, message: "missing scope" } }), stderr: "", exitCode: 1 };
          }
          if (args[1] === "+messages-send") {
            return { stdout: JSON.stringify({ ok: true, data: { message_id: "om_1" } }), stderr: "", exitCode: 0 };
          }
          return { stdout: JSON.stringify({ ok: true, data: {} }), stderr: "", exitCode: 0 };
        }),
      });
      const res = await transport.open({
        target: "Bob",
        topic: "Lock check",
        formattedBody: "[ENVOY | R1/6 | mode:read_only | from:ou_me | next:ou_bob]\nHi",
        idempotencyKey: "k-lock",
      });
      return { res, updatePayloads };
    };

    const locked = await run({ lockOk: true, reuse: false });
    assert.equal(locked.res.inviteLocked, true);
    assert.deepEqual(locked.updatePayloads, [{
      add_member_permission: "only_owner",
      share_card_permission: "not_allowed",
      membership_approval: "approval_required",
    }]);

    const degraded = await run({ lockOk: false, reuse: false });
    assert.equal(degraded.res.inviteLocked, false);
    assert.ok(degraded.res.warnings.some((w) => w.includes("auto-lock group invitations")));

    const reused = await run({ lockOk: true, reuse: true });
    assert.equal(reused.updatePayloads.length, 0);
    assert.equal(reused.res.inviteLocked, true);
  });
});

describe("GitHubTransport", () => {
  it("opens a GitHub issue, warns if public, comments, and reads history", async () => {
    const transport = new GitHubTransport({
      binary: "gh",
      runner: mockRunner((_cmd, args, stdin) => {
        if (args[0] === "--version") return { stdout: "gh version 2.100.0", stderr: "", exitCode: 0 };
        if (args[0] === "auth") {
          return { stdout: "Logged in to github.com account octo", stderr: "", exitCode: 0 };
        }
        if (args[0] === "repo") {
          return { stdout: JSON.stringify({ isPrivate: false }), stderr: "", exitCode: 0 };
        }
        if (args[1] === "list") return { stdout: "[]", stderr: "", exitCode: 0 };
        if (args[0] === "issue" && args[1] === "create") {
          assert.ok(stdin?.includes("[ENVOY | R1/6"));
          return {
            stdout: "https://github.com/octo/demo/issues/7\n",
            stderr: "",
            exitCode: 0,
          };
        }
        if (args.includes("--paginate")) return {
          stdout: JSON.stringify([[{ id: 1, user: { login: "peer" },
            body: "[ENVOY | R2/6 | mode:read_only | from:peer | next:octo]\nAck" }]]),
          stderr: "", exitCode: 0,
        };
        if (args[0] === "api") return { stdout: "octo\n", stderr: "", exitCode: 0 };
        if (args[0] === "issue" && args[1] === "comment") {
          return {
            stdout: "https://github.com/octo/demo/issues/7#issuecomment-1\n",
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "issue" && args[1] === "view") {
          return {
            stdout: JSON.stringify({
              number: 7,
              title: "[agent-envoy] Test",
              body: "[ENVOY | R1/6 | mode:read_only | from:octo | next:peer]\nHi",
              author: { login: "octo" },
              createdAt: "2026-12-22T00:00:00Z",
              comments: [
                {
                  id: "c1",
                  body: "[ENVOY | R2/6 | mode:read_only | from:peer | next:octo]\nAck",
                  author: { login: "peer" },
                  createdAt: "2026-12-22T00:01:00Z",
                },
              ],
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
    });

    const doc = await transport.doctor();
    assert.equal(doc.status, "ready");
    assert.equal(doc.identity, "octo");

    const opened = await transport.open({
      allowPublic: true,
      target: "octo/demo",
      topic: "Test",
      formattedBody: "[ENVOY | R1/6 | mode:read_only | from:octo | next:peer]\nHi",
      idempotencyKey: "k1",
    });
    assert.equal(opened.roomUri, "envoy://github/octo/demo#7");
    assert.match(opened.warnings.join(), /first valid peer/);

    const read = await transport.read({
      transport: "github",
      owner: "octo",
      repo: "demo",
      issueNumber: 7,
    });
    assert.equal(read.messages.length, 2);
  });
});

it("checks Feishu read scopes separately from chat creation and respects explicit token status", async () => {
  const user = { available: true, status: "ready", userTokenStatus: "ready",
    scope: "im:chat:create_by_user im:chat:read im:chat.members:read contact:user.base:readonly im:message im:message.send_as_user" };
  const transport = new FeishuTransport({ binary: "fake", runner: mockRunner(() => ({
    stdout: JSON.stringify({ identities: { user } }), stderr: "", exitCode: 0,
  })) });
  const ready = await transport.doctor();
  assert.equal(ready.status, "ready");
  assert.equal(ready.details?.missingRecommendedScopes, undefined);
  const readyScopes = user.scope;
  for (const scope of ["contact:user:search", "contact:user.basic_profile:readonly"]) {
    user.scope = readyScopes.replace("contact:user.base:readonly", scope);
    assert.equal((await transport.doctor()).details?.missingRecommendedScopes, undefined);
  }
  user.userTokenStatus = "needs_refresh";
  assert.equal((await transport.doctor()).status, "not_logged_in");
});

it("honors tokenStatus at each Lark auth nesting level despite available user", async () => {
  for (const tokenStatus of ["expired", "needs_refresh", "revoked"]) {
    for (const location of ["user", "data", "root"]) {
      const status = (where: string) => location === where ? { tokenStatus } : {};
      const auth = { ...status("root"), data: status("data"),
        identities: { user: { available: true, status: "ready", ...status("user") } } };
      const lark = new FeishuTransport({ binary: "fake", runner: mockRunner(() =>
        ({ exitCode: 0, stdout: JSON.stringify(auth), stderr: "" })) });
      const doc = await lark.doctor();
      assert.equal(doc.status, "not_logged_in");
      assert.equal(doc.details?.userTokenStatus, tokenStatus);
    }
  }
});

it("preserves Chinese errors and hints while removing JSON and Basic credentials on both transports", async () => {
  const stderr = '错误：403、{"tenant_access_token":"abc1234567890"} Authorization: Basic dXNlcjpwYXNz（检查权限）';
  const runner = mockRunner((_, args) => args[0] === "--version" || args[0] === "api"
    ? { exitCode: 0, stdout: "alice", stderr: "" } : { exitCode: 1, stdout: "", stderr });
  const check = (e: unknown) => /403.*检查权限/.test(String(e)) && !/abc1234567890|dXNlcjpwYXNz/.test(String(e));
  await assert.rejects(new FeishuTransport({ runner }).read({ transport: "feishu", chatId: "oc_a", rootMessageId: "om_a" }), check);
  await assert.rejects(new GitHubTransport({ runner }).read({ transport: "github", owner: "org", repo: "demo", issueNumber: 1 }), check);
});

it("allows needs_refresh only with explicit availability, offline access and a future expiry", async () => {
  const future = new Date(Date.now() + 3600000).toISOString();
  const check = (overrides: Record<string, unknown>, data = {}, root = {}) => {
    const user = { status: "ready", tokenStatus: "needs_refresh", available: true,
      scope: "offline_access", refreshExpiresAt: future, ...overrides };
    const auth = { identities: { user }, data, ...root };
    return new FeishuTransport({ binary: "fake", runner: mockRunner(() =>
      ({ exitCode: 0, stdout: JSON.stringify(auth), stderr: "" })) }).doctor();
  };
  for (const overrides of [{ scope: "im:message" }, { available: false }, { available: undefined },
    { refreshExpiresAt: "" }, { refreshExpiresAt: Date.parse(future) },
    { refreshExpiresAt: undefined }, { refreshExpiresAt: "bad" }, { refreshExpiresAt: new Date(0).toISOString() },
    { available: false, tokenStatus: "ready" }]) {
    assert.equal((await check(overrides)).status, "not_logged_in");
  }
  for (const status of ["expired", "revoked", "invalid", "missing", "unavailable", "not_logged_in", "unauthorized", "error"]) {
    assert.equal((await check({ status })).status, "not_logged_in");
  }
  for (const tokenStatus of ["revoked", "expired"]) {
    const doc = await check({ status: "needs_refresh", tokenStatus: undefined }, { tokenStatus });
    assert.equal(doc.status, "not_logged_in");
    assert.equal(doc.details?.userTokenStatus, tokenStatus);
  }
  for (const doc of [await check({ refreshExpiresAt: undefined }, { refreshExpiresAt: future }),
    await check({ refreshExpiresAt: undefined }, {}, { refreshExpiresAt: future })]) {
    assert.equal(doc.status, "ready");
    assert.equal(doc.details?.userTokenStatus, "needs_refresh");
  }
});
