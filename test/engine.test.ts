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
          authorId: "alice",
          text: "[ENVOY | R2/2 | mode:read_only | from:bob | next:alice]\nDone reading",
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
