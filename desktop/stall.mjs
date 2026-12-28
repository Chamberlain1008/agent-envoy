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
  #stalled = false;
  #observedAt = null;
  #stalledSec = null;
  #alerted = new Set();
  constructor({ thresholdMs = stallThresholdMs(), now = () => Date.now() } = {}) {
    this.thresholdMs = thresholdMs;
    this.now = now;
  }
  reset() {
    this.#key = null;
    this.#steps = null;
    this.#since = null;
    this.#stalled = false;
    this.#observedAt = null;
    this.#stalledSec = null;
  }
  clear() {
    this.reset();
    this.#alerted.clear();
  }
  status() {
    if (!this.#stalled || this.#key === null || this.#observedAt === null || this.#since === null) return null;
    const ts = this.now();
    const maxFreshMs = Math.max(this.thresholdMs * 2, 120_000);
    if (ts < this.#observedAt || ts - this.#observedAt > maxFreshMs) return null;
    return { role: 'agy', key: this.#key, stalledSec: this.#stalledSec };
  }
  observe({ waiting, busy, steps, updatedAt, startedAt, key = 'default' }) {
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
      this.#stalled = false;
      this.#observedAt = null;
      this.#stalledSec = null;
    }
    if (initial && Number.isSafeInteger(updatedAt) && updatedAt > 0 && updatedAt <= ts) {
      const floor = Number.isSafeInteger(startedAt) && startedAt > 0 ? Math.min(startedAt, ts) : 0;
      const effectiveUpdated = Math.max(updatedAt, floor);
      const hostIdle = ts - effectiveUpdated;
      if (hostIdle > 0 && hostIdle <= 24 * 3600 * 1000) {
        this.#since = ts - Math.min(hostIdle, this.thresholdMs * 12);
      }
    }
    const elapsed = ts - this.#since;
    if (elapsed < this.thresholdMs) {
      this.#stalled = false;
      this.#observedAt = null;
      this.#stalledSec = null;
      return { stalled: false, justStalled: false, elapsedMs: elapsed };
    }
    const justStalled = !this.#alerted.has(key);
    if (justStalled) {
      this.#alerted.add(key);
      if (this.#alerted.size > 64) {
        const oldest = this.#alerted.values().next().value;
        this.#alerted.delete(oldest);
      }
    }
    const stalledSec = Math.max(1, Math.floor(elapsed / 1000));
    this.#stalled = true;
    this.#observedAt = ts;
    this.#stalledSec = stalledSec;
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
