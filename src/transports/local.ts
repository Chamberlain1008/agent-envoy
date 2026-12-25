import { discoverInbox } from "../inbox.js";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { formatRoomUri, isValidHandle, parseEnvelope } from "../protocol.js";
import type { DoctorResult, EnvoyTransport, OpenTransportInput, ReadTransportOptions,
  ReadTransportResult, RoomReadResult, RoomUriParts, SendTransportInput } from "../types.js";
import { scanOutbound } from "../redaction.js";
import { LocalStore } from "./local-store.js";

export function localHandleCandidate(value?: string): string {
  return value?.trim() || process.env.ENVOY_SELF_HANDLE?.trim() || "";
}

export function localHandle(value?: string): string | undefined {
  const id = localHandleCandidate(value);
  if (!isValidHandle(id) || ["peer", "human", "done"].includes(id)) return undefined;
  // Diagnostics and anonymous reads must never echo a secret-shaped role.
  return scanOutbound(id).ok ? id : undefined;
}

export function validTarget(target: string, self: string, next: string) {
  return isValidHandle(target) && isValidHandle(next) && !["human", "done", self].includes(target)
    && ["peer", "human", "done", target].includes(next);
}

export function defaultLocalBase(home = homedir()): string {
  const env = process.env.ENVOY_LOCAL_DIR;
  if (env && env.trim()) return env;
  const next = join(home, ".local", "state", "agent-envoy");
  if (existsSync(next)) return next;
  const legacy = join(home, ".local", "state", "lark-agent-envoy");
  if (existsSync(legacy)) return legacy;
  return next;
}

export class LocalTransport implements EnvoyTransport {
  readonly name = "local" as const;
  private readonly store: LocalStore;

  constructor(base = defaultLocalBase()) {
    this.store = new LocalStore(base);
  }

  async doctor(selfHandle?: string): Promise<DoctorResult> {
    const base = { transport: this.name, askUserConsentFirst: true as const, installSteps: [], loginSteps: [] };
    try {
      const details = await this.store.inspect();
      // Standalone diagnostics inspect the environment. Open checks its effective role.
      const identity = localHandle(selfHandle);
      if (!identity && localHandleCandidate(selfHandle)) {
        return { ...base, status: "error",
          details: { ...details, handleConfigured: false, invalidEnvHandle: !selfHandle?.trim() },
          consentPrompt: "Use a non-secret role in ENVOY_SELF_HANDLE or self_handle (letters, numbers, dots, underscores or hyphens). The names peer, human and done are reserved." };
      }
      return { ...base, identity, status: "ready", details: { ...details, handleConfigured: !!identity },
        consentPrompt: "Use a distinct self_handle per host. Local messages are plaintext." };
    } catch {
      return { ...base, status: "error", consentPrompt: "Check your private writable state directory (POSIX, 0700, no symlinks)." };
    }
  }

  async open(input: OpenTransportInput) {
    const opener = localHandle(input.selfHandle);
    const header = parseEnvelope(input.formattedBody).header;
    if (!opener || header?.from !== opener || header.round !== 1 || !validTarget(input.target, opener, header.next)) {
      throw new Error("INVALID_LOCAL_TARGET");
    }
    const roomId = "rm_" + randomBytes(12).toString("hex");
    await this.store.create({ version: 1, roomId, topic: input.topic, opener,
      expectedPeer: input.target, createdAt: new Date().toISOString() });
    await this.store.append(roomId, opener, input.formattedBody, input.idempotencyKey, true);
    return { roomUri: formatRoomUri({ transport: "local", roomId }), selfIdentity: opener,
      peerIdentity: input.target === "peer" ? undefined : input.target, warnings: [] };
  }

  async read(room: RoomUriParts, options?: ReadTransportOptions): Promise<ReadTransportResult> {
    if (room.transport !== "local") throw new Error("Expected local room");
    const { messages, meta } = await this.store.history(room.roomId);
    if (!messages.length) throw new Error("Missing local root");
    return { messages, selfIdentity: localHandle(options?.selfHandle),
      localBinding: { opener: meta.opener, expectedPeer: meta.expectedPeer } };
  }

  async send(input: SendTransportInput) {
    if (input.room.transport !== "local") throw new Error("Expected local room");
    const self = localHandle(input.expectedSelf);
    const header = parseEnvelope(input.formattedBody).header;
    if (!self || header?.from !== self) throw new Error("INVALID_LOCAL_AUTHOR");
    if (!isValidHandle(header.next)) throw new Error("INVALID_LOCAL_TARGET");
    const messageId = await this.store.append(input.room.roomId, self, input.formattedBody, input.idempotencyKey);
    return { messageId };
  }

  inbox(self: string, read: (uri: string) => Promise<RoomReadResult>, deadline?: number) {
    return discoverInbox(this.store, self, read, deadline);
  }

  async waitForChange(room: RoomUriParts, maxWaitMs: number, afterCount = 0) {
    if (room.transport !== "local") throw new Error("Expected local room");
    await this.store.wait(room.roomId, maxWaitMs, afterCount);
  }
}
