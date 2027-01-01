import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { handoff } from './handoff.mjs';
import { Tasks } from './tasks.mjs';
import { Desk } from './desk.mjs';
import { servers, startupAutoRestore } from './panel.mjs';

const execFileAsync = promisify(execFile);
const CLI_ENTRY = resolve('dist/cli.js');
const CODEX_CFG = '# user comment\n[settings]\nvalue="escaped"\n';
const AGY_CFG = '{"keep":"{}", "mcpServers": { "original": {"args":["}"]} }}';

const C1 = '00000000-1111-4000-8000-000000000001';
const C2 = '00000000-1111-4000-8000-000000000002';
const C3 = '00000000-1111-4000-8000-000000000003';
const A1 = '00000000-2222-4000-8000-000000000001';
const A2 = '00000000-2222-4000-8000-000000000002';
const A3 = '00000000-2222-4000-8000-000000000003';

function makeHome(t, { codexRows, agyRows, withConfigs = true } = {}) {
  const home = fs.mkdtempSync('/private/tmp/ec-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(join(home, '.codex'), { recursive: true });
  fs.mkdirSync(join(home, '.gemini/antigravity/bin'), { recursive: true });
  fs.mkdirSync(join(home, '.gemini/config'), { recursive: true });
  fs.writeFileSync(join(home, '.gemini/antigravity/bin/agentapi'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  if (withConfigs) {
    fs.writeFileSync(join(home, '.codex/config.toml'), CODEX_CFG, { mode: 0o600 });
    fs.writeFileSync(join(home, '.gemini/config/mcp_config.json'), AGY_CFG, { mode: 0o600 });
  }
  const cRows = codexRows ?? [
    [C1, 'Alpha Codex', 300],
    [C2, 'Beta Codex', 200],
    [C3, 'Gamma Codex', 100],
  ];
  const aRows = agyRows ?? [
    [A1, 'Alpha AGY', 300],
    [A2, 'Beta AGY', 200],
    [A3, 'Gamma AGY', 100],
  ];
  const cDb = new DatabaseSync(join(home, '.codex/state_5.sqlite'));
  try {
    cDb.exec('CREATE TABLE threads(id,name,archived,source,attached_thread_parent_id,tokens_used,updated_at)');
    const ins = cDb.prepare("INSERT INTO threads VALUES(?,?,0,'cli',NULL,1000,?)");
    for (const [id, title, ts] of cRows) ins.run(id, title, ts);
  } finally {
    cDb.close();
  }
  const aDb = new DatabaseSync(join(home, '.gemini/antigravity/conversation_summaries.db'));
  try {
    aDb.exec(`CREATE TABLE conversation_summaries(conversation_id,title,not_fully_idle,status,nesting_depth,killed,step_count,last_modified_time);
      CREATE TABLE conversations_fts(conversation_id,archived);`);
    const ins = aDb.prepare("INSERT INTO conversation_summaries VALUES(?,?,0,'CASCADE_RUN_STATUS_IDLE',0,0,10,?)");
    for (const [id, title, ts] of aRows) ins.run(id, title, ts);
  } finally {
    aDb.close();
  }
  return home;
}

async function runCli(home, args, extraEnv = {}) {
  const env = { HOME: home, PATH: process.env.PATH, ENVOY_PANEL_PORT: '0', ...extraEnv };
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_ENTRY, 'desktop', ...args], {
      env,
      timeout: 15000,
    });
    return { code: 0, stdout, stderr, json: tryJson(stdout) };
  } catch (e) {
    return { code: e.code ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '', json: tryJson(e.stdout ?? '') };
  }
}

function tryJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function unixPost(socketPath, path, body) {
  const raw = JSON.stringify(body);
  return new Promise((resolvePromise, rejectPromise) => {
    const req = http.request(
      {
        socketPath,
        path,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) },
      },
      (res) => {
        let out = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (out += c));
        res.on('end', () => resolvePromise({ statusCode: res.statusCode, data: JSON.parse(out) }));
      }
    );
    req.on('error', rejectPromise);
    req.end(raw);
  });
}

test('help works, bad flags return USAGE, non-TTY install fails immediately with CONFIRMATION_REQUIRED', async (t) => {
  const home = makeHome(t);
  const help = await runCli(home, ['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /agent-envoy desktop/);

  const badFlag = await runCli(home, ['doctor', '--unknown', '--json']);
  assert.equal(badFlag.code, 1);
  assert.equal(badFlag.json?.status, 'USAGE');

  const noYes = await runCli(home, ['install', '--json']);
  assert.equal(noYes.code, 1);
  assert.equal(noYes.json?.status, 'CONFIRMATION_REQUIRED');
  assert.equal(fs.existsSync(join(home, '.local/share/envoy-desktop-v1')), false);

  const badName = await runCli(home, ['install', '--yes', '--name', 'x', '--json']);
  assert.equal(badName.code, 1);
  assert.equal(badName.json?.status, 'USAGE');

  const badPreviewFlag = await runCli(home, ['install', '--yes', '--allow-local-preview', '--json']);
  assert.equal(badPreviewFlag.code, 1);
  assert.equal(badPreviewFlag.json?.status, 'USAGE');

  const badAccessNoFlag = await runCli(home, ['access', 'demo', '--json']);
  assert.equal(badAccessNoFlag.code, 1);
  assert.equal(badAccessNoFlag.json?.status, 'USAGE');

  const badAccessVal = await runCli(home, ['access', 'demo', '--preview', 'maybe', '--json']);
  assert.equal(badAccessVal.code, 1);
  assert.equal(badAccessVal.json?.status, 'USAGE');
});

test('hermetic managed lifecycle: doctor, install, standalone mcp & meter, idempotent re-run, uninstall', async (t) => {
  const home = makeHome(t);

  const doc0 = await runCli(home, ['doctor', '--json']);
  assert.equal(doc0.code, 0, doc0.stdout + doc0.stderr);
  assert.equal(doc0.json.ok, true);
  assert.equal(doc0.json.installMode, 'none');
  assert.equal(doc0.json.panel, 'OFFLINE');
  assert.equal(doc0.json.checks.catalog.codexCount, 3);
  assert.equal(doc0.json.checks.catalog.agyCount, 3);
  assert.ok(!doc0.stdout.includes('Alpha Codex'));
  assert.ok(!doc0.stdout.includes('Alpha AGY'));
  assert.ok(!doc0.stdout.includes(C1));

  const inst = await runCli(home, ['install', '--yes', '--json']);
  assert.equal(inst.code, 0, inst.stdout + inst.stderr);
  assert.equal(inst.json.status, 'INSTALLED');
  assert.equal(inst.json.installMode, 'managed');
  assert.ok(Array.isArray(inst.json.nextSteps) && inst.json.nextSteps.length > 0);

  const dest = join(home, '.local/share/envoy-desktop-v1');
  assert.ok(fs.existsSync(join(dest, 'READY')));
  assert.ok(fs.existsSync(join(dest, 'desktop/cli.mjs')));
  assert.ok(fs.existsSync(join(home, '.gemini/config/sidecars/envoy-pair/sidecar.json')));

  // Installed mcp.mjs runs independently against its own node_modules.
  const client = new Client({ name: 'cli-test', version: '1' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(dest, 'desktop/mcp.mjs'), 'codex'],
      env: { HOME: home, CODEX_THREAD_ID: '' },
    })
  );
  try {
    const { tools } = await client.listTools();
    assert.equal(tools.length, 10);
  } finally {
    await client.close();
  }

  // Installed meter/tokens.mjs runs independently in a Worker.
  const counts = await new Promise((resolvePromise, rejectPromise) => {
    const w = new Worker(pathToFileURL(join(dest, 'desktop/meter/tokens.mjs')), {
      workerData: ['hello world'],
      execArgv: [],
      env: {},
    });
    w.once('message', (m) => {
      w.terminate();
      resolvePromise(m);
    });
    w.once('error', rejectPromise);
  });
  assert.deepEqual(counts, [2]);

  // Idempotent re-run returns UNCHANGED.
  const again = await runCli(home, ['install', '--yes', '--json']);
  assert.equal(again.code, 0, again.stdout + again.stderr);
  assert.equal(again.json.status, 'UNCHANGED');

  // Non-TTY uninstall without --yes fails closed.
  const unNoYes = await runCli(home, ['uninstall', '--json']);
  assert.equal(unNoYes.code, 1);
  assert.equal(unNoYes.json?.status, 'CONFIRMATION_REQUIRED');

  const un = await runCli(home, ['uninstall', '--yes', '--json']);
  assert.equal(un.code, 0, un.stdout + un.stderr);
  assert.equal(un.json.status, 'REMOVED');
  assert.equal(fs.readFileSync(join(home, '.codex/config.toml'), 'utf8'), CODEX_CFG);
  assert.equal(fs.readFileSync(join(home, '.gemini/config/mcp_config.json'), 'utf8'), AGY_CFG);
  assert.equal(fs.existsSync(join(home, '.gemini/config/sidecars/envoy-pair/sidecar.json')), false);
});

test('manual/prototype install is detected cleanly, preserved, and supports --pair-latest; partial config fails closed', async (t) => {
  const home = makeHome(t);
  const manualPanel = join(home, '.local/share/envoy-desktop/desktop/panel.mjs');
  fs.mkdirSync(join(manualPanel, '..'), { recursive: true });
  fs.writeFileSync(manualPanel, '// simulated manual panel\n');
  const codexManual = `${CODEX_CFG}\n[mcp_servers.agent_envoy_local]\ncommand = "node"\nargs = ["/opt/envoy/mcp.mjs", "codex"]\n`;
  const agyManual = JSON.stringify({
    keep: '{}',
    mcpServers: {
      original: { args: ['}'] },
      agent_envoy_local: { command: 'node', args: ['/opt/envoy/mcp.mjs', 'agy'] },
    },
  });
  const sidecarPath = join(home, '.gemini/config/sidecars/envoy-pair/sidecar.json');
  fs.mkdirSync(join(sidecarPath, '..'), { recursive: true });
  const sidecarManual = JSON.stringify({ command: 'node', args: [manualPanel] });
  fs.writeFileSync(join(home, '.codex/config.toml'), codexManual, { mode: 0o600 });
  fs.writeFileSync(join(home, '.gemini/config/mcp_config.json'), agyManual, { mode: 0o600 });
  fs.writeFileSync(sidecarPath, sidecarManual, { mode: 0o600 });

  const doc = await runCli(home, ['doctor', '--json']);
  assert.equal(doc.code, 0, doc.stdout + doc.stderr);
  assert.equal(doc.json.ok, true);
  assert.equal(doc.json.installMode, 'manual');

  const inst = await runCli(home, ['install', '--yes', '--json']);
  assert.equal(inst.code, 0, inst.stdout + inst.stderr);
  assert.equal(inst.json.status, 'ALREADY_CONFIGURED');
  assert.equal(inst.json.installMode, 'manual');

  const instPair = await runCli(home, ['install', '--yes', '--pair-latest', '--preview', 'off', '--json'],{ANTIGRAVITY_CONVERSATION_ID:A1});
  assert.equal(instPair.code, 0, instPair.stdout + instPair.stderr);
  assert.equal(instPair.json.status, 'ALREADY_CONFIGURED');
  assert.equal(instPair.json.installResult, 'MANUAL_EXISTING');
  assert.equal(instPair.json.pairing.status, 'STAGED');
  assert.equal(instPair.json.pairing.group.codex, C1);
  assert.equal(instPair.json.pairing.group.agy, A1);
  assert.equal(instPair.json.pairing.group.lead,'agy');
  assert.equal(instPair.json.pairing.group.peerAccess.localPreview, false);
  assert.equal(fs.readFileSync(join(home, '.codex/config.toml'), 'utf8'), codexManual);
  assert.equal(fs.readFileSync(join(home, '.gemini/config/mcp_config.json'), 'utf8'), agyManual);
  assert.equal(fs.readFileSync(sidecarPath, 'utf8'), sidecarManual);

  // Partial foreign Codex config fails closed with MCP_EXISTS.
  const partialCodex = makeHome(t);
  fs.appendFileSync(join(partialCodex, '.codex/config.toml'), '\n[mcp_servers.agent_envoy_local]\ncommand = "x"\nargs = []\n');
  const failCodex = await runCli(partialCodex, ['install', '--yes', '--json']);
  assert.equal(failCodex.code, 1);
  assert.equal(failCodex.json?.status, 'MCP_EXISTS');

  // Partial foreign sidecar fails closed with SIDECAR_EXISTS.
  const partialSide = makeHome(t);
  const sideDir = join(partialSide, '.gemini/config/sidecars/envoy-pair');
  fs.mkdirSync(sideDir, { recursive: true });
  fs.writeFileSync(join(sideDir, 'sidecar.json'), '{}');
  const failSide = await runCli(partialSide, ['install', '--yes', '--json']);
  assert.equal(failSide.code, 1);
  assert.equal(failSide.json?.status, 'SIDECAR_EXISTS');
});

test('offline status/chats/pair/pause/start, idempotency, title dedup, --codex self, and autoRestore', async (t) => {
  const home = makeHome(t, {
    codexRows: [
      [C1, 'Same Title', 300],
      [C2, 'Same Title', 200],
      [C3, 'same title', 100],
    ],
    agyRows: [
      [A1, 'Same AGY', 300],
      [A2, 'Same AGY', 200],
      [A3, 'Same AGY', 100],
    ],
  });
  const pairDir = join(home, '.local/state/envoy-pair');

  // Status on fresh home must NOT create envoy-pair directory or groups.json.
  const st0 = await runCli(home, ['status', '--json']);
  assert.equal(st0.code, 0, st0.stdout + st0.stderr);
  assert.equal(st0.json.panel, 'OFFLINE');
  assert.deepEqual(st0.json.groups, []);
  assert.equal(fs.existsSync(pairDir), false);

  const chats = await runCli(home, ['chats', '--limit', '2', '--json']);
  assert.equal(chats.code, 0, chats.stdout + chats.stderr);
  assert.equal(chats.json.codex.length, 2);
  assert.equal(chats.json.agy.length, 2);
  assert.equal(chats.json.codex[0].pairedGroup, null);
  assert.ok(chats.json.codex[0].context);

  const noSel = await runCli(home, ['pair', '--json']);
  assert.equal(noSel.code, 1);
  assert.equal(noSel.json?.status, 'SELECTOR_REQUIRED');

  const noSelf = await runCli(home, ['pair', '--codex', 'self', '--agy', A1, '--json'], { CODEX_THREAD_ID: '' });
  assert.equal(noSelf.code, 1);
  assert.equal(noSelf.json?.status, 'NO_SELF_THREAD');

  // Pair #1 and repeat idempotently.
  const p1 = await runCli(home, ['pair', '--latest', '--json']);
  assert.equal(p1.code, 0, p1.stdout + p1.stderr);
  assert.equal(p1.json.status, 'STAGED');
  assert.equal(p1.json.autoRestoreOnStart, true);
  assert.equal(p1.json.group.name, 'Same Title × Same AGY');
  assert.equal(p1.json.group.reverseEnabled, true);

  const p1Repeat = await runCli(home, ['pair', '--latest', '--json']);
  assert.equal(p1Repeat.code, 0, p1Repeat.stdout + p1Repeat.stderr);
  assert.equal(p1Repeat.json.status, 'STAGED');
  assert.equal(p1Repeat.json.group.id, p1.json.group.id);

  // Pair #2 via --codex self & --no-reverse & --no-start deduplicates title with (2).
  const p2 = await runCli(home, ['pair', '--codex', 'self', '--agy', A2, '--no-reverse', '--no-start', '--json'], {
    CODEX_THREAD_ID: C2,
  });
  assert.equal(p2.code, 0, p2.stdout + p2.stderr);
  assert.equal(p2.json.status, 'PAIRED_PAUSED');
  assert.equal(p2.json.autoRestoreOnStart, false);
  assert.equal(p2.json.group.reverseEnabled, false);
  assert.equal(p2.json.group.name, 'Same Title × Same AGY (2)');

  // Pair #3 explicitly with case-insensitive collision deduplicates with (3).
  // (Calling pair --latest here would idempotently re-select already-paired #1 C1 x A1.)
  const p3Idem = await runCli(home, ['pair', '--latest', '--json']);
  assert.equal(p3Idem.code, 0, p3Idem.stdout + p3Idem.stderr);
  assert.equal(p3Idem.json.status, 'STAGED');
  assert.equal(p3Idem.json.group.id, p1.json.group.id);

  const p3 = await runCli(home, ['pair', '--codex', C3, '--agy', A3, '--json']);
  assert.equal(p3.code, 0, p3.stdout + p3.stderr);
  assert.equal(p3.json.group.codex, C3);
  assert.equal(p3.json.group.agy, A3);
  assert.equal(p3.json.group.name, 'same title × Same AGY (3)');

  assert.deepEqual(p3.json.group.peerAccess, { localPreview: true, localRepo: false });
  const repeat = (...opts) => runCli(home, ['pair', '--codex', C3, '--agy', A3, ...opts, '--json']);
  assert.equal((await repeat('--no-preview')).json.group.peerAccess.localPreview, false);
  assert.equal((await repeat()).json.group.peerAccess.localPreview, false);
  assert.equal((await repeat('--preview')).json.group.peerAccess.localPreview, true);
  assert.equal((await repeat('--preview', 'off')).json.group.peerAccess.localPreview, false);

  // Offline pause / start toggles recent.
  const paused = await runCli(home, ['pause', p3.json.group.name, '--json']);
  assert.equal(paused.code, 0, paused.stdout + paused.stderr);
  assert.equal(paused.json.status, 'PAUSED_OFFLINE');
  assert.equal(paused.json.autoRestoreOnStart, false);

  const started = await runCli(home, ['start', p3.json.group.id, '--json']);
  assert.equal(started.code, 0, started.stdout + started.stderr);
  assert.equal(started.json.status, 'STAGED');
  assert.equal(started.json.autoRestoreOnStart, true);

  // Offline pair with --allow-local-preview --allow-local-repo and access toggle preserving recent.
  const accessOff = await runCli(home, ['access', p3.json.group.id, '--preview', 'on', '--repo', 'off', '--json']);
  assert.equal(accessOff.code, 0, accessOff.stdout + accessOff.stderr);
  assert.equal(accessOff.json.status, 'UPDATED_OFFLINE');
  assert.deepEqual(accessOff.json.group.peerAccess, { localPreview: true, localRepo: false });
  assert.equal(accessOff.json.group.autoRestoreQueued, true);
  const rawOfflineGroups = JSON.parse(fs.readFileSync(join(pairDir, 'groups.json'), 'utf8'));
  const g3Raw = rawOfflineGroups.groups.find((g) => g.id === p3.json.group.id);
  assert.equal(g3Raw.localPreview, true);
  assert.equal(Object.hasOwn(g3Raw, 'localRepo'), false);
  assert.ok(rawOfflineGroups.recent.includes(p3.json.group.id));

  // Existing pair called with --allow-local-repo enables it without clearing localPreview.
  const pairUpgrade = await runCli(home, ['pair', '--codex', C3, '--agy', A3, '--allow-local-repo', '--json']);
  assert.equal(pairUpgrade.code, 0, pairUpgrade.stdout + pairUpgrade.stderr);
  assert.deepEqual(pairUpgrade.json.group.peerAccess, { localPreview: true, localRepo: true });

  // Boot Desk + startupAutoRestore activates staged pairs with reverse enabled and pairCode.
  const list = () => ({
    codex: [C1, C2, C3].map((id, i) => ({ id, title: `C${i}`, busy: false })),
    agy: [A1, A2, A3].map((id, i) => ({ id, title: `A${i}`, busy: false })),
  });
  const noop = async () => true;
  const desk = new Desk(pairDir, list, noop, noop, noop, undefined, noop);
  const restored = startupAutoRestore(desk, {});
  assert.equal(restored.restored, 2);
  const activeGroups = desk.status().groups.filter((g) => g.active);
  assert.equal(activeGroups.length, 2);
  for (const g of activeGroups) {
    assert.equal(g.reverse.enabled, true);
    assert.match(g.pairCode, /^[a-f0-9]{8}$/);
  }
  const pausedGroup = desk.status().groups.find((g) => g.id === p2.json.group.id);
  assert.equal(pausedGroup.active, false);
  assert.equal(pausedGroup.reverse.enabled, false);
});

test('online status/pair/pause/start over Unix socket /admin while HTTP web rejects /admin', async (t) => {
  const home = makeHome(t);
  const inst = await runCli(home, ['install', '--yes', '--json']);
  assert.equal(inst.code, 0, inst.stdout + inst.stderr);
  const tx = JSON.parse(fs.readFileSync(join(home, '.local/state/envoy-install-v1/transaction.json'), 'utf8'));
  const dest = join(home, '.local/share/envoy-desktop-v1');
  const pairDir = join(home, '.local/state/envoy-pair');
  fs.mkdirSync(pairDir, { recursive: true, mode: 0o700 });
  const sockPath = join(pairDir, `bridge-${tx.id}.sock`);

  const { Desk: ManagedDesk } = await import(pathToFileURL(join(dest, 'desktop/desk.mjs')));
  const { servers: managedServers } = await import(pathToFileURL(join(dest, 'desktop/panel.mjs')));
  const noop = async () => true;
  const list = () => ({
    codex: [
      { id: C1, title: 'Live C1', busy: false },
      { id: C2, title: 'Live C2', busy: false },
    ],
    agy: [
      { id: A1, title: 'Live A1', busy: false },
      { id: A2, title: 'Live A2', busy: false },
    ],
  });
  const desk = new ManagedDesk(pairDir, list, noop, noop, noop, undefined, noop);
  const { web, rpc } = managedServers(desk, 0);
  web.listen(0, '127.0.0.1');
  await once(web, 'listening');
  rpc.listen(sockPath);
  await once(rpc, 'listening');
  t.after(() => {
    web.closeAllConnections();
    web.close();
    rpc.close();
    for (const p of desk.pairs.values()) {
      clearTimeout(p.timer);
      clearTimeout(p.reverse?.pending?.timer);
      p.internal?.clear?.();
    }
  });

  // Web HTTP server must reject /admin even with valid CSRF token, Host, and Origin.
  const origin = `http://127.0.0.1:${web.address().port}`;
  const html = await (await fetch(origin)).text();
  const csrf = html.match(/name="session" content="([a-f0-9]+)"/)[1];
  const noCsrf = await fetch(`${origin}/admin`, { method: 'POST' });
  assert.equal(noCsrf.status, 403);
  const withCsrf = await fetch(`${origin}/admin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, 'x-envoy-panel': csrf },
    body: JSON.stringify({ op: 'status', generation: tx.id }),
  });
  assert.equal(withCsrf.status, 404);

  // Unix socket /admin rejects wrong generation and bad op/group.
  const wrongGen = await unixPost(sockPath, '/admin', { op: 'status', generation: '000000000000' });
  assert.equal(wrongGen.statusCode, 409);
  assert.equal(wrongGen.data.status, 'RELOAD_REQUIRED');
  const badOp = await unixPost(sockPath, '/admin', { op: 'nope', generation: tx.id });
  assert.equal(badOp.statusCode, 409);
  assert.equal(badOp.data.status, 'BAD_ACTION');
  const badSet = await unixPost(sockPath, '/admin', { op: 'set', group: null, generation: tx.id });
  assert.equal(badSet.statusCode, 409);
  assert.equal(badSet.data.status, 'BAD_ACTION');

  // CLI online operations go through /admin cleanly.
  const st = await runCli(home, ['status', '--json']);
  assert.equal(st.code, 0, st.stdout + st.stderr);
  assert.equal(st.json.panel, 'ONLINE');
  assert.equal(st.json.panelUrl, 'http://127.0.0.1:48773/');
  assert.equal(st.json.groups.length, 0);

  const paired = await runCli(home, ['pair', '--latest', '--json']);
  assert.equal(paired.code, 0, paired.stdout + paired.stderr);
  assert.equal(paired.json.status, 'PAIRED_AND_ACTIVE');
  assert.equal(paired.json.panel, 'ONLINE');
  assert.equal(desk.status().groups.length, 1);
  assert.equal(desk.status().groups[0].active, true);
  assert.match(paired.json.group.pairCode, /^[a-f0-9]{8}$/);

  const repeat = await runCli(home, ['pair', '--latest', '--json']);
  assert.equal(repeat.code, 0, repeat.stdout + repeat.stderr);
  assert.equal(repeat.json.status, 'ALREADY_ACTIVE');

  const switchLead = (...args)=>runCli(home,['access',paired.json.group.id,'--lead','agy','--json',...args]);
  assert.equal((await switchLead('--dry-run')).json.group.lead,'agy');
  assert.equal(desk.status().groups[0].lead,'codex');
  assert.equal((await switchLead()).json.group.pairCode,paired.json.group.pairCode);
  assert.equal(desk.status().groups[0].lead,'agy');
  const staleRevision = desk.revision;
  const disable = await runCli(home, ['pair', '--latest', '--no-reverse', '--json']);
  assert.equal(disable.json.group.reverseEnabled, false);
  assert.equal(desk.registry.groups[0].reverse, false);
  for (const revision of [undefined, staleRevision]) {
    const denied = await unixPost(sockPath, '/admin', { op: 'set', generation: tx.id,
      group: { action: 'peer_access', id: paired.json.group.id, revision, localRepo: true } });
    assert.equal(denied.data.status, 'STALE_PANEL');
  }
  assert.equal(desk.status().groups[0].peerAccess.localRepo, false);
  const paused = await runCli(home, ['pause', paired.json.group.name, '--json']);
  assert.equal(paused.code, 0, paused.stdout + paused.stderr);
  assert.equal(paused.json.status, 'PAUSED');
  assert.equal(desk.status().groups[0].active, false);

  const started = await runCli(home, ['start', paired.json.group.id, '--json']);
  assert.equal(started.code, 0, started.stdout + started.stderr);
  assert.equal(started.json.status, 'STARTED');
  assert.equal(desk.status().groups[0].active, true);

  const closed = await runCli(home, ['access', paired.json.group.id, '--no-preview', '--json']);
  assert.equal(closed.json.group.peerAccess.localPreview, false);
  const again = await runCli(home, ['pair', '--codex', paired.json.group.codex, '--agy', paired.json.group.agy, '--json']);
  assert.equal(again.json.group.peerAccess.localPreview, false);
  const onlineAccess = await runCli(home, ['access', paired.json.group.id, '--preview', 'on', '--repo', 'off', '--json']);
  assert.equal(onlineAccess.code, 0, onlineAccess.stdout + onlineAccess.stderr);
  assert.equal(onlineAccess.json.status, 'UPDATED');
  assert.deepEqual(onlineAccess.json.group.peerAccess, { localPreview: true, localRepo: false });
  assert.deepEqual(desk.status().groups[0].peerAccess, { localPreview: true, localRepo: false });

  const onlinePairAccess = await runCli(home, [
    'pair',
    '--codex',
    C2,
    '--agy',
    A2,
    '--allow-local-preview',
    '--allow-local-repo',
    '--json',
  ]);
  assert.equal(onlinePairAccess.code, 0, onlinePairAccess.stdout + onlinePairAccess.stderr);
  assert.equal(onlinePairAccess.json.status, 'PAIRED_AND_ACTIVE');
  assert.deepEqual(onlinePairAccess.json.group.peerAccess, { localPreview: true, localRepo: true });
  const liveGroup2 = desk.status().groups.find((g) => g.id === onlinePairAccess.json.group.id);
  assert.deepEqual(liveGroup2.peerAccess, { localPreview: true, localRepo: true });
  assert.equal((await runCli(home, ['pause', liveGroup2.id, '--json'])).code, 0);
  const pausedPair = await runCli(home, ['pair', '--codex', C2, '--agy', A2, '--no-reverse', '--no-start', '--json']);
  assert.equal(pausedPair.json.group.active, false);
  assert.deepEqual(pausedPair.json.group.peerAccess, liveGroup2.peerAccess);
  assert.equal(desk.registry.groups[1].reverse, false);
});

test('pair --agy self and --auto auto-detect current Codex or Antigravity window with --preview/--repo shorthands', async (t) => {
  const home = makeHome(t);

  const missingAgy = await runCli(home, ['pair', '--codex', C1, '--agy', 'self', '--json'], {
    ANTIGRAVITY_CONVERSATION_ID: '',
  });
  assert.equal(missingAgy.code, 1);
  assert.equal(missingAgy.json?.status, 'NO_SELF_CHAT');

  // Inside Antigravity (--auto picks ANTIGRAVITY_CONVERSATION_ID=A2 + latest unpaired Codex C1).
  const autoAgy = await runCli(home, ['pair', '--auto', '--preview', '--json'], {
    CODEX_THREAD_ID: '',
    ANTIGRAVITY_CONVERSATION_ID: A2,
  });
  assert.equal(autoAgy.code, 0, autoAgy.stdout + autoAgy.stderr);
  assert.equal(autoAgy.json.status, 'STAGED');
  assert.equal(autoAgy.json.group.codex, C1);
  assert.equal(autoAgy.json.group.agy, A2);
  assert.equal(autoAgy.json.group.lead,'agy');
  assert.deepEqual(autoAgy.json.group.peerAccess, { localPreview: true, localRepo: false });

  // Inside Codex (--auto picks CODEX_THREAD_ID=C3 + latest unpaired AGY A1).
  const autoCodex = await runCli(home, ['pair', '--auto', '--repo', '--name', '自动绑定组', '--json'], {
    CODEX_THREAD_ID: C3,
    ANTIGRAVITY_CONVERSATION_ID: '',
  });
  assert.equal(autoCodex.code, 0, autoCodex.stdout + autoCodex.stderr);
  assert.equal(autoCodex.json.status, 'STAGED');
  assert.equal(autoCodex.json.group.name, '自动绑定组');
  assert.equal(autoCodex.json.group.codex, C3);
  assert.equal(autoCodex.json.group.agy, A1);
  assert.equal(autoCodex.json.group.lead,'codex');
  assert.deepEqual(autoCodex.json.group.peerAccess, { localPreview: true, localRepo: true });

  // Plain terminal (--auto falls back to latest unpaired Codex C2 + latest unpaired AGY A3).
  const autoPlain = await runCli(home, ['pair', '--auto', '--json'], {
    CODEX_THREAD_ID: '',
    ANTIGRAVITY_CONVERSATION_ID: '',
  });
  assert.equal(autoPlain.code, 0, autoPlain.stdout + autoPlain.stderr);
  assert.equal(autoPlain.json.group.codex, C2);
  assert.equal(autoPlain.json.group.agy, A3);
});

test('link-bin creates executable ~/.local/bin/envoy-pair shim, executes one-command bind, and protects unmanaged files', async (t) => {
  const home = makeHome(t);
  const binDir = join(home, '.local/bin');
  fs.mkdirSync(binDir, { recursive: true, mode: 0o755 });
  // Pre-seed an unmanaged agent-envoy file to prove link-bin never clobbers unrelated files.
  const customBin = join(binDir, 'agent-envoy');
  fs.writeFileSync(customBin, '#!/bin/sh\necho custom-user-tool\n', { mode: 0o755 });

  const linked = await runCli(home, ['link-bin', '--json']);
  assert.equal(linked.code, 0, linked.stdout + linked.stderr);
  assert.equal(linked.json.status, 'LINKED');
  assert.deepEqual(linked.json.shims.installed, ['envoy-pair']);
  assert.deepEqual(linked.json.shims.skipped, ['agent-envoy']);
  assert.equal(fs.readFileSync(customBin, 'utf8'), '#!/bin/sh\necho custom-user-tool\n');

  const pkgVersion = JSON.parse(fs.readFileSync(resolve('package.json'), 'utf8')).version;
  const pairBin = join(binDir, 'envoy-pair');
  const verRun = await execFileAsync(pairBin, ['--version'], {
    env: { PATH: process.env.PATH, HOME: home, TMPDIR: '/private/tmp' },
  });
  assert.equal(verRun.stdout.trim(), pkgVersion);

  const bindRun = await execFileAsync(pairBin, ['--preview', '--json'], {
    env: { PATH: process.env.PATH, HOME: home, TMPDIR: '/private/tmp', CODEX_THREAD_ID: C2 },
  });
  const bound = JSON.parse(bindRun.stdout);
  assert.equal(bound.ok, true);
  assert.equal(bound.status, 'STAGED');
  assert.equal(bound.group.codex, C2);
  assert.equal(bound.group.agy, A1);
  assert.deepEqual(bound.group.peerAccess, { localPreview: true, localRepo: false });
});

test('missing self never grants access to latest and single selectors respect the other host', async (t) => {
  const home = makeHome(t);
  const stale = C1.replace(/1$/, '9');
  for (const args of [['--auto'], ['--agy', A1], ['--auto', '--agy', A1]]) {
    const out = await runCli(home, ['pair', ...args, '--repo', '--json'], { CODEX_THREAD_ID: stale });
    assert.equal(out.json.status, 'NO_SELF_THREAD');
  }
  assert.equal(fs.existsSync(join(home, '.local/state/envoy-pair/groups.json')), false);
  const selected = await runCli(home, ['pair', '--codex', C2, '--json'], { ANTIGRAVITY_CONVERSATION_ID: A3 });
  assert.equal(selected.json.group.agy, A3);
  const repeat = await runCli(home, ['pair', '--codex', C2, '--agy', A3, '--no-reverse', '--no-start', '--json']);
  assert.equal(repeat.json.group.reverseEnabled, false);
  assert.equal((await runCli(home, ['status', '--json'])).json.groups[0].reverseEnabled, false);
});

test('panel lock before listen, socket timeout and connection reset all forbid offline grants', async (t) => {
  const home = makeHome(t);
  const group = (await runCli(home, ['pair', '--latest', '--json'])).json.group;
  const dir = join(home, '.local/state/envoy-pair');
  const file = join(dir, 'groups.json');
  const original = fs.readFileSync(file, 'utf8');
  const grant = () => runCli(home, ['access', group.id, '--repo', 'on', '--json']);
  const { Registry } = await import('./profiles.mjs');
  const panel = new Registry(dir, { panel: true });
  try {
    assert.equal((await grant()).json.status, 'REGISTRY_BUSY');
    const offline = new Registry(dir);
    assert.throws(() => offline.commit(offline.groups), /REGISTRY_BUSY/);
    assert.throws(() => new Registry(dir, { panel: true }), /REGISTRY_BUSY/);
  } finally { panel.lock.close(); }
  let reset = false;
  const server = http.createServer(req => { if (reset) req.destroy(); });
  server.listen(join(dir, 'bridge.sock'));
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  assert.equal((await grant()).json.status, 'PANEL_UNREACHABLE');
  reset = true;
  assert.equal((await grant()).json.status, 'PANEL_UNREACHABLE');
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

function seedHeldTask(dir, registry) {
  const { key } = JSON.parse(registry).groups[0];
  new Tasks(dir, key).use(db => {
    db.prepare("INSERT INTO jobs(id,room,sent,followup,state,created,changed) VALUES(?,?,1,0,'held',?,?)")
      .run(C3, A3, Date.now(), Date.now());
  });
}

test('desktop reload switches real workers, preserving host environment and active groups', async (t) => {
  const home = makeHome(t);
  const dir = join(home, 'isolated');
  const socket = join(dir, 'bridge.sock');
  const env = { ENVOY_PAIR_DIR: dir };
  const reload = () => runCli(home, ['reload', '--json'], env);
  assert.equal((await reload()).json.status, 'OFFLINE');
  for (const [codex, agy] of [[C1, A1], [C2, A2]]) {
    const staged = await runCli(home, ['pair', '--codex', codex, '--agy', agy, '--preview', '--no-reverse', '--json'], env);
    assert.equal(staged.json.status, 'STAGED', staged.stdout);
  }
  const registry = join(dir, 'groups.json');
  const saved = fs.readFileSync(registry, 'utf8');
  assert.ok(JSON.parse(saved).groups.every(g => g.reverse === false && g.localPreview));
  // Observe only synthetic values in the workers, without adding a diagnostic endpoint.
  const probe = join(home, 'probe.cjs');
  fs.writeFileSync(probe, `
    const { ENVOY_PANEL_WORKER, ANTIGRAVITY_LS_ADDRESS, ANTIGRAVITY_CSRF_TOKEN, HOME } = process.env;
    if (ENVOY_PANEL_WORKER === '1') require('node:fs').writeFileSync(HOME + '/' + process.pid,
      JSON.stringify([ANTIGRAVITY_LS_ADDRESS, ANTIGRAVITY_CSRF_TOKEN]));
  `);
  const panel = spawn(process.execPath, [resolve('desktop/panel.mjs')], {
    env: { ...env, HOME: home, PATH: process.env.PATH, ENVOY_PANEL_PORT: '0', ENVOY_NO_UPDATE_CHECK: '1', NODE_OPTIONS: '--require=' + probe,
      ANTIGRAVITY_LS_ADDRESS: 'synthetic.invalid', ANTIGRAVITY_CSRF_TOKEN: 'fixture' },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const exited = once(panel, 'exit');
  try {
    const status = async () => (await unixPost(socket, '/admin', { op: 'status' })).data;
    let before;
    for (let i = 0; i < 200 && panel.exitCode === null; i++) {
      try { before = await status(); break; }
      catch { await new Promise(resolve => setTimeout(resolve, 40)); }
    }
    assert.equal(before?.supervised, true);
    assert.ok(before.pid > 0 && before.pid !== panel.pid);
    assert.equal(fs.statSync(socket).mode & 0o777, 0o700);
    assert.equal(before.groups.filter(g => g.active).length, 2);
    const result = await reload();
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const after = await status();
    assert.notEqual(after.pid, before.pid);
    assert.deepEqual(result.json, { ok: true, status: 'RELOADED', previousVersion: before.appVersion,
      version: after.appVersion, activeGroups: 2, pid: after.pid });
    assert.ok(after.groups.every(g => g.active && g.peerAccess.localPreview));
    assert.equal(fs.readFileSync(registry, 'utf8'), saved);
    for (const { pid } of [before, after]) {
      assert.deepEqual(JSON.parse(fs.readFileSync(join(home, String(pid)))), ['synthetic.invalid', 'fixture']);
    }
    seedHeldTask(dir, saved);
    const blocked = await reload();
    assert.equal(blocked.json.status, 'RELOAD_BLOCKED');
    assert.match(blocked.json.message, /--force.*pair_code.*attachments/);
    assert.equal((await status()).pid, after.pid);
    const forced = await runCli(home, ['reload', '--force', '--json'], env);
    assert.equal(forced.json.status, 'RELOADED', forced.stdout);
    assert.notEqual(forced.json.pid, after.pid);
  } finally {
    panel.kill('SIGTERM');
    await exited;
  }
});

test('desktop reload gives one-time restart guidance for a standalone worker', async (t) => {
  const home = makeHome(t);
  const env = { ENVOY_DESKTOP_STATE_DIR: join(home, 'state'), ENVOY_NO_SUPERVISOR: '1', ENVOY_NO_UPDATE_CHECK: '1' };
  const panel = spawn(process.execPath, [resolve('desktop/panel.mjs')], {
    env: { HOME: home, PATH: process.env.PATH, ENVOY_PANEL_PORT: '0', ...env },
    stdio: 'inherit',
  });
  const exited = once(panel, 'exit');
  try {
    const socket = join(env.ENVOY_DESKTOP_STATE_DIR, 'bridge.sock');
    for (let i = 0; i < 200 && !fs.existsSync(socket) && panel.exitCode === null; i++) {
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    const result = await runCli(home, ['reload', '--json'], env);
    assert.equal(result.code, 1);
    assert.equal(result.json.status, 'NOT_SUPERVISED');
    assert.match(result.json.message, /Antigravity once/);
    const { data } = await unixPost(socket, '/admin', { op: 'status' });
    assert.equal(data.pid, panel.pid);
    assert.equal(data.supervised, false);
    const runtime = join(home, '.local/share/envoy-desktop/desktop');
    fs.mkdirSync(runtime, { recursive: true });
    fs.writeFileSync(join(runtime, 'panel.mjs'), 'old');
    const upgraded = await runCli(home, ['upgrade', '--yes', '--json'], env);
    assert.equal(upgraded.json.status, 'UPGRADED', upgraded.stdout);
    assert.equal(upgraded.json.reloaded, false);
    assert.equal(upgraded.json.reloadRequired, true);
    assert.match(upgraded.json.nextSteps[0], /Antigravity once/);
  } finally {
    panel.kill('SIGTERM');
    await exited;
  }
});

const target = JSON.parse(fs.readFileSync('package.json')).version;
const upgrade = (home, ...flags) => runCli(home, ['upgrade', '--yes', '--json', ...flags]);

test('upgrade requires an installation, explicit consent and a committed transaction', async t => {
  const home = makeHome(t);
  assert.equal((await upgrade(home)).json.status, 'NOT_INSTALLED');
  const runtime = join(home, '.local/share/envoy-desktop/desktop');
  fs.mkdirSync(runtime, { recursive: true });
  fs.writeFileSync(join(runtime, 'panel.mjs'), 'old');
  assert.equal((await runCli(home, ['upgrade', '--json'])).json.status, 'CONFIRMATION_REQUIRED');
  const store = join(home, '.local/state/envoy-install-v1');
  fs.mkdirSync(store, { recursive: true });
  fs.writeFileSync(join(store, 'transaction.json'), '{"phase":"installing"}');
  assert.equal((await upgrade(home)).json.status, 'RECOVERY_REQUIRED');
  assert.equal(fs.readFileSync(join(runtime, 'panel.mjs'), 'utf8'), 'old');
});

test('manual upgrade preserves custom files, registry, room history and unmanaged shims', async t => {
  const home = makeHome(t);
  const runtime = join(home, '.local/share/envoy-desktop');
  const state = join(home, '.local/state/envoy-pair');
  const bin = join(home, '.local/bin');
  for (const dir of [join(runtime, 'desktop'), state, bin]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const protectedFiles = [join(runtime, 'desktop/index.html'), join(runtime, 'desktop/local.mjs'),
    join(runtime, 'local.mjs'), join(state, 'groups.json'), join(state, 'tasks-a.sqlite'),
    join(state, 'room.json'), join(bin, 'agent-envoy')];
  for (const f of protectedFiles) fs.writeFileSync(f, 'custom');
  fs.writeFileSync(join(bin, 'envoy-pair'), '#!/bin/sh\n# envoy-managed-shim\n');
  fs.writeFileSync(join(runtime, 'desktop/panel.mjs'), 'old');
  const result = await upgrade(home);
  assert.equal(result.json.status, 'UPGRADED', result.stdout);
  assert.equal(result.json.reloaded, false);
  assert.match(result.json.nextSteps[0], /next/);
  assert.equal(fs.readFileSync(join(result.json.backup, 'desktop/panel.mjs'), 'utf8'), 'old');
  assert.match(fs.readFileSync(join(bin, 'envoy-pair'), 'utf8'), /dist\/cli.js/);
  for (const f of ['desktop/app.js', 'desktop/style.css', 'desktop/update-check.mjs', 'desktop/installer/manage.mjs'])
    assert.deepEqual(fs.readFileSync(join(runtime, f)), fs.readFileSync(f));
  const app = join(runtime, 'desktop/app.js');
  fs.writeFileSync(app, 'modified');
  assert.equal((await upgrade(home)).json.status, 'UP_TO_DATE');
  assert.equal(fs.readFileSync(app, 'utf8'), 'modified');
  assert.equal((await upgrade(home, '--force')).json.status, 'UPGRADED');
  assert.deepEqual(fs.readFileSync(app), fs.readFileSync('desktop/app.js'));
  for (const f of protectedFiles) assert.equal(fs.readFileSync(f, 'utf8'), 'custom');
});

test('managed upgrade reloads actual installed worker, retains generation and active group', async t => {
  const home = makeHome(t);
  const runtime = join(home, '.local/share/envoy-desktop-v1');
  const state = join(home, '.local/state/envoy-pair');
  const install = () => runCli(home, ['install', '--yes', '--json']);
  assert.equal((await install()).json.status, 'INSTALLED');
  const generation = fs.readFileSync(join(runtime, 'READY'), 'utf8');
  const socket = join(state, 'bridge-' + generation + '.sock');
  const status = async () => (await unixPost(socket, '/admin', { op: 'status', generation })).data;
  for (const name of ['package.json', 'dist/server.js']) {
    const file = join(runtime, name);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(target, '0.2.9'));
  }
  const staged = await runCli(home, ['pair', '--codex', C1, '--agy', A1, '--no-reverse', '--json']);
  assert.equal(staged.json.status, 'STAGED', staged.stdout);
  const registry = join(state, 'groups.json');
  const saved = fs.readFileSync(registry);
  const child = spawn(process.execPath, [join(runtime, 'desktop/panel.mjs')], {
    env: { HOME: home, PATH: process.env.PATH, ENVOY_PANEL_PORT: '0', ENVOY_NO_UPDATE_CHECK: '1' },
    stdio: 'inherit',
  });
  const exited = once(child, 'exit');
  try {
    for (let i = 0; i < 200 && !fs.existsSync(socket) && child.exitCode === null; i++)
      await new Promise(resolve => setTimeout(resolve, 40));
    const previous = await status();
    assert.equal(previous.appVersion, '0.2.9');
    seedHeldTask(state, saved);
    const blocked = await upgrade(home);
    assert.equal(blocked.json.status, 'UPGRADED', blocked.stdout);
    assert.equal(blocked.json.reloadError, 'RELOAD_BLOCKED');
    assert.equal(blocked.json.reloadRequired, true);
    assert.equal(blocked.json.reloaded, false);
    assert.match(blocked.json.nextSteps.join(' '), /Files upgraded.*deferred.*desktop reload.*--force/);
    assert.ok(fs.existsSync(blocked.json.backup));
    assert.equal(JSON.parse(fs.readFileSync(join(runtime, 'package.json'))).version, target);
    assert.equal((await status()).pid, previous.pid);
    const result = await upgrade(home, '--force');
    assert.equal(result.json.status, 'UPGRADED', result.stdout);
    assert.equal(result.json.reloaded, true, result.stdout);
    assert.equal(result.json.previousVersion, target);
    assert.equal(result.json.version, target);
    assert.equal(result.json.activeGroups, 1);
    const live = await status();
    assert.notEqual(previous.pid, live.pid);
    assert.equal(live.appVersion, target);
    assert.equal(live.groups[0].active, true);
    assert.deepEqual(fs.readFileSync(registry), saved);
    const deferred = await execFileAsync(join(home, '.local/bin/agent-envoy'),
      ['desktop', 'upgrade', '--yes', '--force', '--no-reload', '--json'],
      { env: { HOME: home, PATH: process.env.PATH, ENVOY_PANEL_PORT: '0' } });
    assert.equal(JSON.parse(deferred.stdout).reloadRequired, true);
    assert.equal((await status()).pid, live.pid);
  } finally {
    child.kill('SIGTERM');
    await exited;
  }
  assert.equal((await install()).json.status, 'UNCHANGED');
  assert.equal((await runCli(home, ['uninstall', '--yes', '--json'])).json.status, 'REMOVED');
});

test('status and doctor show cached releases without trusting stored commands', async t => {
  const home = makeHome(t);
  const dir = join(home, '.local/state/envoy-pair');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(join(dir, 'update-check.json'), JSON.stringify({
    checkedAt: Date.now(), latestVersion: '9.0.0', upgradeCommand: 'unsafe',
    releaseUrl: 'https://github.com/Chamberlain1008/agent-envoy/releases/tag/v9.0.0',
  }));
  for (const command of ['doctor', 'status']) {
    const result = await runCli(home, [command, '--json']);
    assert.equal(result.json.update.latestVersion, '9.0.0');
    assert.match(result.json.update.upgradeCommand, /^npx -y github:/);
    assert.match((await runCli(home, [command])).stdout.trim().split('\n').at(-1), /Update available: .* -> v9.0.0/);
    assert.equal((await runCli(home, [command, '--json'], { ENVOY_NO_UPDATE_CHECK: '1' })).json.update, undefined);
  }
});


test('failed file replacement restores earlier runtime entries in reverse order', async t => {
  const { manager } = await import('./installer/manage.mjs');
  const home = makeHome(t);
  const runtime = join(home, '.local/share/envoy-desktop');
  const stage = join(home, 'stage');
  const panel = join(runtime, 'desktop/panel.mjs');
  fs.mkdirSync(join(runtime, 'desktop'), { recursive: true });
  fs.mkdirSync(join(stage, 'payload/desktop'), { recursive: true });
  fs.writeFileSync(panel, 'old');
  fs.writeFileSync(join(stage, 'payload/desktop/panel.mjs'), 'new');
  fs.writeFileSync(join(stage, 'payload/desktop/app.js'), 'new');
  // The missing staged dist directory forces a failure after the desktop files move.
  assert.throws(() => manager(home, stage).upgrade(runtime, null), /ENOENT/);
  assert.equal(fs.readFileSync(panel, 'utf8'), 'old');
  assert.equal(fs.existsSync(join(runtime, 'desktop/app.js')), false);
});

test('member CLI edits only the selected live group, validates exact IDs and preserves noops', async t => {
  const home = makeHome(t), dir = join(home, '.local/state/envoy-pair');
  const { catalog } = await import('./catalog.mjs');
  const desk = new Desk(dir, () => catalog(home), undefined, undefined, undefined, undefined, undefined, undefined, {panel:true});
  const create = (name, codex, agy) => desk.set({action:'create', name, codex, agy, revision:desk.revision,
    localPreview:false, localRepo:true, start:true}).selected;
  const a = create('Group', C1, A1), b = create('Second', C2, A2);
  const first = desk.pairs.get(a), other = desk.pairs.get(b), rev = other.revision;
  const cli = async (...args) => (await runCli(home, [...args, '--json'])).json;
  const replace = (...args) => cli('pair','replace','--group',a,'--side','agy','--chat',A3,'--old-main-as-helper',...args);
  assert.equal((await replace()).status, 'REGISTRY_BUSY');
  const {rpc} = servers(desk, 0);
  rpc.listen(join(dir, 'bridge.sock')); await once(rpc,'listening');
  t.after(async () => {rpc.close();await desk.close()});
  const original = fs.readFileSync(desk.registry.file, 'utf8');
  // A current panel rejects duplicate names at creation. Simulate an ambiguous snapshot.
  other.pair.name = 'GROUP';
  assert.equal((await cli('helper','list','--group','group')).status,'AMBIGUOUS_GROUP');
  other.pair.name = 'Second';
  assert.equal((await cli('helper','list','--group','none')).status,'BAD_GROUP');
  for (const [id, status] of [[A1,'CHAT_IN_USE'],[A2,'CHAT_IN_USE'],['latest','BAD_MEMBER'],[A3.replace(/3$/,'9'),'STALE_CHAT']]) {
    assert.equal((await cli('helper','add','--group',a,'--side','agy','--chat',id)).status,status);
  }
  first.busy = true;
  assert.equal((await replace('--dry-run')).status,'BUSY');
  first.busy = false;
  first.receipts.entries.set('late',{expires:Date.now()+60000});
  assert.deepEqual((await replace('--dry-run')).blockers,['late']);
  assert.equal((await replace()).status,'UNFINISHED_TASKS');
  first.receipts.entries.clear();
  const preview = await replace('--dry-run');
  assert.ok(preview.keyRotated && preview.activeAfter && !preview.applied);
  assert.deepEqual(preview.after.helpers.agy,[A1]);
  assert.deepEqual(preview.before.peerAccess,{localPreview:false,localRepo:true});
  assert.deepEqual(preview.after.peerAccess,{localPreview:true,localRepo:false});
  assert.equal(fs.readFileSync(desk.registry.file,'utf8'),original);
  assert.equal(desk.pairs.get(a),first);
  const change = await replace();
  assert.deepEqual(change.after,preview.after);
  const current = desk.pairs.get(a);
  assert.ok(current.active && !first.active);
  assert.notEqual(current.pair.key,first.pair.key);
  assert.ok(!JSON.stringify(change).includes(current.pair.key));
  const generation = desk.registry.generation, session = current.revision;
  const again = await replace('--repo','on','--no-start');
  assert.ok(again.ok && !again.changed && again.noop && !again.keyRotated);
  assert.equal(desk.registry.generation,generation);
  assert.equal(current.revision,session);
  assert.deepEqual((await cli('helper','list','--group',a)).after.helpers.agy,[A1]);
  const remove = () => cli('helper','remove','--group',a,'--side','agy','--chat',A1,'--no-start');
  assert.equal((await remove()).activeAfter,false);
  assert.equal((await remove()).noop,true);
  assert.ok(!desk.registry.recent.includes(a));
  assert.equal(desk.pairs.get(b),other);
  assert.ok(other.active);
  assert.equal(other.revision,rev);
});

test('offline membership previews, journal guard, overrides, readiness and old admin refusal', async t => {
  const home = makeHome(t), dir = join(home,'.local/state/envoy-pair');
  const cli = async (...args) => (await runCli(home,[...args,'--json'])).json;
  await cli('pair','--codex',C1,'--agy',A1,'--name','A');
  const file = join(dir,'groups.json'), read = () => fs.readFileSync(file,'utf8');
  const original = read(), key = JSON.parse(original).groups[0].key;
  const add = (...args) => cli('helper','add','--group','A','--side','codex','--chat',C2,...args);
  const old = http.createServer((req,res) => res.writeHead(409).end(JSON.stringify({isError:true,status:'BAD_ACTION'})));
  old.listen(join(dir,'bridge.sock')); await once(old,'listening');
  try { assert.equal((await add()).status,'RELOAD_REQUIRED'); }
  finally { old.close(); }
  assert.equal((await add('--dry-run')).helperReadiness.configured,false);
  assert.equal(read(),original);
  const saved = await add();
  assert.equal(saved.helperReadiness.configured,true);
  assert.match(saved.helperReadiness.nextStep,/Codex.*agent_envoy_local/);
  assert.equal((await add()).noop,true);
  for (const command of ['doctor','status']) {
    const state = (await cli(command)).helperReadiness;
    assert.equal(state.helpersSaved,true);
    assert.equal(state.clientToolsLoaded,'unknown');
    assert.equal(state.roundTripVerified,'unverified');
  }
  const db = new DatabaseSync(join(home,'.gemini/antigravity/conversation_summaries.db'));
  db.prepare('UPDATE conversation_summaries SET killed=1 WHERE conversation_id=?').run(A3);
  db.close();
  const replace = chat => cli('pair','replace','--group','A','--side','agy','--chat',chat,'--no-preview','--repo','on','--no-reverse');
  assert.equal((await replace(A3)).status,'STALE_CHAT');
  const { Tasks } = await import('./tasks.mjs');
  const tasks = new Tasks(dir,key);
  tasks.add({roomUri:'envoy://local/rm_'+'f'.repeat(24),round:1},{});
  assert.equal((await replace(A2)).status,'UNFINISHED_TASKS');
  tasks.move(tasks.rows()[0],'cancelled');
  const result = await replace(A2);
  assert.deepEqual(result.after.peerAccess,{localPreview:false,localRepo:true});
  assert.equal(result.after.reverse,false);
  assert.equal(result.autoRestoreAfter,true);
  assert.notEqual(JSON.parse(read()).groups[0].key,key);
});

for (const online of [true, false]) test(`remove stale helpers and repeat safely (${online ? 'online' : 'offline'})`, async t => {
  const home = makeHome(t), dir = join(home,'.local/state/envoy-pair');
  const { catalog } = await import('./catalog.mjs');
  const desk = new Desk(dir, () => catalog(home), undefined, undefined, undefined, undefined, undefined, undefined, {panel:true});
  const group = desk.set({action:'create', name:'A', codex:C1, agy:A1, helpers:{codex:[C2,C3],agy:[A2]},
    revision:desk.revision, start:true}).selected;
  const db = new DatabaseSync(join(home,'.codex/state_5.sqlite'));
  db.prepare('UPDATE threads SET archived=1 WHERE id=?').run(C2);
  db.prepare('DELETE FROM threads WHERE id=?').run(C3);
  db.close();
  const agy = new DatabaseSync(join(home,'.gemini/antigravity/conversation_summaries.db'));
  agy.prepare('UPDATE conversation_summaries SET killed=1 WHERE conversation_id=?').run(A2);
  agy.close();
  if (online) {
    const {rpc} = servers(desk, 0);
    rpc.listen(join(dir,'bridge.sock')); await once(rpc,'listening');
    t.after(async () => {rpc.close();await desk.close()});
  } else await desk.close();
  const remove = async (side, chat, ...args) => (await runCli(home,
    ['helper','remove','--group',group,'--side',side,'--chat',chat,'--json',...args])).json;
  const read = () => fs.readFileSync(desk.registry.file,'utf8');
  assert.equal((await remove('codex',C1)).status,'CHAT_IN_USE');
  assert.equal((await remove('codex','latest')).status,'BAD_MEMBER');
  for (const [side,chat] of [['codex',C2],['codex',C3],['agy',A2]]) {
    const original = read();
    const preview = await remove(side,chat,'--dry-run');
    assert.equal(preview.status,'PREVIEW');
    assert.ok(preview.before.helpers[side].includes(chat) && !preview.after.helpers[side].includes(chat));
    assert.equal(read(),original);
    const change = await remove(side,chat);
    assert.ok(change.applied && !change.keyRotated);
    assert.deepEqual(change.after,preview.after);
    const saved = read();
    const repeat = await remove(side,chat);
    assert.ok(repeat.ok && repeat.noop && !repeat.changed);
    assert.equal(repeat.status,'UNCHANGED');
    assert.equal(read(),saved);
  }
});

for(const online of [true,false])test('delegate CLI one-way, scoped and non-disruptive '+(online?'online':'offline'),async t=>{
  const home=makeHome(t),dir=join(home,'.local/state/envoy-pair');
  const {catalog}=await import('./catalog.mjs');
  const desk=new Desk(dir,()=>catalog(home),undefined,undefined,undefined,undefined,undefined,undefined,{panel:true});
  const create=(name,codex,agy)=>desk.set({action:'create',revision:desk.revision,name,codex,agy,start:true,localRepo:true}).selected;
  const a=create('Alpha',C1,A1),b=create('Beta',C2,A2);
  const cli=async(...args)=>(await runCli(home,[...args,'--json'])).json;
  const edit=(action,...args)=>cli('delegate',action,'--from','Alpha','--to',b,...args);
  const original=fs.readFileSync(desk.registry.file,'utf8');
  assert.equal((await edit('allow')).status,'REGISTRY_BUSY');
  const before=desk.status().groups.map(g=>g.pairCode);
  if(online){
    const {rpc}=servers(desk,0);
    rpc.listen(join(dir,'bridge.sock'));await once(rpc,'listening');
    t.after(async()=>{rpc.close();await desk.close()});
    desk.pairs.get(b).pair.name='ALPHA';
    assert.equal((await edit('allow')).status,'AMBIGUOUS_GROUP');
    desk.pairs.get(b).pair.name='Beta';
  }else await desk.close();
  assert.equal((await cli('delegate','allow','--from',a,'--to','Alpha')).status,'BAD_GROUP');
  assert.equal((await cli('delegate','allow','--from',a,'--to','missing')).status,'BAD_GROUP');
  assert.equal((await edit('allow','--dry-run')).applied,false);
  assert.equal(fs.readFileSync(desk.registry.file,'utf8'),original);
  const result=await edit('allow');
  assert.equal(result.applied,true);
  assert.equal(result.delegateReadiness.clientToolsLoaded,'unknown');
  assert.equal((await edit('allow')).noop,true);
  for(const command of ['status','doctor'])assert.equal((await cli(command)).delegateReadiness.configured,true);
  assert.deepEqual((await cli('delegate','list','--group','Beta')).delegates,[{from:a,to:b}]);
  assert.equal((await edit('revoke','--dry-run')).applied,false);
  assert.equal((await edit('revoke')).applied,true);
  assert.equal((await edit('revoke')).noop,true);
  assert.deepEqual((await cli('delegate','list')).delegates,[]);
  assert.deepEqual(JSON.parse(fs.readFileSync(desk.registry.file)).groups,JSON.parse(original).groups);
  if(online)assert.deepEqual(desk.status().groups.map(g=>g.pairCode),before);
});

test('install and status surface panelUrl in JSON, text output and nextSteps', async (t) => {
  const home = makeHome(t);
  const offlineJson = await runCli(home, ['status', '--json']);
  assert.equal(offlineJson.code, 0, offlineJson.stdout + offlineJson.stderr);
  assert.equal(offlineJson.json.panelUrl, 'http://127.0.0.1:48773/');

  const offlineText = await runCli(home, ['status']);
  assert.equal(offlineText.code, 0, offlineText.stdout + offlineText.stderr);
  assert.match(offlineText.stdout, /^Panel URL: http:\/\/127\.0\.0\.1:48773\/$/m);

  const customJson = await runCli(home, ['status', '--json'], { ENVOY_PANEL_PORT: '49123' });
  assert.equal(customJson.code, 0, customJson.stdout + customJson.stderr);
  assert.equal(customJson.json.panelUrl, 'http://127.0.0.1:49123/');

  const customText = await runCli(home, ['status'], { ENVOY_PANEL_PORT: '49123' });
  assert.equal(customText.code, 0, customText.stdout + customText.stderr);
  assert.match(customText.stdout, /^Panel URL: http:\/\/127\.0\.0\.1:49123\/$/m);

  const inst = await runCli(home, ['install', '--yes', '--json']);
  assert.equal(inst.code, 0, inst.stdout + inst.stderr);
  assert.equal(inst.json.panelUrl, 'http://127.0.0.1:48773/');
  assert.ok(inst.json.nextSteps.some((s) => s.includes('http://127.0.0.1:48773/')));

  const instText = await runCli(home, ['install', '--yes']);
  assert.equal(instText.code, 0, instText.stdout + instText.stderr);
  assert.match(instText.stdout, /^Panel URL: http:\/\/127\.0\.0\.1:48773\/$/m);
  assert.match(instText.stdout, /http:\/\/127\.0\.0\.1:48773\/.*task queues/);

  // Manual install path also returns panelUrl and dashboard guidance.
  const manualHome = makeHome(t);
  const manualPanel = join(manualHome, '.local/share/envoy-desktop/desktop/panel.mjs');
  fs.mkdirSync(join(manualPanel, '..'), { recursive: true });
  fs.writeFileSync(manualPanel, '// simulated manual panel\n');
  fs.writeFileSync(
    join(manualHome, '.codex/config.toml'),
    `${CODEX_CFG}\n[mcp_servers.agent_envoy_local]\ncommand = "node"\nargs = ["/opt/envoy/mcp.mjs", "codex"]\n`,
    { mode: 0o600 }
  );
  fs.writeFileSync(
    join(manualHome, '.gemini/config/mcp_config.json'),
    JSON.stringify({ mcpServers: { agent_envoy_local: { command: 'node', args: ['/opt/envoy/mcp.mjs', 'agy'] } } }),
    { mode: 0o600 }
  );
  const sidecarPath = join(manualHome, '.gemini/config/sidecars/envoy-pair/sidecar.json');
  fs.mkdirSync(join(sidecarPath, '..'), { recursive: true });
  fs.writeFileSync(sidecarPath, JSON.stringify({ command: 'node', args: [manualPanel] }), { mode: 0o600 });

  const manualInst = await runCli(manualHome, ['install', '--yes', '--json']);
  assert.equal(manualInst.code, 0, manualInst.stdout + manualInst.stderr);
  assert.equal(manualInst.json.status, 'ALREADY_CONFIGURED');
  assert.equal(manualInst.json.panelUrl, 'http://127.0.0.1:48773/');
  assert.ok(manualInst.json.nextSteps.some((s) => s.includes('http://127.0.0.1:48773/')));

  const manualText = await runCli(manualHome, ['install', '--yes']);
  assert.equal(manualText.code, 0, manualText.stdout + manualText.stderr);
  assert.match(manualText.stdout, /^Panel URL: http:\/\/127\.0\.0\.1:48773\/$/m);
});

test('Codex helper opens an own-main receipt route with redacted counts',async t=>{
  const home=makeHome(t),dir=join(home,'.local/state/envoy-pair');
  const {catalog}=await import('./catalog.mjs');
  const desk=new Desk(dir,()=>catalog(home),undefined,undefined,undefined,undefined,undefined,undefined,
    {panel:true,enqueueDelegate:async()=>true});
  const group=desk.set({action:'create',revision:desk.revision,name:'Alpha',codex:C1,agy:A1,start:true}).selected;
  const {rpc}=servers(desk,0);
  t.after(async()=>{rpc.close();await desk.close()});
  rpc.listen(join(dir,'bridge.sock'));await once(rpc,'listening');
  const add=await runCli(home,['helper','add','--group',group,'--side','codex','--chat',C2,'--json']);
  assert.equal(add.json.delegateReadiness.configured,true);
  assert.match(add.json.receipt,/deliver/);
  await desk.handle({role:'codex',id:C2,op:'delegate',action:'deliver',topic:'private topic',content:'private result'});
  for(const command of [['delegate','list'],['status'],['doctor']]){
    const {json,stdout}=await runCli(home,[...command,'--json']);
    assert.equal(json.delegateReadiness.configured,true);
    assert.equal(json.deliverTargets[0].relation,'own_main');
    assert.equal(json.helperReceipts[0].active,true);
    assert.equal(json.helperReceipts[0].pending,1);
    assert.doesNotMatch(stdout,/private topic|private result/);
    assert.match((await runCli(home,command)).stdout,/helper #.* → Alpha Main · online · pending receipts 1/);
  }
});

test('approve only via online admin, dry run, URI, locked round, list and revoke',async t=>{
  const home=makeHome(t),dir=join(home,'.local/state/envoy-pair');
  const cli=async(...args)=>(await runCli(home,['approve',...args,'--json'])).json;
  assert.equal((await cli('list')).status,'PANEL_OFFLINE');
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const wakes=[],fake=async()=>true;
  const desk=new Desk(dir,()=>({codex:[{id:C1}],agy:[{id:A1}]}),fake,fake,fake,undefined,fake,undefined,
    {enqueueApproval:async(...args)=>{wakes.push(args);return true}});
  desk.set({action:'create',revision:desk.revision,name:'demo',codex:C1,agy:A1,start:true});
  const {rpc}=servers(desk,0);
  rpc.listen(join(dir,'bridge.sock'));await once(rpc,'listening');
  t.after(()=>{rpc.close();return desk.close()});
  const {roomUri}=await desk.handle({role:'agy',id:A1,op:'open',topic:'example',content:'private body'});
  assert.equal((await cli(roomUri,'--round','2')).status,'ROUND_MISMATCH');
  assert.equal((await cli(roomUri,'--dry-run','--group','demo')).status,'DRY_RUN');
  assert.equal(wakes.length,0);
  const grant=await cli(roomUri,'--round','1','--scope','limited scope');
  assert.equal(grant.status,'APPROVED');
  assert.deepEqual(wakes,[[C1,grant.ticket]]);
  const list=await cli('list');
  assert.equal(list.rooms[0].approvalState,'pending');
  assert.equal(list.approvals[0].id,grant.id);
  assert.notEqual(grant.id,grant.ticket);
  assert.ok(!JSON.stringify(list).includes(grant.ticket));
  assert.ok(!('ticket' in list.approvals[0]));
  assert.doesNotMatch(JSON.stringify(list),/private body|limited scope/);
  assert.equal((await cli('revoke',list.rooms[0].roomId)).status,'REVOKED');
  assert.equal((await cli('list')).approvals.length,0);

  await runCli(home,['access','demo','--lead','agy','--json']);
  const agy=args=>desk.handle({role:'agy',id:A1,...args});
  const codex=args=>desk.handle({role:'codex',id:C1,...args});
  assert.equal((await agy({op:'doctor'})).seatRole,'lead');
  const request=await handoff({topic:'draft',content:'local edits',max_rounds:4},agy,'agy');
  const approval=await cli(request.roomUri,'--round','1');
  assert.equal(approval.status,'APPROVED');
  const claim=await codex({op:'review',ticket:approval.ticket});
  assert.equal(claim.status,'APPROVED_LOCAL_DEV');
  assert.equal((await codex({op:'send',room_uri:request.roomUri,expected_round:1,
    mode:'done',next_turn:'done',content:'completed'})).status,'SENT');
  assert.equal((await agy({op:'read',room_uri:request.roomUri})).messages.at(-1).body,'completed');
  assert.equal((await codex({op:'review',ticket:approval.ticket})).status,'APPROVAL_USED');
});

test('lead selection, reuse, override, dry-run and status across CLI entry points',async t=>{
  const home=makeHome(t);
  const alias=async(env,...args)=>JSON.parse((await execFileAsync(process.execPath,[CLI_ENTRY,...args,'--json'],
    {env:{HOME:home,PATH:process.env.PATH,ENVOY_PANEL_PORT:'0',ENVOY_CLI_ALIAS:'envoy-pair',...env}})).stdout);
  const first=await alias({ANTIGRAVITY_CONVERSATION_ID:A1});
  assert.equal(first.group.lead,'agy');
  const {id}=first.group;
  const cli=async(...args)=>(await runCli(home,[...args,'--json'])).json;
  assert.equal((await cli('pair','--codex',C1,'--agy',A1)).group.lead,'agy');
  assert.equal((await cli('access',id,'--lead','codex','--dry-run')).group.lead,'codex');
  assert.equal((await cli('status')).groups[0].lead,'agy');
  assert.equal((await cli('doctor')).groupLeads[0].lead,'agy');
  assert.equal((await cli('access',id,'--lead','bad')).status,'BAD_LEAD');
  assert.equal((await cli('pair','--codex',C1,'--agy',A1,'--lead','codex')).group.lead,'codex');
  assert.equal((await cli('access',id,'--lead','agy','--repo','on')).group.lead,'agy');
  assert.equal((await cli('access',id,'--lead','codex')).group.lead,'codex');
  assert.equal((await alias({CODEX_THREAD_ID:C2})).group.lead,'codex');
  assert.equal((await alias({CODEX_THREAD_ID:C3},'--lead','agy')).group.lead,'agy');
});
