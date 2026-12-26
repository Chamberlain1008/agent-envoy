import { execFile } from 'node:child_process';

export const DEFAULT_STALL_MS = 120_000;

export function stallThresholdMs(env = process.env) {
  const raw = env?.ENVOY_STALL_MS;
  if (raw === undefined || raw === '') return DEFAULT_STALL_MS;
  if (!/^\d+$/.test(String(raw))) return DEFAULT_STALL_MS;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1000 && n <= 3_600_000 ? n : DEFAULT_STALL_MS;
}

export function desktopNotify(title, subtitle, body, env = process.env, runner = execFile) {
  if (process.platform !== 'darwin' || env?.ENVOY_NO_DESKTOP_NOTIFY === '1') {
    return Promise.resolve(false);
  }
  const clean = (s, max) =>
    String(s ?? '')
      .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max);
  const args = [
    '-e',
    'on run argv',
    '-e',
    'display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)',
    '-e',
    'end run',
    '--',
    clean(body, 220),
    clean(title, 60) || 'Agent Envoy',
    clean(subtitle, 60),
  ];
  return new Promise((resolve) => {
    try {
      runner('/usr/bin/osascript', args, { timeout: 5000, maxBuffer: 16384 }, (err) => {
        resolve(!err);
      });
    } catch {
      resolve(false);
    }
  });
}

export class PeerStallTracker {
  #key = null;
  #steps = null;
  #since = null;
  #notified = false;
  constructor({ thresholdMs = stallThresholdMs(), now = () => Date.now() } = {}) {
    this.thresholdMs = thresholdMs;
    this.now = now;
  }
  reset() {
    this.#key = null;
    this.#steps = null;
    this.#since = null;
    this.#notified = false;
  }
  observe({ waiting, busy, steps, updatedAt, key = 'default' }) {
    if (!waiting || !busy) {
      this.reset();
      return { stalled: false, justStalled: false };
    }
    const ts = this.now();
    const stepVal = Number.isSafeInteger(steps) && steps >= 0 ? steps : null;
    const initial = this.#key !== key || this.#since === null;
    if (initial || this.#steps !== stepVal) {
      this.#key = key;
      this.#steps = stepVal;
      this.#since = ts;
      this.#notified = false;
    }
    if (initial && Number.isSafeInteger(updatedAt) && updatedAt > 0 && updatedAt <= ts) {
      const hostIdle = ts - updatedAt;
      if (hostIdle > 0 && hostIdle <= 24 * 3600 * 1000) {
        this.#since = ts - Math.min(hostIdle, this.thresholdMs * 12);
      }
    }
    const elapsed = ts - this.#since;
    if (elapsed < this.thresholdMs) {
      return { stalled: false, justStalled: false, elapsedMs: elapsed };
    }
    const justStalled = !this.#notified;
    this.#notified = true;
    const stalledSec = Math.max(1, Math.floor(elapsed / 1000));
    return {
      stalled: true,
      justStalled,
      info: {
        role: 'agy',
        stalledSec,
        suspectedApprovalWait: true,
        hint: 'Antigravity has been busy with unchanged steps for >2 min (likely waiting for a manual browser/tool approval). Tell the user to check Antigravity once, do NOT poll or resend, and continue other work — the reply will queue automatically once approved.',
      },
    };
  }
}
