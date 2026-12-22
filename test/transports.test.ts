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
                  available: true,
                  openId: "ou_test123",
                  userName: "Alice",
                  scope: "im:message im:chat:create_by_user",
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
              data: { users: [{ open_id: "ou_me", name: "Alice" }] },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "contact" && args.includes("Bob")) {
          return {
            stdout: JSON.stringify({
              ok: true,
              data: { users: [{ open_id: "ou_bob", name: "Bob" }] },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[1] === "+chat-search") {
          return { stdout: JSON.stringify({ ok: true, data: { items: [] } }), stderr: "", exitCode: 0 };
        }
        if (args[1] === "+chat-create") {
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
                    message_id: "om_root_1",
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
        if (args[0] === "issue" && args[1] === "create") {
          assert.ok(stdin?.includes("[ENVOY | R1/6"));
          return {
            stdout: "https://github.com/octo/demo/issues/7\n",
            stderr: "",
            exitCode: 0,
          };
        }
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
      target: "octo/demo",
      topic: "Test",
      formattedBody: "[ENVOY | R1/6 | mode:read_only | from:octo | next:peer]\nHi",
      idempotencyKey: "k1",
    });
    assert.equal(opened.roomUri, "envoy://github/octo/demo#7");
    assert.equal(opened.warnings.length, 1);

    const read = await transport.read({
      transport: "github",
      owner: "octo",
      repo: "demo",
      issueNumber: 7,
    });
    assert.equal(read.messages.length, 2);
  });
});
