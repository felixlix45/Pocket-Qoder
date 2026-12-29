import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import {
  accessTokenFromEnv,
  qodercliAuth,
  query,
  shutdownDaemon,
  type AuthOptions,
  type CanUseTool,
  type Options,
  type PermissionResult,
  type PermissionUpdate,
  type SDKMessage,
  type SDKResultMessage,
} from '@qoder-ai/qoder-agent-sdk';
import type { BridgeService } from './service.js';
import { sessionPermissionUpdates } from './permissions.js';

export type AuthMode = 'auto' | 'token' | 'local';

export interface RunSdkOptions {
  cwd?: string;
  authMode?: AuthMode;
  model?: string;
}

export async function shutdownSdkRuntime(): Promise<void> {
  await shutdownDaemon();
}

export interface SdkQueryLike {
  [Symbol.asyncIterator](): AsyncIterator<SDKMessage>;
  interrupt(): Promise<unknown>;
  close(): Promise<void>;
}

export type SdkQueryFn = (params: { prompt: string; options?: Options }) => SdkQueryLike;

export interface SdkRunnerDeps {
  queryFn?: SdkQueryFn;
  approvalTimeoutMs?: number;
}

export interface CanUseToolFactoryDeps {
  service: BridgeService;
  sessionId?: string;
  getSessionId?: () => string;
  approvalTimeoutMs?: number;
  activeControllers?: Set<AbortController>;
  onStateChange?: (patch: SessionPatch) => void;
}

type ApprovalRequest = Parameters<BridgeService['requestApproval']>[0];
type ApprovalOutcome = Awaited<ReturnType<BridgeService['requestApproval']>>;
type Question = NonNullable<ApprovalRequest['questions']>[number];
type SessionPatch = Parameters<BridgeService['updateSession']>[1];
type AllowResult = Extract<PermissionResult, { behavior: 'allow' }>;

const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000;
const SUMMARY_MAX_LENGTH = 600;
const RULE_MAX_LENGTH = 2_000;
const WILDCARD_PATTERN = /[*?[\]{}]/;
const WRITE_TOOL_NAMES = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function hasPhoneSafe(service: BridgeService): boolean {
  try {
    return service.hasPhone() === true;
  } catch {
    return false;
  }
}

function resolveSessionId(deps: CanUseToolFactoryDeps): string {
  if (typeof deps.getSessionId === 'function') {
    const id = deps.getSessionId();
    if (typeof id === 'string' && id.length > 0) return id;
  }
  if (typeof deps.sessionId === 'string' && deps.sessionId.length > 0) return deps.sessionId;
  return 'unknown';
}

function isQuestions(value: unknown): value is Question[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  const seenQuestions = new Set<string>();
  for (const item of value) {
    if (!isPlainRecord(item)) return false;
    if (typeof item.header !== 'string') return false;
    if (typeof item.question !== 'string' || item.question.trim().length === 0) return false;
    if (seenQuestions.has(item.question)) return false;
    seenQuestions.add(item.question);
    if (item.multiSelect !== undefined && typeof item.multiSelect !== 'boolean') return false;
    if (!Array.isArray(item.options) || item.options.length === 0) return false;
    for (const option of item.options) {
      if (!isPlainRecord(option)) return false;
      if (typeof option.label !== 'string' || option.label.trim().length === 0) return false;
      if (typeof option.description !== 'string') return false;
      if (option.preview !== undefined && typeof option.preview !== 'string') return false;
    }
  }
  return true;
}

function validateAnswers(answers: unknown, questions: Question[]): Record<string, string> | null {
  if (!isPlainRecord(answers)) return null;
  if (Object.getOwnPropertySymbols(answers).length > 0) return null;
  const ownKeys = Object.getOwnPropertyNames(answers);
  if (ownKeys.length !== questions.length) return null;

  const entries: Array<[string, string]> = [];
  for (const q of questions) {
    const key = q.question;
    if (!Object.prototype.hasOwnProperty.call(answers, key)) return null;
    const descriptor = Object.getOwnPropertyDescriptor(answers, key);
    if (!descriptor || !('value' in descriptor)) return null;
    const value: unknown = descriptor.value;
    if (typeof value !== 'string' || value.trim().length === 0) return null;
    entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}

function extractExactTargets(toolInput: Record<string, unknown>): Set<string> {
  const targets = new Set<string>();
  for (const field of ['command', 'file_path', 'notebook_path', 'path']) {
    const value = toolInput[field];
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed.length > 0 && trimmed.length <= RULE_MAX_LENGTH && !hasControlChars(trimmed)) {
      targets.add(trimmed);
    }
  }
  return targets;
}

function isExactSafeRuleContent(
  ruleContent: unknown,
  toolName: string,
  targets: Set<string>,
): ruleContent is string {
  if (typeof ruleContent !== 'string') return false;
  const trimmed = ruleContent.trim();
  if (trimmed.length === 0 || trimmed.length > RULE_MAX_LENGTH) return false;
  if (trimmed === toolName) return false;
  if (WILDCARD_PATTERN.test(trimmed)) return false;
  if (hasControlChars(trimmed)) return false;
  return targets.has(trimmed);
}

export function sanitizeSessionPermissionUpdates(
  candidates: unknown,
  toolName: string,
  toolInput: Record<string, unknown>,
): PermissionUpdate[] {
  if (typeof toolName !== 'string' || toolName.trim().length === 0) return [];
  if (!Array.isArray(candidates) || !isPlainRecord(toolInput)) return [];
  const targets = extractExactTargets(toolInput);
  if (targets.size === 0) return [];

  const rules: Array<{ toolName: string; ruleContent: string }> = [];
  const seen = new Set<string>();

  for (const candidate of candidates) {
    if (!isPlainRecord(candidate)) continue;
    if (candidate.type !== 'addRules' || candidate.behavior !== 'allow') continue;
    if (candidate.destination !== undefined && candidate.destination !== 'session') continue;
    if (candidate.permissionScope === 'persist' || candidate.scope === 'persist') continue;
    if (!Array.isArray(candidate.rules)) continue;

    for (const rule of candidate.rules) {
      if (!isPlainRecord(rule)) continue;
      if (rule.toolName !== toolName || typeof rule.toolName !== 'string') continue;
      if (!isExactSafeRuleContent(rule.ruleContent, toolName, targets)) continue;
      const ruleContent = rule.ruleContent.trim();
      if (seen.has(ruleContent)) continue;
      seen.add(ruleContent);
      rules.push({ toolName, ruleContent });
    }
  }

  if (rules.length === 0) return [];
  return [
    {
      type: 'addRules',
      behavior: 'allow',
      destination: 'session',
      rules,
    },
  ];
}

function buildSessionAllowUpdates(
  toolName: string,
  toolInput: Record<string, unknown>,
  suggestions: unknown,
): PermissionUpdate[] {
  if (!Array.isArray(suggestions) || suggestions.length === 0) return [];
  try {
    const fromBridge = sessionPermissionUpdates(toolName, toolInput, suggestions);
    return sanitizeSessionPermissionUpdates(fromBridge, toolName, toolInput);
  } catch {
    return [];
  }
}

function isApprovalOutcome(value: unknown): value is ApprovalOutcome {
  if (!isPlainRecord(value)) return false;
  if (value.decision !== 'APPROVE' && value.decision !== 'DENY' && value.decision !== 'DEFER') {
    return false;
  }
  if (value.allowForSession !== undefined && typeof value.allowForSession !== 'boolean') return false;
  if (value.interrupt !== undefined && typeof value.interrupt !== 'boolean') return false;
  if (value.reason !== undefined && typeof value.reason !== 'string') return false;
  return true;
}

export function createCanUseTool(deps: CanUseToolFactoryDeps): CanUseTool {
  const { service } = deps;
  const timeoutMs =
    deps.approvalTimeoutMs !== undefined &&
    Number.isFinite(deps.approvalTimeoutMs) &&
    deps.approvalTimeoutMs > 0
      ? deps.approvalTimeoutMs
      : DEFAULT_APPROVAL_TIMEOUT_MS;

  const notifyState = (patch: SessionPatch): void => {
    if (!deps.onStateChange) return;
    try {
      deps.onStateChange(patch);
    } catch {}
  };

  return async (toolName, input, context): Promise<PermissionResult> => {
    const toolUseID = context?.toolUseID;
    const outerSignal = context?.signal;
    const deny = (message: string, interrupt = false): PermissionResult => ({
      behavior: 'deny',
      message:
        typeof message === 'string' && message.trim().length > 0
          ? message.trim()
          : 'Denied by Pocket Qoder',
      interrupt: interrupt === true,
      toolUseID,
    });

    if (!isPlainRecord(input)) return deny('Invalid tool input; failing closed', false);
    if (service.closedSignal?.aborted) {
      return deny('Bridge host is closed; failing closed', false);
    }
    if (outerSignal && outerSignal.aborted) {
      return deny('Tool approval aborted before request', false);
    }
    if (!hasPhoneSafe(service)) {
      return deny('No Pocket Qoder phone connected; failing closed', false);
    }

    const isQuestion = toolName === 'AskUserQuestion';
    let questionList: Question[] | null = null;
    if (isQuestion) {
      if (!isQuestions(input.questions)) {
        return deny('Invalid AskUserQuestion questions payload', false);
      }
      questionList = input.questions;
    }

    const ac = new AbortController();
    deps.activeControllers?.add(ac);

    const req: ApprovalRequest = {
      sessionId: resolveSessionId(deps),
      toolName,
      toolInput: input,
      mode: 'AGENT_SDK',
      signal: ac.signal,
    };
    if (typeof context?.title === 'string' && context.title.trim().length > 0) {
      req.title = context.title;
    }
    if (isQuestion && questionList) {
      req.questions = questionList;
    } else {
      const safeSuggestions = sanitizeSessionPermissionUpdates(context?.suggestions, toolName, input);
      if (safeSuggestions.length > 0) req.suggestions = safeSuggestions;
    }

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, timeoutMs);

    const onOuterAbort = (): void => {
      ac.abort();
    };
    if (outerSignal) {
      outerSignal.addEventListener('abort', onOuterAbort, { once: true });
      if (outerSignal.aborted) ac.abort();
    }

    let detachRaceAbort = (): void => {};
    const raceAbort = new Promise<never>((_resolve, reject) => {
      const onAbort = (): void => reject(new Error('approval-aborted'));
      if (ac.signal.aborted) {
        onAbort();
        return;
      }
      ac.signal.addEventListener('abort', onAbort, { once: true });
      detachRaceAbort = () => ac.signal.removeEventListener('abort', onAbort);
    });

    notifyState({ state: isQuestion ? 'QUESTION_NEEDED' : 'APPROVAL_NEEDED' });

    const bridgeCall: Promise<unknown> = Promise.resolve().then(() => service.requestApproval(req));
    bridgeCall.catch(() => {});

    let rawOutcome: unknown;
    try {
      rawOutcome = await Promise.race([bridgeCall, raceAbort]);
    } catch {
      if (timedOut) return deny('Approval timed out waiting for Pocket Qoder decision', false);
      if (outerSignal && outerSignal.aborted) {
        return deny('Tool approval aborted by task cancellation', false);
      }
      if (ac.signal.aborted) return deny('Tool approval cancelled before a decision arrived', false);
      return deny('Pocket Qoder approval channel failed; failing closed', false);
    } finally {
      clearTimeout(timer);
      detachRaceAbort();
      if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
      deps.activeControllers?.delete(ac);
      notifyState({ state: 'THINKING' });
    }

    if (ac.signal.aborted || (outerSignal && outerSignal.aborted)) {
      return deny(
        timedOut ? 'Approval timed out waiting for Pocket Qoder decision' : 'Tool approval cancelled',
        false,
      );
    }
    if (!hasPhoneSafe(service)) {
      return deny('Pocket Qoder phone disconnected during approval; failing closed', false);
    }
    if (!isApprovalOutcome(rawOutcome)) {
      return deny('Malformed approval outcome from bridge; failing closed', false);
    }

    if (rawOutcome.decision === 'DEFER') {
      return deny(
        rawOutcome.reason || 'Approval deferred; supervised SDK mode fails closed',
        false,
      );
    }
    if (rawOutcome.decision === 'DENY') {
      return deny(
        rawOutcome.reason || 'Denied from Pocket Qoder',
        rawOutcome.interrupt === true,
      );
    }

    if (isQuestion && questionList) {
      const answers = validateAnswers(rawOutcome.answers, questionList);
      if (!answers) {
        return deny('Invalid, missing, or extra question answers; failing closed', false);
      }
      const allowResult: AllowResult = {
        behavior: 'allow',
        updatedInput: {
          ...input,
          questions: input.questions,
          answers,
        },
        toolUseID,
      };
      return allowResult;
    }

    const allowResult: AllowResult = {
      behavior: 'allow',
      updatedInput: input,
      toolUseID,
    };
    if (rawOutcome.allowForSession === true) {
      const updates = buildSessionAllowUpdates(toolName, input, context?.suggestions);
      if (updates.length > 0) allowResult.updatedPermissions = updates;
    }
    return allowResult;
  };
}

export { createCanUseTool as canUseTool };

function hasPatEnv(): boolean {
  const value = process.env.QODER_PERSONAL_ACCESS_TOKEN;
  return typeof value === 'string' && value.trim().length > 0;
}

function resolveAuth(mode: AuthMode): AuthOptions {
  const patPresent = hasPatEnv();
  if (mode === 'token') {
    if (!patPresent) {
      throw new Error('authMode "token" requires QODER_PERSONAL_ACCESS_TOKEN to be set');
    }
    return accessTokenFromEnv();
  }
  if (mode === 'local') {
    return qodercliAuth();
  }
  return patPresent ? accessTokenFromEnv() : qodercliAuth();
}

function collectSecretValues(): string[] {
  const names = ['QODER_PERSONAL_ACCESS_TOKEN', 'POCKET_QODER_TOKEN', 'POCKET_QODER_PAIR_TOKEN'];
  const values = new Set<string>();
  for (const name of names) {
    const raw = process.env[name];
    if (typeof raw !== 'string') continue;
    if (raw.length >= 4) values.add(raw);
    if (raw.trim().length >= 4) values.add(raw.trim());
  }
  return Array.from(values).sort((a, b) => b.length - a.length);
}

export function redactSecrets(text: string): string {
  let output = typeof text === 'string' ? text : String(text);
  for (const secret of collectSecretValues()) {
    if (secret) output = output.split(secret).join('[REDACTED]');
  }
  output = output.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  output = output.replace(
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    '[REDACTED_JWT]',
  );
  return output;
}

function cleanSingleLine(text: string, maxLength: number): string {
  const collapsed = redactSecrets(text).replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxLength - 1))}…`;
}

function deriveRepoName(cwd: string | undefined): string {
  const source = cwd && cwd.trim().length > 0 ? cwd : process.cwd();
  return basename(source) || 'workspace';
}

function extractFilePath(toolInput: unknown): string | null {
  if (!isPlainRecord(toolInput)) return null;
  for (const field of ['file_path', 'notebook_path', 'path']) {
    const value = toolInput[field];
    if (typeof value === 'string' && value.trim().length > 0) return value;
  }
  return null;
}

export async function runSdk(
  service: BridgeService,
  prompt: string,
  options: RunSdkOptions = {},
  deps: SdkRunnerDeps = {},
): Promise<'SUCCESS' | 'ERROR'> {
  const startedAt = Date.now();
  const repoName = deriveRepoName(options.cwd);
  const taskSummary = cleanSingleLine(prompt || 'Pocket Qoder task', 200) || 'Pocket Qoder task';

  let currentSessionId: string = randomUUID();
  let sessionBound = false;
  let stopRequested = false;
  let authExpired = false;
  let hostClosed = false;
  let finalStatus: 'SUCCESS' | 'ERROR' = 'ERROR';
  // Observed SubagentStart IDs minus observed SubagentStop IDs; stops can be tentative and this hook returns no verdict.
  const activeSubagentIds = new Set<string>();
  let qRef: SdkQueryLike | null = null;
  let lastResult: SDKResultMessage | null = null;
  let thrownError: unknown = null;

  const queryAbortController = new AbortController();
  const activeControllers = new Set<AbortController>();
  const interruptDisposers = new Set<() => void>();
  let boundInterruptId: string | null = null;
  const changedFiles = new Set<string>();
  const runningTasks = new Set<string>();

  const clearInterrupts = (): void => {
    for (const dispose of Array.from(interruptDisposers)) {
      try {
        dispose();
      } catch {}
    }
    interruptDisposers.clear();
    boundInterruptId = null;
  };

  const handleStop = async (): Promise<void> => {
    stopRequested = true;
    const targetSessionId = currentSessionId;
    try {
      service.dismissSession(targetSessionId, 'Stopped from Pocket Qoder');
    } catch {}
    // query.interrupt() does not locally abort pending canUseTool callbacks in 1.0.63.
    for (const controller of Array.from(activeControllers)) {
      try {
        controller.abort();
      } catch {}
    }
    try {
      await qRef?.interrupt();
    } catch {}
  };

  const bindInterrupt = (sessionId: string): void => {
    const dispose = service.registerInterrupt(sessionId, handleStop);
    interruptDisposers.add(dispose);
    boundInterruptId = sessionId;
  };

  const pushSession = (patch: SessionPatch): void => {
    if (!sessionBound) return;
    try {
      service.updateSession(currentSessionId, patch);
    } catch {}
  };

  const bindRuntimeSession = (runtimeId: unknown): void => {
    if (typeof runtimeId !== 'string' || runtimeId.trim().length === 0) return;
    const nextId = runtimeId.trim();
    currentSessionId = nextId;
    // registerInterrupt creates a session record, so binding before init would leave a phantom session.
    if (boundInterruptId !== nextId) {
      clearInterrupts();
      bindInterrupt(nextId);
    }
    if (!sessionBound) {
      sessionBound = true;
      pushSession({
        repoName,
        state: 'THINKING',
        taskSummary,
        activeSubagents: activeSubagentIds.size,
        filesChanged: changedFiles.size,
        activeTasks: runningTasks.size,
        capabilities: { canInterrupt: true, mode: 'AGENT_SDK' },
      });
    }
  };

  const handleHostClose = (): void => {
    hostClosed = true;
    for (const controller of Array.from(activeControllers)) {
      try {
        controller.abort();
      } catch {}
    }
    if (!queryAbortController.signal.aborted) {
      try {
        queryAbortController.abort();
      } catch {}
    }
  };

  const closedSignal = service.closedSignal as AbortSignal | undefined;
  if (closedSignal) {
    closedSignal.addEventListener('abort', handleHostClose, { once: true });
    if (closedSignal.aborted) handleHostClose();
  }

  const observationalHooks: NonNullable<Options['hooks']> = {
    PreToolUse: [
      {
        hooks: [
          async (input) => {
            try {
              if (input.hook_event_name === 'PreToolUse') {
                const toolInput = isPlainRecord(input.tool_input) ? input.tool_input : {};
                const detail = extractFilePath(toolInput) ?? toolInput.command;
                pushSession({
                  state: 'TOOL_EXEC',
                  activeTool: {
                    name: input.tool_name,
                    ...(typeof detail === 'string' && detail.trim().length > 0
                      ? { detail: cleanSingleLine(detail, 120) }
                      : {}),
                  },
                });
              }
            } catch {}
            return {};
          },
        ],
      },
    ],
    PostToolUse: [
      {
        hooks: [
          async (input) => {
            try {
              if (input.hook_event_name === 'PostToolUse') {
                if (WRITE_TOOL_NAMES.has(input.tool_name)) {
                  const filePath = extractFilePath(input.tool_input);
                  if (filePath) changedFiles.add(filePath);
                }
                pushSession({
                  state: 'THINKING',
                  filesChanged: changedFiles.size,
                  activeTasks: runningTasks.size,
                });
              }
            } catch {}
            return {};
          },
        ],
      },
    ],
    PostToolUseFailure: [
      {
        hooks: [
          async (input) => {
            try {
              if (input.hook_event_name === 'PostToolUseFailure') {
                const toolName =
                  typeof input.tool_name === 'string' && input.tool_name.trim().length > 0
                    ? input.tool_name
                    : 'Tool';
                const errorText =
                  typeof input.error === 'string' && input.error.trim().length > 0
                    ? input.error
                    : 'tool error';
                pushSession({
                  state: 'ERROR',
                  activeTool: undefined,
                  taskSummary: cleanSingleLine(`${toolName} failed: ${errorText}`, 140),
                });
              }
            } catch {}
            return {};
          },
        ],
      },
    ],
    SubagentStart: [
      {
        hooks: [
          async (input) => {
            try {
              if (input.hook_event_name === 'SubagentStart') {
                activeSubagentIds.add(input.agent_id);
                pushSession({ activeSubagents: activeSubagentIds.size });
              }
            } catch {}
            return {};
          },
        ],
      },
    ],
    SubagentStop: [
      {
        hooks: [
          async (input) => {
            try {
              if (input.hook_event_name === 'SubagentStop') {
                activeSubagentIds.delete(input.agent_id);
                pushSession({ activeSubagents: activeSubagentIds.size });
              }
            } catch {}
            return {};
          },
        ],
      },
    ],
  };

  const canUseTool = createCanUseTool({
    service,
    getSessionId: () => currentSessionId,
    approvalTimeoutMs: deps.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS,
    activeControllers,
    onStateChange: (patch) => pushSession(patch),
  });

  try {
    const auth = resolveAuth(options.authMode ?? 'auto');

    // Exclude external settings and plugins so canUseTool stays the only permission gate; keep SDK hooks enabled.
    const queryOptions: Options = {
      auth,
      permissionMode: 'default',
      allowDangerouslySkipPermissions: false,
      abortController: queryAbortController,
      canUseTool,
      allowedTools: [],
      settingSources: [],
      plugins: [],
      strictMcpConfig: true,
      includeHookEvents: false,
      settings: {
        permissions: {
          defaultMode: 'default',
          disableBypassPermissionsMode: 'disable',
          allow: [],
        },
        security: {
          disableYoloMode: true,
        },
        enabledPlugins: {},
      },
      hooks: observationalHooks,
      env: { ...process.env },
      onAuthExpired: () => {
        authExpired = true;
      },
    };
    if (typeof options.cwd === 'string' && options.cwd.trim().length > 0) {
      queryOptions.cwd = options.cwd;
    }
    if (typeof options.model === 'string' && options.model.trim().length > 0) {
      queryOptions.model = options.model.trim();
    }

    if (!queryAbortController.signal.aborted) {
      const runQuery: SdkQueryFn = deps.queryFn ?? ((params) => query(params));
      const q = runQuery({ prompt, options: queryOptions });
      qRef = q;

      if (hostClosed || closedSignal?.aborted) {
        handleHostClose();
      }

      if (stopRequested && !queryAbortController.signal.aborted) {
        try {
          await q.interrupt();
        } catch {}
      }

      for await (const msg of q) {
        if (queryAbortController.signal.aborted) break;
        if (msg.type === 'system') {
          switch (msg.subtype) {
            case 'init':
              bindRuntimeSession(msg.session_id);
              break;
            case 'permission_denied': {
              const toolName =
                typeof msg.tool_name === 'string' && msg.tool_name.trim().length > 0
                  ? msg.tool_name
                  : 'Tool';
              const detail =
                typeof msg.decision_reason === 'string' && msg.decision_reason.trim().length > 0
                  ? msg.decision_reason
                  : typeof msg.message === 'string'
                    ? msg.message
                    : '';
              pushSession({
                state: 'ERROR',
                taskSummary: cleanSingleLine(
                  detail ? `Permission denied ${toolName}: ${detail}` : `Permission denied: ${toolName}`,
                  140,
                ),
              });
              break;
            }
            case 'task_started':
            case 'task_progress':
              runningTasks.add(msg.task_id);
              pushSession({ activeTasks: runningTasks.size });
              break;
            case 'task_notification':
              runningTasks.delete(msg.task_id);
              pushSession({ activeTasks: runningTasks.size });
              break;
            case 'task_updated': {
              const taskStatus = msg.patch.status;
              if (taskStatus === 'completed' || taskStatus === 'failed' || taskStatus === 'killed' || taskStatus === 'paused') {
                runningTasks.delete(msg.task_id);
              } else if (taskStatus !== undefined) {
                runningTasks.add(msg.task_id);
              }
              pushSession({ activeTasks: runningTasks.size });
              break;
            }
            default:
              break;
          }
        } else if (msg.type === 'result') {
          if (!sessionBound) bindRuntimeSession(msg.session_id);
          lastResult = msg;
        }
      }
    }
  } catch (error) {
    thrownError = error;
  } finally {
    if (closedSignal) closedSignal.removeEventListener('abort', handleHostClose);
    for (const controller of Array.from(activeControllers)) {
      try {
        controller.abort();
      } catch {}
    }
    activeControllers.clear();
    clearInterrupts();

    if (qRef) {
      try {
        await qRef.close();
      } catch {
        // close() must not mask the run's outcome.
      }
    }

    const resultMsg = lastResult;
    const resultDuration =
      resultMsg && Number.isFinite(resultMsg.duration_ms) && resultMsg.duration_ms >= 0
        ? Math.round(resultMsg.duration_ms)
        : null;
    const durationMs = resultDuration ?? Math.max(0, Date.now() - startedAt);

    const succeeded =
      thrownError === null &&
      !authExpired &&
      !stopRequested &&
      !hostClosed &&
      !queryAbortController.signal.aborted &&
      resultMsg !== null &&
      resultMsg.subtype === 'success' &&
      resultMsg.is_error === false;
    const status: 'SUCCESS' | 'ERROR' = succeeded ? 'SUCCESS' : 'ERROR';
    finalStatus = status;

    let reason: string;
    if (stopRequested) {
      reason = 'Stopped by user from Pocket Qoder';
    } else if (hostClosed || queryAbortController.signal.aborted) {
      reason = 'Host bridge closed before completion';
    } else if (thrownError !== null) {
      const message = thrownError instanceof Error ? thrownError.message : String(thrownError);
      reason = authExpired
        ? `Authentication failed or expired: ${message}`
        : `Query failed: ${message.trim().length > 0 ? message : 'unknown error'}`;
    } else if (authExpired) {
      reason = 'Authentication expired or invalid (PAT or local qodercli login); re-authenticate and retry';
    } else if (resultMsg) {
      if (resultMsg.subtype === 'success' && !resultMsg.is_error) {
        reason =
          typeof resultMsg.result === 'string' && resultMsg.result.trim().length > 0
            ? resultMsg.result
            : 'Task completed successfully';
      } else if (resultMsg.subtype === 'success') {
        reason = `Task ended with error result: ${resultMsg.result || 'unspecified error'}`;
      } else {
        const errorsText = Array.isArray(resultMsg.errors)
          ? resultMsg.errors
              .filter((e): e is string => typeof e === 'string' && e.trim().length > 0)
              .join('; ')
          : '';
        const detail =
          errorsText ||
          (typeof resultMsg.error_message === 'string' ? resultMsg.error_message : '') ||
          resultMsg.subtype;
        reason = `Task failed (${resultMsg.subtype}): ${detail}`;
      }
    } else {
      reason = 'Query stream ended without a result message';
    }

    const summary = `${cleanSingleLine(reason, SUMMARY_MAX_LENGTH)} (duration ${(durationMs / 1000).toFixed(2)}s)`;

    try {
      pushSession({
        state: status,
        filesChanged: changedFiles.size,
        activeSubagents: 0,
        activeTasks: 0,
        capabilities: { canInterrupt: false, mode: 'AGENT_SDK' },
      });
      service.finishSession(currentSessionId, status, summary, durationMs);
    } catch {}

    try {
      const line = `[pocket-qoder] ${status} session=${currentSessionId} durationMs=${durationMs} ${summary}`;
      if (succeeded) console.log(line);
      else console.error(line);
    } catch {}
  }

  return finalStatus;
}
