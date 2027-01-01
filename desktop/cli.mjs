import { normalizePeerAccess } from './access.mjs';
import { PACKAGE_VERSION } from '../dist/server.js';
import { compareSemver, readUpdateCache, updateNotice } from './update-check.mjs';
import fs from 'node:fs';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const RUNTIME_DESKTOP_FILES = [
  'access.mjs',
  'approvals.mjs',
  'analytics.mjs',
  'app.js',
  'catalog.mjs',
  'cli.mjs',
  'client.mjs',
  'codex-queue.mjs',
  'codex.mjs',
  'consult.mjs',
  'delegates.mjs',
  'context-cost.mjs',
  'deployment.mjs',
  'desk.mjs',
  'files.mjs',
  'handoff.mjs',
  'image-source.mjs',
  'images.mjs',
  'incremental.mjs',
  'index.html',
  'lean.mjs',
  'limits.mjs',
  'mcp.mjs',
  'pair.mjs',
  'panel.mjs',
  'preview.mjs',
  'profiles.mjs',
  'quick.mjs',
  'receipts.mjs',
  'reverse.mjs',
  'room-stats.mjs',
  'stall.mjs',
  'style.css',
  'tasks.mjs',
  'turn.mjs',
  'ui.mjs',
  'update-check.mjs',
  'view.mjs',
  'README.md',
];

const SKIP_MODULES = new Set([
  '.bin',
  '.cache',
  '.package-lock.json',
  '.DS_Store',
  'typescript',
  '@types',
  'undici-types',
  'agent-envoy',
  'lark-agent-envoy',
]);

const UUID_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const TX_ID_RE = /^[a-f0-9]{12}$/;
const CODEX_CONFIG_REL = '.codex/config.toml';
const AGY_CONFIG_REL = '.gemini/config/mcp_config.json';
const SIDECAR_CONFIG_REL = '.gemini/config/sidecars/envoy-pair/sidecar.json';
const MANUAL_PANEL_REL = '.local/share/envoy-desktop/desktop/panel.mjs';
const MANAGED_DEST_REL = '.local/share/envoy-desktop-v1';
const INSTALL_STATE_REL = '.local/state/envoy-install-v1';
const PAIR_STATE_REL = '.local/state/envoy-pair';
const MCP_KEY = 'agent_envoy_local';
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MIN_DISK_BYTES = 120 * 1024 * 1024;
const MAX_SOCKET_PATH_BYTES = 104;

const here = fileURLToPath(new URL('.', import.meta.url));
const pkgRoot = resolve(here, '..');

class CliError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

const errCode = (e) => {
  if (e instanceof CliError && /^[A-Z][A-Z0-9_]{2,64}$/.test(e.code)) return e.code;
  if (typeof e?.message === 'string' && /^[A-Z][A-Z0-9_]{2,64}$/.test(e.message)) return e.message;
  if (typeof e?.code === 'string' && /^[A-Z][A-Z0-9_]{2,64}$/.test(e.code)) return e.code;
  return 'CHECK_FORMAT_OR_PERMISSIONS';
};

const eqId = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const statSafe = (p) => fs.lstatSync(p, { throwIfNoEntry: false });
const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));

function helpText() {
  return `agent-envoy desktop <subcommand> [options]

macOS Desktop dual-window edition (Codex <-> Antigravity).
Requires macOS, non-root user, default HOME, and Node.js >= 22.13.

Subcommands:
  approve <room_id|envoy://local/...> [--group <id|name>] [--round <n>] [--scope <text>] [--ttl <5..60>] [--dry-run] [--json]
  approve list [--group <id|name>] [--json]
  approve revoke <room_id|approval_id> [--json]
      Owner only. One local development turn, 30 minutes by default. Never push, merge or publish.
  doctor [--json]
      Check SQLite catalog counts, agentapi, disk, socket length, install mode, and panel status.
  install [--yes] [--pair-latest] [--lead codex|agy] [--name <name>] [--no-reverse] [--allow-local-preview|--preview [on|off]|--no-preview] [--allow-local-repo|--repo] [--json]
      Install or verify the managed v1 desktop runtime and ~/.local/bin short commands (never clobbers manual installs).
  link-bin [--json]
      Install or refresh ~/.local/bin/agent-envoy and ~/.local/bin/envoy-pair shims for the active runtime.
  uninstall [--yes] [--json]
      Uninstall a managed v1 installation while preserving histories and backups.
  recover [--yes] [--json]
      Recover an incomplete managed v1 installation transaction.
  upgrade [--yes] [--no-reload] [--force] [--json]
      Back up and update an installed runtime from this package. Reload a supervised panel unless deferred.
  reload [--force] [--json]
      Restart the supervised panel from disk and wait for group restoration.
      On reload or upgrade, --force bypasses pending work protection. Reload rotates pair_code and clears in-memory attachments.
  status [--json]
      Show live panel status (or offline staged groups if panel is offline).
  chats [--limit <1..50>] [--json]
      List recent eligible Codex and Antigravity main chats (default limit: 10).
  pair [--auto|--latest] [--lead codex|agy] [--codex <uuid|self|latest>] [--agy <uuid|self|latest>] [--name <name>] [--no-reverse] [--no-start] [--allow-local-preview|--preview [on|off]|--no-preview] [--allow-local-repo|--repo] [--json]
      Pair two chats online (via Unix socket /admin) or stage offline for auto-restore.
      --auto and omitted selectors use host IDs when present. Unknown IDs stop pairing.
      --no-reverse also disables reverse notifications for an existing pair.
  delegate list [--group <id-or-name>] [--json]
  delegate allow|revoke --from <id-or-name> --to <id-or-name> [--dry-run] [--json]
      List Main routes, helper receipts and pending counts. Allow one-way read-only Main delegation.
  helper list --group <id-or-name> [--dry-run] [--json]
  helper add|remove --group <id-or-name> --side <codex|agy> --chat <uuid> [--dry-run] [--no-start] [--json]
      Adding a Codex helper enables async deliver to its own Main. Run envoy_doctor to refresh.
  pair replace --group <id-or-name> --side <codex|agy> --chat <uuid> [--old-main-as-helper] [--preview <on|off>|--no-preview] [--repo <on|off>] [--no-reverse] [--no-start] [--dry-run] [--json]
      Exact chat IDs only. Replacement isolates old rooms and defaults to preview on, repo off.
      Idle active groups resume unless --no-start. Check helper tools with envoy_doctor in the target client.
  access <id-or-name> [--lead codex|agy] [--dry-run] [--preview <on|off>|--no-preview] [--repo <on|off>] [--json]
      New pairs default to the initiating side (fallback codex). Saved pairs keep their lead.
      Configure lead and per-group read-only peer access online or offline. New groups default to localPreview on, localRepo off.
      Re-pairing the same chats preserves unspecified settings. Changing main chats restores defaults.
  start <id-or-name> [--json]
      Start a paused group online, or queue it for auto-restore offline.
  pause <id-or-name> [--json]
      Pause an active group online, or remove it from offline auto-restore.
  help
      Show this help.

Optional tip: choose "Always allow" once for envoy-pair and agent_envoy_local in your client.
After upgrading to v0.3.0 refresh both MCP connections once for envoy_preview.
`;
}

function emit(payload, asJson, humanLines) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }
  for (const line of humanLines) {
    process.stdout.write(`${line}\n`);
  }
}

function fail(code, message, asJson, extra = {}) {
  const safeCode = /^[A-Z][A-Z0-9_]{2,64}$/.test(code) ? code : 'FAILED';
  const safeMessage = message || safeCode;
  if (asJson) {
    process.stdout.write(`${JSON.stringify({ ok: false, status: safeCode, message: safeMessage, ...extra }, null, 2)}\n`);
  } else {
    process.stderr.write(`Error: ${safeCode}${safeMessage !== safeCode ? ` (${safeMessage})` : ''}\n`);
  }
  process.exitCode = 1;
}

const memberFlags = { bool: ['--json', '--dry-run', '--no-start'], value: ['--group', '--side', '--chat'] };
const FLAG_SPECS = {
  'delegate list': { bool: ['--json'], value: ['--group'] },
  'delegate allow': { bool: ['--json','--dry-run'], value: ['--from','--to'] },
  'delegate revoke': { bool: ['--json','--dry-run'], value: ['--from','--to'] },
  'helper list': { bool: ['--json', '--dry-run'], value: ['--group'] },
  'helper add': memberFlags,
  'helper remove': memberFlags,
  'pair replace': {
    bool: [...memberFlags.bool, '--old-main-as-helper', '--no-reverse'],
    value: [...memberFlags.value, '--repo'],
  },
  doctor: { bool: ['--json'], value: [] },
  install: {
    bool: ['--yes', '--pair-latest', '--no-reverse', '--allow-local-repo', '--repo', '--json'],
    value: ['--name', '--lead'],
  },
  'link-bin': { bool: ['--json'], value: [] },
  uninstall: { bool: ['--yes', '--json'], value: [] },
  recover: { bool: ['--yes', '--json'], value: [] },
  upgrade: { bool: ['--yes', '--no-reload', '--force', '--json'], value: [] },
  reload: { bool: ['--force', '--json'], value: [] },
  status: { bool: ['--json'], value: [] },
  chats: { bool: ['--json'], value: ['--limit'] },
  pair: {
    bool: ['--auto', '--latest', '--no-reverse', '--no-start', '--allow-local-repo', '--repo', '--json'],
    value: ['--codex', '--agy', '--name', '--lead'],
  },
  approve: { bool: ['--dry-run','--json'], value: ['--group','--round','--scope','--ttl'] },
  access: { bool: ['--json','--dry-run'], value: ['--repo','--lead'] },
  start: { bool: ['--json'], value: [] },
  pause: { bool: ['--json'], value: [] },
};

function parseCommandArgs(cmd, rest) {
  const spec = FLAG_SPECS[cmd];
  if (!spec) throw new CliError('USAGE', `Unknown desktop subcommand: ${cmd}`);
  const bools = new Set(spec.bool);
  const values = new Set(spec.value);
  const flags = {};
  const positionals = [];
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token === '--') {
      positionals.push(...rest.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const name = eq >= 0 ? token.slice(0, eq) : token;
      // Pair/install also accept bare --preview. Keep omission distinct from an explicit opt-out.
      if (['pair', 'install', 'access', 'pair replace'].includes(cmd) &&
          (name === '--preview' || name === '--no-preview' || (name === '--allow-local-preview' && ['pair', 'install'].includes(cmd)))) {
        if (flags['--preview'] !== undefined) throw new CliError('USAGE', 'Specify preview access only once.');
        if (eq >= 0 && name !== '--preview') throw new CliError('USAGE', 'Unexpected preview value.');
        let value = name === '--no-preview' ? 'off' : 'on';
        if (name === '--preview') {
          if (eq >= 0) value = token.slice(eq + 1);
          else if (['access', 'pair replace'].includes(cmd) || ['on', 'off'].includes(rest[i + 1])) value = rest[++i];
        }
        if (!['on', 'off'].includes(value)) throw new CliError('USAGE', '--preview expects on or off.');
        flags['--preview'] = value;
        continue;
      }
      if (bools.has(name)) {
        if (eq >= 0) throw new CliError('USAGE', `Flag ${name} does not accept a value.`);
        flags[name] = true;
        continue;
      }
      if (values.has(name)) {
        const val = eq >= 0 ? token.slice(eq + 1) : rest[++i];
        if (val === undefined || (eq < 0 && val.startsWith('--'))) {
          throw new CliError('USAGE', `Missing value for ${name}.`);
        }
        if ((cmd.includes(' ') || cmd === 'approve' || name === '--lead') && flags[name] !== undefined) throw new CliError('USAGE', 'Duplicate option.');
        flags[name] = val;
        continue;
      }
      throw new CliError('USAGE', `Unknown flag: ${name}`);
    }
    if (token.startsWith('-') && token.length > 1) {
      throw new CliError('USAGE', `Unknown flag: ${token}`);
    }
    positionals.push(token);
  }
  if (flags['--lead'] !== undefined && !['agy', 'codex'].includes(flags['--lead'])) throw new CliError('BAD_LEAD', '--lead expects codex or agy.');
  if (
    cmd === 'install' &&
    !flags['--pair-latest'] &&
    (flags['--lead'] !== undefined || flags['--name'] !== undefined ||
      flags['--no-reverse'] ||
      flags['--preview'] ||
      flags['--allow-local-repo'] ||
      flags['--repo'])
  ) {
    throw new CliError('USAGE', '--lead, --name, --no-reverse, --allow-local-preview/--preview/--no-preview, and --allow-local-repo/--repo require --pair-latest.');
  }
  if (['start', 'pause', 'access'].includes(cmd) && positionals.length !== 1) {
    throw new CliError('USAGE', `${cmd} requires exactly one <id-or-name> argument.`);
  }
  if (!['start', 'pause', 'access', 'approve'].includes(cmd) && positionals.length > 0) {
    throw new CliError('USAGE', `Unexpected argument: ${positionals[0]}`);
  }
  if (cmd === 'access') {
    if (flags['--lead'] === undefined && flags['--preview'] === undefined && flags['--repo'] === undefined) {
      throw new CliError('USAGE', 'access requires --lead codex|agy, --preview <on|off>, --no-preview or --repo <on|off>.');
    }
    for (const key of ['--preview', '--repo']) {
      if (flags[key] !== undefined && !['on', 'off'].includes(flags[key])) {
        throw new CliError('USAGE', `${key} must be "on" or "off".`);
      }
    }
  }
  if (cmd === 'chats' && flags['--limit'] !== undefined) {
    if (!/^\d+$/.test(flags['--limit'])) throw new CliError('USAGE', '--limit must be an integer 1..50.');
    const n = Number(flags['--limit']);
    if (!Number.isInteger(n) || n < 1 || n > 50) throw new CliError('USAGE', '--limit must be an integer 1..50.');
    flags['--limit'] = n;
  }
  return { flags, positionals };
}

function checkRuntimeAndHome() {
  if (process.platform !== 'darwin' || typeof process.getuid !== 'function' || process.getuid() === 0) {
    throw new CliError('MAC_USER_REQUIRED', 'Desktop edition requires macOS running as a non-root user.');
  }
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 13)) {
    throw new CliError('NODE_22_13_REQUIRED', `Node.js >= 22.13 is required (found ${process.versions.node}).`);
  }
  const home = homedir();
  const realHome = fs.realpathSync(home);
  const st = fs.lstatSync(home);
  if (realHome !== home || !st.isDirectory() || st.uid !== process.getuid()) {
    throw new CliError('HOME_UNSAFE', 'HOME must be a real directory owned by the current user.');
  }
  if (process.env.CODEX_HOME && resolve(process.env.CODEX_HOME) !== join(home, '.codex')) {
    throw new CliError('CUSTOM_CODEX_HOME', 'Custom CODEX_HOME is not supported by desktop setup.');
  }
  return home;
}

function readSafeFile(p) {
  const s = statSafe(p);
  if (!s) return null;
  if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid() || s.size > MAX_FILE_BYTES) {
    throw new CliError('UNSAFE_FILE', `Unsafe file at ${basename(p)}.`);
  }
  const buf = fs.readFileSync(p);
  const text = buf.toString('utf8');
  if (!Buffer.from(text).equals(buf)) throw new CliError('CONFIG_ENCODING', 'Invalid UTF-8 config file.');
  return text;
}

async function discoverInstall(home) {
  const pairDir = process.env.ENVOY_PAIR_DIR || process.env.ENVOY_DESKTOP_STATE_DIR || join(home, PAIR_STATE_REL);
  const installStateDir = join(home, INSTALL_STATE_REL);
  const txFile = join(installStateDir, 'transaction.json');
  const managedDest = join(home, MANAGED_DEST_REL);
  const readyFile = join(managedDest, 'READY');
  const manualPanel = join(home, MANUAL_PANEL_REL);
  const codexConfig = join(home, CODEX_CONFIG_REL);
  const agyConfig = join(home, AGY_CONFIG_REL);
  const sidecarConfig = join(home, SIDECAR_CONFIG_REL);

  if (statSafe(txFile)) {
    try {
      const raw = readSafeFile(txFile);
      const tx = JSON.parse(raw);
      if (tx && TX_ID_RE.test(tx.id) && tx.phase === 'installed') {
        const ready = statSafe(readyFile) ? readSafeFile(readyFile) : null;
        if (ready === tx.id) {
          return {
            installMode: 'managed',
            pairDir,
            socketPath: join(pairDir, `bridge-${tx.id}.sock`),
            generation: tx.id,
            runtimeDir: managedDest,
            isCompleteManual: false,
            hasManagedDestOrphan: false,
            hasLegacySocket: Boolean(statSafe(join(pairDir, 'bridge.sock'))),
          };
        }
      }
    } catch {
      // Fall through to recovery_required so damaged journals fail closed.
    }
    return {
      installMode: 'recovery_required',
      pairDir,
      socketPath: null,
      generation: null,
      runtimeDir: statSafe(managedDest) ? managedDest : null,
      isCompleteManual: false,
      hasManagedDestOrphan: false,
      hasLegacySocket: Boolean(statSafe(join(pairDir, 'bridge.sock'))),
    };
  }

  const hasManagedDestOrphan = Boolean(statSafe(managedDest));
  const hasManualRuntime = Boolean(statSafe(manualPanel)?.isFile());
  const hasSidecar = Boolean(statSafe(sidecarConfig) || statSafe(dirname(sidecarConfig)));
  let hasCodexEnvoy = false;
  let hasAgyEnvoy = false;
  let sidecarTargetExists = false;
  let codexConfigError = false;
  let agyConfigError = false;
  let sidecarConfigError = false;

  if (statSafe(codexConfig)) {
    try {
      const raw = readSafeFile(codexConfig);
      const { parse } = await import('smol-toml');
      const parsed = parse(raw);
      hasCodexEnvoy = Boolean(isObj(parsed?.mcp_servers) && Object.hasOwn(parsed.mcp_servers, MCP_KEY));
    } catch {
      codexConfigError = true;
    }
  }

  if (statSafe(agyConfig)) {
    try {
      const raw = readSafeFile(agyConfig);
      const parsed = JSON.parse(raw);
      if (!isObj(parsed) || (Object.hasOwn(parsed, 'mcpServers') && !isObj(parsed.mcpServers))) {
        agyConfigError = true;
      } else {
        hasAgyEnvoy = Boolean(isObj(parsed?.mcpServers) && Object.hasOwn(parsed.mcpServers, MCP_KEY));
      }
    } catch {
      agyConfigError = true;
    }
  }

  if (statSafe(sidecarConfig)) {
    try {
      const raw = readSafeFile(sidecarConfig);
      const parsed = JSON.parse(raw);
      const entry = Array.isArray(parsed?.args) ? parsed.args[0] : undefined;
      sidecarTargetExists = typeof entry === 'string' && isAbsolute(entry) && Boolean(statSafe(entry)?.isFile());
    } catch {
      sidecarConfigError = true;
    }
  }

  if (hasManualRuntime || hasCodexEnvoy || hasAgyEnvoy || hasSidecar) {
    const isCompleteManual =
      !hasManagedDestOrphan &&
      !codexConfigError &&
      !agyConfigError &&
      !sidecarConfigError &&
      hasCodexEnvoy &&
      hasAgyEnvoy &&
      (hasManualRuntime || sidecarTargetExists);
    return {
      installMode: 'manual',
      pairDir,
      socketPath: join(pairDir, 'bridge.sock'),
      generation: null,
      runtimeDir: hasManualRuntime ? join(home, '.local/share/envoy-desktop') : null,
      isCompleteManual,
      hasManagedDestOrphan,
      hasManualRuntime,
      hasSidecar,
      hasCodexEnvoy,
      hasAgyEnvoy,
      codexConfigError,
      agyConfigError,
      sidecarConfigError,
      hasLegacySocket: Boolean(statSafe(join(pairDir, 'bridge.sock'))),
    };
  }

  return {
    installMode: 'none',
    pairDir,
    socketPath: join(pairDir, 'bridge.sock'),
    generation: null,
    runtimeDir: null,
    isCompleteManual: false,
    hasManagedDestOrphan,
    hasSidecar: false,
    hasCodexEnvoy: false,
    hasAgyEnvoy: false,
    codexConfigError,
    agyConfigError,
    sidecarConfigError,
    hasLegacySocket: Boolean(statSafe(join(pairDir, 'bridge.sock'))),
  };
}

function socketPost(socketPath, path, payload, timeoutMs = 4000) {
  const body = JSON.stringify(payload);
  return new Promise((resolvePromise, rejectPromise) => {
    const req = http.request(
      {
        socketPath,
        path,
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (res) => {
        let out = '';
        res.on('error', rejectPromise);
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          out += chunk;
        });
        res.on('end', () => {
          let parsed = null;
          try {
            parsed = out ? JSON.parse(out) : {};
          } catch {
            parsed = { rawInvalid: true };
          }
          resolvePromise({ statusCode: res.statusCode ?? 0, data: parsed });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('TIMEOUT'), { code: 'ETIMEDOUT' }));
    });
    req.on('error', rejectPromise);
    req.end(body);
  });
}

async function callAdmin(info, op, extra = {}) {
  if (!info.socketPath) throw new CliError('PANEL_UNREACHABLE');
  if (op === 'set' && !extra.group?.revision) throw new CliError('STALE_PANEL');
  const payload = { op, ...(info.generation ? { generation: info.generation } : {}), ...extra };
  let resp;
  try {
    resp = await socketPost(info.socketPath, '/admin', payload, op === 'approve' ? 15000 : 4000);
  } catch (e) {
    if (['ENOENT', 'ECONNREFUSED'].includes(e?.code)) {
      const socket = statSafe(info.socketPath);
      if (socket && !socket.isSocket()) throw new CliError('PANEL_UNREACHABLE');
      if (op === 'approve') return { online:false };
      if (statSafe(join(info.pairDir, 'registry-lock.sqlite'))) {
        checkPrivateDir(info.pairDir);
        const { assertOffline } = await import('./profiles.mjs');
        assertOffline(info.pairDir);
      }
      return { online: false };
    }
    throw new CliError('PANEL_UNREACHABLE', 'Panel communication failed. No offline changes attempted.');
  }
  if (resp.statusCode === 200 && resp.data?.status === 'ONLINE') {
    return { online: true, adminSupported: true, data: resp.data };
  }
  if (resp.statusCode === 409 && resp.data?.status === 'RELOAD_REQUIRED') {
    return { online: true, adminSupported: false, reloadRequired: true, data: resp.data };
  }
  if (resp.statusCode === 409 && resp.data?.isError) {
    return {
      online: true,
      adminSupported: true,
      error: true,
      status: resp.data.status || 'UNAVAILABLE',
      data: resp.data,
    };
  }
  if (resp.statusCode === 404) {
    // Older live panel without /admin: check /call health read-only.
    try {
      const health = await socketPost(info.socketPath, '/call', {
        op: 'health',
        role: 'diagnostic',
        ...(info.generation ? { generation: info.generation } : {}),
      });
      if (health.statusCode === 200 && health.data?.status === 'ONLINE') {
        return { online: true, adminSupported: false, health: health.data };
      }
      if (health.statusCode === 409 && health.data?.status === 'RELOAD_REQUIRED') {
        return { online: true, adminSupported: false, reloadRequired: true, data: health.data };
      }
    } catch {
      throw new CliError('PANEL_UNREACHABLE');
    }
    return { online: true, adminSupported: false };
  }
  return { online: true, adminSupported: true, error: true, status: resp.data?.status || 'UNAVAILABLE', data: resp.data };
}

function checkPrivateDir(p) {
  const s = statSafe(p);
  if (!s) return false;
  if (!s.isDirectory() || s.uid !== process.getuid() || (s.mode & 0o077)) {
    throw new CliError('UNSAFE_DIRECTORY', `Directory must be private (0700): ${basename(p)}`);
  }
  return true;
}

async function readRegistryReadOnly(pairDir) {
  if (!statSafe(pairDir)) {
    return { groups: [], recent: [], exists: false, hasGroupsFile: false };
  }
  checkPrivateDir(pairDir);
  const groupsFile = join(pairDir, 'groups.json');
  if (statSafe(groupsFile)) {
    const { Registry } = await import('./profiles.mjs');
    const reg = new Registry(pairDir, { existingOnly: true });
    return { delegates:reg.delegates, groups: reg.groups, recent: reg.recent, generation: reg.generation, exists: true, hasGroupsFile: true };
  }
  const selectionFile = join(pairDir, 'selection.json');
  if (statSafe(selectionFile)) {
    const raw = readSafeFile(selectionFile);
    const legacy = JSON.parse(raw);
    if (isObj(legacy) && UUID_RE.test(legacy.codex) && UUID_RE.test(legacy.agy) && UUID_RE.test(legacy.key)) {
      return {
        groups: [
          {
            id: legacy.key,
            key: legacy.key,
            name: '默认组合',
            codex: legacy.codex,
            agy: legacy.agy,
            helpers: { codex: [], agy: [] },
          },
        ],
        recent: [],
        exists: true,
        hasGroupsFile: false,
      };
    }
  }
  return { groups: [], recent: [], exists: true, hasGroupsFile: false };
}

function ensurePrivateParents(home, targetDir) {
  const rel = relative(home, targetDir);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new CliError('UNSAFE_PATH', 'Refusing to create directory outside HOME.');
  }
  let cur = home;
  for (const part of rel.split('/').filter(Boolean)) {
    cur = join(cur, part);
    if (!statSafe(cur)) {
      fs.mkdirSync(cur, { mode: 0o700 });
    }
    const s = statSafe(cur);
    if (!s.isDirectory() || s.uid !== process.getuid() || (s.mode & 0o022)) {
      throw new CliError('UNSAFE_PARENT', `Unsafe parent directory: ${basename(cur)}`);
    }
  }
}

function copyTreeDereferenced(src, dest, { skipNames = new Set(), filterFile = null, visited = new Set() } = {}) {
  const real = fs.realpathSync(src);
  if (visited.has(real)) {
    throw new CliError('SYMLINK_CYCLE', 'Detected symlink cycle while staging runtime.');
  }
  const st = fs.statSync(src);
  if (!st.isDirectory()) throw new CliError('UNSAFE_ENTRY', 'Expected directory while staging runtime.');
  visited.add(real);
  let wrote = false;
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(src).sort()) {
    if (skipNames.has(name)) continue;
    const from = join(src, name);
    const to = join(dest, name);
    let entryStat;
    try {
      entryStat = fs.statSync(from);
    } catch {
      continue;
    }
    if (entryStat.isDirectory()) {
      const childWrote = copyTreeDereferenced(from, to, { skipNames, filterFile, visited });
      if (childWrote) wrote = true;
      else fs.rmdirSync(to);
    } else if (entryStat.isFile()) {
      if (filterFile && !filterFile(from, name)) continue;
      fs.copyFileSync(from, to);
      fs.chmodSync(to, entryStat.mode & 0o111 ? 0o755 : 0o644);
      wrote = true;
    }
  }
  visited.delete(real);
  return wrote;
}

function findNodeModulesRoot(startDir) {
  let dir = resolve(startDir);
  for (;;) {
    const direct = join(dir, 'node_modules');
    if (statSafe(join(direct, '@modelcontextprotocol'))?.isDirectory()) return direct;
    if (basename(dir) === 'node_modules' && statSafe(join(dir, '@modelcontextprotocol'))?.isDirectory()) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function stageInstallBase(home, rootDir) {
  const distGuide = join(rootDir, 'dist', 'guide.js');
  if (!statSafe(distGuide)?.isFile()) {
    throw new CliError('BUILD_REQUIRED', 'Missing dist/guide.js; run npm run build first.');
  }
  const stateParent = join(home, '.local/state');
  ensurePrivateParents(home, stateParent);
  const tempBase = fs.mkdtempSync(join(stateParent, 'envoy-cli-stage-'));
  fs.chmodSync(tempBase, 0o700);
  try {
    const payload = join(tempBase, 'payload');
    const desktopDest = join(payload, 'desktop');
    const meterDest = join(desktopDest, 'meter');
    fs.mkdirSync(desktopDest, { recursive: true, mode: 0o700 });
    fs.mkdirSync(meterDest, { recursive: true, mode: 0o700 });

    fs.copyFileSync(join(rootDir, 'package.json'), join(payload, 'package.json'));
    fs.copyFileSync(join(rootDir, 'SKILL.md'), join(payload, 'SKILL.md'));

    copyTreeDereferenced(join(rootDir, 'dist'), join(payload, 'dist'), {
      filterFile: (_from, name) => name.endsWith('.js') || name.endsWith('.d.ts'),
    });

    for (const f of RUNTIME_DESKTOP_FILES) {
      fs.copyFileSync(join(rootDir, 'desktop', f), join(desktopDest, f));
    }
    for (const f of ['tokens.mjs', 'package.json']) {
      fs.copyFileSync(join(rootDir, 'desktop', 'meter', f), join(meterDest, f));
    }

    const manifest = JSON.parse(fs.readFileSync(join(payload, 'package.json'), 'utf8'));
    fs.mkdirSync(join(desktopDest, 'installer'), { mode: 0o700 });
    for (const entry of manifest.files.filter(f => /^desktop\/installer\/[\w.-]+$/.test(f))) {
      fs.copyFileSync(join(rootDir, entry), join(payload, entry));
    }
    const nmSource = findNodeModulesRoot(rootDir);
    if (!nmSource) {
      throw new CliError('DEPENDENCIES_MISSING', 'Could not locate runtime node_modules.');
    }
    const nmDest = join(payload, 'node_modules');
    copyTreeDereferenced(nmSource, nmDest, { skipNames: SKIP_MODULES });

    // Fallback copies when subpackage deps are not hoisted into root node_modules.
    const fallbacks = [
      [join(rootDir, 'desktop/meter/node_modules/js-tiktoken'), join(nmDest, 'js-tiktoken')],
      [join(rootDir, 'desktop/meter/node_modules/base64-js'), join(nmDest, 'base64-js')],
      [join(rootDir, 'desktop/installer/node_modules/smol-toml'), join(nmDest, 'smol-toml')],
    ];
    for (const [src, dst] of fallbacks) {
      if (!statSafe(dst) && statSafe(src)?.isDirectory()) {
        copyTreeDereferenced(src, dst, { skipNames: SKIP_MODULES });
      }
    }
    if (!statSafe(join(nmDest, 'js-tiktoken'))?.isDirectory()) {
      throw new CliError('DEPENDENCIES_MISSING', 'Missing runtime dependency js-tiktoken.');
    }
    if (!statSafe(join(nmDest, 'smol-toml'))?.isDirectory()) {
      throw new CliError('DEPENDENCIES_MISSING', 'Missing runtime dependency smol-toml.');
    }
    return tempBase;
  } catch (e) {
    fs.rmSync(tempBase, { recursive: true, force: true });
    throw e;
  }
}

async function confirmPrompt(autoYes) {
  if (autoYes) return true;
  if (!process.stdin.isTTY) {
    throw new CliError('CONFIRMATION_REQUIRED', 'Pass --yes in non-interactive mode.');
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question('输入 YES 确认，其他输入取消 > ')).trim() === 'YES';
  } finally {
    rl.close();
  }
}

function probeHostChecks(home, catalogFn) {
  const checks = {};
  let ok = true;
  let codexCount = 0;
  let agyCount = 0;

  try {
    const list = catalogFn(home);
    codexCount = list.codex.length;
    agyCount = list.agy.length;
    if (!codexCount || !agyCount) {
      checks.catalog = { ok: false, status: 'OPEN_ONE_CHAT_PER_HOST', codexCount, agyCount };
      ok = false;
    } else {
      checks.catalog = { ok: true, status: 'READY', codexCount, agyCount };
    }
  } catch (e) {
    checks.catalog = { ok: false, status: errCode(e), codexCount: 0, agyCount: 0 };
    ok = false;
  }

  try {
    fs.accessSync(join(home, '.gemini/antigravity/bin/agentapi'), fs.constants.X_OK);
    fs.accessSync(join(home, '.gemini/config'), fs.constants.W_OK);
    checks.agyAccess = { ok: true, status: 'READY' };
  } catch (e) {
    checks.agyAccess = { ok: false, status: errCode(e) };
    ok = false;
  }

  try {
    const disk = fs.statfsSync(home);
    const freeBytes = Number(disk.bavail) * Number(disk.bsize);
    const sampleSock = join(home, PAIR_STATE_REL, 'bridge-000000000000.sock');
    const sockBytes = Buffer.byteLength(sampleSock);
    if (freeBytes < MIN_DISK_BYTES) {
      checks.system = { ok: false, status: 'DISK_SPACE', freeMiB: Math.floor(freeBytes / (1024 * 1024)), sockBytes };
      ok = false;
    } else if (sockBytes >= MAX_SOCKET_PATH_BYTES) {
      checks.system = { ok: false, status: 'SOCKET_PATH_TOO_LONG', freeMiB: Math.floor(freeBytes / (1024 * 1024)), sockBytes };
      ok = false;
    } else {
      checks.system = { ok: true, status: 'READY', freeMiB: Math.floor(freeBytes / (1024 * 1024)), sockBytes };
    }
  } catch (e) {
    checks.system = { ok: false, status: errCode(e) };
    ok = false;
  }

  return { ok, checks, codexCount, agyCount };
}

function manualInstallError(info) {
  if (info.hasManagedDestOrphan) return 'EXISTING_INSTALLATION';
  if (info.codexConfigError || info.agyConfigError || info.sidecarConfigError) return 'CONFIG_FORMAT';
  if (info.hasSidecar) return 'SIDECAR_EXISTS';
  if (info.hasCodexEnvoy || info.hasAgyEnvoy) return 'MCP_EXISTS';
  return 'EXISTING_INSTALLATION';
}

function formatGroupOnline(g, restorableSet) {
  return {
    id: g.id,
    name: g.name,
    lead: g.lead ?? 'codex',
    active: Boolean(g.active),
    restorable: restorableSet.has(g.id),
    pairCode: g.pairCode ?? null,
    reverseEnabled: g.reverse?.enabled ?? true,
    ...(g.queueFailure ? { queueFailure: g.queueFailure } : {}),
    peerAccess: normalizePeerAccess(g.peerAccess),
    verified: Boolean(g.verified),
    codex: g.codex,
    agy: g.agy,
    helpers: g.helpers,
  };
}

function formatGroupOffline(g, recentSet) {
  return {
    id: g.id,
    name: g.name,
    lead: g.lead ?? 'codex',
    active: false,
    autoRestoreQueued: recentSet.has(g.id),
    restorable: recentSet.has(g.id),
    pairCode: null,
    reverseEnabled: g.reverse !== false,
    peerAccess: normalizePeerAccess(g),
    verified: false,
    codex: g.codex,
    agy: g.agy,
    helpers: g.helpers,
  };
}

function panelUrlFor(port) {
  const displayPort = Number.isInteger(port) && port > 0 && port <= 65535 ? port : 48773;
  return `http://127.0.0.1:${displayPort}/`;
}

function buildNextSteps(panelOnline, installedOrUpdated, panelUrl = 'http://127.0.0.1:48773/') {
  const steps = [];
  if (!panelOnline) {
    steps.push('In Antigravity, enable Automations -> Envoy · 本机协作 so the local panel starts.');
  }
  if (installedOrUpdated) {
    steps.push('Reload MCP connections in both Codex and Antigravity.');
  }
  if (!panelOnline) {
    steps.push('Once the panel starts, any staged group auto-restores with a fresh pair_code.');
  }
  steps.push(
    panelOnline
      ? `Open the local visual dashboard in your browser at ${panelUrl} to view live task queues, read-only reply previews, analytics, and group access settings.`
      : `Once the panel starts, open the local visual dashboard in your browser at ${panelUrl} to view live task queues, read-only reply previews, analytics, and group access settings.`
  );
  steps.push(
    'Optional tip: choose "Always allow" once in Codex/Antigravity for envoy-pair and agent_envoy_local to avoid unattended approval stalls.'
  );
  return steps;
}

function clipTitle(raw, max = 18) {
  const clean = String(raw || '')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  let out = '';
  let cps = 0;
  for (const ch of clean) {
    if (cps >= max || out.length + ch.length > max) break;
    out += ch;
    cps++;
  }
  return out.trim();
}

function deriveGroupName(codexTitle, agyTitle, existingGroups) {
  const left = clipTitle(codexTitle, 18) || 'Codex';
  const right = clipTitle(agyTitle, 18) || 'AGY';
  const base = `${left} × ${right}`;
  const taken = new Set(existingGroups.map((g) => String(g.name).normalize('NFKC').toLowerCase()));
  if (!taken.has(base.normalize('NFKC').toLowerCase())) return base;
  for (let n = 2; n <= 64; n++) {
    const candidate = `${base} (${n})`;
    if (candidate.length <= 48 && !taken.has(candidate.normalize('NFKC').toLowerCase())) {
      return candidate;
    }
  }
  throw new CliError('NAME_IN_USE', 'Could not derive a unique group name.');
}

function findMemberGroupMap(groups) {
  const map = new Map();
  for (const g of groups) {
    for (const role of ['codex', 'agy']) {
      map.set(`${role}:${g[role].toLowerCase()}`, g);
      for (const helper of g.helpers?.[role] ?? []) {
        map.set(`${role}:${helper.toLowerCase()}`, g);
      }
    }
  }
  return map;
}

function resolvePairCandidates(list, groups, { codexSel, agySel }) {
  const memberMap = findMemberGroupMap(groups);
  const byId = (role, id) => list[role]?.find((c) => eqId(c.id, id));
  const findFirstUnpaired = (role) => list[role]?.find((c) => !memberMap.has(`${role}:${c.id.toLowerCase()}`));

  let codexEntry = null;
  let agyEntry = null;

  if (codexSel === 'self') {
    const selfId = process.env.CODEX_THREAD_ID;
    if (!selfId || !UUID_RE.test(selfId)) {
      throw new CliError('NO_SELF_THREAD', 'CODEX_THREAD_ID is missing or invalid.');
    }
    codexEntry = byId('codex', selfId);
    if (!codexEntry) throw new CliError('NO_SELF_THREAD', 'CODEX_THREAD_ID was not found in the Codex catalog.');
  } else if (codexSel !== 'latest') {
    if (!UUID_RE.test(codexSel)) throw new CliError('STALE_CHAT', 'Invalid Codex chat UUID.');
    codexEntry = byId('codex', codexSel);
    if (!codexEntry) throw new CliError('STALE_CHAT', 'Codex chat was not found in the catalog.');
  }

  if (agySel === 'self') {
    const selfId = process.env.ANTIGRAVITY_CONVERSATION_ID;
    if (!selfId || !UUID_RE.test(selfId)) {
      throw new CliError('NO_SELF_CHAT', 'ANTIGRAVITY_CONVERSATION_ID is missing or invalid.');
    }
    agyEntry = byId('agy', selfId);
    if (!agyEntry) throw new CliError('NO_SELF_CHAT', 'ANTIGRAVITY_CONVERSATION_ID was not found in the Antigravity catalog.');
  } else if (agySel !== 'latest') {
    if (!UUID_RE.test(agySel)) throw new CliError('STALE_CHAT', 'Invalid Antigravity chat UUID.');
    agyEntry = byId('agy', agySel);
    if (!agyEntry) throw new CliError('STALE_CHAT', 'Antigravity chat was not found in the catalog.');
  }

  // Idempotent top-candidate match before picking the first unpaired chat.
  if (codexSel === 'latest' && agySel === 'latest') {
    const topC = list.codex?.[0];
    const topA = list.agy?.[0];
    if (topC && topA && groups.some((g) => eqId(g.codex, topC.id) && eqId(g.agy, topA.id))) {
      codexEntry = topC;
      agyEntry = topA;
    }
  } else if (codexSel === 'latest' && agyEntry) {
    const topC = list.codex?.[0];
    if (topC && groups.some((g) => eqId(g.codex, topC.id) && eqId(g.agy, agyEntry.id))) {
      codexEntry = topC;
    }
  } else if (agySel === 'latest' && codexEntry) {
    const topA = list.agy?.[0];
    if (topA && groups.some((g) => eqId(g.codex, codexEntry.id) && eqId(g.agy, topA.id))) {
      agyEntry = topA;
    }
  }

  if (!codexEntry) {
    codexEntry = findFirstUnpaired('codex');
    if (!codexEntry) throw new CliError('NO_UNPAIRED_CHAT', 'No unpaired Codex chat available.');
  }
  if (!agyEntry) {
    agyEntry = findFirstUnpaired('agy');
    if (!agyEntry) throw new CliError('NO_UNPAIRED_CHAT', 'No unpaired Antigravity chat available.');
  }
  return { codexEntry, agyEntry };
}

function matchGroup(groups, target) {
  const needle = target.trim();
  if (!needle) throw new CliError('BAD_GROUP', 'Empty group selector.');
  if (UUID_RE.test(needle)) {
    const byUuid = groups.find((g) => eqId(g.id, needle));
    if (byUuid) return byUuid;
  }
  const norm = needle.normalize('NFKC').toLowerCase();
  const byName = groups.find((g) => String(g.name).normalize('NFKC').toLowerCase() === norm);
  if (!byName) throw new CliError('BAD_GROUP', 'Group not found.');
  return byName;
}

const leadHint = 'Switch via agent-envoy desktop access <group> --lead codex|agy or the Web dashboard.';
async function performPair(home, info, opts) {
  const result = await pairGroup(home, info, opts);
  return { ...result, leadHint };
}

async function pairGroup(home, info, opts) {
  const { catalog } = await import('./catalog.mjs');
  const { Registry, configuration, validateProfiles, validateSelection } = await import('./profiles.mjs');

  const reverse = !opts.noReverse;
  const start = !opts.noStart;
  const allowLocalPreview = opts.preview === undefined ? undefined : opts.preview === 'on';
  const allowLocalRepo = Boolean(opts.allowLocalRepo);

  const list = catalog(home);
  let codexSel = opts.codex ?? (opts.latest ? 'latest' : undefined);
  let agySel = opts.agy ?? (opts.latest ? 'latest' : undefined);
  if (opts.auto || codexSel || agySel) {
    codexSel ??= process.env.CODEX_THREAD_ID ? 'self' : 'latest';
    agySel ??= process.env.ANTIGRAVITY_CONVERSATION_ID ? 'self' : 'latest';
  }
  if (!codexSel || !agySel) {
    throw new CliError('SELECTOR_REQUIRED', 'Specify --auto, --latest, or both --codex and --agy.');
  }
  const probe = await callAdmin(info, 'status');
  if (probe.online && (probe.reloadRequired || !probe.adminSupported)) {
    throw new CliError('RELOAD_REQUIRED', 'Live panel does not support /admin; reload Envoy panel first.');
  }
  if (probe.online && probe.error) {
    throw new CliError(probe.status || 'UNAVAILABLE');
  }

  let currentGroups, observedGeneration;
  if (probe.online) {
    currentGroups = probe.data.groups ?? [];
  } else {
    const ro = await readRegistryReadOnly(info.pairDir);
    currentGroups = ro.groups;
    observedGeneration = ro.generation;
  }

  const { codexEntry, agyEntry } = resolvePairCandidates(list, currentGroups, { codexSel, agySel });

  const fromAgy = UUID_RE.test(process.env.ANTIGRAVITY_CONVERSATION_ID);
  const fromCodex = UUID_RE.test(process.env.CODEX_THREAD_ID);
  const lead = opts.lead ?? (fromAgy && (!fromCodex || (agySel === 'self' && codexSel !== 'self')) ? 'agy' : 'codex');

  const applyOnline = async (liveStatus) => {
    if (!liveStatus.online) return null;
    if (liveStatus.reloadRequired || !liveStatus.adminSupported) {
      throw new CliError('RELOAD_REQUIRED', 'Live panel does not support /admin; reload Envoy panel first.');
    }
    if (liveStatus.error) throw new CliError(liveStatus.status || 'UNAVAILABLE');
    const liveGroups = liveStatus.data.groups ?? [];
    const liveExisting = liveGroups.find((g) => eqId(g.codex, codexEntry.id) && eqId(g.agy, agyEntry.id));
    if (liveExisting) {
      let currentRow = liveExisting;
      let revision = liveStatus.data.revision;
      let liveRestorable = new Set(liveStatus.data.restorable ?? []);
      if (opts.noReverse) {
        const { id, name, codex, agy, helpers } = liveExisting;
        const disabled = await callAdmin(info, 'set', {
          group: liveExisting.active
            ? { action: 'reverse', revision, id, enabled: false }
            : { action: 'update', revision, id, name, codex, agy, helpers, reverse: false },
        });
        if (!disabled.online || disabled.error || !disabled.adminSupported) {
          throw new CliError(disabled.status || 'UNAVAILABLE');
        }
        revision = disabled.data.revision;
        currentRow = disabled.data.groups.find((g) => g.id === liveExisting.id);
        liveRestorable = new Set(disabled.data.restorable ?? []);
      }
      const accessPatch = {};
      if (opts.lead && opts.lead !== liveExisting.lead) accessPatch.lead = opts.lead;
      if (allowLocalPreview !== undefined && allowLocalPreview !== normalizePeerAccess(liveExisting.peerAccess).localPreview) accessPatch.localPreview = allowLocalPreview;
      if (allowLocalRepo && !liveExisting.peerAccess?.localRepo) accessPatch.localRepo = true;
      if (Object.keys(accessPatch).length) {
        const updatedAccess = await callAdmin(info, 'set', {
          group: { action: 'peer_access', revision, id: liveExisting.id, ...accessPatch },
        });
        if (updatedAccess.error || updatedAccess.reloadRequired || !updatedAccess.online) {
          throw new CliError(updatedAccess.reloadRequired ? 'RELOAD_REQUIRED' : updatedAccess.status || 'UNAVAILABLE');
        }
        revision = updatedAccess.data.revision;
        liveRestorable = new Set(updatedAccess.data.restorable ?? []);
        currentRow = (updatedAccess.data.groups ?? []).find((g) => g.id === liveExisting.id) ?? currentRow;
      }
      if (!start) {
        return {
          ok: true,
          status: 'EXISTING_GROUP',
          panel: 'ONLINE',
          installMode: info.installMode,
          autoRestoreOnStart: liveRestorable.has(currentRow.id),
          group: formatGroupOnline(currentRow, liveRestorable),
        };
      }
      if (currentRow.active) {
        return {
          ok: true,
          status: 'ALREADY_ACTIVE',
          panel: 'ONLINE',
          installMode: info.installMode,
          group: formatGroupOnline(currentRow, liveRestorable),
        };
      }
      const started = await callAdmin(info, 'set', { group: { action: 'start', revision, id: currentRow.id } });
      if (started.error || started.reloadRequired || !started.online) {
        throw new CliError(started.reloadRequired ? 'RELOAD_REQUIRED' : started.status || 'UNAVAILABLE');
      }
      const restorable = new Set(started.data.restorable ?? []);
      const updated = (started.data.groups ?? []).find((g) => g.id === currentRow.id);
      return {
        ok: true,
        status: 'STARTED',
        panel: 'ONLINE',
        installMode: info.installMode,
        group: formatGroupOnline(updated, restorable),
      };
    }

    const name = opts.name !== undefined ? String(opts.name).trim() : deriveGroupName(codexEntry.title, agyEntry.title, liveGroups);
    const created = await callAdmin(info, 'set', {
      group: {
        action: 'create', revision: liveStatus.data.revision,
        name,
        lead, codex: codexEntry.id,
        agy: agyEntry.id,
        helpers: { codex: [], agy: [] },
        reverse,
        localPreview: allowLocalPreview ?? true,
        ...(allowLocalRepo ? { localRepo: true } : {}),
        start,
      },
    });
    if (created.error || created.reloadRequired || !created.online) {
      throw new CliError(created.reloadRequired ? 'RELOAD_REQUIRED' : created.status || 'UNAVAILABLE');
    }
    const restorable = new Set(created.data.restorable ?? []);
    const selectedId = created.data.selected;
    const g = (created.data.groups ?? []).find((row) => row.id === selectedId);
    return {
      ok: true,
      status: start ? 'PAIRED_AND_ACTIVE' : 'PAIRED_PAUSED',
      panel: 'ONLINE',
      installMode: info.installMode,
      group: formatGroupOnline(g, restorable),
    };
  };

  if (probe.online) return applyOnline(probe);

  // Re-probe right before committing offline to avoid racing a starting panel.
  const recheck = await applyOnline(await callAdmin(info, 'status'));
  if (recheck) return recheck;

  const reg = new Registry(info.pairDir);
  if (observedGeneration !== reg.generation && !(observedGeneration === undefined &&
      currentGroups.length === 1 && currentGroups[0].key === reg.groups[0]?.key)) {
    throw new CliError('PROFILES_CHANGED');
  }
  const offlineExisting = reg.groups.find((g) => eqId(g.codex, codexEntry.id) && eqId(g.agy, agyEntry.id));
  if (offlineExisting) {
    const recentSet = new Set(reg.recent);
    let updatedRow = offlineExisting;
    let changed = false;
    if ((opts.lead && opts.lead !== offlineExisting.lead) || (opts.noReverse && offlineExisting.reverse !== false) || (allowLocalPreview !== undefined && allowLocalPreview !== offlineExisting.localPreview) || (allowLocalRepo && !offlineExisting.localRepo)) {
      updatedRow = {
        ...offlineExisting,
        lead: opts.lead ?? offlineExisting.lead,
        ...(opts.noReverse ? { reverse: false } : {}),
        ...(allowLocalPreview === undefined ? {} : { localPreview: allowLocalPreview }),
        ...(allowLocalRepo || offlineExisting.localRepo ? { localRepo: true } : {}),
      };
      changed = true;
    }
    if (!start) {
      if (changed) {
        reg.commit(
          reg.groups.map((row) => (row === offlineExisting ? updatedRow : row)),
          [...recentSet]
        );
      }
      const finalSet = new Set(reg.recent);
      return {
        ok: true,
        status: 'EXISTING_GROUP',
        panel: 'OFFLINE',
        installMode: info.installMode,
        autoRestoreOnStart: finalSet.has(updatedRow.id),
        group: formatGroupOffline(updatedRow, finalSet),
      };
    }
    if (!recentSet.has(updatedRow.id)) {
      recentSet.add(updatedRow.id);
      changed = true;
    }
    if (changed) {
      reg.commit(
        reg.groups.map((row) => (row === offlineExisting ? updatedRow : row)),
        [...recentSet]
      );
    }
    const updatedSet = new Set(reg.recent);
    return {
      ok: true,
      status: 'STAGED',
      panel: 'OFFLINE',
      installMode: info.installMode,
      autoRestoreOnStart: true,
      group: formatGroupOffline(updatedRow, updatedSet),
    };
  }

  const name = opts.name !== undefined ? String(opts.name).trim() : deriveGroupName(codexEntry.title, agyEntry.title, reg.groups);
  const entry = configuration({
    name,
    lead, codex: codexEntry.id,
    agy: agyEntry.id,
    helpers: { codex: [], agy: [] },
    reverse,
    localPreview: allowLocalPreview ?? true,
    ...(allowLocalRepo ? { localRepo: true } : {}),
  });
  const nextGroups = [...reg.groups, entry];
  validateProfiles(nextGroups);
  validateSelection(entry, list);
  const nextRecent = start ? [...new Set([...reg.recent, entry.id])] : [...reg.recent];
  reg.commit(nextGroups, nextRecent);
  const finalRecent = new Set(reg.recent);
  return {
    ok: true,
    status: start ? 'STAGED' : 'PAIRED_PAUSED',
    panel: 'OFFLINE',
    installMode: info.installMode,
    autoRestoreOnStart: start,
    group: formatGroupOffline(entry, finalRecent),
  };
}

function helperReadiness(configured, side) {
  const client = side === 'agy' ? 'Antigravity' : side === 'codex' ? 'Codex' : 'the target client';
  return {
    helpersSaved: configured, configured, clientToolsLoaded: 'unknown', roundTripVerified: 'unverified',
    nextStep: `CLI cannot inspect MCP memory. Run envoy_doctor in ${client}. Hosts supporting tools/list_changed may refresh automatically. If missing, refresh only agent_envoy_local in ${client}. No panel restart or change to other groups.`,
  };
}

async function receiptTopology(info, groups = [], edges = [], scope) {
  const byId = new Map(groups.map(g => [g.id, g]));
  const helpers = groups.filter(g => !scope || scope === g.id).flatMap(g =>
    (g.helpers?.codex ?? []).map(id => ({ g, id })));
  let counts = [];
  if (helpers.length || edges.length) {
    const { queuedReceipts } = await import('./delegates.mjs');
    try { counts = queuedReceipts(info.pairDir); } catch { counts = null; }
  }
  const pending = (from, to, id) => counts === null ? null :
    counts.find(j => j.fromGroupId === from && j.toGroupId === to && j.toMain === id)?.pending ?? 0;
  const helperReceipts = helpers.map(({g,id}) => ({
    groupId:g.id, groupName:g.name, helperId:id.slice(-8), relation:'own_main',
    active:!!g.active, pending:pending(g.id,g.id,id)
  }));
  const parents = edges.map(({from,to}) => ({
    groupId:from, groupName:byId.get(from)?.name ?? from, relation:'delegate_parent',
    sourceGroupId:to, sourceGroupName:byId.get(to)?.name ?? to,
    active:!!(byId.get(from)?.active && byId.get(to)?.active), pending:pending(from,to,byId.get(to)?.codex)
  }));
  return { helperReceipts, deliverTargets:[...parents,...helperReceipts] };
}
function receiptLines({deliverTargets}) {
  return deliverTargets.map(t => (t.relation === 'own_main'
    ? 'helper #' + t.helperId + ' → ' + t.groupName + ' Main'
    : t.groupName + ' → ' + t.sourceGroupName) +
    ' · ' + (t.active ? 'online' : 'offline') + ' · pending receipts ' + (t.pending ?? '?'));
}

async function emitStatus(info, live, payload, asJson, lines) {
  let rows = live?.groups;
  if (!rows && payload.panel === 'OFFLINE') {
    try { rows = Array.isArray(payload.groups) ? payload.groups : (await readRegistryReadOnly(info.pairDir)).groups; }
    catch { /* Preserve the registry error reported by doctor. */ }
  }
  let edges = live?.delegates;
  if (!edges && payload.panel === 'OFFLINE') {
    try { edges = (await readRegistryReadOnly(info.pairDir)).delegates ?? []; } catch {}
  }
  if (!Array.isArray(payload.groups) && rows) {
    payload.groupLeads = rows.map(g => ({ id:g.id, name:g.name, lead:g.lead ?? 'codex' }));
    lines.push(...payload.groupLeads.map(g => `- ${g.name} · lead=${g.lead}`));
  }
  Object.assign(payload, await receiptTopology(info, rows, edges));
  payload.delegateReadiness = delegateReadiness(payload.deliverTargets.length > 0 || (edges ? false : 'unknown'));
  if (payload.deliverTargets.length) lines.push(...receiptLines(payload), payload.delegateReadiness.nextStep);
  payload.helperReadiness = helperReadiness(rows?.some(g => g.helpers?.codex?.length || g.helpers?.agy?.length) ?? 'unknown');
  if (process.env.ENVOY_NO_UPDATE_CHECK !== '1') {
    const current = live?.appVersion ?? installedVersion(info) ?? PACKAGE_VERSION;
    const update = updateNotice(current, live?.update) ?? updateNotice(current, await readUpdateCache(info.pairDir));
    if (update) {
      payload.update = update;
      lines.push(`Update available: v${current} -> v${update.latestVersion} · run: ${update.upgradeCommand}`);
    }
  }
  emit(payload, asJson, lines);
}

async function cmdDoctor(home, flags) {
  const asJson = Boolean(flags['--json']);
  const { catalog } = await import('./catalog.mjs');
  const { freePort, panelPort } = await import('./installer/manage.mjs');
  const info = await discoverInstall(home);
  const host = probeHostChecks(home, catalog);
  let ok = host.ok;
  const checks = { ...host.checks };

  if (info.installMode === 'recovery_required') {
    checks.install = { ok: false, status: 'RECOVERY_REQUIRED', installMode: info.installMode };
    ok = false;
  } else if (info.installMode === 'manual') {
    if (info.isCompleteManual) {
      checks.install = { ok: true, status: 'READY', installMode: 'manual' };
    } else {
      checks.install = { ok: false, status: manualInstallError(info), installMode: 'manual' };
      ok = false;
    }
  } else if (info.installMode === 'managed') {
    checks.install = { ok: true, status: 'READY', installMode: 'managed', generation: info.generation };
  } else if (info.hasManagedDestOrphan) {
    checks.install = { ok: false, status: 'EXISTING_INSTALLATION', installMode: 'none' };
    ok = false;
  } else {
    const port = panelPort();
    const available = await freePort(port);
    checks.port = { ok: available, status: available ? 'FREE' : 'PORT_BUSY', port };
    if (!available) ok = false;
    checks.install = { ok: true, status: 'NEW', installMode: 'none' };
  }

  let live;
  let panel = 'OFFLINE';
  let groups = { total: 0, active: 0, staged: 0 };
  if (info.socketPath) {
    const probe = await callAdmin(info, 'status');
    live = probe.data;
    if (probe.online) {
      panel = probe.reloadRequired ? 'RELOAD_REQUIRED' : 'ONLINE';
      if (probe.adminSupported && !probe.error && probe.data) {
        const list = probe.data.groups ?? [];
        const restorable = probe.data.restorable ?? [];
        groups = {
          total: list.length,
          active: list.filter((g) => g.active).length,
          staged: restorable.length,
        };
      }
    } else {
      try {
        const ro = await readRegistryReadOnly(info.pairDir);
        groups = { total: ro.groups.length, active: 0, staged: ro.recent.length };
      } catch (e) {
        checks.registry = { ok: false, status: errCode(e) };
        ok = false;
      }
    }
  }

  const payload = {
    ok,
    status: ok ? 'OK' : 'CHECK_FAILED',
    installMode: info.installMode,
    panel,
    groups,
    checks,
  };
  await emitStatus(info, live, payload, asJson, [
    `Install mode: ${info.installMode} · Panel: ${panel}`,
    `Catalog counts: codex=${host.codexCount}, agy=${host.agyCount}`,
    `Groups: total=${groups.total}, active=${groups.active}, staged=${groups.staged}`,
    ...Object.entries(checks).map(([k, v]) => `${v.ok ? 'OK' : 'FAIL'} ${k}: ${v.status}`),
  ]);
  if (!ok) process.exitCode = 1;
}

const SHIM_MARKER = '# envoy-managed-shim';
const SHIM_NAMES = ['agent-envoy', 'envoy-pair'];

function shellQuote(val) {
  return `'${String(val).replace(/'/g, `'\\''`)}'`;
}

function isManagedShimFile(filePath) {
  const st = statSafe(filePath);
  if (!st || !st.isFile() || st.nlink !== 1 || st.uid !== process.getuid() || st.size > 8192) return false;
  try {
    return fs.readFileSync(filePath, 'utf8').includes(SHIM_MARKER);
  } catch {
    return false;
  }
}

function ensureUserDir(home, targetDir, mode = 0o755) {
  const rel = relative(home, targetDir);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new CliError('UNSAFE_PATH', 'Refusing to write outside HOME.');
  }
  let cur = home;
  for (const part of rel.split('/')) {
    cur = join(cur, part);
    const st = statSafe(cur);
    if (!st) {
      fs.mkdirSync(cur, { mode });
    } else if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o022)) {
      throw new CliError('UNSAFE_DIRECTORY', `Unsafe directory at ${basename(cur)}.`);
    }
  }
}

function installBinShims(home, runtimeDir, refreshOnly = false) {
  if (!runtimeDir) return { binDir: join(home, '.local/bin'), installed: [], skipped: [] };
  const cliJs = join(runtimeDir, 'dist', 'cli.js');
  if (!statSafe(cliJs)?.isFile()) {
    return { binDir: join(home, '.local/bin'), installed: [], skipped: ['BUILD_MISSING'] };
  }
  const binDir = join(home, '.local/bin');
  ensureUserDir(home, binDir, 0o755);
  const nodeBin = process.execPath;
  const specs = [
    ['agent-envoy', `#!/bin/sh\n${SHIM_MARKER}\nexec ${shellQuote(nodeBin)} ${shellQuote(cliJs)} "$@"\n`],
    ['envoy-pair', `#!/bin/sh\n${SHIM_MARKER}\nENVOY_CLI_ALIAS=envoy-pair exec ${shellQuote(nodeBin)} ${shellQuote(cliJs)} "$@"\n`],
  ];
  const installed = [];
  const skipped = [];
  for (const [name, content] of specs) {
    const dest = join(binDir, name);
    const existing = statSafe(dest);
    if ((existing || refreshOnly) && !isManagedShimFile(dest)) {
      skipped.push(name);
      continue;
    }
    const tmp = `${dest}.tmp-${process.pid}-${Math.random().toString(16).slice(2, 10)}`;
    const fd = fs.openSync(tmp, 'wx', 0o755);
    try {
      fs.writeFileSync(fd, content, 'utf8');
      fs.fchmodSync(fd, 0o755);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, dest);
    installed.push(name);
  }
  return { binDir, installed, skipped };
}

function removeBinShims(home) {
  const binDir = join(home, '.local/bin');
  const removed = [];
  for (const name of SHIM_NAMES) {
    const dest = join(binDir, name);
    if (isManagedShimFile(dest)) {
      fs.unlinkSync(dest);
      removed.push(name);
    }
  }
  return removed;
}

async function cmdLinkBin(home, flags) {
  const asJson = Boolean(flags['--json']);
  const info = await discoverInstall(home);
  if (info.installMode === 'recovery_required') {
    throw new CliError('RECOVERY_REQUIRED', 'Incomplete managed transaction found; run recover first.');
  }
  const runtimeDir = info.runtimeDir && statSafe(join(info.runtimeDir, 'dist', 'cli.js'))?.isFile()
    ? info.runtimeDir
    : pkgRoot;
  const shims = installBinShims(home, runtimeDir);
  emit(
    {
      ok: true,
      status: 'LINKED',
      installMode: info.installMode,
      shims,
      tip: 'Optional tip: choose "Always allow" once in Codex/Antigravity for envoy-pair and agent_envoy_local to avoid repeated approval popups.',
    },
    asJson,
    [
      `LINKED: ${shims.installed.join(', ') || 'none'}${shims.skipped.length ? ` (skipped unmanaged: ${shims.skipped.join(', ')})` : ''}`,
      'Optional tip: choose "Always allow" once in Codex/Antigravity for envoy-pair and agent_envoy_local.',
    ]
  );
}

async function cmdInstall(home, flags) {
  const asJson = Boolean(flags['--json']);
  const autoYes = Boolean(flags['--yes']);
  const pairLatest = Boolean(flags['--pair-latest']);
  const info = await discoverInstall(home);

  if (info.installMode === 'recovery_required') {
    throw new CliError('RECOVERY_REQUIRED', 'Incomplete managed transaction found; run recover first.');
  }

  if (info.installMode === 'manual') {
    if (!info.isCompleteManual) {
      const code = manualInstallError(info);
      throw new CliError(code, 'Conflicting manual or partial Envoy configuration detected; refusing to overwrite.');
    }
    const probe = await callAdmin(info, 'status');
    const panel = probe.online ? (probe.reloadRequired ? 'RELOAD_REQUIRED' : 'ONLINE') : 'OFFLINE';
    let pairing = null;
    if (pairLatest) {
      pairing = await performPair(home, info, {
        latest: true,
        name: flags['--name'],
        lead: flags['--lead'], noReverse: Boolean(flags['--no-reverse']),
        preview: flags['--preview'],
        allowLocalRepo: Boolean(flags['--allow-local-repo'] || flags['--repo']),
        noStart: false,
      });
    }
    const { panelPort } = await import('./installer/manage.mjs');
    const panelUrl = panelUrlFor(panelPort());
    const shims = installBinShims(home, info.runtimeDir && statSafe(join(info.runtimeDir, 'dist', 'cli.js'))?.isFile() ? info.runtimeDir : pkgRoot);
    const panelAfter = pairing?.panel ?? panel;
    const nextSteps = buildNextSteps(panelAfter === 'ONLINE', false, panelUrl);
    const payload = {
      ok: true,
      status: 'ALREADY_CONFIGURED',
      installResult: 'MANUAL_EXISTING',
      installMode: 'manual',
      panel: panelAfter,
      panelUrl,
      shims,
      ...(pairing ? { pairing } : {}),
      nextSteps,
    };
    emit(payload, asJson, [
      `ALREADY_CONFIGURED (manual install preserved)`,
      `Panel URL: ${panelUrl}`,
      ...(pairing ? [`Pairing: ${pairing.status} · ${pairing.group.name} · lead=${pairing.group.lead}`, leadHint] : []),
      ...nextSteps.map((s) => `- ${s}`),
    ]);
    return;
  }

  if (info.hasManagedDestOrphan) {
    throw new CliError('EXISTING_INSTALLATION', 'Existing envoy-desktop-v1 directory found without a transaction journal.');
  }
  if (info.installMode === 'none' && !autoYes && !process.stdin.isTTY) {
    throw new CliError('CONFIRMATION_REQUIRED', 'Pass --yes in non-interactive mode.');
  }

  const { catalog } = await import('./catalog.mjs');
  if (info.installMode === 'none') {
    const host = probeHostChecks(home, catalog);
    if (!host.ok) {
      const firstFail = Object.values(host.checks).find((c) => !c.ok);
      throw new CliError(firstFail?.status || 'PRECHECK_FAILED', 'Host precheck failed.');
    }
  }

  const { manager, freePort, panelPort } = await import('./installer/manage.mjs');
  const port = panelPort();
  const tempBase = stageInstallBase(home, pkgRoot);
  let installResult;
  try {
    const m = manager(home, tempBase, { available: () => freePort(port) });
    installResult = await m.install(() => confirmPrompt(autoYes));
  } finally {
    fs.rmSync(tempBase, { recursive: true, force: true });
  }

  if (installResult === 'CANCELLED') {
    emit({ ok: false, status: 'CANCELLED', installResult, installMode: info.installMode }, asJson, ['CANCELLED']);
    return;
  }

  const afterInfo = await discoverInstall(home);
  const probe = await callAdmin(afterInfo, 'status');
  const panel = probe.online ? (probe.reloadRequired ? 'RELOAD_REQUIRED' : 'ONLINE') : 'OFFLINE';
  let pairing = null;
  const shims = ['INSTALLED', 'UNCHANGED'].includes(installResult)
    ? installBinShims(home, afterInfo.runtimeDir)
    : { binDir: join(home, '.local/bin'), installed: [], skipped: [] };
  if (pairLatest && ['INSTALLED', 'UNCHANGED'].includes(installResult)) {
    pairing = await performPair(home, afterInfo, {
      latest: true,
      name: flags['--name'],
      lead: flags['--lead'], noReverse: Boolean(flags['--no-reverse']),
      preview: flags['--preview'],
      allowLocalRepo: Boolean(flags['--allow-local-repo'] || flags['--repo']),
      noStart: false,
    });
  }
  const panelUrl = panelUrlFor(port);
  const panelAfter = pairing?.panel ?? panel;
  const nextSteps = buildNextSteps(panelAfter === 'ONLINE', installResult === 'INSTALLED', panelUrl);
  const payload = {
    ok: true,
    status: installResult,
    installResult,
    installMode: afterInfo.installMode,
    panel: panelAfter,
    panelUrl,
    shims,
    ...(pairing ? { pairing } : {}),
    nextSteps,
  };
  emit(payload, asJson, [
    `${installResult} (${afterInfo.installMode})`,
    `Panel URL: ${panelUrl}`,
    ...(pairing ? [`Pairing: ${pairing.status} · ${pairing.group.name} · lead=${pairing.group.lead}`, leadHint] : []),
    ...nextSteps.map((s) => `- ${s}`),
  ]);
}

async function cmdRemove(home, cmd, flags) {
  const asJson = Boolean(flags['--json']);
  const autoYes = Boolean(flags['--yes']);
  const { manager, freePort, panelPort } = await import('./installer/manage.mjs');
  const port = panelPort();
  const m = manager(home, pkgRoot, { available: () => freePort(port) });
  const result = await m.remove(() => confirmPrompt(autoYes), cmd === 'recover');
  const removedShims = result !== 'CANCELLED' ? removeBinShims(home) : [];
  emit({ ok: result !== 'CANCELLED', status: result, removedShims }, asJson, [result]);
}

function installedVersion(info) {
  if (!info.runtimeDir) return null;
  try {
    const version = JSON.parse(readSafeFile(join(info.runtimeDir, 'package.json')))?.version;
    if (info.generation && typeof version === 'string') return version;
    // Manual installations can keep their own package manifest.
    const code = readSafeFile(join(info.runtimeDir, 'dist/server.js'));
    return code?.match(/export const PACKAGE_VERSION = ["'](\d+\.\d+\.\d+)["']/)?.[1] ?? version ?? null;
  } catch { return null; }
}

async function cmdUpgrade(home, flags) {
  const info = await discoverInstall(home);
  const json = flags['--json'];
  if (info.installMode === 'recovery_required') throw new CliError('RECOVERY_REQUIRED', 'Run desktop recover first.');
  if (!flags['--yes'] && !process.stdin.isTTY) throw new CliError('CONFIRMATION_REQUIRED', 'Pass --yes in non-interactive mode.');
  if (!info.runtimeDir) throw new CliError('NOT_INSTALLED', 'Run desktop install first.');
  if (!await confirmPrompt(flags['--yes'])) return emit({ ok: false, status: 'CANCELLED' }, json, ['CANCELLED']);
  const previousVersion = installedVersion(info);
  const targetVersion = PACKAGE_VERSION;
  const versions = { previousVersion, targetVersion, version: targetVersion };
  const comparison = compareSemver(previousVersion, targetVersion);
  if (!flags['--force'] && comparison === 0) {
    return emit({ ok: true, status: 'UP_TO_DATE', ...versions }, json, ['UP_TO_DATE v' + targetVersion]);
  }
  if (!flags['--force'] && comparison === 1) throw new CliError('NEWER_INSTALLED', 'Use a newer package to upgrade.');
  const before = await callAdmin(info, 'status');
  const { manager } = await import('./installer/manage.mjs');
  const tempBase = stageInstallBase(home, pkgRoot);
  let backup;
  try {
    backup = manager(home, tempBase).upgrade(info.runtimeDir, info.generation);
  } finally {
    fs.rmSync(tempBase, { recursive: true, force: true });
  }
  const result = { ok: true, status: 'UPGRADED', ...versions, backup, reloaded: false };
  const nextSteps = [];
  try {
    if (SHIM_NAMES.some(name => isManagedShimFile(join(home, '.local/bin', name)))) {
      installBinShims(home, info.runtimeDir, true);
    }
  } catch { nextSteps.push('Run desktop link-bin to refresh the CLI shortcuts.'); }
  if (!before.online) {
    nextSteps.push('The next Envoy automation start will use the new version.');
  } else if (!before.data?.supervised) {
    result.reloadRequired = true;
    nextSteps.push('Restart the Envoy automation in Antigravity once to enable supervised reload.');
  } else if (flags['--no-reload']) {
    result.reloadRequired = true;
    nextSteps.push('Run agent-envoy desktop reload when ready.');
  } else {
    try {
      const worker = await reloadWorker(info, before, flags['--force'], targetVersion);
      Object.assign(result, { reloaded: true, activeGroups: worker.activeGroups, pid: worker.pid });
    } catch (error) {
      result.reloadRequired = true;
      result.reloadError = errCode(error);
      if (result.reloadError === 'RELOAD_BLOCKED') {
        nextSteps.push('Files upgraded on disk. Panel reload deferred due to pending work or live session data. ' + reloadAdvice);
      } else nextSteps.push('Reload unconfirmed. Check desktop status and restart the Envoy automation in Antigravity if needed.');
    }
  }
  emit({ ...result, nextSteps }, json, [
    'UPGRADED v' + targetVersion + (result.reloaded ? ' · reloaded · active groups ' + result.activeGroups : ''),
    'Backup: ' + backup, ...nextSteps,
  ]);
}

const reloadAdvice = 'Run agent-envoy desktop reload when idle, or use --force to reload now. This rotates pair_code and clears in-memory attachments.';

async function cmdReload(home, flags) {
  const info = await discoverInstall(home);
  if (info.installMode === 'recovery_required') throw new CliError('RECOVERY_REQUIRED', 'Run recover first.');
  const before = await callAdmin(info, 'status');
  const worker = await reloadWorker(info, before, flags['--force']);
  const { previousVersion, version, activeGroups, pid } = worker;
  emit({ ok: true, status: 'RELOADED', ...worker }, flags['--json'],
    [`RELOADED ${previousVersion} → ${version} · PID ${pid} · ${activeGroups} active group(s)`]);
}

async function reloadWorker(info, before, force, targetVersion) {
  if (!before.online) throw new CliError('OFFLINE', 'Start the Envoy automation in Antigravity first.');
  if (before.error) throw new CliError(before.status);
  const restart = 'Restart the Envoy automation in Antigravity once to enable reload.';
  if (before.reloadRequired) throw new CliError('RELOAD_REQUIRED', restart);
  const previousPid = before.data?.pid;
  const previousVersion = before.data?.appVersion;
  if (!before.adminSupported || !Number.isInteger(previousPid)) throw new CliError('NOT_SUPERVISED', restart);

  const auth = info.generation ? { generation: info.generation } : {};
  const reply = await socketPost(info.socketPath, '/admin', { op: 'reload', ...auth, force: Boolean(force) });
  if (reply.statusCode !== 200 || reply.data?.status !== 'RELOADING') {
    const status = reply.data?.status || 'PANEL_UNREACHABLE';
    if (status === 'RELOAD_BLOCKED') throw new CliError(status, 'Pending work or live session data. ' + reloadAdvice);
    throw new CliError(status, status === 'NOT_SUPERVISED' ? restart : status);
  }

  // During handover the socket may be absent while the registry is still locked.
  // Poll read-only and never resubmit the reload request.
  const deadline = performance.now() + 10000;
  while (true) {
    await delay(100);
    const left = Math.ceil(deadline - performance.now());
    if (left <= 0) throw new CliError('RELOAD_TIMEOUT', 'No new panel worker confirmed within 10 seconds.');
    let response;
    try {
      response = await socketPost(info.socketPath, '/admin', { op: 'status', ...auth }, Math.min(left, 1000));
    } catch (e) {
      if (['ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE'].includes(e.code)) continue;
      throw new CliError('PANEL_UNREACHABLE');
    }
    const { pid, appVersion: version, groups, status } = response.data ?? {};
    if (response.statusCode !== 200 || status !== 'ONLINE' || !Number.isInteger(pid) ||
        (targetVersion && version !== targetVersion) || pid === previousPid || pid === reply.data.pid) continue;
    const activeGroups = groups.filter((g) => g.active).length;
    return { previousVersion, version, activeGroups, pid };
  }
}

async function cmdStatus(home, flags) {
  const asJson = Boolean(flags['--json']);
  const info = await discoverInstall(home);
  if (info.installMode === 'recovery_required') {
    throw new CliError('RECOVERY_REQUIRED', 'Incomplete managed transaction found; run recover first.');
  }
  const { panelPort } = await import('./installer/manage.mjs');
  const panelUrl = panelUrlFor(panelPort());
  const probe = await callAdmin(info, 'status');
  if (probe.online) {
    if (probe.reloadRequired) {
      await emitStatus(info, probe.data, { ok: false, status: 'RELOAD_REQUIRED', panel: 'RELOAD_REQUIRED', panelUrl, installMode: info.installMode }, asJson, [
        'Panel: RELOAD_REQUIRED',
        `Panel URL: ${panelUrl}`,
      ]);
      process.exitCode = 1;
      return;
    }
    if (!probe.adminSupported) {
      return emitStatus(info, probe.data,
        {
          ok: true,
          status: 'ONLINE',
          panel: 'ONLINE',
          panelUrl,
          adminSupported: false,
          installMode: info.installMode,
          health: probe.health ?? null,
          nextStep: 'Reload Envoy panel to enable CLI pairing via /admin.',
        },
        asJson,
        [`Panel: ONLINE (${info.installMode})`, `Panel URL: ${panelUrl}`, 'Admin route unavailable; reload Envoy panel to pair via CLI.']
      );
    }
    if (probe.error) throw new CliError(probe.status || 'UNAVAILABLE');
    const restorableSet = new Set(probe.data.restorable ?? []);
    const groups = (probe.data.groups ?? []).map((g) => formatGroupOnline(g, restorableSet));
    const payload = { ok: true, status: 'ONLINE', panel: 'ONLINE', panelUrl, installMode: info.installMode, groups };
    return emitStatus(info, probe.data, payload, asJson, [
      `Panel: ONLINE (${info.installMode}) · groups=${groups.length}`,
      `Panel URL: ${panelUrl}`,
      ...groups.map((g) => `- ${g.name} · lead=${g.lead} [${g.active ? 'ACTIVE' : 'PAUSED'}]${g.pairCode ? ` #${g.pairCode}` : ''} (${g.id})`),
    ]);
  }

  const ro = await readRegistryReadOnly(info.pairDir);
  const recentSet = new Set(ro.recent);
  const groups = ro.groups.map((g) => formatGroupOffline(g, recentSet));
  const nextStep = buildNextSteps(false, false, panelUrl)[0];
  const payload = { ok: true, status: 'OFFLINE', panel: 'OFFLINE', panelUrl, installMode: info.installMode, groups, nextStep };
  return emitStatus(info, probe.data, payload, asJson, [
    `Panel: OFFLINE (${info.installMode}) · groups=${groups.length}`,
    `Panel URL: ${panelUrl}`,
    ...groups.map((g) => `- ${g.name} · lead=${g.lead} [${g.autoRestoreQueued ? 'STAGED' : 'PAUSED'}] (${g.id})`),
    `Next: ${nextStep}`,
  ]);
}

async function cmdChats(home, flags) {
  const asJson = Boolean(flags['--json']);
  const limit = flags['--limit'] ?? 10;
  const { catalog } = await import('./catalog.mjs');
  const info = await discoverInstall(home);
  const list = catalog(home);
  const probe = await callAdmin(info, 'status');
  let groups = [];
  if (probe.online && probe.adminSupported && !probe.error) {
    groups = probe.data.groups ?? [];
  } else {
    const ro = await readRegistryReadOnly(info.pairDir);
    groups = ro.groups;
  }
  const memberMap = findMemberGroupMap(groups);
  const project = (role) =>
    list[role].slice(0, limit).map((c) => ({
      id: c.id,
      title: c.title,
      busy: Boolean(c.busy),
      context: c.context ?? null,
      pairedGroup: memberMap.get(`${role}:${c.id.toLowerCase()}`)?.name ?? null,
    }));
  const payload = {
    ok: true,
    installMode: info.installMode,
    panel: probe.online ? (probe.reloadRequired ? 'RELOAD_REQUIRED' : 'ONLINE') : 'OFFLINE',
    codex: project('codex'),
    agy: project('agy'),
  };
  emit(payload, asJson, [
    `Codex (${payload.codex.length}):`,
    ...payload.codex.map((c) => `  - ${c.id} | ${c.title}${c.pairedGroup ? ` [paired: ${c.pairedGroup}]` : ''}`),
    `AGY (${payload.agy.length}):`,
    ...payload.agy.map((c) => `  - ${c.id} | ${c.title}${c.busy ? ' [busy]' : ''}${c.pairedGroup ? ` [paired: ${c.pairedGroup}]` : ''}`),
  ]);
}

async function cmdToggle(home, cmd, target, flags) {
  const asJson = Boolean(flags['--json']);
  const info = await discoverInstall(home);
  if (info.installMode === 'recovery_required') {
    throw new CliError('RECOVERY_REQUIRED', 'Incomplete managed transaction found; run recover first.');
  }
  const probe = await callAdmin(info, 'status');
  if (probe.online) {
    if (probe.reloadRequired || !probe.adminSupported) {
      throw new CliError('RELOAD_REQUIRED', 'Live panel does not support /admin; reload Envoy panel first.');
    }
    if (probe.error) throw new CliError(probe.status || 'UNAVAILABLE');
    const g = matchGroup(probe.data.groups ?? [], target);
    const updated = await callAdmin(info, 'set', { group: { action: cmd, revision: probe.data.revision, id: g.id } });
    if (updated.error || updated.reloadRequired || !updated.online) {
      throw new CliError(updated.reloadRequired ? 'RELOAD_REQUIRED' : updated.status || 'UNAVAILABLE');
    }
    const restorableSet = new Set(updated.data.restorable ?? []);
    const row = (updated.data.groups ?? []).find((x) => x.id === g.id);
    const status = cmd === 'start' ? 'STARTED' : 'PAUSED';
    emit(
      { ok: true, status, panel: 'ONLINE', installMode: info.installMode, group: formatGroupOnline(row, restorableSet) },
      asJson,
      [`${status}: ${row.name} (${row.id})`]
    );
    return;
  }

  const ro = await readRegistryReadOnly(info.pairDir);
  if (!ro.hasGroupsFile) throw new CliError('BAD_GROUP', 'No saved groups found.');
  const targetGroup = matchGroup(ro.groups, target);

  // Re-probe once right before committing offline.
  const late = await callAdmin(info, 'status');
  if (late.online) {
    if (late.reloadRequired || !late.adminSupported) {
      throw new CliError('RELOAD_REQUIRED', 'Live panel does not support /admin; reload Envoy panel first.');
    }
    if (late.error) throw new CliError(late.status || 'UNAVAILABLE');
    const liveGroup = matchGroup(late.data.groups ?? [], target);
    if (liveGroup.id !== targetGroup.id || liveGroup.codex !== targetGroup.codex || liveGroup.agy !== targetGroup.agy) {
      throw new CliError('PROFILES_CHANGED');
    }
    const updated = await callAdmin(info, 'set', { group: { action: cmd, revision: late.data.revision, id: liveGroup.id } });
    if (updated.error || updated.reloadRequired || !updated.online) {
      throw new CliError(updated.reloadRequired ? 'RELOAD_REQUIRED' : updated.status || 'UNAVAILABLE');
    }
    const restorableSet = new Set(updated.data.restorable ?? []);
    const row = (updated.data.groups ?? []).find((x) => x.id === liveGroup.id);
    const status = cmd === 'start' ? 'STARTED' : 'PAUSED';
    emit(
      { ok: true, status, panel: 'ONLINE', installMode: info.installMode, group: formatGroupOnline(row, restorableSet) },
      asJson,
      [`${status}: ${row.name} (${row.id})`]
    );
    return;
  }

  const { Registry } = await import('./profiles.mjs');
  const reg = new Registry(info.pairDir);
  if (reg.generation !== ro.generation) throw new CliError('PROFILES_CHANGED');
  const g = matchGroup(reg.groups, targetGroup.id);
  const recentSet = new Set(reg.recent);
  if (cmd === 'start') recentSet.add(g.id);
  else recentSet.delete(g.id);
  reg.commit(reg.groups, [...recentSet]);
  const updatedSet = new Set(reg.recent);
  const status = cmd === 'start' ? 'STAGED' : 'PAUSED_OFFLINE';
  emit(
    {
      ok: true,
      status,
      panel: 'OFFLINE',
      installMode: info.installMode,
      autoRestoreOnStart: cmd === 'start',
      group: formatGroupOffline(g, updatedSet),
    },
    asJson,
    [`${status}: ${g.name} (${g.id})`]
  );
}

async function cmdAccess(home, target, flags) {
  const asJson = Boolean(flags['--json']);
  const patch = {};
  if (flags['--lead']) patch.lead = flags['--lead'];
  if (flags['--preview'] !== undefined) patch.localPreview = flags['--preview'] === 'on';
  if (flags['--repo'] !== undefined) patch.localRepo = flags['--repo'] === 'on';
  const info = await discoverInstall(home);
  if (info.installMode === 'recovery_required') {
    throw new CliError('RECOVERY_REQUIRED', 'Incomplete managed transaction found; run recover first.');
  }
  const preview = (group) => {
    const {lead = group.lead, ...access} = patch;
    const after = {...group, lead, peerAccess:{...group.peerAccess, ...access}};
    emit({ok:true, status:'DRY_RUN', dryRun:true, group:after}, asJson,
      [`DRY_RUN: ${group.name} · lead=${lead} preview=${after.peerAccess.localPreview} repo=${after.peerAccess.localRepo}`]);
  };
  const applyOnline = async (probe) => {
    if (probe.reloadRequired || !probe.adminSupported) {
      throw new CliError('RELOAD_REQUIRED', 'Live panel does not support /admin; reload Envoy panel first.');
    }
    if (probe.error) throw new CliError(probe.status || 'UNAVAILABLE');
    const g = matchGroup(probe.data.groups ?? [], target);
    if (flags['--dry-run']) return preview(formatGroupOnline(g, new Set(probe.data.restorable ?? [])));
    const updated = await callAdmin(info, 'set', { group: { action: 'peer_access', revision: probe.data.revision, id: g.id, ...patch } });
    if (updated.error || updated.reloadRequired || !updated.online) {
      throw new CliError(updated.reloadRequired ? 'RELOAD_REQUIRED' : updated.status || 'UNAVAILABLE');
    }
    const restorableSet = new Set(updated.data.restorable ?? []);
    const row = (updated.data.groups ?? []).find((x) => x.id === g.id);
    const formatted = formatGroupOnline(row, restorableSet);
    emit(
      { ok: true, status: 'UPDATED', panel: 'ONLINE', installMode: info.installMode, group: formatted },
      asJson,
      [
        `UPDATED: ${row.name} (${row.id}) · lead=${formatted.lead} preview=${formatted.peerAccess.localPreview ? 'on' : 'off'} repo=${formatted.peerAccess.localRepo ? 'on' : 'off'}`,
      ]
    );
  };
  const probe = await callAdmin(info, 'status');
  if (probe.online) {
    await applyOnline(probe);
    return;
  }

  const ro = await readRegistryReadOnly(info.pairDir);
  if (!ro.hasGroupsFile) throw new CliError('BAD_GROUP', 'No saved groups found.');
  const targetGroup = matchGroup(ro.groups, target);
  if (flags['--dry-run']) return preview(formatGroupOffline(targetGroup, new Set(ro.recent)));

  // Re-probe once right before committing offline.
  const late = await callAdmin(info, 'status');
  if (late.online) {
    const live = matchGroup(late.data?.groups ?? [], target);
    if (live.id !== targetGroup.id || live.codex !== targetGroup.codex || live.agy !== targetGroup.agy) {
      throw new CliError('PROFILES_CHANGED');
    }
    await applyOnline(late);
    return;
  }

  const { Registry } = await import('./profiles.mjs');
  const reg = new Registry(info.pairDir);
  if (reg.generation !== ro.generation) throw new CliError('PROFILES_CHANGED');
  const g = matchGroup(reg.groups, targetGroup.id);
  const nextPreview = patch.localPreview !== undefined ? patch.localPreview : normalizePeerAccess(g).localPreview;
  const nextRepo = patch.localRepo !== undefined ? patch.localRepo : g.localRepo === true;
  const entry = { ...g };
  if (patch.lead) entry.lead = patch.lead;
  entry.localPreview = nextPreview;
  if (nextRepo) entry.localRepo = true;
  else delete entry.localRepo;
  const nextGroups = reg.groups.map((row) => (row === g ? entry : row));
  reg.commit(nextGroups, [...reg.recent]);
  const updatedSet = new Set(reg.recent);
  const formatted = formatGroupOffline(entry, updatedSet);
  emit(
    { ok: true, status: 'UPDATED_OFFLINE', panel: 'OFFLINE', installMode: info.installMode, group: formatted },
    asJson,
    [
      `UPDATED_OFFLINE: ${entry.name} (${entry.id}) · lead=${formatted.lead} preview=${formatted.peerAccess.localPreview ? 'on' : 'off'} repo=${formatted.peerAccess.localRepo ? 'on' : 'off'}`,
    ]
  );
}

function delegateReadiness(configured) {
  return { configured, clientToolsLoaded:'unknown', dynamicRefreshAttempted:false, listChangedSent:false,
    reloadRequired:'unknown', roundTripVerified:'unverified',
    nextStep:'Run envoy_doctor in Codex. If envoy_delegate is missing, refresh only agent_envoy_local in Codex.' };
}
async function cmdApprove(home, flags, args) {
  const action = args[0] === 'list' ? 'list' : args[0] === 'revoke' ? 'revoke' : 'grant';
  if (args.length !== (action === 'revoke' ? 2 : 1) ||
      (action !== 'grant' && Object.keys(flags).some(k => k !== '--json' && !(action === 'list' && k === '--group'))))
    throw new CliError('USAGE');
  const number = key => {
    if (flags[key] === undefined) return;
    if (!/^\d+$/.test(flags[key])) throw new CliError('USAGE');
    return Number(flags[key]);
  };
  const probe = await callAdmin(await discoverInstall(home), 'approve', {
    action, target:args.at(-1), group:flags['--group'], dryRun:!!flags['--dry-run'],
    scope:flags['--scope'], round:number('--round'), ttl:number('--ttl')
  });
  if (!probe.online) throw new CliError('PANEL_OFFLINE');
  if (!probe.adminSupported || probe.status === 'BAD_ACTION') throw new CliError('RELOAD_REQUIRED');
  if (probe.error) throw new CliError(probe.status);
  const edit = probe.data.edit;
  const lines = action === 'list' ? [
    ...edit.rooms.map(r => [r.groupName,r.roomId,'R'+r.round,r.approvalState ?? 'open'].join(' · ')),
    ...edit.approvals.map(a => [a.id,a.roomId,'R'+a.approvedRound,a.state,new Date(a.expiresAt).toISOString()].join(' · '))
  ] : [edit.status+' · #'+edit.roomId.slice(3,11)+' · R'+edit.approvedRound+' · '+new Date(edit.expiresAt).toISOString(),
    edit.id || '', ...(edit.ticket?['Private ticket · '+edit.ticket]:[]), 'Local edits and tests only. No push, merge or publish.'];
  emit({ok:true,...edit},!!flags['--json'],lines);
}

async function cmdDelegate(home, action, flags) {
  const info = await discoverInstall(home);
  if (info.installMode === 'recovery_required') throw new CliError('RECOVERY_REQUIRED');
  const request = { action, group:flags['--group'], from:flags['--from'], to:flags['--to'], dryRun:!!flags['--dry-run'] };
  const probe = await callAdmin(info, 'delegates', request);
  let edit, groups;
  if (probe.online) {
    if (!probe.adminSupported || probe.status === 'BAD_ACTION') throw new CliError('RELOAD_REQUIRED');
    if (probe.error) throw new CliError(probe.status);
    edit = probe.data.edit;
    if (!edit) throw new CliError('RELOAD_REQUIRED');
    if (action === 'list') groups = (await callAdmin(info, 'status')).data?.groups;
  } else {
    const { Registry, editDelegates } = await import('./profiles.mjs');
    try {
      const ro = await readRegistryReadOnly(info.pairDir);
      groups = ro.groups;
      if (!ro.hasGroupsFile && action !== 'list') throw new CliError('BAD_GROUP');
      if (request.dryRun || action === 'list') edit = editDelegates(ro, request);
      else {
        const registry = new Registry(info.pairDir, { panel:true, existingOnly:true });
        try { edit = editDelegates(registry, request); } finally { registry.releasePanelLock(); }
      }
    } catch (error) {
      if (error.message === 'NAME_IN_USE') throw new CliError('AMBIGUOUS_GROUP');
      throw error;
    }
  }
  const panel = probe.online ? 'ONLINE' : 'OFFLINE';
  const status = edit.dryRun ? 'DRY_RUN' : edit.applied ? 'UPDATED_' + panel : action === 'list' ? 'LIST' : 'NOOP';
  if (action === 'list') {
    if (!groups) throw new CliError('RELOAD_REQUIRED');
    const { memberGroup } = await import('./profiles.mjs');
    const scope = request.group === undefined ? null : memberGroup(groups,request.group).id;
    Object.assign(edit, await receiptTopology(info,groups,edit.delegates,scope));
  }
  const readiness = delegateReadiness(edit.configured);
  emit({ok:true,status,panel,...edit,delegateReadiness:readiness}, !!flags['--json'],
    [status,...(action === 'list' ? receiptLines(edit) : edit.delegates.map(e=>e.from+' -> '+e.to)),...(edit.configured?[readiness.nextStep]:[])]);
}

async function cmdMembers(home, cmd, flags) {
  const action = cmd.split(' ')[1];
  const { '--group': group, '--chat': chat, '--side': side, '--repo': repo } = flags;
  if (!group?.trim()) throw new CliError('BAD_GROUP');
  if (action !== 'list' && (!['codex', 'agy'].includes(side) || !UUID_RE.test(chat))) {
    throw new CliError('BAD_MEMBER', 'Use --side codex|agy and --chat with an exact UUID.');
  }
  if (repo !== undefined && !['on', 'off'].includes(repo)) throw new CliError('USAGE', '--repo expects on or off.');
  const request = {
    action, group, side, chat, dryRun: !!flags['--dry-run'], noStart: !!flags['--no-start'],
    oldMainAsHelper: !!flags['--old-main-as-helper'], noReverse: !!flags['--no-reverse'],
    localPreview: flags['--preview'] === undefined ? undefined : flags['--preview'] === 'on',
    localRepo: repo === undefined ? undefined : repo === 'on',
  };
  const info = await discoverInstall(home);
  if (info.installMode === 'recovery_required') throw new CliError('RECOVERY_REQUIRED');
  const probe = await callAdmin(info, 'members', request);
  let edit;
  if (probe.online) {
    if (!probe.adminSupported || probe.status === 'BAD_ACTION') throw new CliError('RELOAD_REQUIRED');
    if (probe.error) throw new CliError(probe.status);
    edit = probe.data.edit;
    if (!edit) throw new CliError('RELOAD_REQUIRED');
  } else {
    const { Registry, planMembers } = await import('./profiles.mjs');
    const { catalog, available } = await import('./catalog.mjs');
    const { pendingJobs } = await import('./tasks.mjs');
    const ro = await readRegistryReadOnly(info.pairDir).catch(error => {
      if (error.message === 'NAME_IN_USE') throw new CliError('AMBIGUOUS_GROUP');
      throw error;
    });
    if (!ro.hasGroupsFile) throw new CliError('BAD_GROUP');
    const apply = registry => {
      const { next, remember, result } = planMembers(registry, request, () => catalog(home), false, (role, id) => available(role, id, home));
      if (result.changed) {
        const current = registry.groups.find(g => g.id === result.before.id);
        if (pendingJobs(info.pairDir, current.key)) return { ...result, blockers: ['tasks'], error: 'UNFINISHED_TASKS' };
        if (!request.dryRun) registry.commit(next, remember);
      }
      return result;
    };
    if (request.dryRun || action === 'list') edit = apply(ro);
    else {
      const registry = new Registry(info.pairDir, { panel: true, existingOnly: true });
      try {
        if (registry.generation !== ro.generation) throw new CliError('PROFILES_CHANGED');
        edit = apply(registry);
      } finally { registry.releasePanelLock(); }
    }
  }
  const panel = probe.online ? 'ONLINE' : 'OFFLINE';
  const json = !!flags['--json'];
  if (edit.error) {
    if (edit.dryRun && !json) process.stderr.write(JSON.stringify(edit, null, 2) + '\n');
    return fail(edit.error, edit.error, json, { ...edit, panel, applied: false });
  }
  const applied = edit.changed && !edit.dryRun;
  const readiness = helperReadiness(applied ? edit.configuredAfter : edit.configuredBefore, side);
  const status = edit.dryRun ? 'PREVIEW' : action === 'list' ? 'LIST' : applied ? 'UPDATED' : 'UNCHANGED';
  const result = { ok: true, status, panel, ...edit, applied, helperReadiness: readiness };
  const lines = [`${status} (${panel}) · ${edit.after.name} (${edit.after.id})`];
  if (edit.dryRun) lines.push(JSON.stringify(edit, null, 2));
  else for (const role of ['codex', 'agy']) lines.push(`${role}: ${edit.after[role]} · helpers: ${edit.after.helpers[role].join(', ') || '-'}`);
  if (edit.rooms) lines.push(edit.rooms);
  if (action === 'add' && side === 'codex' && !edit.dryRun) {
    result.delegateReadiness = delegateReadiness(true);
    result.receipt = 'Async receipts enabled to this group’s Main via envoy_delegate(action="deliver").';
    lines.push(result.receipt, result.delegateReadiness.nextStep);
  } else if (applied && !edit.configuredBefore && edit.configuredAfter) lines.push(readiness.nextStep);
  emit(result, json, lines);
}

export async function runDesktopCli(args = []) {
  const asJson = args.includes('--json');
  const nested = args[0] === 'delegate' || args[0] === 'helper' || (args[0] === 'pair' && args[1] === 'replace');
  const cmd = nested ? args.slice(0, 2).join(' ') : args[0];
  if (!cmd || cmd === 'help' || cmd === '-h' || cmd === '--help') {
    process.stdout.write(helpText());
    return;
  }
  try {
    const { flags, positionals } = parseCommandArgs(cmd, args.slice(nested ? 2 : 1));
    process.umask(0o077);
    const home = checkRuntimeAndHome();
    if (args[0] === 'delegate') return await cmdDelegate(home, args[1], flags);
    if (nested) return await cmdMembers(home, cmd, flags);
    switch (cmd) {
      case 'approve': return await cmdApprove(home, flags, positionals);
      case 'doctor':
        await cmdDoctor(home, flags);
        return;
      case 'install':
        await cmdInstall(home, flags);
        return;
      case 'link-bin':
        await cmdLinkBin(home, flags);
        return;
      case 'uninstall':
      case 'recover':
        await cmdRemove(home, cmd, flags);
        return;
      case 'upgrade':
        await cmdUpgrade(home, flags);
        return;
      case 'reload':
        await cmdReload(home, flags);
        return;
      case 'status':
        await cmdStatus(home, flags);
        return;
      case 'chats':
        await cmdChats(home, flags);
        return;
      case 'pair': {
        const info = await discoverInstall(home);
        if (info.installMode === 'recovery_required') {
          throw new CliError('RECOVERY_REQUIRED', 'Incomplete managed transaction found; run recover first.');
        }
        const out = await performPair(home, info, {
          auto: Boolean(flags['--auto']),
          latest: Boolean(flags['--latest']),
          codex: flags['--codex'],
          agy: flags['--agy'],
          name: flags['--name'],
          lead: flags['--lead'], noReverse: Boolean(flags['--no-reverse']),
          preview: flags['--preview'],
          allowLocalRepo: Boolean(flags['--allow-local-repo'] || flags['--repo']),
          noStart: Boolean(flags['--no-start']),
        });
        emit(out, asJson, [
          out.leadHint,
          `${out.status} (${out.panel}) · ${out.group.name} · lead=${out.group.lead}${out.group.pairCode ? ` #${out.group.pairCode}` : ''}`,
        ]);
        return;
      }
      case 'access':
        await cmdAccess(home, positionals[0], flags);
        return;
      case 'start':
      case 'pause':
        await cmdToggle(home, cmd, positionals[0], flags);
        return;
      default:
        throw new CliError('USAGE', `Unknown desktop subcommand: ${cmd}`);
    }
  } catch (e) {
    fail(errCode(e), e instanceof CliError ? e.message : errCode(e), asJson);
  }
}

if (process.argv[1]) {
  try {
    if (fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
      await runDesktopCli(process.argv.slice(2));
    }
  } catch {
    // Ignore unresolved argv[1] when imported.
  }
}
