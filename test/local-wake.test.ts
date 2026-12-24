import { it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { LocalStore } from "../src/transports/local-store.js";

// Test-only observation. The transport surface exposes no listener controls.
type Harness = {
  listeners: Map<string, Set<() => void>>;
  subscribe(id: string, wake: () => void): () => void;
};

async function fixture(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), "envoy-wake-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const a = "rm_000000000000000000000001", b = "rm_000000000000000000000002";
  const store = new LocalStore(base);
  for (const roomId of [a, b]) {
    await store.create({ version: 1, roomId, topic: "example", opener: "codex",
      expectedPeer: "agy", createdAt: new Date().toISOString() });
    await store.append(roomId, "codex", "question", "initial", true);
  }
  return { store, a, b, signal: store as unknown as Harness };
}

it("same-store notifications are room-scoped and inbox-aware, contain no body and skip retries", async t => {
  const { store, a, b, signal } = await fixture(t);
  const log: string[] = [];
  const remove = [a, a, b, ""].map(id => signal.subscribe(id, (...args: unknown[]) => {
    assert.deepEqual(args, []);
    log.push(id);
  }));
  await assert.rejects(store.append(a, "other", "unauthorized", "key"), /NOT_PARTICIPANT/);
  assert.deepEqual(log, []);
  const first = await store.append(a, "agy", "first", "reply");
  assert.deepEqual(log, [a, a, ""]);
  assert.equal(await store.append(a, "agy", "first", "reply"), first);
  await assert.rejects(store.append(a, "agy", "changed", "reply"), /IDEMPOTENCY_CONFLICT/);
  assert.deepEqual(log, [a, a, ""]);
  for (const unsubscribe of remove) unsubscribe();
  assert.equal(signal.listeners.size, 0);
});

it("all waiting readers see the committed record and release their subscriptions", async t => {
  const { store, a, signal } = await fixture(t);
  const reads = [store.wait(a, 2500, 1), store.wait(a, 2500, 1), store.waitForInbox(2500)];
  const until = Date.now() + 1800;
  while (signal.listeners.get(a)?.size !== 2 && Date.now() < until) await delay(5);
  assert.equal(signal.listeners.get(a)?.size, 2);
  assert.equal(signal.listeners.get("")?.size, 1);
  const id = await store.append(a, "agy", "first", "reply");
  await Promise.all(reads);
  assert.equal(signal.listeners.size, 0);
  const { messages } = await store.history(a);
  assert.equal(messages.length, 2);
  assert.equal(messages[1].id, id);
  assert.equal(messages[1].text, "first");
});

it("waiting never leaks listeners on timeout, an already available answer or invalid input", async t => {
  const { store, a, signal } = await fixture(t);
  await Promise.all([store.wait(a, 5, 1), store.waitForInbox(5)]);
  assert.equal(signal.listeners.size, 0);
  await store.wait(a, 200, 0);
  await assert.rejects(store.wait("invalid", 5, 0), /UNSAFE_LOCAL_PATH/);
  assert.equal(signal.listeners.size, 0);
});
