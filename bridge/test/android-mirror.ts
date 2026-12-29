import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import {
  agentStatePacketSchema,
  approvalDismissedPacketSchema,
  heartbeatPacketSchema,
  pendingPacketSchema,
  sessionResultPacketSchema,
  sessionSnapshotPacketSchema,
} from '../src/schemas.js';
import { waitUntil } from './helpers.js';

// Cross-module mirror of android-client ProtocolCodec.kt, CompanionReducer.kt,
// CompanionRepository.kt (handleDownstream / onDecision / onAnswers), and
// ApprovalOverlay.kt PendingOverlayHost / ToolApprovalPanel / QuestionPanel.

export const ANDROID_HEARTBEAT_INTERVAL_MS = 15_000;
export const ANDROID_INBOUND_WATCHDOG_TIMEOUT_MS = 45_000;

export type AndroidAgentState =
  | 'IDLE'
  | 'THINKING'
  | 'TOOL_EXEC'
  | 'APPROVAL_NEEDED'
  | 'QUESTION_NEEDED'
  | 'SUCCESS'
  | 'ERROR';

export interface AndroidCapabilities {
  canInterrupt: boolean;
  mode: string;
}

export interface AndroidToolState {
  name: string;
  detail: string;
}

export interface AndroidSessionState {
  sessionId: string;
  repoName: string;
  state: AndroidAgentState;
  taskSummary: string;
  activeTool: AndroidToolState | null;
  activeSubagents: number;
  filesChanged: number;
  activeTasks: number;
  capabilities: AndroidCapabilities;
}

export interface AndroidQuestionOption {
  label: string;
  description: string;
  preview: string | null;
}

export interface AndroidQuestion {
  header: string;
  question: string;
  options: AndroidQuestionOption[];
  multiSelect: boolean;
}

export interface AndroidApprovalCard {
  sessionId: string;
  requestId: string;
  title: string;
  preview: string;
  actionType: string;
  riskLevel: string;
  supportsSessionAllow: boolean;
  sessionAllowPreview: string | null;
  questions: AndroidQuestion[];
}

export interface AndroidCompanionState {
  connected: boolean;
  connectionStatus: string;
  error: string | null;
  sessions: AndroidSessionState[];
  pendingApprovals: AndroidApprovalCard[];
  submittedRequestIds: Set<string>;
}

export type AndroidDownstreamEvent =
  | { kind: 'Snapshot'; sessions: AndroidSessionState[]; pendingApprovals: AndroidApprovalCard[] }
  | { kind: 'AgentStateUpdate'; session: AndroidSessionState }
  | { kind: 'ApprovalUpsert'; card: AndroidApprovalCard }
  | { kind: 'ApprovalDismissed'; sessionId: string; requestId: string; reason: string }
  | {
      kind: 'SessionResult';
      sessionId: string;
      status: 'SUCCESS' | 'ERROR';
      summary: string;
      filesChanged: number;
      durationMs: number;
    }
  | { kind: 'ServerHeartbeat' };

const MAX_PACKET_CHARS = 2_000_000;
const MAX_LIST_ITEMS = 2000;
const MAX_ID_LENGTH = 512;
const MAX_SAFE_INTEGER_DOUBLE = 9_007_199_254_740_991.0;
const INT_MAX = 2_147_483_647;

const VALID_MODES = new Set(['HTTP_HOOKS', 'AGENT_SDK', 'MOCK']);
const VALID_RISK = new Set(['LOW', 'MEDIUM', 'HIGH']);
const AGENT_STATE_NAMES = new Set<AndroidAgentState>([
  'IDLE',
  'THINKING',
  'TOOL_EXEC',
  'APPROVAL_NEEDED',
  'QUESTION_NEEDED',
  'SUCCESS',
  'ERROR',
]);

const SESSION_ITEM_KEYS = new Set([
  'sessionId',
  'repoName',
  'state',
  'taskSummary',
  'activeTool',
  'activeSubagents',
  'filesChanged',
  'activeTasks',
  'capabilities',
]);
const AGENT_STATE_KEYS = new Set([...SESSION_ITEM_KEYS, 'type', 'timestamp']);
const SNAPSHOT_KEYS = new Set(['type', 'sessionId', 'timestamp', 'sessions', 'pendingApprovals']);
const APPROVAL_REQUIRED_KEYS = new Set([
  'type',
  'sessionId',
  'requestId',
  'timestamp',
  'actionType',
  'title',
  'preview',
  'riskLevel',
  'supportsSessionAllow',
  'sessionAllowPreview',
]);
const QUESTION_REQUIRED_KEYS = new Set([
  'type',
  'sessionId',
  'requestId',
  'timestamp',
  'title',
  'questions',
]);
const QUESTION_KEYS = new Set(['header', 'question', 'options', 'multiSelect']);
const OPTION_KEYS = new Set(['label', 'description', 'preview']);
const ACTIVE_TOOL_KEYS = new Set(['name', 'detail']);
const CAPABILITIES_KEYS = new Set(['canInterrupt', 'mode']);
const APPROVAL_DISMISSED_KEYS = new Set([
  'type',
  'sessionId',
  'requestId',
  'reason',
  'timestamp',
]);
const SESSION_RESULT_KEYS = new Set([
  'type',
  'sessionId',
  'timestamp',
  'status',
  'summary',
  'filesChanged',
  'durationMs',
]);
const HEARTBEAT_KEYS = new Set(['type', 'sessionId', 'timestamp']);

type JsonObj = Record<string, unknown>;

function isObj(v: unknown): v is JsonObj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hasOwn(obj: JsonObj, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

// Kotlin ProtocolCodec.hasOnlyKeys checks obj.keys() subset of allowed (optional keys may be omitted).
function hasOnlyKeys(obj: JsonObj, allowed: Set<string>): boolean {
  return Object.keys(obj).every((k) => allowed.has(k));
}

function readRequiredString(
  obj: JsonObj,
  key: string,
  maxLength: number,
  allowEmpty: boolean,
): string | null {
  if (!hasOwn(obj, key)) return null;
  const raw = obj[key];
  if (typeof raw !== 'string') return null;
  if (raw.length > maxLength) return null;
  if (!allowEmpty && raw.length === 0) return null;
  return raw;
}

function asNonNegativeLong(raw: unknown): number | null {
  if (typeof raw !== 'number') return null;
  if (!Number.isFinite(raw) || raw < 0 || raw !== Math.floor(raw) || raw > MAX_SAFE_INTEGER_DOUBLE) {
    return null;
  }
  return raw;
}

function readRequiredNonNegativeInt(obj: JsonObj, key: string): number | null {
  if (!hasOwn(obj, key)) return null;
  const value = asNonNegativeLong(obj[key]);
  if (value === null || value > INT_MAX) return null;
  return value;
}

function parseSessionFields(obj: JsonObj, allowedKeys: Set<string>): AndroidSessionState | null {
  if (!hasOnlyKeys(obj, allowedKeys)) return null;
  const sessionId = obj.sessionId;
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0 || sessionId.length > 512) {
    return null;
  }
  const stateName = obj.state;
  if (typeof stateName !== 'string' || !AGENT_STATE_NAMES.has(stateName as AndroidAgentState)) {
    return null;
  }
  const repoName = readRequiredString(obj, 'repoName', MAX_PACKET_CHARS, true);
  if (repoName === null) return null;
  const taskSummary = readRequiredString(obj, 'taskSummary', MAX_PACKET_CHARS, true);
  if (taskSummary === null) return null;

  let activeTool: AndroidToolState | null = null;
  if (hasOwn(obj, 'activeTool')) {
    const raw = obj.activeTool;
    if (!isObj(raw) || !hasOnlyKeys(raw, ACTIVE_TOOL_KEYS)) return null;
    const name = readRequiredString(raw, 'name', MAX_PACKET_CHARS, false);
    if (name === null) return null;
    let detail = '';
    if (hasOwn(raw, 'detail')) {
      const d = readRequiredString(raw, 'detail', MAX_PACKET_CHARS, true);
      if (d === null) return null;
      detail = d;
    }
    activeTool = { name, detail };
  }

  const activeSubagents = readRequiredNonNegativeInt(obj, 'activeSubagents');
  if (activeSubagents === null) return null;
  const filesChanged = readRequiredNonNegativeInt(obj, 'filesChanged');
  if (filesChanged === null) return null;
  let activeTasks = 0;
  if (hasOwn(obj, 'activeTasks')) {
    const t = readRequiredNonNegativeInt(obj, 'activeTasks');
    if (t === null) return null;
    activeTasks = t;
  }

  const capabilitiesObj = obj.capabilities;
  if (!isObj(capabilitiesObj) || !hasOnlyKeys(capabilitiesObj, CAPABILITIES_KEYS)) return null;
  const canInterrupt = capabilitiesObj.canInterrupt;
  if (typeof canInterrupt !== 'boolean') return null;
  const mode = capabilitiesObj.mode;
  if (typeof mode !== 'string' || !VALID_MODES.has(mode)) return null;

  return {
    sessionId,
    repoName,
    state: stateName as AndroidAgentState,
    taskSummary,
    activeTool,
    activeSubagents,
    filesChanged,
    activeTasks,
    capabilities: { canInterrupt, mode },
  };
}

function parseApprovalRequired(obj: JsonObj, sessionId: string): AndroidApprovalCard | null {
  if (!hasOnlyKeys(obj, APPROVAL_REQUIRED_KEYS)) return null;
  const requestId = readRequiredString(obj, 'requestId', MAX_ID_LENGTH, false);
  if (requestId === null) return null;
  const title = readRequiredString(obj, 'title', MAX_PACKET_CHARS, false);
  if (title === null) return null;
  const actionType = readRequiredString(obj, 'actionType', MAX_PACKET_CHARS, false);
  if (actionType === null) return null;
  const preview = readRequiredString(obj, 'preview', MAX_PACKET_CHARS, true);
  if (preview === null) return null;
  const riskLevel = obj.riskLevel;
  if (typeof riskLevel !== 'string' || !VALID_RISK.has(riskLevel)) return null;
  const supportsSessionAllow = obj.supportsSessionAllow;
  if (typeof supportsSessionAllow !== 'boolean') return null;
  let sessionAllowPreview: string | null = null;
  if (hasOwn(obj, 'sessionAllowPreview')) {
    const p = readRequiredString(obj, 'sessionAllowPreview', MAX_PACKET_CHARS, true);
    if (p === null) return null;
    sessionAllowPreview = p;
  }
  return {
    sessionId,
    requestId,
    title,
    preview,
    actionType,
    riskLevel,
    supportsSessionAllow,
    sessionAllowPreview,
    questions: [],
  };
}

function parseQuestionRequired(obj: JsonObj, sessionId: string): AndroidApprovalCard | null {
  if (!hasOnlyKeys(obj, QUESTION_REQUIRED_KEYS)) return null;
  const requestId = readRequiredString(obj, 'requestId', MAX_ID_LENGTH, false);
  if (requestId === null) return null;
  const title = readRequiredString(obj, 'title', MAX_PACKET_CHARS, false);
  if (title === null) return null;
  const questionsArray = obj.questions;
  if (!Array.isArray(questionsArray)) return null;
  if (questionsArray.length === 0 || questionsArray.length > MAX_LIST_ITEMS) return null;

  const questions: AndroidQuestion[] = [];
  for (const qObj of questionsArray) {
    if (!isObj(qObj) || !hasOnlyKeys(qObj, QUESTION_KEYS)) return null;
    const header = readRequiredString(qObj, 'header', 200, true);
    if (header === null) return null;
    const question = readRequiredString(qObj, 'question', 4000, false);
    if (question === null) return null;
    let multiSelect = false;
    if (hasOwn(qObj, 'multiSelect')) {
      if (typeof qObj.multiSelect !== 'boolean') return null;
      multiSelect = qObj.multiSelect;
    }
    const optionsArray = qObj.options;
    if (!Array.isArray(optionsArray) || optionsArray.length > 64) return null;
    const options: AndroidQuestionOption[] = [];
    for (const oObj of optionsArray) {
      if (!isObj(oObj) || !hasOnlyKeys(oObj, OPTION_KEYS)) return null;
      const label = readRequiredString(oObj, 'label', 1000, false);
      if (label === null) return null;
      const description = readRequiredString(oObj, 'description', 4000, true);
      if (description === null) return null;
      let preview: string | null = null;
      if (hasOwn(oObj, 'preview')) {
        const p = readRequiredString(oObj, 'preview', 20_000, true);
        if (p === null) return null;
        preview = p;
      }
      options.push({ label, description, preview });
    }
    questions.push({ header, question, options, multiSelect });
  }

  return {
    sessionId,
    requestId,
    title,
    preview: '',
    actionType: 'QUESTION',
    riskLevel: 'MEDIUM',
    supportsSessionAllow: false,
    sessionAllowPreview: null,
    questions,
  };
}

function parseSnapshot(obj: JsonObj, envelopeSessionId: string): AndroidDownstreamEvent | null {
  if (envelopeSessionId !== '*') return null;
  if (!hasOnlyKeys(obj, SNAPSHOT_KEYS)) return null;
  const sessionsArray = obj.sessions;
  const pendingArray = obj.pendingApprovals;
  if (!Array.isArray(sessionsArray) || !Array.isArray(pendingArray)) return null;
  if (sessionsArray.length > MAX_LIST_ITEMS || pendingArray.length > MAX_LIST_ITEMS) return null;

  const sessions: AndroidSessionState[] = [];
  for (const item of sessionsArray) {
    if (!isObj(item)) return null;
    const session = parseSessionFields(item, SESSION_ITEM_KEYS);
    if (!session) return null;
    sessions.push(session);
  }

  const pending: AndroidApprovalCard[] = [];
  for (const item of pendingArray) {
    if (!isObj(item)) return null;
    const itemType = item.type;
    if (typeof itemType !== 'string') return null;
    const itemSessionId = item.sessionId;
    if (typeof itemSessionId !== 'string' || itemSessionId.trim().length === 0 || itemSessionId.length > 512) {
      return null;
    }
    if (asNonNegativeLong(item.timestamp) === null) return null;
    const card =
      itemType === 'approval_required'
        ? parseApprovalRequired(item, itemSessionId)
        : itemType === 'question_required'
          ? parseQuestionRequired(item, itemSessionId)
          : null;
    if (!card) return null;
    pending.push(card);
  }

  return { kind: 'Snapshot', sessions, pendingApprovals: pending };
}

export function parseDownstreamAndroid(text: string): AndroidDownstreamEvent | null {
  if (typeof text !== 'string' || text.trim().length === 0 || text.length > MAX_PACKET_CHARS) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObj(parsed)) return null;
  const obj = parsed;

  const type = obj.type;
  if (typeof type !== 'string' || type.length === 0 || type.length > 64) return null;
  const sessionId = obj.sessionId;
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0 || sessionId.length > 512) {
    return null;
  }
  if (asNonNegativeLong(obj.timestamp) === null) return null;

  try {
    switch (type) {
      case 'session_snapshot':
        return parseSnapshot(obj, sessionId);
      case 'agent_state': {
        if (!hasOnlyKeys(obj, AGENT_STATE_KEYS)) return null;
        const session = parseSessionFields(obj, AGENT_STATE_KEYS);
        return session ? { kind: 'AgentStateUpdate', session } : null;
      }
      case 'approval_required': {
        const card = parseApprovalRequired(obj, sessionId);
        return card ? { kind: 'ApprovalUpsert', card } : null;
      }
      case 'question_required': {
        const card = parseQuestionRequired(obj, sessionId);
        return card ? { kind: 'ApprovalUpsert', card } : null;
      }
      case 'approval_dismissed': {
        if (!hasOnlyKeys(obj, APPROVAL_DISMISSED_KEYS)) return null;
        const requestId = readRequiredString(obj, 'requestId', MAX_ID_LENGTH, false);
        if (requestId === null) return null;
        const reason = readRequiredString(obj, 'reason', MAX_PACKET_CHARS, true);
        if (reason === null) return null;
        return { kind: 'ApprovalDismissed', sessionId, requestId, reason };
      }
      case 'session_result': {
        if (!hasOnlyKeys(obj, SESSION_RESULT_KEYS)) return null;
        const statusStr = obj.status;
        if (statusStr !== 'SUCCESS' && statusStr !== 'ERROR') return null;
        const summary = readRequiredString(obj, 'summary', MAX_PACKET_CHARS, true);
        if (summary === null) return null;
        const filesChanged = readRequiredNonNegativeInt(obj, 'filesChanged');
        if (filesChanged === null) return null;
        if (!hasOwn(obj, 'durationMs')) return null;
        const durationNumber = obj.durationMs;
        if (typeof durationNumber !== 'number') return null;
        if (
          Number.isNaN(durationNumber) ||
          !Number.isFinite(durationNumber) ||
          durationNumber < 0 ||
          durationNumber > MAX_SAFE_INTEGER_DOUBLE
        ) {
          return null;
        }
        return {
          kind: 'SessionResult',
          sessionId,
          status: statusStr,
          summary,
          filesChanged,
          durationMs: Math.trunc(durationNumber),
        };
      }
      case 'heartbeat': {
        if (!hasOnlyKeys(obj, HEARTBEAT_KEYS) || sessionId !== '*') return null;
        return { kind: 'ServerHeartbeat' };
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}

export function validateAndroidAnswers(
  card: AndroidApprovalCard,
  answers: Record<string, string>,
): boolean {
  if (card.questions.length === 0) return false;
  const expectedKeys = new Set(card.questions.map((q) => q.question));
  if (expectedKeys.size === 0 || expectedKeys.size > 32) return false;
  const keys = Object.keys(answers);
  if (keys.length !== expectedKeys.size || !keys.every((k) => expectedKeys.has(k))) return false;
  return keys.every(
    (k) => k.length > 0 && k.length <= 4000 && answers[k]!.trim().length > 0 && answers[k]!.length <= 8000,
  );
}

export function initialAndroidState(): AndroidCompanionState {
  return {
    connected: false,
    connectionStatus: 'Not paired',
    error: null,
    sessions: [],
    pendingApprovals: [],
    submittedRequestIds: new Set(),
  };
}

export const CompanionReducerMirror = {
  onDisconnected(state: AndroidCompanionState, status: string, error: string | null = null): AndroidCompanionState {
    return {
      ...state,
      connected: false,
      pendingApprovals: [],
      submittedRequestIds: new Set(),
      connectionStatus: status,
      error,
    };
  },

  onSnapshot(
    state: AndroidCompanionState,
    sessions: AndroidSessionState[],
    pendingApprovals: AndroidApprovalCard[],
  ): AndroidCompanionState {
    const bySession = new Map<string, AndroidSessionState>();
    for (const s of sessions) bySession.set(s.sessionId, s);
    const byReq = new Map<string, AndroidApprovalCard>();
    for (const c of pendingApprovals) byReq.set(c.requestId, c);
    const dedupedPending = [...byReq.values()];
    const liveIds = new Set(dedupedPending.map((c) => c.requestId));
    return {
      ...state,
      connected: true,
      connectionStatus: 'Connected',
      error: null,
      sessions: [...bySession.values()],
      pendingApprovals: dedupedPending,
      submittedRequestIds: new Set([...state.submittedRequestIds].filter((id) => liveIds.has(id))),
    };
  },

  onAgentState(state: AndroidCompanionState, session: AndroidSessionState): AndroidCompanionState {
    const updated = state.sessions.slice();
    const index = updated.findIndex((s) => s.sessionId === session.sessionId);
    if (index >= 0) updated[index] = session;
    else updated.push(session);
    return { ...state, sessions: updated };
  },

  onApprovalRequired(state: AndroidCompanionState, card: AndroidApprovalCard): AndroidCompanionState {
    const updated = state.pendingApprovals.slice();
    const index = updated.findIndex((c) => c.requestId === card.requestId);
    if (index >= 0) updated[index] = card;
    else updated.push(card);
    return { ...state, pendingApprovals: updated };
  },

  onApprovalDismissed(state: AndroidCompanionState, requestId: string): AndroidCompanionState {
    return {
      ...state,
      pendingApprovals: state.pendingApprovals.filter((c) => c.requestId !== requestId),
      submittedRequestIds: new Set([...state.submittedRequestIds].filter((id) => id !== requestId)),
    };
  },

  onSessionResult(
    state: AndroidCompanionState,
    result: Extract<AndroidDownstreamEvent, { kind: 'SessionResult' }>,
  ): AndroidCompanionState {
    return {
      ...state,
      sessions: state.sessions.map((session) =>
        session.sessionId === result.sessionId
          ? {
              ...session,
              state: result.status,
              taskSummary: result.summary.length > 0 ? result.summary : session.taskSummary,
              filesChanged: result.filesChanged,
              activeTool: null,
            }
          : session,
      ),
    };
  },

  onSubmitted(state: AndroidCompanionState, requestId: string): AndroidCompanionState {
    const next = new Set(state.submittedRequestIds);
    next.add(requestId);
    return { ...state, submittedRequestIds: next };
  },

  isActionableHead(state: AndroidCompanionState, requestId: string): AndroidApprovalCard | null {
    if (!state.connected) return null;
    const head = state.pendingApprovals[0];
    if (!head || head.requestId !== requestId) return null;
    if (state.submittedRequestIds.has(requestId)) return null;
    return head;
  },

  isSessionInterruptCapable(state: AndroidCompanionState, sessionId: string): boolean {
    if (!state.connected || sessionId.trim().length === 0) return false;
    const session = state.sessions.find((s) => s.sessionId === sessionId);
    if (!session) return false;
    const mode = session.capabilities.mode.toLowerCase();
    return session.capabilities.canInterrupt && (mode === 'agent_sdk' || mode === 'sdk');
  },
};

function isWireIdValid(value: string, maxLen: number): boolean {
  return value.trim().length > 0 && value.length <= maxLen;
}

export interface OverlayViewModel {
  head: AndroidApprovalCard | null;
  locallySubmitted: boolean;
  isSubmitted: boolean;
  canAct: boolean;
  canDenyStop: boolean;
}

export class AndroidPhoneMirror {
  readonly ws: WebSocket;
  state: AndroidCompanionState = initialAndroidState();
  locallySubmitted = new Set<string>();
  lastInboundAtMs = Date.now();
  readonly rawMessages: Array<Record<string, unknown>> = [];
  readonly events: AndroidDownstreamEvent[] = [];
  readonly protocolErrors: string[] = [];
  binaryFrames = 0;
  closeInfo: { code: number; reason: string } | null = null;

  private readonly closedResolvers: Array<(info: { code: number; reason: string }) => void> = [];

  constructor(port: number, token: string) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`);
    this.ws.on('error', () => {
      // Close assertions use closeInfo.
    });
    this.ws.on('open', () => {
      this.lastInboundAtMs = Date.now();
      this.state = {
        ...this.state,
        connected: false,
        pendingApprovals: [],
        submittedRequestIds: new Set(),
        connectionStatus: 'Syncing',
      };
    });
    this.ws.on('message', (data: Buffer, isBinary: boolean) => {
      if (isBinary) {
        this.binaryFrames++;
        this.protocolErrors.push('<binary-frame>');
        this.state = CompanionReducerMirror.onDisconnected(
          this.state,
          'Reconnecting...',
          'Unexpected binary frame. Reconnecting.',
        );
        return;
      }
      const text = data.toString('utf8');
      const event = parseDownstreamAndroid(text);
      if (event === null) {
        this.protocolErrors.push(text.slice(0, 300));
        this.state = CompanionReducerMirror.onDisconnected(
          this.state,
          'Reconnecting...',
          'Invalid bridge message. Reconnecting.',
        );
        try {
          this.ws.close(1000);
        } catch {
          // ignore
        }
        return;
      }
      this.lastInboundAtMs = Date.now();
      this.rawMessages.push(JSON.parse(text) as Record<string, unknown>);
      this.events.push(event);
      this.handleDownstream(event);
    });
    this.ws.on('close', (code: number, reason: Buffer) => {
      this.closeInfo = { code, reason: reason.toString('utf8') };
      this.state = CompanionReducerMirror.onDisconnected(this.state, 'Disconnected', null);
      for (const resolve of this.closedResolvers.splice(0)) {
        resolve(this.closeInfo);
      }
    });
  }

  static async connect(port: number, token: string): Promise<AndroidPhoneMirror> {
    const mirror = new AndroidPhoneMirror(port, token);
    await waitUntil(() => mirror.closeInfo !== null || mirror.state.connected, 3000);
    if (!mirror.state.connected) {
      throw new Error(`Mirror failed to reach connected snapshot state (close=${JSON.stringify(mirror.closeInfo)})`);
    }
    return mirror;
  }

  private handleDownstream(event: AndroidDownstreamEvent): void {
    const prev = this.state;
    switch (event.kind) {
      case 'Snapshot':
        this.state = CompanionReducerMirror.onSnapshot(prev, event.sessions, event.pendingApprovals);
        break;
      case 'AgentStateUpdate':
        if (prev.connected) this.state = CompanionReducerMirror.onAgentState(prev, event.session);
        break;
      case 'ApprovalUpsert':
        if (prev.connected) this.state = CompanionReducerMirror.onApprovalRequired(prev, event.card);
        break;
      case 'ApprovalDismissed':
        if (prev.connected) this.state = CompanionReducerMirror.onApprovalDismissed(prev, event.requestId);
        break;
      case 'SessionResult':
        if (prev.connected) this.state = CompanionReducerMirror.onSessionResult(prev, event);
        break;
      case 'ServerHeartbeat':
        // Liveness already refreshed via lastInboundAtMs; reducer state untouched.
        break;
    }
    this.pruneLocallySubmitted();
  }

  private pruneLocallySubmitted(): void {
    const liveIds = new Set(this.state.pendingApprovals.map((c) => c.requestId));
    let dirty = false;
    for (const id of this.locallySubmitted) {
      if (!liveIds.has(id)) {
        dirty = true;
        break;
      }
    }
    if (dirty) {
      this.locallySubmitted = new Set([...this.locallySubmitted].filter((id) => liveIds.has(id)));
    }
  }

  private canSendActions(): boolean {
    return this.state.connected && this.ws.readyState === WebSocket.OPEN;
  }

  overlayView(): OverlayViewModel {
    const head = this.state.pendingApprovals[0] ?? null;
    if (!head) {
      return {
        head: null,
        locallySubmitted: false,
        isSubmitted: false,
        canAct: false,
        canDenyStop: false,
      };
    }
    const locallySubmitted = this.locallySubmitted.has(head.requestId);
    const isSubmitted = locallySubmitted || this.state.submittedRequestIds.has(head.requestId);
    const canAct = this.state.connected && !isSubmitted;
    const owner = this.state.sessions.find((s) => s.sessionId === head.sessionId);
    const canDenyStop = owner
      ? owner.capabilities.canInterrupt &&
        owner.capabilities.mode.toLowerCase() !== 'http_hooks' &&
        owner.capabilities.mode.toLowerCase() !== 'mock'
      : false;
    return { head, locallySubmitted, isSubmitted, canAct, canDenyStop };
  }

  isActionableHead(requestId: string): AndroidApprovalCard | null {
    return CompanionReducerMirror.isActionableHead(this.state, requestId);
  }

  sessionState(sessionId: string): AndroidSessionState | undefined {
    return this.state.sessions.find((s) => s.sessionId === sessionId);
  }

  dismissEvents(): Array<Extract<AndroidDownstreamEvent, { kind: 'ApprovalDismissed' }>> {
    return this.events.filter(
      (e): e is Extract<AndroidDownstreamEvent, { kind: 'ApprovalDismissed' }> => e.kind === 'ApprovalDismissed',
    );
  }

  countRawType(type: string): number {
    return this.rawMessages.filter((m) => m.type === type).length;
  }

  private sendOrReconnect(payload: Record<string, unknown>, onSent: () => void): boolean {
    let sent = false;
    try {
      if (this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify(payload));
        sent = true;
      }
    } catch {
      sent = false;
    }
    if (sent) onSent();
    return sent;
  }

  private repoOnDecision(
    requestId: string,
    approve: boolean,
    allowForSession: boolean,
    interrupt: boolean,
  ): boolean {
    if (!this.canSendActions()) return false;
    const card = CompanionReducerMirror.isActionableHead(this.state, requestId);
    if (!card) return false;
    if (!isWireIdValid(card.sessionId, 256) || !isWireIdValid(card.requestId, 128)) return false;
    if (approve && card.questions.length > 0) {
      this.state = { ...this.state, error: 'Question cards must be answered or cancelled explicitly.' };
      return false;
    }
    const sessionAllow = approve && allowForSession && card.supportsSessionAllow;
    const effectiveInterrupt =
      !approve && interrupt && CompanionReducerMirror.isSessionInterruptCapable(this.state, card.sessionId);
    const payload: Record<string, unknown> = {
      type: 'approval_decision',
      sessionId: card.sessionId,
      timestamp: Date.now(),
      requestId: card.requestId,
      decision: approve ? 'APPROVE' : 'DENY',
      allowForSession: sessionAllow,
    };
    if (!approve && effectiveInterrupt) payload.interrupt = true;
    return this.sendOrReconnect(payload, () => {
      this.state = CompanionReducerMirror.onSubmitted(this.state, requestId);
    });
  }

  private repoOnAnswers(requestId: string, answers: Record<string, string>): boolean {
    if (!this.canSendActions()) return false;
    const card = CompanionReducerMirror.isActionableHead(this.state, requestId);
    if (!card) return false;
    if (!isWireIdValid(card.sessionId, 256) || !isWireIdValid(card.requestId, 128)) return false;
    if (!validateAndroidAnswers(card, answers)) {
      this.state = { ...this.state, error: 'Answer every question with non-empty text before sending.' };
      return false;
    }
    const payload = {
      type: 'question_answer',
      sessionId: card.sessionId,
      timestamp: Date.now(),
      requestId: card.requestId,
      answers: { ...answers },
    };
    return this.sendOrReconnect(payload, () => {
      this.state = CompanionReducerMirror.onSubmitted(this.state, requestId);
    });
  }

  // ApprovalOverlay button: markSubmitted() then onDecision(...).
  tapApprove(allowForSession = false, interrupt = false): boolean {
    const view = this.overlayView();
    if (!view.head || !view.canAct) return false;
    const id = view.head.requestId;
    this.locallySubmitted.add(id);
    return this.repoOnDecision(id, true, allowForSession, interrupt);
  }

  tapDeny(interrupt = false): boolean {
    const view = this.overlayView();
    if (!view.head || !view.canAct) return false;
    const id = view.head.requestId;
    this.locallySubmitted.add(id);
    return this.repoOnDecision(id, false, false, interrupt);
  }

  // QuestionPanel Cancel button calls onDecision(card.requestId, false, false, false).
  tapCancelQuestion(): boolean {
    return this.tapDeny(false);
  }

  tapSubmitAnswers(answers: Record<string, string>): boolean {
    const view = this.overlayView();
    if (!view.head || !view.canAct) return false;
    const id = view.head.requestId;
    const allNonBlank =
      view.head.questions.length > 0 &&
      view.head.questions.every((q) => (answers[q.question] ?? '').trim().length > 0);
    if (!allNonBlank) return false;
    this.locallySubmitted.add(id);
    return this.repoOnAnswers(id, answers);
  }

  // Direct raw WS send without Android UI onSubmitted side effects (for negative tests).
  sendRaw(packet: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(packet));
  }

  closed(): Promise<{ code: number; reason: string }> {
    if (this.closeInfo) return Promise.resolve(this.closeInfo);
    return new Promise((resolve) => this.closedResolvers.push(resolve));
  }

  async closedWithin(ms: number): Promise<{ code: number; reason: string }> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.closed(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Mirror socket not closed within ${ms}ms`)), ms);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

export function assertAllFramesValid(mirror: AndroidPhoneMirror): void {
  assert.deepEqual(mirror.protocolErrors, [], 'every downstream frame must pass Android ProtocolCodec');
  assert.equal(mirror.binaryFrames, 0, 'bridge must never send binary WS frames to Android');
  for (const frame of mirror.rawMessages) {
    assert.ok(parseDownstreamAndroid(JSON.stringify(frame)) !== null, `Android codec rejected ${String(frame.type)}`);
    switch (frame.type) {
      case 'session_snapshot':
        sessionSnapshotPacketSchema.parse(frame);
        break;
      case 'agent_state':
        agentStatePacketSchema.parse(frame);
        break;
      case 'approval_required':
      case 'question_required':
        pendingPacketSchema.parse(frame);
        break;
      case 'approval_dismissed':
        approvalDismissedPacketSchema.parse(frame);
        break;
      case 'session_result':
        sessionResultPacketSchema.parse(frame);
        break;
      case 'heartbeat':
        heartbeatPacketSchema.parse(frame);
        assert.deepEqual(Object.keys(frame).sort(), ['sessionId', 'timestamp', 'type']);
        assert.equal(frame.sessionId, '*');
        break;
      default:
        assert.fail(`Unexpected downstream frame type ${String(frame.type)}`);
    }
  }
}
