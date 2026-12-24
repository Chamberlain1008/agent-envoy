import { createHash, randomUUID } from "node:crypto";
import { constants, watch, type FSWatcher } from "node:fs";
import { access, link, lstat, mkdir, open, readdir, realpath, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { RawRoomMessage } from "../types.js";

const ROOM_ID = /^rm_[a-z0-9]{16,32}$/;
const KEY = /^[A-Za-z0-9_-]{1,128}$/;
const MESSAGE = /^\d{6}\.json$/;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const hasCode = (e: unknown, code: string) => (e as NodeJS.ErrnoException)?.code === code;
const unsafe = () => new Error("UNSAFE_LOCAL_PATH: require private directories and regular files.");

export interface LocalRoom {
  version: 1;
  roomId: string;
  topic: string;
  opener: string;
  expectedPeer: string;
  createdAt: string;
}

interface Entry extends RawRoomMessage {
  seq: number;
  idempotencyKey: string;
  bodySha256: string;
}

async function checkDir(path: string, create = false) {
  if (create) {
    try { await mkdir(path, { mode: 0o700 }); }
    catch (e) { if (!hasCode(e, "EEXIST")) throw e; }
  }
  const info = await lstat(path);
  if (!info.isDirectory() || (info.mode & 0o077) || info.uid !== process.getuid?.()) throw unsafe();
}

// Reject symlinks before opening files. Same-UID processes are not a security boundary.
async function readJson(path: string) {
  const stat = await lstat(path);
  if (!stat.isFile() || (stat.mode & 0o077) || stat.uid !== process.getuid?.()) throw unsafe();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const current = await file.stat();
    if (current.ino !== stat.ino || current.dev !== stat.dev) throw unsafe();
    return JSON.parse(await file.readFile("utf8"));
  } finally { await file.close(); }
}

// link() is the only commit point. No reader ever sees an incomplete record.
async function publish(room: string, destination: string, value: unknown) {
  const tmp = join(room, "tmp", randomUUID() + ".tmp");
  const file = await open(tmp, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(value));
      await file.sync();
    } finally { await file.close(); }
    try { await link(tmp, destination); }
    catch (err) {
      if (!hasCode(err, "EEXIST")) throw err;
      if ((await lstat(destination)).isSymbolicLink()) throw unsafe();
      return false;
    }
    return true;
  } finally {
    await unlink(tmp).catch(e => { if (!hasCode(e, "ENOENT")) throw e; });
  }
}

async function list(dir: string) {
  const files = await readdir(dir, { withFileTypes: true });
  if (files.some(f => f.isSymbolicLink() || (MESSAGE.test(f.name) && !f.isFile()))) throw unsafe();
  return files.map(f => f.name).filter(name => MESSAGE.test(name)).sort();
}

export class LocalStore {
  // The desktop bridge reads and writes through one store. A same-store
  // append can wake local readers without waiting for a coalesced fs event.
  // This is only a hint. Readers still validate the authoritative log.
  private readonly listeners = new Map<string, Set<() => void>>();
  constructor(private readonly base: string) {}

  private subscribe(room: string, wake: () => void) {
    let active = this.listeners.get(room);
    if (!active) this.listeners.set(room, active = new Set());
    active.add(wake);
    return () => {
      active.delete(wake);
      if (!active.size) this.listeners.delete(room);
    };
  }

  private notify(room: string) {
    // Empty string is reserved for inbox waits. All room IDs are validated.
    for (const key of [room, ""]) this.listeners.get(key)?.forEach(wake => wake());
  }

  private async root(create = false) {
    if (!isAbsolute(this.base) || !process.getuid) throw unsafe();
    const base = resolve(this.base);
    if (base === dirname(base)) throw unsafe();
    // A trusted parent may include the macOS /var alias. Never follow links inside the store.
    if (create) await mkdir(dirname(base), { recursive: true, mode: 0o700 });
    await checkDir(base, create);
    const rooms = join(await realpath(base), "rooms");
    await checkDir(rooms, create);
    return rooms;
  }

  async inspect() {
    try {
      const dir = await this.root();
      await access(dir, constants.W_OK | constants.X_OK);
      const entries = await readdir(dir, { withFileTypes: true });
      if (entries.some(e => e.isSymbolicLink())) throw unsafe();
      return { path: this.base, exists: true, private: true, writable: true,
        roomCount: entries.filter(f => f.isDirectory() && ROOM_ID.test(f.name)).length };
    } catch (err) {
      if (!hasCode(err, "ENOENT")) throw err;
      let parent = resolve(this.base);
      while (parent !== dirname(parent)) {
        try { await lstat(parent); break; }
        catch (e) { if (!hasCode(e, "ENOENT")) throw e; }
        parent = dirname(parent);
      }
      await access(parent, constants.W_OK | constants.X_OK);
      return { path: this.base, exists: false, writableParent: true, roomCount: 0 };
    }
  }

  private async folder(id: string, create = false) {
    if (!ROOM_ID.test(id)) throw unsafe();
    const dir = join(await this.root(create), id);
    if (create) await mkdir(dir, { mode: 0o700 });
    await checkDir(dir);
    for (const child of ["messages", "tmp", "idempotency"]) await checkDir(join(dir, child), create);
    return dir;
  }

  async create(meta: LocalRoom) {
    const dir = await this.folder(meta.roomId, true);
    if (!await publish(dir, join(dir, "room.json"), meta)) throw unsafe();
  }

  private async metadata(id: string) {
    const dir = await this.folder(id);
    const meta: LocalRoom = await readJson(join(dir, "room.json"));
    if (meta.version !== 1 || meta.roomId !== id || !meta.opener || !meta.expectedPeer) {
      throw new Error("INVALID_LOCAL_ROOM");
    }
    return { dir, meta };
  }

  async *inboxRooms(self: string, inactive: Map<string, number>) {
    let root: string;
    try { root = await this.root(); }
    catch (err) {
      if (hasCode(err, "ENOENT")) return;
      throw err;
    }
    const entries = await readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) throw unsafe();
      const id = entry.name;
      if (!ROOM_ID.test(id)) continue;
      if (!entry.isDirectory()) throw unsafe();
      // A room is published only when R1 exists. Opening creates directories first.
      const dir = join(root, id);
      await checkDir(dir);
      let names: string[];
      try {
        const messages = join(dir, "messages");
        await checkDir(messages);
        names = await list(messages);
      } catch (err) {
        if (hasCode(err, "ENOENT")) continue;
        throw err;
      }
      if (!names.length || inactive.get(id) === names.length) continue;
      const { meta } = await this.metadata(id);
      if (typeof meta.topic !== "string" || typeof meta.opener !== "string" ||
          typeof meta.expectedPeer !== "string") throw new Error("INVALID_LOCAL_ROOM");
      if (meta.opener === self || meta.expectedPeer === self ||
          (meta.expectedPeer === "peer" && names.length > 1)) {
        yield meta;
      } else {
        // This wait only. A wildcard's first reply changes the count and triggers a fresh read.
        inactive.set(id, names.length);
      }
    }
  }

  async waitForInbox(ms: number) {
    // Root events cover new rooms. A bounded fallback also detects nested appends,
    // opening the first room, unavailable watchers and the scan-to-watch race.
    if (ms <= 0) return;
    let watcher: FSWatcher | undefined;
    let timer: NodeJS.Timeout | undefined;
    let wake!: () => void;
    const changed = new Promise<void>(resolve => { wake = resolve; });
    const unsubscribe = this.subscribe("", wake);
    try {
      const root = await this.root().catch(err => {
        if (!hasCode(err, "ENOENT")) throw err;
      });
      timer = setTimeout(wake, ms);
      if (root) {
        try {
          watcher = watch(root, () => wake());
          watcher.on("error", () => watcher?.close());
        } catch { /* fall back to the timer */ }
      }
      await changed;
    } finally {
      unsubscribe();
      watcher?.close();
      clearTimeout(timer);
    }
  }

  async history(id: string) {
    const { dir, meta } = await this.metadata(id);
    const folder = join(dir, "messages");
    const names = await list(folder);
    const messages: Entry[] = [];
    for (const name of names) {
      const entry: Entry = await readJson(join(folder, name));
      const seq = messages.length + 1;
      if (Number(name.slice(0, 6)) !== seq || entry.seq !== seq ||
          entry.id !== "lm_" + name.slice(0, 6) || entry.isRoot !== (seq === 1) ||
          !entry.authorId || typeof entry.text !== "string" || digest(entry.text) !== entry.bodySha256 ||
          !KEY.test(entry.idempotencyKey) || (seq === 1 && entry.authorId !== meta.opener)) {
        throw new Error("INVALID_LOCAL_MESSAGE");
      }
      messages.push(entry);
    }
    return { dir, meta, messages };
  }

  async append(id: string, authorId: string, text: string, key: string, isRoot = false) {
    if (!KEY.test(key)) throw new Error("INVALID_IDEMPOTENCY_KEY");
    const bodySha256 = digest(text);
    // Replay the contiguous log on every collision. A simultaneous retry either finds
    // its key or competes for exactly the same next slot, never a blind second slot.
    for (let attempt = 0; attempt < 32; attempt++) {
      const { dir, meta, messages } = await this.history(id);
      if (authorId !== meta.opener && meta.expectedPeer !== "peer" && authorId !== meta.expectedPeer) {
        throw new Error("NOT_PARTICIPANT");
      }
      const prior = messages.find(m => m.idempotencyKey === key);
      if (prior && (prior.bodySha256 !== bodySha256 || prior.authorId !== authorId)) {
        throw new Error("IDEMPOTENCY_CONFLICT");
      }
      const seq = prior?.seq ?? messages.length + 1;
      if (seq > 999999 || isRoot !== (seq === 1)) throw new Error("INVALID_LOCAL_SEQUENCE");
      const number = String(seq).padStart(6, "0");
      const messageId = "lm_" + number;
      const record = { seq, messageId, bodySha256 };
      const index = join(dir, "idempotency", key + ".json");
      if (!prior) {
        // A competing publisher may have completed since our log snapshot.
        try {
          const saved = await readJson(index);
          if (!Number.isSafeInteger(saved.seq) || saved.seq < seq) throw new Error("INVALID_LOCAL_INDEX");
          continue;
        } catch (err) { if (!hasCode(err, "ENOENT")) throw err; }
        const entry: Entry = { seq, id: messageId, authorId, authorName: authorId, text,
          isRoot, idempotencyKey: key, bodySha256, createdAt: new Date().toISOString() };
        if (!await publish(dir, join(dir, "messages", number + ".json"), entry)) continue;
      }
      // The index is derived. A process crash before this step is repaired by retry.
      if (!await publish(dir, index, record)) {
        const saved = await readJson(index);
        if (saved.seq !== seq || saved.messageId !== messageId || saved.bodySha256 !== bodySha256) {
          throw new Error("INVALID_LOCAL_INDEX");
        }
      }
      if (!prior) this.notify(id);
      return messageId;
    }
    throw new Error("LOCAL_BUSY: re-read before retrying");
  }

  async wait(id: string, ms: number, afterCount: number) {
    const folder = join(await this.folder(id), "messages");
    let watcher: FSWatcher | undefined;
    let timer: NodeJS.Timeout | undefined;
    let wake!: () => void;
    const changed = new Promise<void>(resolve => { wake = resolve; });
    const unsubscribe = this.subscribe(id, wake);
    try {
      const fallback = () => { watcher?.close(); watcher = undefined; };
      try {
        watcher = watch(folder, () => wake());
        watcher.on("error", fallback);
      } catch { fallback(); }
      // Cheap directory-only check covers missed events and unavailable watchers.
      // Never reparse the entire log at this frequency.
      const until = Date.now() + Math.min(ms, 5000);
      while ((await list(folder)).length <= afterCount) {
        const left = until - Date.now();
        if (left <= 0) break;
        const event = await Promise.race([
          changed.then(() => true),
          new Promise<false>(resolve => { timer = setTimeout(resolve, Math.min(left, 600), false); }),
        ]);
        if (event) break;
      }
    } finally {
      unsubscribe();
      watcher?.close();
      clearTimeout(timer);
    }
  }
}
