import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { extractBearerToken, generateToken, timingSafeTokenEqual } from './auth.js';
import {
  buildPairingUri,
  buildWebSocketUrl,
  resolveAdvertisedHost,
  type AdvertisedHostInfo,
} from './network.js';
import {
  assessRisk,
  defaultApprovalTitle,
  deriveActionType,
  deriveToolPreview,
  formatSessionAllowPreview,
  sessionPermissionUpdates,
  truncateText,
  type PermissionUpdate,
} from './permissions.js';
import {
  parseHookBody,
  questionSchema,
  upstreamMessageSchema,
  isSupportedHookEvent,
  type SupportedHookEvent,
} from './schemas.js';
import type {
  AgentStatePacket,
  ApprovalDismissedPacket,
  ApprovalOutcome,
  ApprovalRequest,
  BridgeLogger,
  BridgeOptions,
  HeartbeatPacket,
  PendingPacket,
  Question,
  Session,
  SessionMode,
  SessionState,
  SessionSnapshotPacket,
} from './types.js';

export type {
  ApprovalOutcome,
  ApprovalRequest,
  BridgeLogger,
  BridgeOptions,
  Question,
  QuestionOption,
  Session,
  SessionCapabilities,
  SessionMode,
  SessionState,
} from './types.js';

const DEFAULT_HOOK_PORT = 8788;
const DEFAULT_WS_PORT = 8787;
const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000;
const HOOK_TIMEOUT_CEILING_MS = 600_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 45_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_MAX_WS_MESSAGE_BYTES = 256 * 1024;
const DEFAULT_MAX_SESSIONS = 100;
const DEFAULT_SESSION_RETENTION_MS = 10 * 60_000;
const DEFAULT_MAX_PENDING_APPROVALS = 500;
const DEFAULT_CELEBRATION_MS = 5_000;
const DEFAULT_DENY_MESSAGE = 'Denied from Pocket Qoder desk companion';
const MAX_BACKPRESSURE_BYTES = 4 * 1024 * 1024;
const CLOSE_FALLBACK_MS = 750;

const CLOSE_CODES = {
  UNAUTHORIZED: 4401,
  ORIGIN_REJECTED: 4403,
  CONTROLLER_CONFLICT: 4409,
} as const;

interface SessionRecord {
  session: Session;
  subagentIds: Set<string>;
  taskIds: Set<string>;
  changedPaths: Set<string>;
  baseState: SessionState;
  flashToken: number;
  celebrationTimer?: NodeJS.Timeout;
  flashTimer?: NodeJS.Timeout;
  queryStartedAt: number;
  createdAt: number;
  lastActivityAt: number;
  ended: boolean;
  lastNotificationKey?: string;
  lastNotificationAt?: number;
}

interface PendingEntry {
  requestId: string;
  sessionId: string;
  mode: SessionMode;
  kind: 'approval' | 'question';
  questions: Question[];
  safeUpdates: PermissionUpdate[];
  supportsSessionAllow: boolean;
  packet: PendingPacket;
  createdAt: number;
  settled: boolean;
  timer?: NodeJS.Timeout;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: (outcome: ApprovalOutcome) => void;
  promise: Promise<ApprovalOutcome>;
}

interface SocketMeta {
  pongAlive: boolean;
  controllerCleaned: boolean;
  lastPingAt: number;
}

interface NormalizedOptions {
  wsBindHost: string;
  wsPort: number;
  hookHost: string;
  hookPort: number;
  approvalTimeoutMs: number;
  heartbeatTimeoutMs: number;
  heartbeatIntervalMs: number;
  maxSessions: number;
  sessionRetentionMs: number;
  maxBodyBytes: number;
  maxWsMessageBytes: number;
  maxPendingApprovals: number;
  celebrationMs: number;
  hookToken: string;
  pairToken: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertPort(value: number, label: string): void {
  if (!Number.isInteger(value || 0) || value < 0 || value > 65535) {
    throw new RangeError(`${label} must be an integer between 0 and 65535 (got ${String(value)})`);
  }
}

function assertPositiveInt(value: number, label: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive integer (got ${String(value)})`);
  }
}

function cloneSession(session: Session): Session {
  return {
    ...session,
    capabilities: { ...session.capabilities },
    ...(session.activeTool ? { activeTool: { ...session.activeTool } } : {}),
  };
}

function repoNameFromCwd(cwd: unknown): string | undefined {
  if (typeof cwd !== 'string' || cwd.trim().length === 0) return undefined;
  const cleaned = cwd.replace(/[\\/]+$/, '');
  const base = path.basename(cleaned);
  return base.length > 0 ? base : undefined;
}

function isResponseSucceeded(toolResponse: unknown): boolean {
  if (!isPlainObject(toolResponse)) return true;
  if (toolResponse.success === false || toolResponse.is_error === true) return false;
  if (typeof toolResponse.error === 'string' && toolResponse.error.trim().length > 0) return false;
  return true;
}

export class BridgeService {
  private readonly cfg: NormalizedOptions;
  private readonly log: BridgeLogger;
  private readonly advertised: AdvertisedHostInfo;

  private httpServer?: http.Server;
  private wsHttpServer?: http.Server;
  private wss?: WebSocketServer;
  private controller: WebSocket | null = null;
  private readonly socketMeta = new Map<WebSocket, SocketMeta>();
  private controllerLastActivityAt = 0;
  private lastDownstreamHeartbeatAt = 0;
  private housekeepingTimer?: NodeJS.Timeout;
  private lastPruneAt = 0;

  private readonly sessions = new Map<string, SessionRecord>();
  private readonly pending = new Map<string, PendingEntry>();
  private readonly interruptHandlers = new Map<string, () => Promise<void>>();

  private started = false;
  private startPromise?: Promise<void>;
  private closing = false;
  private closed = false;
  private closePromise?: Promise<void>;
  private readonly lifecycleController = new AbortController();

  constructor(options: BridgeOptions = {}) {
    const hookHost = options.hookHost ?? '127.0.0.1';
    if (!['127.0.0.1', '::1', 'localhost'].includes(hookHost)) {
      throw new Error(`Hook receiver must bind to loopback (127.0.0.1), refusing hookHost "${hookHost}"`);
    }

    const wsPort = options.wsPort ?? DEFAULT_WS_PORT;
    const hookPort = options.hookPort ?? DEFAULT_HOOK_PORT;
    assertPort(wsPort, 'wsPort');
    assertPort(hookPort, 'hookPort');

    const approvalTimeoutMs = options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
    if (!Number.isFinite(approvalTimeoutMs) || approvalTimeoutMs <= 0 || approvalTimeoutMs >= HOOK_TIMEOUT_CEILING_MS) {
      throw new RangeError(
        `approvalTimeoutMs must be > 0 and strictly less than ${HOOK_TIMEOUT_CEILING_MS}ms (got ${String(approvalTimeoutMs)})`,
      );
    }

    const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    if (!Number.isFinite(heartbeatTimeoutMs) || heartbeatTimeoutMs <= 0) {
      throw new RangeError('heartbeatTimeoutMs must be > 0');
    }
    const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    if (!Number.isFinite(heartbeatIntervalMs) || heartbeatIntervalMs <= 0) {
      throw new RangeError('heartbeatIntervalMs must be > 0');
    }

    const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    assertPositiveInt(maxSessions, 'maxSessions');
    const sessionRetentionMs = options.sessionRetentionMs ?? DEFAULT_SESSION_RETENTION_MS;
    if (!Number.isFinite(sessionRetentionMs) || sessionRetentionMs <= 0) {
      throw new RangeError('sessionRetentionMs must be > 0');
    }
    const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    assertPositiveInt(maxBodyBytes, 'maxBodyBytes');
    const maxWsMessageBytes = options.maxWsMessageBytes ?? DEFAULT_MAX_WS_MESSAGE_BYTES;
    assertPositiveInt(maxWsMessageBytes, 'maxWsMessageBytes');
    const maxPendingApprovals = options.maxPendingApprovals ?? DEFAULT_MAX_PENDING_APPROVALS;
    assertPositiveInt(maxPendingApprovals, 'maxPendingApprovals');
    const celebrationMs = options.celebrationMs ?? DEFAULT_CELEBRATION_MS;
    if (!Number.isFinite(celebrationMs) || celebrationMs < 0) {
      throw new RangeError('celebrationMs must be >= 0');
    }

    const envHookToken = process.env.POCKET_QODER_TOKEN || undefined;
    const envPairToken = process.env.POCKET_QODER_PAIR_TOKEN || undefined;
    const hookToken = options.hookToken ?? envHookToken ?? generateToken();
    const pairToken = options.pairToken ?? envPairToken ?? generateToken();
    if (typeof hookToken !== 'string' || hookToken.length < 16) {
      throw new Error('hookToken must be a non-trivial string of at least 16 characters');
    }
    if (typeof pairToken !== 'string' || pairToken.length < 16) {
      throw new Error('pairToken must be a non-trivial string of at least 16 characters');
    }

    this.advertised = resolveAdvertisedHost({ overrideHost: options.host });
    this.cfg = {
      wsBindHost: options.wsBindHost ?? '0.0.0.0',
      wsPort,
      hookHost,
      hookPort,
      approvalTimeoutMs,
      heartbeatTimeoutMs,
      heartbeatIntervalMs,
      maxSessions,
      sessionRetentionMs,
      maxBodyBytes,
      maxWsMessageBytes,
      maxPendingApprovals,
      celebrationMs,
      hookToken,
      pairToken,
    };
    const fallbackInfo = options.logger?.info ?? ((msg: string) => console.info(msg));
    const fallbackWarn = options.logger?.warn ?? ((msg: string) => console.warn(msg));
    const fallbackError = options.logger?.error ?? ((msg: string) => console.error(msg));
    this.log = {
      info: options.logger?.info ? options.logger.info.bind(options.logger) : fallbackInfo,
      warn: options.logger?.warn ? options.logger.warn.bind(options.logger) : fallbackWarn,
      error: options.logger?.error ? options.logger.error.bind(options.logger) : fallbackError,
    };
  }

  get hookToken(): string {
    return this.cfg.hookToken;
  }

  get pairToken(): string {
    return this.cfg.pairToken;
  }

  get wsPort(): number {
    const addr = this.wsHttpServer?.address();
    return addr && typeof addr === 'object' ? addr.port : this.cfg.wsPort;
  }

  get hookPort(): number {
    const addr = this.httpServer?.address();
    return addr && typeof addr === 'object' ? addr.port : this.cfg.hookPort;
  }

  get hookUrl(): string {
    return `http://127.0.0.1:${this.hookPort}`;
  }

  get wsUrl(): string {
    return buildWebSocketUrl(this.advertised.host, this.wsPort);
  }

  get pairingUri(): string {
    return buildPairingUri(this.advertised.host, this.wsPort, this.cfg.pairToken);
  }

  get advertisedHost(): string {
    return this.advertised.host;
  }

  get advertisedHostInfo(): AdvertisedHostInfo {
    return { ...this.advertised };
  }

  async start(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    if (this.closed || this.closing) throw new Error('BridgeService is closed and cannot be restarted');

    this.startPromise = this.startInternal().catch((err: unknown) => {
      this.startPromise = undefined;
      throw err;
    });
    return this.startPromise;
  }

  private async startInternal(): Promise<void> {
    if (this.started) return;

    const httpServer = http.createServer((req, res) => {
      req.on('error', () => {
        // Prevent unhandled 'error' on abruptly aborted client sockets.
      });
      res.on('error', () => {
        // Prevent unhandled 'error' on closed response sockets.
      });
      void this.handleHttpRequest(req, res).catch(() => {
        if (!res.writableEnded && !res.destroyed) {
          this.writeJson(res, 200, {});
        }
      });
    });
    httpServer.headersTimeout = 15_000;
    httpServer.requestTimeout = 60_000;
    httpServer.keepAliveTimeout = 5_000;

    const wsHttpServer = http.createServer((_req, res) => {
      this.writeJson(res, 426, { error: 'websocket_upgrade_required' });
    });
    wsHttpServer.headersTimeout = 15_000;
    wsHttpServer.requestTimeout = 15_000;

    const wss = new WebSocketServer({
      noServer: true,
      clientTracking: true,
      maxPayload: this.cfg.maxWsMessageBytes,
      perMessageDeflate: false,
    });
    wss.on('error', (err) => {
      this.log.error(`WebSocket server error: ${err.message}`);
    });
    wss.on('connection', (ws, req) => {
      this.onWebSocketConnection(ws, req);
    });

    wsHttpServer.on('upgrade', (req, socket, head) => {
      socket.on('error', () => {
        socket.destroy();
      });
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    });

    await Promise.all([
      this.listenHttp(httpServer, this.cfg.hookPort, this.cfg.hookHost),
      this.listenHttp(wsHttpServer, this.cfg.wsPort, this.cfg.wsBindHost),
    ]).catch(async (err: unknown) => {
      wss.close();
      await Promise.allSettled([this.closeHttpServer(httpServer), this.closeHttpServer(wsHttpServer)]);
      throw err;
    });

    this.httpServer = httpServer;
    this.wsHttpServer = wsHttpServer;
    this.wss = wss;
    this.started = true;

    const tickMs = Math.max(
      50,
      Math.min(
        1000,
        Math.floor(this.cfg.heartbeatTimeoutMs / 4),
        Math.floor(this.cfg.heartbeatIntervalMs / 2),
      ),
    );
    this.housekeepingTimer = setInterval(() => this.housekeepingTick(), tickMs);
    this.housekeepingTimer.unref();

    this.log.info(
      `Pocket Qoder hooks listening on ${this.hookUrl} (loopback only); WebSocket on ws://${this.cfg.wsBindHost}:${this.wsPort}`,
    );
  }

  private listenHttp(server: http.Server, port: number, host: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.lifecycleController.abort();
    this.closePromise = this.closeInternal();
    return this.closePromise;
  }

  private async closeInternal(): Promise<void> {
    if (this.housekeepingTimer) {
      clearInterval(this.housekeepingTimer);
      this.housekeepingTimer = undefined;
    }

    for (const rec of this.sessions.values()) {
      this.clearSessionTimers(rec);
    }

    // Resolve all in-flight approvals first so HTTP handlers emit `200 {}` deferrals.
    const allPending = [...this.pending.values()];
    this.settleEntries(
      allPending,
      (entry) => this.terminationOutcome(entry.mode, 'Bridge shutting down'),
      'Bridge shutting down',
      false,
      false,
    );

    // Let microtask continuations write their HTTP responses before closing listeners.
    await new Promise<void>((resolve) => setImmediate(resolve));

    const httpServer = this.httpServer;
    const wsHttpServer = this.wsHttpServer;
    const wss = this.wss;

    if (wss) {
      const wssClosed = new Promise<void>((resolve) => {
        try {
          wss.close(() => resolve());
        } catch {
          resolve();
        }
      });
      const clientCloses = [...wss.clients].map((client) => this.closeWebSocketClient(client));
      const forceTimer = setTimeout(() => {
        for (const client of wss.clients) {
          try {
            client.terminate();
          } catch {
            // ignore
          }
        }
      }, CLOSE_FALLBACK_MS + 250);
      forceTimer.unref();
      let guardTimer: NodeJS.Timeout | undefined;
      const guard = new Promise<void>((resolve) => {
        guardTimer = setTimeout(resolve, CLOSE_FALLBACK_MS + 1000);
        guardTimer.unref();
      });
      try {
        await Promise.race([Promise.all([wssClosed, ...clientCloses]), guard]);
      } finally {
        clearTimeout(forceTimer);
        if (guardTimer) clearTimeout(guardTimer);
        for (const client of wss.clients) {
          try {
            client.terminate();
          } catch {
            // ignore
          }
        }
      }
    }

    const forceCloseTimer = setTimeout(() => {
      httpServer?.closeAllConnections();
      wsHttpServer?.closeAllConnections();
    }, 2000);
    forceCloseTimer.unref();

    await Promise.allSettled([
      this.closeHttpServer(httpServer),
      this.closeHttpServer(wsHttpServer),
    ]);
    clearTimeout(forceCloseTimer);

    this.controller = null;
    this.socketMeta.clear();
    this.interruptHandlers.clear();
    this.sessions.clear();
    this.closed = true;
    this.started = false;
    this.log.info('Pocket Qoder bridge closed');
  }

  private closeWebSocketClient(ws: WebSocket): Promise<void> {
    if (ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        ws.off('close', onClose);
        resolve();
      };
      const onClose = () => finish();
      const timer = setTimeout(() => {
        try {
          if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
        } catch {
          // ignore
        }
        finish();
      }, CLOSE_FALLBACK_MS);
      timer.unref();
      ws.once('close', onClose);
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.close(1013, 'Bridge is shutting down');
          return;
        } catch {
          // fall through to terminate
        }
      } else if (ws.readyState === WebSocket.CLOSING) {
        return;
      }
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });
  }

  private closeHttpServer(server: http.Server | undefined): Promise<void> {
    if (!server) return Promise.resolve();
    return new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      } catch {
        resolve();
      }
    });
  }

  hasPhone(): boolean {
    if (this.closing || this.closed || !this.controller) return false;
    return this.controller.readyState === WebSocket.OPEN;
  }

  get closedSignal(): AbortSignal {
    return this.lifecycleController.signal;
  }

  get approvalTimeoutMs(): number {
    return this.cfg.approvalTimeoutMs;
  }

  get heartbeatTimeoutMs(): number {
    return this.cfg.heartbeatTimeoutMs;
  }

  get heartbeatIntervalMs(): number {
    return this.cfg.heartbeatIntervalMs;
  }

  getPendingCount(): number {
    return this.pending.size;
  }

  getPendingRequestIds(): string[] {
    return [...this.pending.keys()];
  }

  getSessionCount(): number {
    return this.sessions.size;
  }

  getSession(sessionId: string): Session | undefined {
    const rec = this.sessions.get(sessionId);
    return rec ? cloneSession(rec.session) : undefined;
  }

  updateSession(sessionId: string, patch: Partial<Session>): Session {
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
      throw new TypeError('sessionId must be a non-empty string');
    }
    const defaultMode: SessionMode = patch.capabilities?.mode ?? 'HTTP_HOOKS';
    const rec = this.getOrCreateSession(sessionId, defaultMode);
    this.applySessionPatch(rec, patch, true);
    this.emitAgentState(rec);
    return cloneSession(rec.session);
  }

  registerInterrupt(sessionId: string, handler: () => Promise<void>): () => void {
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0 || typeof handler !== 'function') {
      throw new TypeError('registerInterrupt requires a sessionId and a handler function');
    }
    this.interruptHandlers.set(sessionId, handler);

    const existing = this.getOrCreateSession(sessionId, 'AGENT_SDK');
    if (!this.closing && !this.closed) {
      this.applySessionPatch(
        existing,
        { capabilities: { mode: 'AGENT_SDK', canInterrupt: true } },
        false,
      );
      this.emitAgentState(existing);
    }

    return () => {
      if (this.interruptHandlers.get(sessionId) !== handler) return;
      this.interruptHandlers.delete(sessionId);
      const rec = this.sessions.get(sessionId);
      if (rec && !this.closing && !this.closed) {
        this.applySessionPatch(
          rec,
          { capabilities: { ...rec.session.capabilities, canInterrupt: false } },
          false,
        );
        this.emitAgentState(rec);
      }
    };
  }

  dismissSession(sessionId: string, reason: string): void {
    const cleanReason = reason && reason.trim().length > 0 ? reason : 'Dismissed on host';
    const entries = this.entriesForSession(sessionId);
    if (entries.length > 0) {
      this.settleEntries(
        entries,
        (entry) => this.terminationOutcome(entry.mode, cleanReason),
        cleanReason,
        true,
        false,
      );
    }
    const rec = this.sessions.get(sessionId);
    if (rec && !this.closing && !this.closed) {
      this.applySessionPatch(
        rec,
        { state: 'IDLE', taskSummary: truncateText(cleanReason, 200) },
        true,
      );
      this.emitAgentState(rec);
    }
  }

  finishSession(
    sessionId: string,
    status: 'SUCCESS' | 'ERROR',
    summary: string,
    durationMs?: number,
  ): void {
    if (status !== 'SUCCESS' && status !== 'ERROR') {
      throw new TypeError(`finishSession status must be SUCCESS or ERROR (got ${String(status)})`);
    }
    const rec = this.sessions.get(sessionId);
    if (rec) {
      this.clearCelebrationAndFlash(rec);
    }

    const entries = this.entriesForSession(sessionId);
    if (entries.length > 0) {
      this.settleEntries(
        entries,
        (entry) => this.terminationOutcome(entry.mode, 'Session finished'),
        'Session finished',
        true,
        false,
      );
    }

    const cleanSummary = summary && summary.trim().length > 0 ? summary.trim() : status === 'SUCCESS' ? 'Completed' : 'Failed';
    if (rec && !this.closing && !this.closed) {
      const computedDuration =
        durationMs !== undefined && Number.isFinite(durationMs) && durationMs >= 0
          ? Math.round(durationMs)
          : Math.max(0, Date.now() - rec.queryStartedAt);
      this.applySessionPatch(rec, { state: status, taskSummary: truncateText(cleanSummary, 300) }, false);
      this.emitAgentState(rec);

      const packet = {
        type: 'session_result' as const,
        sessionId,
        timestamp: Date.now(),
        status,
        summary: cleanSummary,
        filesChanged: rec.session.filesChanged,
        durationMs: computedDuration,
      };
      this.sendToController(packet);
    }
  }

  requestApproval(request: ApprovalRequest): Promise<ApprovalOutcome> {
    this.validateApprovalRequest(request);
    const questions = this.resolveQuestions(request);

    if (request.signal?.aborted) {
      return Promise.resolve(this.terminationOutcome(request.mode, 'Cancelled on host'));
    }
    if (this.closing || this.closed) {
      return Promise.resolve(this.terminationOutcome(request.mode, 'Bridge is closed'));
    }
    if (!this.hasPhone()) {
      return Promise.resolve(this.terminationOutcome(request.mode, 'No companion phone connected'));
    }
    if (this.pending.size >= this.cfg.maxPendingApprovals) {
      return Promise.resolve(this.terminationOutcome(request.mode, 'Approval queue is full'));
    }

    const { sessionId, toolName, toolInput, mode } = request;
    const rec = this.getOrCreateSession(sessionId, mode);
    if (rec.session.capabilities.mode !== mode || (mode !== 'AGENT_SDK' && rec.session.capabilities.canInterrupt)) {
      rec.session = {
        ...rec.session,
        capabilities: {
          canInterrupt: mode === 'AGENT_SDK' ? rec.session.capabilities.canInterrupt : false,
          mode,
        },
      };
    }

    const kind: 'approval' | 'question' = questions.length > 0 ? 'question' : 'approval';
    const safeUpdates = sessionPermissionUpdates(toolName, toolInput, request.suggestions ?? []);
    const supportsSessionAllow = safeUpdates.length > 0;

    const requestId = `req_${generateToken(9)}`;
    const timestamp = Date.now();
    let packet: PendingPacket;
    let summarySource: string;
    if (kind === 'question') {
      const title = request.title?.trim() || questions[0]?.header || 'Question';
      packet = {
        type: 'question_required',
        sessionId,
        requestId,
        timestamp,
        title,
        questions,
      };
      summarySource = title;
    } else {
      const title = request.title?.trim() || defaultApprovalTitle(toolName);
      const preview = deriveToolPreview(toolName, toolInput, 500);
      packet = {
        type: 'approval_required',
        sessionId,
        requestId,
        timestamp,
        actionType: deriveActionType(toolName),
        title,
        preview,
        riskLevel: assessRisk(toolName, toolInput),
        supportsSessionAllow,
        ...(supportsSessionAllow
          ? { sessionAllowPreview: formatSessionAllowPreview(safeUpdates) }
          : {}),
      };
      summarySource = `${title}: ${preview}`;
    }

    let resolveFn!: (outcome: ApprovalOutcome) => void;
    const promise = new Promise<ApprovalOutcome>((resolve) => {
      resolveFn = resolve;
    });

    const entry: PendingEntry = {
      requestId,
      sessionId,
      mode,
      kind,
      questions,
      safeUpdates,
      supportsSessionAllow,
      packet,
      createdAt: timestamp,
      settled: false,
      resolve: resolveFn,
      promise,
    };

    entry.timer = setTimeout(() => {
      this.settleEntries(
        [entry],
        (e) => this.terminationOutcome(e.mode, 'Approval timed out'),
        'Approval timed out',
        true,
        true,
      );
    }, this.cfg.approvalTimeoutMs);

    if (request.signal) {
      entry.signal = request.signal;
      entry.onAbort = () => {
        this.settleEntries(
          [entry],
          (e) => this.terminationOutcome(e.mode, 'Cancelled on host'),
          'Cancelled on host',
          true,
          true,
        );
      };
    }

    // Register in the pending map before any notifications so everything is atomic.
    this.pending.set(requestId, entry);

    if (entry.signal && entry.onAbort) {
      entry.signal.addEventListener('abort', entry.onAbort, { once: true });
      if (entry.signal.aborted) {
        entry.onAbort();
        return promise;
      }
    }

    // Capture non-approval baseline state and mark session awaiting decision.
    if (this.hasPendingApprovalsOtherThan(sessionId, requestId) === false) {
      if (rec.session.state !== 'APPROVAL_NEEDED' && rec.session.state !== 'QUESTION_NEEDED') {
        if (rec.session.state === 'IDLE' || rec.session.state === 'THINKING' || rec.session.state === 'TOOL_EXEC') {
          rec.baseState = rec.session.state;
        }
      }
    }

    this.clearSessionTimers(rec);
    const approvalState: SessionState = this.pendingHeadState(sessionId) ?? 'APPROVAL_NEEDED';
    rec.session = {
      ...rec.session,
      state: approvalState,
      taskSummary: truncateText(summarySource, 160),
      capabilities: {
        canInterrupt: mode === 'AGENT_SDK' ? rec.session.capabilities.canInterrupt : false,
        mode,
      },
    };
    rec.lastActivityAt = Date.now();

    this.emitAgentState(rec);
    this.sendToController(packet);
    return promise;
  }

  private validateApprovalRequest(request: ApprovalRequest): void {
    if (!isPlainObject(request)) throw new TypeError('ApprovalRequest must be an object');
    if (typeof request.sessionId !== 'string' || request.sessionId.trim().length === 0) {
      throw new TypeError('ApprovalRequest.sessionId must be a non-empty string');
    }
    if (typeof request.toolName !== 'string' || request.toolName.trim().length === 0) {
      throw new TypeError('ApprovalRequest.toolName must be a non-empty string');
    }
    if (!isPlainObject(request.toolInput)) {
      throw new TypeError('ApprovalRequest.toolInput must be a plain object');
    }
    if (!['HTTP_HOOKS', 'AGENT_SDK', 'MOCK'].includes(request.mode)) {
      throw new TypeError(`Invalid ApprovalRequest.mode "${String(request.mode)}"`);
    }
  }

  private resolveQuestions(request: ApprovalRequest): Question[] {
    let rawQuestions: unknown = request.questions;
    if (rawQuestions === undefined && request.mode !== 'HTTP_HOOKS' && request.toolName === 'AskUserQuestion') {
      rawQuestions = request.toolInput.questions;
    }
    if (rawQuestions === undefined) return [];
    if (!Array.isArray(rawQuestions)) {
      throw new TypeError('ApprovalRequest.questions must be an array');
    }
    if (rawQuestions.length === 0) return [];
    const parsed: Question[] = [];
    const seenQuestions = new Set<string>();
    for (const item of rawQuestions) {
      const result = questionSchema.safeParse(item);
      if (!result.success) {
        throw new TypeError('Invalid Question in ApprovalRequest.questions');
      }
      const q = result.data;
      if (q.question.trim().length === 0) {
        throw new TypeError('Question text in ApprovalRequest.questions must not be blank');
      }
      if (seenQuestions.has(q.question)) {
        throw new TypeError('Duplicate question text in ApprovalRequest.questions');
      }
      seenQuestions.add(q.question);
      parsed.push({
        header: q.header,
        question: q.question,
        options: q.options.map((o) => ({
          label: o.label,
          description: o.description,
          ...(o.preview !== undefined ? { preview: o.preview } : {}),
        })),
        ...(q.multiSelect !== undefined ? { multiSelect: q.multiSelect } : {}),
      });
    }
    return parsed;
  }

  private terminationOutcome(mode: SessionMode, reason: string): ApprovalOutcome {
    if (mode === 'AGENT_SDK') {
      return { decision: 'DENY', reason, interrupt: false };
    }
    return { decision: 'DEFER', reason };
  }

  private settleEntries(
    entries: PendingEntry[],
    outcomeFor: (entry: PendingEntry) => ApprovalOutcome,
    dismissReason: string,
    notifyDismiss: boolean,
    emitState: boolean,
  ): void {
    const outcomes: Array<{ entry: PendingEntry; outcome: ApprovalOutcome }> = [];
    const affectedSessions = new Set<string>();
    const dismissPackets: ApprovalDismissedPacket[] = [];

    for (const entry of entries) {
      if (entry.settled) continue;
      entry.settled = true;
      this.pending.delete(entry.requestId);
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener('abort', entry.onAbort);
      }
      outcomes.push({ entry, outcome: outcomeFor(entry) });
      affectedSessions.add(entry.sessionId);
      if (notifyDismiss) {
        dismissPackets.push({
          type: 'approval_dismissed',
          sessionId: entry.sessionId,
          requestId: entry.requestId,
          reason: dismissReason.length > 0 ? dismissReason.slice(0, 1000) : 'Dismissed',
          timestamp: Date.now(),
        });
      }
    }

    for (const packet of dismissPackets) {
      this.sendToController(packet);
    }

    for (const sessionId of affectedSessions) {
      this.rederiveSessionApprovalState(sessionId, emitState);
    }

    for (const { entry, outcome } of outcomes) {
      entry.resolve(outcome);
    }
  }

  private entriesForSession(sessionId: string): PendingEntry[] {
    const entries: PendingEntry[] = [];
    for (const entry of this.pending.values()) {
      if (!entry.settled && entry.sessionId === sessionId) entries.push(entry);
    }
    return entries;
  }

  private hasPendingApprovalsOtherThan(sessionId: string, excludeRequestId: string): boolean {
    for (const entry of this.pending.values()) {
      if (!entry.settled && entry.sessionId === sessionId && entry.requestId !== excludeRequestId) return true;
    }
    return false;
  }

  private pendingHeadState(sessionId: string): SessionState | undefined {
    for (const entry of this.pending.values()) {
      if (!entry.settled && entry.sessionId === sessionId) {
        return entry.kind === 'question' ? 'QUESTION_NEEDED' : 'APPROVAL_NEEDED';
      }
    }
    return undefined;
  }

  private rederiveSessionApprovalState(sessionId: string, emit: boolean): void {
    const rec = this.sessions.get(sessionId);
    if (!rec) return;

    const headState = this.pendingHeadState(sessionId);
    if (headState !== undefined) {
      rec.session = {
        ...rec.session,
        state: headState,
      };
    } else {
      if (rec.session.state === 'APPROVAL_NEEDED' || rec.session.state === 'QUESTION_NEEDED') {
        const restored = rec.baseState;
        const next: Session = {
          ...rec.session,
          state: restored,
        };
        if (restored === 'IDLE') delete next.activeTool;
        rec.session = next;
      }
    }
    rec.lastActivityAt = Date.now();
    if (emit && !this.closing && !this.closed) {
      this.emitAgentState(rec);
    }
  }

  private getOrCreateSession(sessionId: string, defaultMode: SessionMode): SessionRecord {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      existing.lastActivityAt = Date.now();
      return existing;
    }

    this.pruneExpiredSessions();
    this.enforceSessionCapacityForNew();

    const now = Date.now();
    const session: Session = {
      sessionId,
      repoName: path.basename(process.cwd()) || 'project',
      state: 'IDLE',
      taskSummary: '',
      activeSubagents: 0,
      filesChanged: 0,
      activeTasks: 0,
      capabilities: {
        canInterrupt: this.interruptHandlers.has(sessionId),
        mode: defaultMode,
      },
    };
    const rec: SessionRecord = {
      session,
      subagentIds: new Set(),
      taskIds: new Set(),
      changedPaths: new Set(),
      baseState: 'IDLE',
      flashToken: 0,
      queryStartedAt: now,
      createdAt: now,
      lastActivityAt: now,
      ended: false,
    };
    this.sessions.set(sessionId, rec);
    return rec;
  }

  private applySessionPatch(rec: SessionRecord, patch: Partial<Session>, trackBaseState: boolean): void {
    const next: Session = {
      ...rec.session,
      ...patch,
      sessionId: rec.session.sessionId,
      capabilities: patch.capabilities
        ? { ...rec.session.capabilities, ...patch.capabilities }
        : { ...rec.session.capabilities },
    };

    if ('activeTool' in patch) {
      const rawTool = (patch as { activeTool?: unknown }).activeTool;
      if (rawTool === undefined || rawTool === null) {
        delete next.activeTool;
      } else if (typeof rawTool === 'string') {
        next.activeTool = { name: rawTool, detail: rawTool };
      } else if (isPlainObject(rawTool) && typeof rawTool.name === 'string' && rawTool.name.length > 0) {
        next.activeTool = {
          name: rawTool.name,
          ...(typeof rawTool.detail === 'string' ? { detail: rawTool.detail } : {}),
        };
      } else {
        delete next.activeTool;
      }
    } else if (rec.session.activeTool) {
      next.activeTool = { ...rec.session.activeTool };
    }

    if (patch.activeSubagents !== undefined) {
      next.activeSubagents = Number.isFinite(patch.activeSubagents)
        ? Math.max(0, Math.floor(patch.activeSubagents))
        : rec.session.activeSubagents;
    }
    if (patch.filesChanged !== undefined) {
      next.filesChanged = Number.isFinite(patch.filesChanged)
        ? Math.max(0, Math.floor(patch.filesChanged))
        : rec.session.filesChanged;
    }
    if (patch.activeTasks !== undefined) {
      next.activeTasks = Number.isFinite(patch.activeTasks)
        ? Math.max(0, Math.floor(patch.activeTasks))
        : rec.session.activeTasks;
    }

    const headState = this.pendingHeadState(rec.session.sessionId);
    if (headState !== undefined) {
      next.state = headState;
    }
    rec.session = next;
    rec.lastActivityAt = Date.now();
    rec.ended = false;
    if (trackBaseState && (patch.state === 'IDLE' || patch.state === 'THINKING' || patch.state === 'TOOL_EXEC')) {
      rec.baseState = patch.state;
    }
  }

  private emitAgentState(rec: SessionRecord): void {
    if (this.closing || this.closed) return;
    const packet: AgentStatePacket = {
      ...cloneSession(rec.session),
      type: 'agent_state',
      timestamp: Date.now(),
    };
    this.sendToController(packet);
  }

  private clearCelebrationAndFlash(rec: SessionRecord): void {
    rec.flashToken += 1;
    if (rec.celebrationTimer) {
      clearTimeout(rec.celebrationTimer);
      rec.celebrationTimer = undefined;
    }
    if (rec.flashTimer) {
      clearTimeout(rec.flashTimer);
      rec.flashTimer = undefined;
    }
  }

  private clearSessionTimers(rec: SessionRecord): void {
    this.clearCelebrationAndFlash(rec);
  }

  private isSessionProtected(sessionId: string): boolean {
    if (this.entriesForSession(sessionId).length > 0) return true;
    if (this.interruptHandlers.has(sessionId)) return true;
    return false;
  }

  private deleteSessionRecord(sessionId: string): void {
    const rec = this.sessions.get(sessionId);
    if (!rec || this.isSessionProtected(sessionId)) return;
    this.clearSessionTimers(rec);
    this.sessions.delete(sessionId);
  }

  private pruneExpiredSessions(): void {
    const now = Date.now();
    for (const [sessionId, rec] of this.sessions) {
      if (this.isSessionProtected(sessionId)) continue;
      const idleEnough = now - rec.lastActivityAt > this.cfg.sessionRetentionMs;
      if (idleEnough && (rec.ended || rec.session.state === 'IDLE' || rec.session.state === 'SUCCESS' || rec.session.state === 'ERROR')) {
        this.deleteSessionRecord(sessionId);
      }
    }
  }

  private enforceSessionCapacityForNew(): void {
    if (this.sessions.size < this.cfg.maxSessions) return;
    while (this.sessions.size >= this.cfg.maxSessions) {
      let oldest: { id: string; lastActivityAt: number } | undefined;
      for (const [id, rec] of this.sessions) {
        if (this.isSessionProtected(id)) continue;
        if (!rec.ended && rec.session.state !== 'IDLE' && rec.session.state !== 'SUCCESS' && rec.session.state !== 'ERROR') {
          continue;
        }
        if (!oldest || rec.lastActivityAt < oldest.lastActivityAt) {
          oldest = { id, lastActivityAt: rec.lastActivityAt };
        }
      }
      if (!oldest) break;
      this.deleteSessionRecord(oldest.id);
    }
  }

  // ---------------------------------------------------------------------------
  // WebSocket handling
  // ---------------------------------------------------------------------------

  private onWebSocketConnection(ws: WebSocket, req: IncomingMessage): void {
    ws.on('error', () => {
      // Always swallow socket errors here; lifecycle is governed by close/terminate.
    });

    const meta: SocketMeta = { pongAlive: true, controllerCleaned: false, lastPingAt: 0 };
    this.socketMeta.set(ws, meta);

    ws.on('pong', () => {
      meta.pongAlive = true;
    });
    ws.on('close', () => {
      this.socketMeta.delete(ws);
      if (this.controller === ws) {
        this.dropController(ws, 'Companion disconnected');
      }
    });

    const rejectAndClose = (code: number, reason: string) => {
      const onClose = () => {
        clearTimeout(timer);
        ws.off('close', onClose);
      };
      const timer = setTimeout(() => {
        ws.off('close', onClose);
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }, CLOSE_FALLBACK_MS);
      timer.unref();
      ws.once('close', onClose);
      try {
        ws.close(code, reason);
      } catch {
        clearTimeout(timer);
        ws.off('close', onClose);
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }
    };

    if (req.headers.origin !== undefined) {
      this.log.warn('Rejected WebSocket connection carrying an Origin header');
      rejectAndClose(CLOSE_CODES.ORIGIN_REJECTED, 'Browser origins are not allowed');
      return;
    }

    let token: string | undefined;
    try {
      const parsedUrl = new URL(req.url || '/', 'ws://127.0.0.1');
      token = parsedUrl.searchParams.get('token') ?? undefined;
    } catch {
      token = undefined;
    }
    if (!token) token = extractBearerToken(req.headers.authorization);

    if (!timingSafeTokenEqual(token, this.cfg.pairToken)) {
      rejectAndClose(CLOSE_CODES.UNAUTHORIZED, 'Unauthorized');
      return;
    }

    if (this.closing || this.closed) {
      rejectAndClose(1013, 'Bridge is shutting down');
      return;
    }

    if (this.controller) {
      if (this.controller.readyState === WebSocket.OPEN || this.controller.readyState === WebSocket.CONNECTING) {
        this.log.warn('Rejected second companion controller; one controller already connected');
        rejectAndClose(CLOSE_CODES.CONTROLLER_CONFLICT, 'Controller already connected');
        return;
      }
      this.dropController(this.controller, 'Previous controller socket closed');
    }

    this.controller = ws;
    meta.pongAlive = true;
    meta.lastPingAt = Date.now();
    this.controllerLastActivityAt = Date.now();
    this.lastDownstreamHeartbeatAt = Date.now();

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (this.controller !== ws) return;
      this.handleControllerMessage(ws, data, isBinary);
    });

    this.log.info('Companion controller connected');
    this.sendToController(this.buildSnapshotPacket());
  }

  private dropController(ws: WebSocket, reason: string): void {
    const meta = this.socketMeta.get(ws);
    if (meta?.controllerCleaned) {
      if (this.controller === ws) this.controller = null;
      return;
    }
    if (meta) meta.controllerCleaned = true;
    const wasController = this.controller === ws;
    if (wasController) this.controller = null;
    if (!wasController) return;

    if (this.pending.size > 0) {
      const entries = [...this.pending.values()];
      this.settleEntries(
        entries,
        (entry) => this.terminationOutcome(entry.mode, reason),
        reason,
        false,
        true,
      );
    }

    if (!this.closing && !this.closed) {
      this.log.info(`Companion controller disconnected (${reason})`);
    }
  }

  private buildSnapshotPacket(): SessionSnapshotPacket {
    const pendingApprovals: PendingPacket[] = [];
    for (const entry of this.pending.values()) {
      if (!entry.settled) {
        pendingApprovals.push(JSON.parse(JSON.stringify(entry.packet)) as PendingPacket);
      }
    }
    return {
      type: 'session_snapshot',
      sessionId: '*',
      timestamp: Date.now(),
      sessions: [...this.sessions.values()].map((rec) => cloneSession(rec.session)),
      pendingApprovals,
    };
  }

  private sendToController(packet: object): void {
    const ws = this.controller;
    if (!ws || ws.readyState !== WebSocket.OPEN || this.closed) return;
    if (ws.bufferedAmount > MAX_BACKPRESSURE_BYTES) {
      this.log.warn('Dropping packet for controller due to excessive socket backpressure');
      return;
    }
    try {
      const payload = JSON.stringify(packet);
      ws.send(payload, () => {
        // Callback suppresses EventEmitter 'error' emission on closing sockets.
      });
    } catch {
      // Ignore serialization/send errors on a dying socket.
    }
  }

  private housekeepingTick(): void {
    if (this.closing || this.closed) return;
    const now = Date.now();
    const ws = this.controller;

    if (ws) {
      const meta = this.socketMeta.get(ws);
      if (now - this.controllerLastActivityAt > this.cfg.heartbeatTimeoutMs) {
        this.log.warn('Companion heartbeat expired; terminating controller connection');
        this.dropController(ws, 'Companion heartbeat timed out');
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      } else if (meta) {
        const pingIntervalMs = Math.max(250, Math.min(5000, Math.floor(this.cfg.heartbeatTimeoutMs / 2)));
        if (now - meta.lastPingAt >= pingIntervalMs) {
          if (!meta.pongAlive) {
            this.dropController(ws, 'Companion ping/pong timed out');
            try {
              ws.terminate();
            } catch {
              // ignore
            }
          } else {
            meta.pongAlive = false;
            meta.lastPingAt = now;
            try {
              ws.ping();
            } catch {
              // ignore
            }
          }
        }
        if (
          this.controller === ws &&
          ws.readyState === WebSocket.OPEN &&
          now - this.lastDownstreamHeartbeatAt >= this.cfg.heartbeatIntervalMs
        ) {
          this.lastDownstreamHeartbeatAt = now;
          const heartbeat: HeartbeatPacket = {
            type: 'heartbeat',
            sessionId: '*',
            timestamp: now,
          };
          this.sendToController(heartbeat);
        }
      }
    }

    if (now - this.lastPruneAt >= Math.min(30_000, Math.max(1000, Math.floor(this.cfg.sessionRetentionMs / 2)))) {
      this.lastPruneAt = now;
      this.pruneExpiredSessions();
    }
  }

  private handleControllerMessage(ws: WebSocket, data: RawData, isBinary: boolean): void {
    if (isBinary) return;
    let text: string;
    if (typeof data === 'string') {
      text = data;
    } else if (Buffer.isBuffer(data)) {
      text = data.toString('utf8');
    } else if (Array.isArray(data)) {
      text = Buffer.concat(data).toString('utf8');
    } else {
      text = Buffer.from(data as ArrayBuffer).toString('utf8');
    }

    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return;
    }

    const parsed = upstreamMessageSchema.safeParse(raw);
    if (!parsed.success) return;
    if (this.controller !== ws) return;

    // Only schema-valid upstream packets count as application liveness.
    this.controllerLastActivityAt = Date.now();
    const msg = parsed.data;

    switch (msg.type) {
      case 'heartbeat':
        return;
      case 'approval_decision':
        this.handleApprovalDecision(msg);
        return;
      case 'question_answer':
        this.handleQuestionAnswer(msg);
        return;
      case 'interrupt_session':
        this.handleInterruptSession(msg.sessionId);
        return;
    }
  }

  private handleApprovalDecision(msg: {
    sessionId: string;
    requestId: string;
    decision: 'APPROVE' | 'DENY';
    allowForSession?: boolean;
    interrupt?: boolean;
    reason?: string;
  }): void {
    const entry = this.pending.get(msg.requestId);
    if (!entry || entry.settled) return; // duplicate or late reply: harmless no-op
    if (entry.sessionId !== msg.sessionId) {
      this.log.warn('Ignored approval_decision with mismatched sessionId');
      return;
    }

    if (entry.kind === 'question') {
      if (msg.decision !== 'DENY') {
        // Questions must be answered via question_answer or cancelled via DENY.
        return;
      }
      const reason = msg.reason?.trim() || 'Question cancelled by user';
      const outcome: ApprovalOutcome = { decision: 'DENY', reason };
      if (msg.interrupt === true && entry.mode === 'AGENT_SDK') outcome.interrupt = true;
      this.settleEntries([entry], () => outcome, reason, true, true);
      return;
    }

    if (msg.decision === 'APPROVE') {
      const outcome: ApprovalOutcome = { decision: 'APPROVE' };
      if (msg.allowForSession === true && entry.supportsSessionAllow) {
        outcome.allowForSession = true;
      }
      this.settleEntries([entry], () => outcome, 'Approved', true, true);
    } else {
      const reason = msg.reason?.trim() || DEFAULT_DENY_MESSAGE;
      const outcome: ApprovalOutcome = { decision: 'DENY', reason };
      if (msg.interrupt === true && entry.mode === 'AGENT_SDK') {
        outcome.interrupt = true;
      }
      this.settleEntries([entry], () => outcome, reason, true, true);
    }
  }

  private handleQuestionAnswer(msg: {
    sessionId: string;
    requestId: string;
    answers: Record<string, string>;
  }): void {
    const entry = this.pending.get(msg.requestId);
    if (!entry || entry.settled) return;
    if (entry.sessionId !== msg.sessionId) return;
    if (entry.kind !== 'question') {
      this.log.warn('Ignored question_answer for non-question request');
      return;
    }

    const expectedKeys = new Set(entry.questions.map((q) => q.question));
    const receivedKeys = Object.keys(msg.answers);
    if (receivedKeys.length !== expectedKeys.size) {
      this.log.warn('Rejected question_answer with non-exact answer keys');
      return;
    }
    for (const key of receivedKeys) {
      if (!expectedKeys.has(key)) {
        this.log.warn('Rejected question_answer with unknown question key');
        return;
      }
      const value = msg.answers[key];
      if (typeof value !== 'string' || value.trim().length === 0) {
        this.log.warn('Rejected question_answer with blank value');
        return;
      }
    }
    for (const expected of expectedKeys) {
      if (!Object.prototype.hasOwnProperty.call(msg.answers, expected)) return;
    }

    const cleanAnswers = Object.fromEntries(
      [...expectedKeys].map((key) => [key, msg.answers[key]!]),
    ) as Record<string, string>;

    this.settleEntries(
      [entry],
      () => ({ decision: 'APPROVE', answers: cleanAnswers }),
      'Answered',
      true,
      true,
    );
  }

  private handleInterruptSession(sessionId: string): void {
    const handler = this.interruptHandlers.get(sessionId);
    if (!handler) return;
    try {
      void Promise.resolve(handler()).catch((err: unknown) => {
        this.log.error(`Interrupt handler failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    } catch (err) {
      this.log.error(`Interrupt handler threw: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ---------------------------------------------------------------------------
  // HTTP hooks handling
  // ---------------------------------------------------------------------------

  private writeJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
    if (res.writableEnded || res.destroyed) return;
    const payload = JSON.stringify(body);
    try {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(payload),
        ...extraHeaders,
      });
      res.end(payload);
    } catch {
      try {
        res.destroy();
      } catch {
        // ignore
      }
    }
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers.origin !== undefined) {
      this.writeJson(res, 403, { error: 'forbidden_origin' }, { Connection: 'close' });
      req.resume();
      return;
    }

    let pathname: string;
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      this.writeJson(res, 400, { error: 'bad_url' }, { Connection: 'close' });
      req.resume();
      return;
    }

    if (!pathname.startsWith('/hooks/')) {
      this.writeJson(res, 404, { error: 'not_found' });
      req.resume();
      return;
    }

    let eventName: string;
    try {
      eventName = decodeURIComponent(pathname.slice('/hooks/'.length));
    } catch {
      this.writeJson(res, 400, { error: 'bad_path_encoding' }, { Connection: 'close' });
      req.resume();
      return;
    }

    if (!isSupportedHookEvent(eventName) || eventName.includes('/')) {
      this.writeJson(res, 404, { error: 'unknown_hook_event' });
      req.resume();
      return;
    }

    if (req.method !== 'POST') {
      this.writeJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST', Connection: 'close' });
      req.resume();
      return;
    }

    const bearer = extractBearerToken(req.headers.authorization);
    if (!timingSafeTokenEqual(bearer, this.cfg.hookToken)) {
      this.writeJson(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer', Connection: 'close' });
      req.resume();
      return;
    }

    const rawBody = await this.readBodyBounded(req, res);
    if (rawBody === undefined) return; // response already sent (413 / timeout / aborted)

    let parsed: unknown;
    try {
      if (rawBody.trim().length === 0) throw new Error('empty body');
      parsed = JSON.parse(rawBody);
    } catch {
      this.writeJson(res, 400, { error: 'invalid_json' });
      return;
    }

    if (!isPlainObject(parsed)) {
      this.writeJson(res, 400, { error: 'invalid_json_shape' });
      return;
    }

    const validated = parseHookBody(eventName, parsed);
    if (!validated.success) {
      this.writeJson(res, 400, { error: 'invalid_hook_payload', message: validated.issues });
      return;
    }

    if (this.closing || this.closed) {
      this.writeJson(res, 200, {});
      return;
    }

    if (eventName === 'PermissionRequest') {
      await this.handleHttpPermissionRequest(req, res, validated.data);
      return;
    }

    try {
      this.handleObservabilityHook(eventName, validated.data);
    } catch (err) {
      this.log.error(
        `Hook telemetry error (${eventName}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    this.writeJson(res, 200, {});
  }

  private readBodyBounded(req: IncomingMessage, res: ServerResponse): Promise<string | undefined> {
    const maxBytes = this.cfg.maxBodyBytes;
    const contentLength = Number.parseInt(req.headers['content-length'] ?? '', 10);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      this.writeJson(res, 413, { error: 'payload_too_large' }, { Connection: 'close' });
      req.resume();
      return Promise.resolve(undefined);
    }

    return new Promise<string | undefined>((resolve) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let finished = false;

      const cleanup = () => {
        clearTimeout(timer);
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('aborted', onAborted);
        req.off('error', onAborted);
      };

      const finish = (result: string | undefined) => {
        if (finished) return;
        finished = true;
        cleanup();
        resolve(result);
      };

      const timer = setTimeout(() => {
        if (finished) return;
        this.writeJson(res, 408, { error: 'body_timeout' }, { Connection: 'close' });
        req.resume();
        finish(undefined);
      }, 15_000);
      timer.unref();

      const onData = (chunk: Buffer | string) => {
        if (finished) return;
        const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
        total += buf.length;
        if (total > maxBytes) {
          this.writeJson(res, 413, { error: 'payload_too_large' }, { Connection: 'close' });
          req.resume();
          finish(undefined);
          return;
        }
        chunks.push(buf);
      };
      const onEnd = () => {
        finish(Buffer.concat(chunks).toString('utf8'));
      };
      const onAborted = () => {
        finish(undefined);
      };

      req.on('data', onData);
      req.on('end', onEnd);
      req.on('aborted', onAborted);
      req.on('error', onAborted);
      if (req.readableEnded) onEnd();
      else if (req.aborted || res.destroyed) onAborted();
    });
  }

  private async handleHttpPermissionRequest(
    req: IncomingMessage,
    res: ServerResponse,
    data: Record<string, unknown>,
  ): Promise<void> {
    const sessionId = String(data.session_id);
    const toolName = String(data.tool_name);
    const toolInput = isPlainObject(data.tool_input) ? data.tool_input : {};
    const suggestions = Array.isArray(data.permission_suggestions) ? data.permission_suggestions : [];

    if (!this.hasPhone() || this.closing || this.closed) {
      this.writeJson(res, 200, {});
      return;
    }

    // Update repo/capabilities metadata without emitting extra packets before approval.
    const rec = this.getOrCreateSession(sessionId, 'HTTP_HOOKS');
    const cwdRepo = repoNameFromCwd(data.cwd);
    rec.session = {
      ...rec.session,
      ...(cwdRepo ? { repoName: cwdRepo } : {}),
      capabilities: { canInterrupt: false, mode: 'HTTP_HOOKS' },
    };

    const abortController = new AbortController();
    const onCancel = () => {
      if (!abortController.signal.aborted) abortController.abort();
    };
    const onReqAborted = () => onCancel();
    const onResClose = () => {
      // Never use req 'close' here: it fires after normal request body completion.
      if (!res.writableFinished) onCancel();
    };

    req.on('aborted', onReqAborted);
    res.on('close', onResClose);

    const removeCancelListeners = () => {
      req.off('aborted', onReqAborted);
      res.off('close', onResClose);
    };

    if (req.aborted || res.destroyed || abortController.signal.aborted) {
      onCancel();
    }

    try {
      const outcome = await this.requestApproval({
        sessionId,
        toolName,
        toolInput,
        mode: 'HTTP_HOOKS',
        suggestions,
        signal: abortController.signal,
      });

      removeCancelListeners();

      if (
        abortController.signal.aborted ||
        res.writableEnded ||
        res.writableFinished ||
        res.destroyed ||
        req.aborted
      ) {
        return;
      }

      if (outcome.decision === 'APPROVE') {
        const decision: Record<string, unknown> = { behavior: 'allow' };
        if (outcome.allowForSession) {
          const updates = sessionPermissionUpdates(toolName, toolInput, suggestions);
          if (updates.length > 0) decision.updatedPermissions = updates;
        }
        this.writeJson(res, 200, {
          hookSpecificOutput: {
            hookEventName: 'PermissionRequest',
            decision,
          },
        });
      } else if (outcome.decision === 'DENY') {
        const message =
          outcome.reason && outcome.reason.trim().length > 0 ? outcome.reason : DEFAULT_DENY_MESSAGE;
        this.writeJson(res, 200, {
          hookSpecificOutput: {
            hookEventName: 'PermissionRequest',
            decision: { behavior: 'deny', message },
          },
        });
      } else {
        this.writeJson(res, 200, {});
      }
    } catch (err) {
      removeCancelListeners();
      this.log.error(
        `PermissionRequest handling error: ${err instanceof Error ? err.message : String(err)}`,
      );
      if (!res.writableEnded && !res.destroyed && !abortController.signal.aborted) {
        this.writeJson(res, 200, {});
      }
    }
  }

  private applyHttpBase(rec: SessionRecord, cwd: unknown): void {
    const cwdRepo = repoNameFromCwd(cwd);
    rec.session = {
      ...rec.session,
      ...(cwdRepo ? { repoName: cwdRepo } : {}),
      capabilities: { canInterrupt: false, mode: 'HTTP_HOOKS' },
    };
  }

  private applyHookState(rec: SessionRecord, desiredState: SessionState, taskSummary?: string): void {
    const pendingEntries = this.entriesForSession(rec.session.sessionId);
    let state = desiredState;
    if (pendingEntries.length > 0) {
      state = pendingEntries[0]!.kind === 'question' ? 'QUESTION_NEEDED' : 'APPROVAL_NEEDED';
    }
    const activeTool = state === 'IDLE' ? undefined : rec.session.activeTool;
    rec.session = {
      ...rec.session,
      state,
      ...(activeTool !== undefined ? { activeTool } : {}),
      ...(taskSummary !== undefined ? { taskSummary } : {}),
    };
    if (activeTool === undefined) delete (rec.session as { activeTool?: unknown }).activeTool;
    if (desiredState === 'IDLE' || desiredState === 'THINKING' || desiredState === 'TOOL_EXEC') {
      rec.baseState = desiredState;
    }
  }

  private emitHookUpdate(rec: SessionRecord): void {
    rec.lastActivityAt = Date.now();
    rec.ended = false;
    this.emitAgentState(rec);
  }

  private dismissPendingForHook(sessionId: string, reason: string): void {
    const entries = this.entriesForSession(sessionId);
    if (entries.length === 0) return;
    this.settleEntries(
      entries,
      (entry) => this.terminationOutcome(entry.mode, reason),
      reason,
      true,
      false,
    );
  }

  private handleObservabilityHook(event: SupportedHookEvent, data: Record<string, unknown>): void {
    const sessionId = String(data.session_id);
    const rec = this.getOrCreateSession(sessionId, 'HTTP_HOOKS');
    const cwd = data.cwd;

    switch (event) {
      case 'SessionStart': {
        this.clearSessionTimers(rec);
        rec.subagentIds.clear();
        rec.taskIds.clear();
        const source = typeof data.source === 'string' ? data.source : 'startup';
        this.applyHttpBase(rec, cwd);
        rec.baseState = 'IDLE';
        rec.session = {
          ...rec.session,
          state: this.pendingHeadState(sessionId) ?? 'IDLE',
          taskSummary:
            source === 'resume'
              ? 'Session resumed'
              : source === 'compact'
                ? 'Context compacted — ready'
                : 'Session started',
          activeSubagents: 0,
          activeTasks: 0,
          activeTool: undefined,
        };
        delete (rec.session as { activeTool?: unknown }).activeTool;
        this.emitHookUpdate(rec);
        return;
      }

      case 'SessionEnd': {
        this.clearSessionTimers(rec);
        this.dismissPendingForHook(sessionId, 'Session ended');
        rec.subagentIds.clear();
        rec.taskIds.clear();
        this.interruptHandlers.delete(sessionId);
        this.applyHttpBase(rec, cwd);
        rec.baseState = 'IDLE';
        rec.session = {
          ...rec.session,
          state: 'IDLE',
          taskSummary: 'Session ended',
          activeSubagents: 0,
          activeTasks: 0,
        };
        delete (rec.session as { activeTool?: unknown }).activeTool;
        this.emitHookUpdate(rec);
        rec.ended = true;
        return;
      }

      case 'UserPromptSubmit': {
        this.clearSessionTimers(rec);
        rec.queryStartedAt = Date.now();
        this.applyHttpBase(rec, cwd);
        const prompt = typeof data.prompt === 'string' ? data.prompt : '';
        const summary = prompt.trim().length > 0 ? truncateText(prompt, 140) : 'Thinking…';
        this.applyHookState(rec, 'THINKING', summary);
        delete (rec.session as { activeTool?: unknown }).activeTool;
        this.emitHookUpdate(rec);
        return;
      }

      case 'PreToolUse': {
        this.clearSessionTimers(rec);
        this.applyHttpBase(rec, cwd);
        const toolName = String(data.tool_name);
        const toolInput = isPlainObject(data.tool_input) ? data.tool_input : {};
        const detail = deriveToolPreview(toolName, toolInput, 160);
        this.applyHookState(rec, 'TOOL_EXEC', truncateText(`${toolName}: ${detail}`, 140));
        rec.session = {
          ...rec.session,
          activeTool: { name: toolName, detail },
        };
        this.emitHookUpdate(rec);
        return;
      }

      case 'PermissionDenied': {
        this.applyHttpBase(rec, cwd);
        const toolName = String(data.tool_name);
        const reason =
          (typeof data.reason === 'string' && data.reason) ||
          (typeof data.denial_reason === 'string' && data.denial_reason) ||
          '';
        const summary = truncateText(reason ? `Denied ${toolName}: ${reason}` : `Permission denied: ${toolName}`, 140);
        if (this.entriesForSession(sessionId).length === 0) {
          const token = rec.flashToken + 1;
          rec.flashToken = token;
          if (rec.flashTimer) clearTimeout(rec.flashTimer);
          const restoreState = rec.baseState;
          this.applyHookState(rec, 'ERROR', summary);
          this.emitHookUpdate(rec);
          rec.flashTimer = setTimeout(() => {
            rec.flashTimer = undefined;
            if (this.closing || this.closed) return;
            if (rec.flashToken !== token || rec.session.state !== 'ERROR') return;
            if (this.entriesForSession(sessionId).length > 0) return;
            rec.session = { ...rec.session, state: restoreState };
            this.emitAgentState(rec);
          }, 2500);
          rec.flashTimer.unref();
          return;
        }
        this.applyHookState(rec, 'APPROVAL_NEEDED', summary);
        this.emitHookUpdate(rec);
        return;
      }

      case 'PostToolUse': {
        this.clearSessionTimers(rec);
        this.applyHttpBase(rec, cwd);
        const toolName = String(data.tool_name);
        const toolInput = isPlainObject(data.tool_input) ? data.tool_input : {};
        if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(toolName) && isResponseSucceeded(data.tool_response)) {
          const rawPath =
            typeof toolInput.file_path === 'string' && toolInput.file_path.length > 0
              ? toolInput.file_path
              : typeof toolInput.notebook_path === 'string' && toolInput.notebook_path.length > 0
                ? toolInput.notebook_path
                : undefined;
          if (rawPath) rec.changedPaths.add(rawPath);
        }
        const activeTool = rec.session.activeTool;
        if (activeTool && activeTool.name === toolName) {
          delete (rec.session as { activeTool?: unknown }).activeTool;
        }
        this.applyHookState(rec, 'THINKING', truncateText(`${toolName} completed`, 140));
        rec.session = { ...rec.session, filesChanged: rec.changedPaths.size };
        this.emitHookUpdate(rec);
        return;
      }

      case 'PostToolUseFailure': {
        this.clearSessionTimers(rec);
        this.applyHttpBase(rec, cwd);
        const toolName = String(data.tool_name);
        const errorText = typeof data.error === 'string' && data.error.trim() ? data.error : 'tool error';
        if (data.is_interrupt === true) {
          this.applyHookState(rec, 'IDLE', truncateText(`Cancelled ${toolName}`, 140));
          delete (rec.session as { activeTool?: unknown }).activeTool;
        } else {
          this.applyHookState(rec, 'ERROR', truncateText(`${toolName} failed: ${errorText}`, 140));
          delete (rec.session as { activeTool?: unknown }).activeTool;
        }
        this.emitHookUpdate(rec);
        return;
      }

      case 'SubagentStart': {
        this.applyHttpBase(rec, cwd);
        const key =
          (typeof data.agent_id === 'string' && data.agent_id) ||
          (typeof data.agent_type === 'string' && data.agent_type) ||
          'subagent';
        rec.subagentIds.add(key);
        rec.session = { ...rec.session, activeSubagents: rec.subagentIds.size };
        this.emitHookUpdate(rec);
        return;
      }

      case 'SubagentStop': {
        this.applyHttpBase(rec, cwd);
        const key =
          (typeof data.agent_id === 'string' && data.agent_id) ||
          (typeof data.agent_type === 'string' && data.agent_type) ||
          'subagent';
        rec.subagentIds.delete(key);
        rec.session = { ...rec.session, activeSubagents: rec.subagentIds.size };
        this.emitHookUpdate(rec);
        return;
      }

      case 'TaskCreated': {
        this.applyHttpBase(rec, cwd);
        const key =
          (typeof data.task_id === 'string' && data.task_id) ||
          (typeof data.task_subject === 'string' && data.task_subject) ||
          'task';
        rec.taskIds.add(key);
        rec.session = {
          ...rec.session,
          activeTasks: rec.taskIds.size,
          ...(typeof data.task_subject === 'string' && data.task_subject.trim()
            ? { taskSummary: truncateText(`Task: ${data.task_subject}`, 140) }
            : {}),
        };
        this.emitHookUpdate(rec);
        return;
      }

      case 'TaskCompleted': {
        this.applyHttpBase(rec, cwd);
        const key =
          (typeof data.task_id === 'string' && data.task_id) ||
          (typeof data.task_subject === 'string' && data.task_subject) ||
          'task';
        rec.taskIds.delete(key);
        rec.session = {
          ...rec.session,
          activeTasks: rec.taskIds.size,
          ...(typeof data.task_subject === 'string' && data.task_subject.trim()
            ? { taskSummary: truncateText(`Done: ${data.task_subject}`, 140) }
            : {}),
        };
        this.emitHookUpdate(rec);
        return;
      }

      case 'Notification': {
        // Avoid duplicate alerts alongside PermissionRequest handling.
        if (data.notification_type === 'permission_prompt') return;

        const message = typeof data.message === 'string' ? data.message : '';
        const title = typeof data.title === 'string' ? data.title : '';
        const notifKey = `${data.notification_type ?? ''}|${title}|${message}`;
        const now = Date.now();
        if (rec.lastNotificationKey === notifKey && now - (rec.lastNotificationAt ?? 0) < 5000) {
          return;
        }
        rec.lastNotificationKey = notifKey;
        rec.lastNotificationAt = now;
        this.applyHttpBase(rec, cwd);
        const text = title ? `${title}: ${message}` : message || 'Notification';
        rec.session = { ...rec.session, taskSummary: truncateText(text, 140) };
        this.emitHookUpdate(rec);
        return;
      }

      case 'Stop': {
        this.clearSessionTimers(rec);
        this.applyHttpBase(rec, cwd);
        const lastMessage = typeof data.last_assistant_message === 'string' ? data.last_assistant_message : '';
        const summary = lastMessage ? truncateText(lastMessage, 140) : 'Response stopped (awaiting query outcome)';
        this.applyHookState(rec, 'SUCCESS', summary);
        delete (rec.session as { activeTool?: unknown }).activeTool;
        this.emitHookUpdate(rec);

        // Stop is only a tentative celebration; revert to IDLE after celebration window
        // unless QueryEnd / StopFailure / new activity replaces it first.
        const token = rec.flashToken;
        rec.celebrationTimer = setTimeout(() => {
          rec.celebrationTimer = undefined;
          if (this.closing || this.closed) return;
          if (rec.flashToken !== token || rec.session.state !== 'SUCCESS') return;
          if (this.entriesForSession(sessionId).length > 0) return;
          rec.session = { ...rec.session, state: 'IDLE', taskSummary: 'Idle' };
          rec.baseState = 'IDLE';
          this.emitAgentState(rec);
        }, this.cfg.celebrationMs);
        rec.celebrationTimer.unref();
        return;
      }

      case 'StopFailure': {
        this.clearSessionTimers(rec);
        this.applyHttpBase(rec, cwd);
        this.dismissPendingForHook(sessionId, 'Session stopped with error');
        const errorText =
          (typeof data.error === 'string' && data.error) ||
          (typeof data.error_details === 'string' && data.error_details) ||
          'Agent stopped with an error';
        this.finishSession(sessionId, 'ERROR', truncateText(`Stopped with error: ${errorText}`, 200));
        return;
      }

      case 'QueryEnd': {
        this.clearSessionTimers(rec);
        this.applyHttpBase(rec, cwd);
        const reason = String(data.reason ?? data.subtype ?? 'end_turn');
        const durationMs = typeof data.duration_ms === 'number' ? data.duration_ms : undefined;
        const lastMessage = typeof data.last_assistant_message === 'string' ? data.last_assistant_message : '';

        if (reason === 'end_turn') {
          this.dismissPendingForHook(sessionId, 'Query ended');
          this.finishSession(
            sessionId,
            'SUCCESS',
            lastMessage ? truncateText(lastMessage, 200) : 'Query completed',
            durationMs,
          );
          return;
        }

        if (reason === 'abort' || reason === 'cancelled' || reason === 'interrupted') {
          this.dismissPendingForHook(sessionId, 'Query cancelled');
          rec.session = {
            ...rec.session,
            state: 'IDLE',
            taskSummary: 'Cancelled by user',
          };
          delete (rec.session as { activeTool?: unknown }).activeTool;
          rec.baseState = 'IDLE';
          this.emitHookUpdate(rec);
          return;
        }

        if (reason === 'max_turns' || reason === 'error' || reason === 'repeated_tool_call_denied') {
          this.dismissPendingForHook(sessionId, 'Query ended without completing');
          const label =
            reason === 'max_turns'
              ? 'Maximum turns reached before completion'
              : reason === 'repeated_tool_call_denied'
                ? 'Stopped after repeated tool calls were denied'
                : lastMessage
                  ? `Query error: ${truncateText(lastMessage, 160)}`
                  : 'Query ended with an error';
          this.finishSession(sessionId, 'ERROR', label, durationMs);
          return;
        }

        // Unknown QueryEnd reason: never claim success.
        this.dismissPendingForHook(sessionId, 'Query ended');
        rec.session = {
          ...rec.session,
          state: 'IDLE',
          taskSummary: truncateText(`Query ended (${reason})`, 140),
        };
        rec.baseState = 'IDLE';
        this.emitHookUpdate(rec);
        return;
      }

      case 'FileChanged': {
        this.applyHttpBase(rec, cwd);
        const filePath = String(data.file_path);
        if (filePath) rec.changedPaths.add(filePath);
        rec.session = { ...rec.session, filesChanged: rec.changedPaths.size };
        this.emitHookUpdate(rec);
        return;
      }

      case 'CwdChanged': {
        // CwdChanged is telemetry-only: never reset mode, capabilities, or in-flight approvals.
        const nextCwd =
          typeof data.new_cwd === 'string' && data.new_cwd.trim().length > 0
            ? data.new_cwd
            : cwd;
        const nextRepo = repoNameFromCwd(nextCwd);
        const pending = this.entriesForSession(sessionId);
        rec.session = {
          ...rec.session,
          ...(nextRepo ? { repoName: nextRepo } : {}),
          ...(pending.length > 0
            ? { state: pending[0]!.kind === 'question' ? 'QUESTION_NEEDED' : 'APPROVAL_NEEDED' }
            : {}),
        };
        this.emitHookUpdate(rec);
        return;
      }

      case 'PermissionRequest':
        // Handled synchronously by handleHttpPermissionRequest.
        return;
    }
  }
}
