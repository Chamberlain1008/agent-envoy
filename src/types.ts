export type TransportName = "feishu" | "github" | "local";

export type EnvoyMode =
  | "read_only"
  | "propose"
  | "need_decision"
  | "decision"
  | "receipt"
  | "done";

export interface FeishuRoomUri {
  transport: "feishu";
  chatId: string;
  rootMessageId: string;
}

export interface GitHubRoomUri {
  transport: "github";
  owner: string;
  repo: string;
  issueNumber: number;
}

export interface LocalRoomUri {
  transport: "local";
  roomId: string;
}

export interface LocalBinding {
  opener: string;
  expectedPeer: string;
}

export type RoomUriParts = FeishuRoomUri | GitHubRoomUri | LocalRoomUri;

export interface EnvoyHeader {
  round: number;
  maxRounds: number;
  mode: EnvoyMode;
  from: string;
  next: string;
}

export interface DoctorResult {
  transport: TransportName;
  status: "ready" | "not_installed" | "not_logged_in" | "error";
  cliPath?: string;
  identity?: string;
  askUserConsentFirst: true;
  consentPrompt: string;
  installSteps: string[];
  loginSteps: string[];
  details?: Record<string, unknown>;
}

export interface RawRoomMessage {
  id: string;
  authorId?: string;
  authorName?: string;
  createdAt?: string;
  text: string;
  isRoot?: boolean;
}

export interface ParsedRoomMessage {
  id: string;
  authorId?: string;
  authorName?: string;
  createdAt?: string;
  isRoot: boolean;
  header: EnvoyHeader | null;
  body: string;
  trust: "SELF" | "UNTRUSTED_PEER_DATA";
  accepted?: boolean;
  untrustedWarning?: string;
}

export interface RoomReadResult {
  platformClosed?: boolean;
  localBinding?: LocalBinding;
  roomUri: string;
  transport: TransportName;
  selfIdentity?: string;
  participants: string[];
  anomalies: { id: string; code: string }[];
  activeSelfConflictIds: string[];
  hints?: string[];
  lastAuthorId?: string;
  lastHandle?: string;
  currentRound: number;
  maxRounds: number;
  latestMode: EnvoyMode | null;
  nextTurn: string | null;
  messages: ParsedRoomMessage[];
  omittedMessageCount?: number;
}

export interface OpenTransportInput {
  target: string;
  topic: string;
  formattedBody: string;
  allowPublic?: boolean;
  allowMultiMember?: boolean;
  idempotencyKey: string;
  groupName?: string;
  selfHandle?: string;
}

export interface OpenTransportResult {
  nextTurn?: string;
  roomUri: string;
  chatId?: string;
  rootMessageId?: string;
  issueNumber?: number;
  url?: string;
  selfIdentity?: string;
  peerIdentity?: string;
  reusedChat?: boolean;
  inviteLocked?: boolean;
  warnings: string[];
}

export interface SendTransportInput {
  expectedSelf?: string;
  expectedPeer?: string;
  room: RoomUriParts;
  formattedBody: string;
  allowPublic?: boolean;
  allowMultiMember?: boolean;
  idempotencyKey: string;
}

export interface SendTransportResult {
  nextTurn?: string;
  warnings?: string[];
  messageId?: string;
  url?: string;
}

export interface ReadTransportResult {
  platformClosed?: boolean;
  localBinding?: LocalBinding;
  selfIdentity?: string;
  messages: RawRoomMessage[];
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface CommandOptions {
  stdin?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export type CommandRunner = (
  cmd: string,
  args: string[],
  options?: CommandOptions,
) => Promise<CommandResult>;

export interface ReadTransportOptions {
  selfHandle?: string;
  deadline?: number;
  // Created by a single wait call, never shared with other calls or writes.
  waitCache?: { root?: { roomKey: string; self: string; message: RawRoomMessage } };
}

export interface EnvoyTransport {
  readonly name: TransportName;
  doctor(selfHandle?: string): Promise<DoctorResult>;
  open(input: OpenTransportInput): Promise<OpenTransportResult>;
  send(input: SendTransportInput): Promise<SendTransportResult>;
  waitForChange?(room: RoomUriParts, maxWaitMs: number, afterCount?: number): Promise<void>;
  read(room: RoomUriParts, options?: ReadTransportOptions): Promise<ReadTransportResult>;
}
