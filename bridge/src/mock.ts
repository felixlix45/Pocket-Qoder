import type { BridgeService } from './service.js';
import type { SessionMode } from './types.js';

export interface MockRunOptions {
  sessionId?: string;
  repoName?: string;
  stepDelayMs?: number;
  signal?: AbortSignal;
}

const MOCK_MODE: SessionMode = 'MOCK';

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Runs a looping demonstration cycle: IDLE -> THINKING -> TOOL_EXEC (subagents)
 * -> APPROVAL_NEEDED (waits for a real phone decision) -> SUCCESS or ERROR -> IDLE.
 * canInterrupt is always false in MOCK mode.
 */
export async function runMock(service: BridgeService, options: MockRunOptions = {}): Promise<void> {
  const sessionId = options.sessionId ?? 'mock-session';
  const repoName = options.repoName ?? 'pocket-qoder';
  const stepDelayMs = options.stepDelayMs ?? 1500;

  const controller = new AbortController();
  const signal = controller.signal;
  const abort = () => controller.abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  service.closedSignal.addEventListener('abort', abort, { once: true });

  const capabilities = { canInterrupt: false, mode: MOCK_MODE };

  try {
    while (!signal.aborted) {
      service.updateSession(sessionId, {
        repoName,
        state: 'IDLE',
        taskSummary: 'Mock session ready',
        activeTool: undefined,
        activeSubagents: 0,
        filesChanged: 0,
        activeTasks: 0,
        capabilities,
      });
      await sleep(stepDelayMs, signal);
      if (signal.aborted) break;

      service.updateSession(sessionId, {
        repoName,
        state: 'THINKING',
        taskSummary: 'Planning mock change and verification…',
        activeTool: undefined,
        capabilities,
      });
      await sleep(stepDelayMs, signal);
      if (signal.aborted) break;

      service.updateSession(sessionId, {
        repoName,
        state: 'TOOL_EXEC',
        taskSummary: 'Running mock verification with subagents',
        activeTool: { name: 'Bash', detail: './gradlew test' },
        activeSubagents: 2,
        activeTasks: 1,
        capabilities,
      });
      await sleep(stepDelayMs * 1.5, signal);
      if (signal.aborted) break;

      service.updateSession(sessionId, {
        activeTool: undefined,
        activeSubagents: 0,
        activeTasks: 0,
        capabilities,
      });

      const startedAt = Date.now();
      const outcome = await service.requestApproval({
        sessionId,
        toolName: 'Bash',
        toolInput: { command: './gradlew assembleDebug' },
        mode: MOCK_MODE,
        title: 'Build debug APK (mock)',
        suggestions: [
          {
            type: 'addRules',
            behavior: 'allow',
            destination: 'session',
            rules: [{ toolName: 'Bash', ruleContent: './gradlew assembleDebug' }],
          },
        ],
        signal,
      });
      if (signal.aborted) break;

      const durationMs = Date.now() - startedAt;
      if (outcome.decision === 'APPROVE') {
        service.finishSession(
          sessionId,
          'SUCCESS',
          outcome.allowForSession
            ? 'Approved for session — mock build succeeded'
            : 'Approved — mock build succeeded',
          durationMs,
        );
      } else if (outcome.decision === 'DENY') {
        service.finishSession(
          sessionId,
          'ERROR',
          outcome.reason || 'Denied from Pocket Qoder desk companion',
          durationMs,
        );
      } else {
        service.updateSession(sessionId, {
          state: 'IDLE',
          taskSummary: outcome.reason ? `Deferred: ${outcome.reason}` : 'Deferred to terminal',
          activeTool: undefined,
          capabilities,
        });
      }

      await sleep(stepDelayMs * 2, signal);
    }
  } finally {
    options.signal?.removeEventListener('abort', abort);
    service.closedSignal.removeEventListener('abort', abort);
  }
}
