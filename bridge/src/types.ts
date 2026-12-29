export type SessionMode = 'HTTP_HOOKS' | 'AGENT_SDK' | 'MOCK';

export type SessionState =
  | 'IDLE'
  | 'THINKING'
  | 'TOOL_EXEC'
  | 'APPROVAL_NEEDED'
  | 'QUESTION_NEEDED'
  | 'SUCCESS'
  | 'ERROR';

export interface SessionCapabilities {
  canInterrupt: boolean;
  mode: SessionMode;
}

export interface ActiveTool {
  name: string;
  detail?: string;
}

export interface Session {
  sessionId: string;
  repoName: string;
  state: SessionState;
  taskSummary: string;
  activeTool?: ActiveTool;
  activeSubagents: number;
  filesChanged: number;
  activeTasks?: number;
  capabilities: SessionCapabilities;
}

export interface QuestionOption {
  label: string;
  description: string;
  preview?: string;
}

export interface Question {
  header: string;
  question: string;
  options: QuestionOption[];
  multiSelect?: boolean;
}

export interface ApprovalRequest {
  sessionId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  mode: SessionMode;
  title?: string;
  suggestions?: unknown[];
  questions?: Question[];
  signal?: AbortSignal;
}

export interface ApprovalOutcome {
  decision: 'APPROVE' | 'DENY' | 'DEFER';
  allowForSession?: boolean;
  answers?: Record<string, string>;
  interrupt?: boolean;
  reason?: string;
}

export interface BridgeLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface BridgeOptions {
  /** Advertised host only; never changes bind addresses. */
  host?: string;
  /** WebSocket bind host (defaults to 0.0.0.0). */
  wsBindHost?: string;
  /** WebSocket port (default 8787; 0 picks an ephemeral port). */
  wsPort?: number;
  /** Loopback-only hook bind host (default 127.0.0.1). */
  hookHost?: string;
  /** Hook HTTP port (default 8788; 0 picks an ephemeral port). */
  hookPort?: number;
  /** Per-approval safety timeout in ms (default 120000, must be < 600000). */
  approvalTimeoutMs?: number;
  /** Controller application heartbeat expiration in ms (default 45000, 3x the 15s phone heartbeat cadence). */
  heartbeatTimeoutMs?: number;
  /** Downstream application heartbeat broadcast interval in ms (default 15000). */
  heartbeatIntervalMs?: number;
  /** Maximum retained sessions; sessions with pending approvals are never evicted. */
  maxSessions?: number;
  /** Idle/ended session retention before pruning in ms (default 600000). */
  sessionRetentionMs?: number;
  /** Maximum HTTP JSON body size in bytes (default 262144). */
  maxBodyBytes?: number;
  /** Maximum WebSocket frame message size in bytes (default 262144). */
  maxWsMessageBytes?: number;
  /** Maximum concurrently queued approvals (default 500); overflow defers rather than evicting. */
  maxPendingApprovals?: number;
  /** Tentative Stop celebration duration before returning to IDLE in ms (default 5000). */
  celebrationMs?: number;
  /** Hook bearer token; defaults to POCKET_QODER_TOKEN env or a random 256-bit token. */
  hookToken?: string;
  /** Pairing WS token; defaults to POCKET_QODER_PAIR_TOKEN env or a random 256-bit token. */
  pairToken?: string;
  logger?: Partial<BridgeLogger>;
}

export interface ApprovalRequiredPacket {
  type: 'approval_required';
  sessionId: string;
  requestId: string;
  timestamp: number;
  actionType: string;
  title: string;
  preview: string;
  riskLevel: 'LOW' | 'MEDIUM' | 'HIGH';
  supportsSessionAllow: boolean;
  sessionAllowPreview?: string;
}

export interface QuestionRequiredPacket {
  type: 'question_required';
  sessionId: string;
  requestId: string;
  timestamp: number;
  title: string;
  questions: Question[];
}

export type PendingPacket = ApprovalRequiredPacket | QuestionRequiredPacket;

export interface SessionSnapshotPacket {
  type: 'session_snapshot';
  sessionId: '*';
  timestamp: number;
  sessions: Session[];
  pendingApprovals: PendingPacket[];
}

export interface AgentStatePacket extends Session {
  type: 'agent_state';
  timestamp: number;
}

export interface ApprovalDismissedPacket {
  type: 'approval_dismissed';
  sessionId: string;
  requestId: string;
  reason: string;
  timestamp: number;
}

export interface SessionResultPacket {
  type: 'session_result';
  sessionId: string;
  timestamp: number;
  status: 'SUCCESS' | 'ERROR';
  summary: string;
  filesChanged: number;
  durationMs: number;
}

export interface HeartbeatPacket {
  type: 'heartbeat';
  sessionId: '*';
  timestamp: number;
}

export type DownstreamPacket =
  | SessionSnapshotPacket
  | AgentStatePacket
  | ApprovalRequiredPacket
  | QuestionRequiredPacket
  | ApprovalDismissedPacket
  | SessionResultPacket
  | HeartbeatPacket;
