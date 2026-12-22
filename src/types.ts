export type TransportName = "feishu" | "github";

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

export type RoomUriParts = FeishuRoomUri | GitHubRoomUri;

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
  untrustedWarning?: string;
}

export interface RoomReadResult {
  roomUri: string;
  transport: TransportName;
  selfIdentity?: string;
  currentRound: number;
  maxRounds: number;
  latestMode: EnvoyMode | null;
  nextTurn: string | null;
  messages: ParsedRoomMessage[];
}

export interface OpenTransportInput {
  target: string;
  topic: string;
  formattedBody: string;
  idempotencyKey: string;
  groupName?: string;
  selfHandle?: string;
}

export interface OpenTransportResult {
  roomUri: string;
  chatId?: string;
  rootMessageId?: string;
  issueNumber?: number;
  url?: string;
  selfIdentity?: string;
  peerIdentity?: string;
  reusedChat?: boolean;
  warnings: string[];
}

export interface SendTransportInput {
  room: RoomUriParts;
  formattedBody: string;
  idempotencyKey: string;
}

export interface SendTransportResult {
  messageId?: string;
  url?: string;
}

export interface ReadTransportResult {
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

export interface EnvoyTransport {
  readonly name: TransportName;
  doctor(): Promise<DoctorResult>;
  open(input: OpenTransportInput): Promise<OpenTransportResult>;
  send(input: SendTransportInput): Promise<SendTransportResult>;
  read(room: RoomUriParts): Promise<ReadTransportResult>;
}
