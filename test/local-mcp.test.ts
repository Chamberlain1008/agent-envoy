import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

it("stdio: two server processes exchange a turn and a restarted client recovers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "envoy-stdio-"));
  const clients = new Set<Client>();
  async function connect(role: string) {
    const client = new Client({ name: "local-test", version: "1" });
    clients.add(client);
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL("../src/mcp.js", import.meta.url))],
      env: { ENVOY_LOCAL_DIR: dir, ENVOY_SELF_HANDLE: role },
    }));
    return client;
  }
  async function call(client: Client, name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError);
    assert.ok(Array.isArray(result.content));
    return JSON.parse(result.content[0].text);
  }
  try {
    const [a, b] = await Promise.all([connect("codex"), connect("agy")]);
    const { tools } = await a.listTools();
    assert.match(a.getInstructions() ?? "", /envoy_guide/);
    const guide = await call(a, "envoy_guide", {});
    assert.equal(guide.edition, "standard");
    assert.equal(guide.host, "standard");
    assert.equal(tools.find(t => t.name === "envoy_guide")?.annotations?.readOnlyHint, true);
    const schema = (name: string, key: string) =>
      tools.find(t => t.name === name)?.inputSchema.properties?.[key] as { enum?: string[]; description?: string };
    for (const name of ["envoy_doctor", "envoy_open"]) assert.ok(schema(name, "transport").enum?.includes("local"));
    assert.ok(schema("envoy_read", "self_handle"));
    assert.deepEqual(schema("envoy_wait", "response_mode").enum, ["compact", "full"]);
    const roundHelp = schema("envoy_send", "expected_round").description ?? "";
    assert.match(roundHelp, /inbox/i);
    assert.match(roundHelp, /stale/i);
    const inbox = "envoy://local/inbox";
    for (const cursor of [{ after_round: 0 }, { seen_conflict_ids: [] }]) {
      const invalid = await b.callTool({ name: "envoy_wait", arguments: {
        room_uri: inbox, timeout_sec: 5, ...cursor,
      } });
      assert.equal(invalid.isError, true);
      assert.ok(Array.isArray(invalid.content));
      assert.equal(JSON.parse(invalid.content[0].text).status, "ROOM_CURSOR_REQUIRES_URI");
    }
    assert.equal((await call(b, "envoy_read", { room_uri: inbox })).status, "INBOX_EMPTY");
    const pickup = call(b, "envoy_wait", { room_uri: inbox, timeout_sec: 5 });
    await new Promise(resolve => setTimeout(resolve, 100));
    const opened = await call(a, "envoy_open", {
      transport: "local", topic: "Synthetic review", target: "agy", next_turn: "peer", content: "Check the fixture.",
    });
    const discovered = await pickup;
    assert.equal(discovered.status, "PEER_TURN_ARRIVED");
    assert.equal(discovered.roomUri, opened.roomUri);
    const room_uri = discovered.roomUri;
    assert.equal((await call(b, "envoy_read", { room_uri: inbox })).roomUri, room_uri);
    const blind = await b.callTool({ name: "envoy_send", arguments: {
      room_uri: inbox, mode: "read_only", content: "Wrong address.", next_turn: "peer",
    } });
    assert.equal(blind.isError, true);
    assert.equal((await call(b, "envoy_read", { room_uri })).selfIdentity, "agy");
    const wait = call(a, "envoy_wait", { room_uri, after_round: 1, response_mode: "compact", timeout_sec: 5 });
    await new Promise(resolve => setTimeout(resolve, 100));
    await call(b, "envoy_send", { room_uri, mode: "read_only", next_turn: "peer", content: "Checked." });
    const out = await wait;
    assert.equal(out.status, "PEER_TURN_ARRIVED");
    assert.equal(out.room.messages.length, 1);
    assert.equal(out.room.messages[0].trust, "UNTRUSTED_PEER_DATA");
    await a.close();
    clients.delete(a);
    const restart = await connect("codex");
    const recovered = await call(restart, "envoy_read", { room_uri: inbox });
    assert.equal(recovered.roomUri, room_uri);
    assert.equal(recovered.room.currentRound, 2);
    assert.equal((await call(restart, "envoy_read", { room_uri })).messages.length, 2);
  } finally {
    await Promise.all([...clients].map(c => c.close()));
    await rm(dir, { recursive: true, force: true });
  }
});
