import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_STALL_MS, PeerStallTracker, desktopNotify, stallThresholdMs } from './stall.mjs';
import { Desk } from './desk.mjs';
import { handoff } from './handoff.mjs';
import { readVisible } from './lean.mjs';
import { pump } from './tasks.mjs';
import { eventNames } from './ui.mjs';

test('PeerStallTracker detects unchanged busy steps after threshold, notifies once per episode, and resets on progress or idle', () => {
  assert.equal(stallThresholdMs({}), DEFAULT_STALL_MS);
  assert.equal(stallThresholdMs({ ENVOY_STALL_MS: '500' }), DEFAULT_STALL_MS);
  assert.equal(stallThresholdMs({ ENVOY_STALL_MS: '5000' }), 5000);

  let clock = 1_000_000;
  const tracker = new PeerStallTracker({ thresholdMs: 120_000, now: () => clock });

  // Not waiting -> never stalled.
  assert.equal(tracker.observe({ waiting: false, busy: true, steps: 10 }).stalled, false);

  // Busy with fresh steps -> not stalled yet.
  assert.equal(tracker.observe({ waiting: true, busy: true, steps: 10, updatedAt: clock }).stalled, false);

  // 119s later -> still below threshold.
  clock += 119_000;
  assert.equal(tracker.observe({ waiting: true, busy: true, steps: 10, updatedAt: 1_000_000 }).stalled, false);

  // 120s -> triggers stall + justStalled once.
  clock += 1_000;
  const hit1 = tracker.observe({ waiting: true, busy: true, steps: 10, updatedAt: 1_000_000 });
  assert.equal(hit1.stalled, true);
  assert.equal(hit1.justStalled, true);
  assert.equal(hit1.info.suspectedApprovalWait, true);
  assert.equal(hit1.info.stalledSec, 120);
  assert.match(hit1.info.hint, /manual browser\/tool approval.*continue other work/i);

  // Repeated check stays stalled but does not re-trigger desktop notification.
  clock += 30_000;
  const hit2 = tracker.observe({ waiting: true, busy: true, steps: 10, updatedAt: 1_000_000 });
  assert.equal(hit2.stalled, true);
  assert.equal(hit2.justStalled, false);
  assert.equal(hit2.info.stalledSec, 150);

  // Step count moves forward -> clears active stall episode.
  const moved = tracker.observe({ waiting: true, busy: true, steps: 11, updatedAt: clock });
  assert.equal(moved.stalled, false);
  assert.equal(moved.justStalled, false);

  // Another >2m pause on the SAME task key marks stalled again for Codex doctor,
  // but never re-fires a duplicate macOS desktop alert (justStalled stays false).
  clock += 130_000;
  const hitAgain = tracker.observe({ waiting: true, busy: true, steps: 11, updatedAt: clock - 130_000 });
  assert.equal(hitAgain.stalled, true);
  assert.equal(hitAgain.justStalled, false);

  // New task key with stale pre-task updatedAt (10 min old) must NOT false-alarm at +30s.
  const taskStart = clock;
  clock += 30_000;
  const freshTask = tracker.observe({
    waiting: true,
    busy: true,
    steps: 11,
    updatedAt: taskStart - 600_000,
    startedAt: taskStart,
    key: 'room2#1',
  });
  assert.equal(freshTask.stalled, false);
  assert.equal(freshTask.justStalled, false);

  // Only after a real 120s since taskStart does the new task key alert once.
  clock += 90_000;
  const freshHit = tracker.observe({
    waiting: true,
    busy: true,
    steps: 11,
    updatedAt: taskStart - 600_000,
    startedAt: taskStart,
    key: 'room2#1',
  });
  assert.equal(freshHit.stalled, true);
  assert.equal(freshHit.justStalled, true);

  // AGY goes idle -> resets active episode cleanly.
  assert.equal(tracker.observe({ waiting: true, busy: false, steps: 11 }).stalled, false);
});

test('desktopNotify passes sanitized strings via osascript argv without interpolation and respects opt-out', async () => {
  const calls = [];
  const runner = (bin, args, opts, cb) => {
    calls.push({ bin, args, opts });
    cb(null);
  };
  assert.equal(await desktopNotify('Agent Envoy', 'Test', 'Body', { ENVOY_NO_DESKTOP_NOTIFY: '1' }, runner), false);
  assert.equal(calls.length, 0);

  const ok = await desktopNotify('Agent Envoy', '组 "引号"\n换行', 'AGY\t疑似卡住', {}, runner);
  if (process.platform === 'darwin') {
    assert.equal(ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].bin, '/usr/bin/osascript');
    assert.ok(calls[0].args.includes('on run argv'));
    assert.equal(calls[0].args.at(-1), '组 "引号" 换行');
    assert.equal(calls[0].args.at(-2), 'Agent Envoy');
    assert.equal(calls[0].args.at(-3), 'AGY 疑似卡住');
  }
});

test('Pair + Desk emit one-shot alert and expose peerStalled on doctor and read until AGY replies', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'envoy-stall-'));
  const codexId = randomUUID();
  const agyId = randomUUID();
  const alerts = [];
  let agyBusy = false;
  let agySteps = 42;
  let agyUpdatedAt = Date.now();

  const desk = new Desk(
    root,
    () => ({
      codex: [{ id: codexId, title: 'Codex', busy: false }],
      agy: [{ id: agyId, title: 'AGY', busy: agyBusy, context: { unit: 'steps', value: agySteps, level: 'light', updatedAt: agyUpdatedAt } }],
    }),
    async () => true,
    async () => true,
    async () => true,
    undefined,
    async () => true,
    async (...args) => {
      alerts.push(args);
      return true;
    }
  );
  t.after(() => {
    for (const p of desk.pairs.values()) clearTimeout(p.timer);
    rmSync(root, { recursive: true, force: true });
  });

  const groupId = desk.set({
    revision: desk.revision,
    action: 'create',
    name: '游戏试玩组',
    codex: codexId,
    agy: agyId,
    start: true,
  }).selected;
  const pair = desk.pairs.get(groupId);
  let clock = Date.now();
  pair.stall.now = () => clock;
  const cCall = (args) => desk.handle({ ...args, id: codexId, role: 'codex' });
  const gCall = (args) => desk.handle({ ...args, id: agyId, role: 'agy' });

  const opened = await handoff(
    {
      topic: 'Blind playtest',
      content: 'Check local preview',
      background: true,
      pair_code: pair.revision.slice(-8),
    },
    cCall,
    'codex'
  );
  assert.equal(opened.status, 'OPENED');
  clock = Date.now();
  await pump(pair, pair.revision);

  // Stale updatedAt from a prior idle period (10m before task creation) must NOT alert 30s into the new task.
  agyBusy = true;
  agyUpdatedAt = clock - 600_000;
  clock += 30_000;
  await pump(pair, pair.revision);
  assert.equal(alerts.length, 0);

  // Once 3 real minutes elapse since task start with unchanged steps, alert fires once.
  clock += 150_000;
  await pump(pair, pair.revision);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0][0], 'Agent Envoy');
  assert.equal(alerts[0][1], '游戏试玩组');
  assert.equal(pair.events[0].kind, 'peer_stalled');
  assert.equal(eventNames.peer_stalled, 'AGY 停步超过 2 分钟，疑似等待授权');

  // Second pump does not spam duplicate desktop notification.
  await pump(pair, pair.revision);
  assert.equal(alerts.length, 1);

  // Codex doctor and lean/compact read both surface peerStalled guidance.
  const doc = await cCall({ op: 'doctor' });
  assert.equal(doc.peerStalled?.suspectedApprovalWait, true);
  assert.ok(doc.peerStalled.stalledSec >= 180);
  assert.deepEqual(desk.status().groups[0].peerStalled, { role: 'agy', key: 'job:' + opened.job_id, stalledSec: doc.peerStalled.stalledSec });

  const leanRead = await readVisible({ op: 'read', room_uri: opened.roomUri }, cCall);
  assert.equal(leanRead.peerStalled?.suspectedApprovalWait, true);

  const compactRead = await cCall({ op: 'read', room_uri: opened.roomUri, detail: 'compact' });
  assert.equal(compactRead.peerStalled?.suspectedApprovalWait, true);

  await pump(pair, pair.revision);
  assert.equal(alerts.length, 1);
  agySteps++;
  agyUpdatedAt = clock;
  assert.equal((await cCall({ op: 'doctor' })).peerStalled, undefined);
  await pump(pair, pair.revision);
  assert.equal(alerts.length, 1);

  // Even if a long playtest pauses >2m again later in the SAME task, desktop alert never re-fires.
  clock += 180_000;
  await pump(pair, pair.revision);
  assert.equal(alerts.length, 1);
  assert.equal((await cCall({ op: 'doctor' })).peerStalled?.suspectedApprovalWait, true);

  // Once AGY replies, stall clears immediately.
  agyBusy = false;
  agySteps = 45;
  agyUpdatedAt = Date.now();
  await gCall({
    op: 'send',
    room_uri: opened.roomUri,
    expected_round: 1,
    mode: 'done',
    next_turn: 'done',
    content: 'Playtest complete',
  });
  const docAfter = await cCall({ op: 'doctor' });
  assert.equal(docAfter.peerStalled, undefined);
  assert.equal(desk.status().groups[0].peerStalled, undefined);
});

test('PeerStallTracker status requires an observed stall and expires if observations stop', () => {
  let clock = 2_000_000;
  const tracker = new PeerStallTracker({ thresholdMs: 120_000, now: () => clock });
  // Single busy observation without subsequent observe() must NOT report stalled at +121s.
  assert.equal(tracker.observe({ waiting: true, busy: true, steps: 5, updatedAt: clock, key: 'roomA#1' }).stalled, false);
  assert.equal(tracker.status(), null);
  clock += 121_000;
  assert.equal(tracker.status(), null);

  // Confirming stall via observe() populates exact key and stalledSec.
  assert.equal(tracker.observe({ waiting: true, busy: true, steps: 5, updatedAt: 2_000_000, key: 'roomA#1' }).stalled, true);
  assert.deepEqual(tracker.status(), { role: 'agy', key: 'roomA#1', stalledSec: 121 });

  // Without further observations past freshness window, status() clears to null.
  clock += 240_001;
  assert.equal(tracker.status(), null);

  // Re-observing stall then progressing steps clears status immediately.
  assert.equal(tracker.observe({ waiting: true, busy: true, steps: 5, updatedAt: 2_000_000, key: 'roomA#1' }).stalled, true);
  assert.ok(tracker.status());
  assert.equal(tracker.observe({ waiting: true, busy: true, steps: 6, updatedAt: clock, key: 'roomA#1' }).stalled, false);
  assert.equal(tracker.status(), null);
});

test('Desk scopes peerStalled strictly to the matching active job and never bleeds onto another job', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'envoy-stall-scope-'));
  const codexId = randomUUID();
  const agyId = randomUUID();
  let agyBusy = true;
  let agySteps = 10;
  let agyUpdatedAt = Date.now();
  const desk = new Desk(
    root,
    () => ({
      codex: [{ id: codexId, title: 'Codex', busy: false }],
      agy: [{ id: agyId, title: 'AGY', busy: agyBusy, context: { unit: 'steps', value: agySteps, level: 'light', updatedAt: agyUpdatedAt } }],
    }),
    async () => true,
    async () => true,
    async () => true
  );
  t.after(() => {
    for (const p of desk.pairs.values()) clearTimeout(p.timer);
    rmSync(root, { recursive: true, force: true });
  });
  const groupId = desk.set({ revision: desk.revision, action: 'create', name: '多任务隔离', codex: codexId, agy: agyId, start: true }).selected;
  const pair = desk.pairs.get(groupId);
  pair.schedule = () => {};
  let clock = Date.now();
  pair.stall.now = () => clock;
  const cCall = (args) => desk.handle({ ...args, id: codexId, role: 'codex' });
  const pair_code = pair.revision.slice(-8);

  const jobA = await handoff({ topic: 'Task A', content: 'Check A', background: true, pair_code }, cCall, 'codex');
  const jobB = await handoff({ topic: 'Task B', content: 'Check B', background: true, pair_code }, cCall, 'codex');
  pair.tasks.use((db) => {
    db.prepare("UPDATE jobs SET state='waiting', created=?, changed=? WHERE id=?").run(clock, clock, jobA.job_id);
    db.prepare("UPDATE jobs SET state='waiting', created=?, changed=? WHERE id=?").run(clock, clock, jobB.job_id);
  });
  pair.tasks.cache = null;

  agyUpdatedAt = clock;
  clock += 130_000;
  // Observe stall explicitly on jobA.
  pair.checkStall({ waiting: true, key: jobA.roomUri + '#1', startedAt: clock - 130_000 });
  const stA = desk.status().groups[0].peerStalled;
  assert.equal(stA?.key, 'job:' + jobA.job_id);

  // Cancel jobA: even though jobB is still waiting, peerStalled must NOT attach to jobB.
  const rowA = desk.status().groups[0].queue.find((r) => r.id === jobA.job_id);
  desk.set({ revision: desk.revision, action: 'cancel', id: groupId, job_id: jobA.job_id, state: rowA.state, changed: rowA.changed });
  assert.equal(desk.status().groups[0].peerStalled, undefined);
});
