import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import {
  HOOK_EVENTS,
  type CanUseToolOptions,
  type HookEvent,
  type HookInput,
  type Options,
  type PermissionResult,
  type PermissionUpdate,
  type SDKMessage,
} from '@qoder-ai/qoder-agent-sdk';
import {
  createCanUseTool,
  runSdk,
  sanitizeSessionPermissionUpdates,
  type SdkQueryLike,
  type SdkRunnerDeps,
} from '../src/sdk-runner.js';
import type { BridgeService } from '../src/service.js';

type ApprovalRequest = Parameters<BridgeService['requestApproval']>[0];
type ApprovalOutcome = Awaited<ReturnType<BridgeService['requestApproval']>>;
type SessionPatch = Parameters<BridgeService['updateSession']>[1];
type Session = ReturnType<BridgeService['updateSession']>;

interface FakeBridge {
  service: BridgeService;
  phone: boolean;
  approvals: ApprovalRequest[];
  updates: Array<{ sessionId: string; patch: SessionPatch }>;
  dismissals: Array<{ sessionId: string; reason: string }>;
  finishes: Array<{ sessionId: string; status: 'SUCCESS' | 'ERROR'; summary: string; durationMs?: number }>;
  order: string[];
  interruptHandlers: Map<string, () => Promise<void>>;
  onApproval: ((req: ApprovalRequest, index: number) => Promise<ApprovalOutcome> | ApprovalOutcome) | null;
  onUpdate?: (sessionId: string, patch: SessionPatch) => void;
  closedController: AbortController;
  closeHost: () => void;
}

function makeFakeBridge(options: Partial<Pick<FakeBridge, 'phone' | 'onApproval' | 'onUpdate'>> = {}): FakeBridge {
  const closedController = new AbortController();
  const fb: FakeBridge = {
    phone: options.phone ?? true,
    approvals: [],
    updates: [],
    dismissals: [],
    finishes: [],
    order: [],
    interruptHandlers: new Map(),
    onApproval: options.onApproval ?? (() => ({ decision: 'APPROVE' })),
    onUpdate: options.onUpdate,
    closedController,
    closeHost: () => closedController.abort(),
    service: undefined as unknown as BridgeService,
  };

  const impl = {
    hasPhone: () => fb.phone,
    closedSignal: closedController.signal,
    updateSession: (sessionId: string, patch: SessionPatch): Session => {
      fb.updates.push({ sessionId, patch });
      fb.order.push(`update:${sessionId}`);
      if (fb.onUpdate) fb.onUpdate(sessionId, patch);
      const base: Session = {
        sessionId,
        repoName: 'repo',
        state: 'THINKING',
        taskSummary: 'task',
        activeSubagents: 0,
        filesChanged: 0,
        capabilities: { canInterrupt: true, mode: 'AGENT_SDK' },
      };
      return { ...base, ...patch };
    },
    requestApproval: async (req: ApprovalRequest): Promise<ApprovalOutcome> => {
      fb.approvals.push(req);
      const index = fb.approvals.length - 1;
      if (!fb.onApproval) return { decision: 'APPROVE' };
      return fb.onApproval(req, index);
    },
    registerInterrupt: (sessionId: string, handler: () => Promise<void>): (() => void) => {
      fb.interruptHandlers.set(sessionId, handler);
      fb.order.push(`register:${sessionId}`);
      return () => {
        if (fb.interruptHandlers.get(sessionId) === handler) fb.interruptHandlers.delete(sessionId);
        fb.order.push(`dispose:${sessionId}`);
      };
    },
    dismissSession: (sessionId: string, reason: string): void => {
      fb.dismissals.push({ sessionId, reason });
      fb.order.push(`dismiss:${sessionId}`);
    },
    finishSession: (
      sessionId: string,
      status: 'SUCCESS' | 'ERROR',
      summary: string,
      durationMs?: number,
    ): void => {
      fb.finishes.push({ sessionId, status, summary, durationMs });
      fb.order.push(`finish:${sessionId}`);
    },
  };

  fb.service = impl as unknown as BridgeService;
  return fb;
}

function makeContext(
  signal: AbortSignal = new AbortController().signal,
  toolUseID = 'tu-1',
  extra: Partial<CanUseToolOptions> = {},
): CanUseToolOptions {
  return { signal, toolUseID, ...extra };
}

function assertDeny(result: PermissionResult, interrupt = false, toolUseID = 'tu-1'): void {
  assert.equal(result.behavior, 'deny');
  assert.equal('updatedInput' in result, false);
  if (result.behavior === 'deny') {
    assert.equal(typeof result.message, 'string');
    assert.ok(result.message.trim().length > 0, 'deny message must be non-empty');
    assert.equal(result.interrupt, interrupt);
    assert.equal(result.toolUseID, toolUseID);
  }
}

function assertAllow(result: PermissionResult): Extract<PermissionResult, { behavior: 'allow' }> {
  assert.equal(result.behavior, 'allow');
  if (result.behavior !== 'allow') throw new Error('expected allow result');
  assert.equal(result.toolUseID, 'tu-1');
  return result;
}

function sampleQuestions() {
  return [
    {
      header: 'Color',
      question: 'Pick a color?',
      multiSelect: false,
      options: [
        { label: 'Red', description: 'Warm red' },
        { label: 'Blue', description: 'Cool blue' },
      ],
    },
    {
      header: 'Toppings',
      question: 'Pick toppings?',
      multiSelect: true,
      options: [
        { label: 'Cheese', description: 'Cheddar' },
        { label: 'Olives', description: 'Green olives' },
        { label: 'Basil', description: 'Fresh basil' },
      ],
    },
  ];
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolveFn: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve;
  });
  return {
    promise,
    resolve: () => {
      if (resolveFn) resolveFn();
    },
  };
}

type PullResult =
  | { kind: 'value'; value: SDKMessage }
  | { kind: 'end' }
  | { kind: 'error'; error: unknown };

class FakeQuery implements SdkQueryLike {
  private queue: PullResult[] = [];
  private resolvers: Array<(r: PullResult) => void> = [];
  private finished = false;
  closeCalls = 0;
  interruptCalls = 0;
  options: Options | undefined;
  onInterrupt?: () => void;
  private readonly order: string[];

  constructor(order: string[] = []) {
    this.order = order;
  }

  private enqueue(item: PullResult): void {
    if (this.finished) return;
    if (item.kind !== 'value') this.finished = true;
    const resolveNext = this.resolvers.shift();
    if (resolveNext) resolveNext(item);
    else this.queue.push(item);
  }

  push(msg: SDKMessage): void {
    this.enqueue({ kind: 'value', value: msg });
  }

  end(): void {
    this.enqueue({ kind: 'end' });
  }

  fail(error: unknown): void {
    this.enqueue({ kind: 'error', error });
  }

  private toIteratorResult(item: PullResult): IteratorResult<SDKMessage> {
    if (item.kind === 'value') return { value: item.value, done: false };
    if (item.kind === 'error') throw item.error;
    return { value: undefined, done: true };
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    return {
      next: () => {
        const head = this.queue.shift();
        if (head) {
          try {
            return Promise.resolve(this.toIteratorResult(head));
          } catch (error) {
            return Promise.reject(error);
          }
        }
        if (this.finished) return Promise.resolve({ value: undefined, done: true });
        return new Promise<PullResult>((resolve) => this.resolvers.push(resolve)).then((r) =>
          this.toIteratorResult(r),
        );
      },
      return: () => {
        this.finished = true;
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }

  async interrupt(): Promise<unknown> {
    this.interruptCalls += 1;
    this.order.push('interrupt');
    if (this.onInterrupt) this.onInterrupt();
    return undefined;
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    this.order.push('close');
    this.end();
  }
}

function queryDeps(fakeQuery: FakeQuery, extra: Partial<SdkRunnerDeps> = {}): SdkRunnerDeps {
  return {
    queryFn: (params) => {
      fakeQuery.options = params.options;
      return fakeQuery;
    },
    ...extra,
  };
}

function initMsg(sessionId: string): SDKMessage {
  return {
    type: 'system',
    subtype: 'init',
    session_id: sessionId,
    cwd: process.cwd(),
    permissionMode: 'default',
    uuid: '00000000-0000-0000-0000-000000000001',
  } as unknown as SDKMessage;
}

function resultSuccess(sessionId: string, durationMs: number, text = 'Done'): SDKMessage {
  return {
    type: 'result',
    subtype: 'success',
    session_id: sessionId,
    duration_ms: durationMs,
    duration_api_ms: durationMs,
    is_error: false,
    result: text,
  } as unknown as SDKMessage;
}

function resultError(sessionId: string, durationMs: number, errors: string[]): SDKMessage {
  return {
    type: 'result',
    subtype: 'error_during_execution',
    session_id: sessionId,
    duration_ms: durationMs,
    duration_api_ms: durationMs,
    is_error: true,
    errors,
  } as unknown as SDKMessage;
}

function lastPatchValue(fb: FakeBridge, key: keyof SessionPatch): unknown {
  for (let i = fb.updates.length - 1; i >= 0; i--) {
    const patch = fb.updates[i].patch;
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      return (patch as Record<string, unknown>)[key];
    }
  }
  return undefined;
}

async function withEnv<T>(
  key: string,
  value: string | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
}

test('approve returns original input, echoes toolUseID, and gates session updates on allowForSession', async () => {
  const input: Record<string, unknown> = { command: 'git status' };
  const suggestions: PermissionUpdate[] = [
    {
      type: 'addRules',
      behavior: 'allow',
      destination: 'session',
      rules: [{ toolName: 'Bash', ruleContent: 'git status' }],
    },
    {
      type: 'setMode',
      mode: 'bypassPermissions',
      destination: 'session',
    },
    {
      type: 'addRules',
      behavior: 'allow',
      destination: 'userSettings',
      rules: [{ toolName: 'Bash', ruleContent: 'git status' }],
    },
    {
      type: 'addRules',
      behavior: 'allow',
      destination: 'session',
      rules: [
        { toolName: 'Bash', ruleContent: 'git *' },
        { toolName: 'Bash' },
        { toolName: 'Bash', ruleContent: 'rm -rf /' },
        { toolName: 'Write', ruleContent: 'git status' },
      ],
    },
  ];
  const snapshotSuggestions = JSON.stringify(suggestions);
  const snapshotInput = JSON.stringify(input);

  const fbOnce = makeFakeBridge({ onApproval: () => ({ decision: 'APPROVE', allowForSession: false }) });
  const canUseOnce = createCanUseTool({ service: fbOnce.service, sessionId: 'sess-a' });
  const onceResult = await canUseOnce('Bash', input, makeContext(undefined, 'tu-1', { suggestions }));
  const allowOnce = assertAllow(onceResult);
  assert.equal(allowOnce.updatedInput, input);
  assert.equal(allowOnce.updatedPermissions, undefined);
  assert.equal(fbOnce.approvals.length, 1);
  assert.equal(fbOnce.approvals[0].mode, 'AGENT_SDK');
  assert.equal(fbOnce.approvals[0].sessionId, 'sess-a');
  assert.equal(fbOnce.approvals[0].toolName, 'Bash');
  assert.equal(fbOnce.approvals[0].toolInput, input);
  assert.ok(fbOnce.approvals[0].signal instanceof AbortSignal);

  const fbSession = makeFakeBridge({ onApproval: () => ({ decision: 'APPROVE', allowForSession: true }) });
  const canUseSession = createCanUseTool({ service: fbSession.service, getSessionId: () => 'sess-b' });
  const sessionResult = await canUseSession(
    'Bash',
    input,
    makeContext(undefined, 'tu-1', { suggestions }),
  );
  const allowSession = assertAllow(sessionResult);
  assert.deepEqual(allowSession.updatedPermissions, [
    {
      type: 'addRules',
      behavior: 'allow',
      destination: 'session',
      rules: [{ toolName: 'Bash', ruleContent: 'git status' }],
    },
  ]);
  const serialized = JSON.stringify(allowSession.updatedPermissions);
  for (const bad of ['userSettings', 'bypassPermissions', 'setMode', 'persist', '*', 'rm -rf', 'Write']) {
    assert.equal(serialized.includes(bad), false, `must not contain ${bad}`);
  }
  assert.notEqual(allowSession.permissionScope, 'persist');

  assert.equal(JSON.stringify(suggestions), snapshotSuggestions, 'suggestions must not be mutated');
  assert.equal(JSON.stringify(input), snapshotInput, 'input must not be mutated');

  const fbNoSafe = makeFakeBridge({ onApproval: () => ({ decision: 'APPROVE', allowForSession: true }) });
  const canUseNoSafe = createCanUseTool({ service: fbNoSafe.service, sessionId: 'sess-c' });
  const noSafe = assertAllow(
    await canUseNoSafe('Bash', input, makeContext(undefined, 'tu-1', { suggestions: [] })),
  );
  assert.equal('updatedPermissions' in noSafe, false);

  const fbPath = makeFakeBridge({ onApproval: () => ({ decision: 'APPROVE', allowForSession: true }) });
  const canUsePath = createCanUseTool({ service: fbPath.service, sessionId: 'sess-d' });
  const pathAllow = assertAllow(
    await canUsePath(
      'Write',
      { file_path: '/repo/src/a.ts', content: 'hello' },
      makeContext(undefined, 'tu-1', {
        suggestions: [
          {
            type: 'addRules',
            behavior: 'allow',
            destination: 'session',
            rules: [
              { toolName: 'Write', ruleContent: '/repo/src/a.ts' },
              { toolName: 'Write', ruleContent: '/repo/src/*.ts' },
            ],
          },
        ],
      }),
    ),
  );
  assert.deepEqual(pathAllow.updatedPermissions, [
    {
      type: 'addRules',
      behavior: 'allow',
      destination: 'session',
      rules: [{ toolName: 'Write', ruleContent: '/repo/src/a.ts' }],
    },
  ]);
});

test('sanitizeSessionPermissionUpdates discards escalations, wildcards, bare tools, and wrong targets', () => {
  const output = sanitizeSessionPermissionUpdates(
    [
      { type: 'setMode', mode: 'bypassPermissions', destination: 'session' },
      { type: 'replaceRules', behavior: 'allow', destination: 'session', rules: [] },
      { type: 'removeRules', behavior: 'allow', destination: 'session', rules: [] },
      { type: 'addDirectories', directories: ['/tmp'], destination: 'session' },
      { type: 'removeDirectories', directories: ['/tmp'], destination: 'session' },
      {
        type: 'addRules',
        behavior: 'deny',
        destination: 'session',
        rules: [{ toolName: 'Bash', ruleContent: 'ls' }],
      },
      {
        type: 'addRules',
        behavior: 'allow',
        destination: 'localSettings',
        rules: [{ toolName: 'Bash', ruleContent: 'ls' }],
      },
      {
        type: 'addRules',
        behavior: 'allow',
        destination: 'session',
        permissionScope: 'persist',
        rules: [{ toolName: 'Bash', ruleContent: 'ls' }],
      },
      {
        type: 'addRules',
        behavior: 'allow',
        destination: 'session',
        rules: [
          { toolName: 'Bash' },
          { toolName: 'Bash', ruleContent: '' },
          { toolName: 'Bash', ruleContent: '   ' },
          { toolName: 'Bash', ruleContent: 'Bash' },
          { toolName: 'Bash', ruleContent: 'ls -la' },
          { toolName: 'Bash', ruleContent: 'ls' },
          { toolName: 'Bash', ruleContent: 'ls' },
          { toolName: 'Write', ruleContent: 'ls' },
        ],
      },
      'not-an-object',
      null,
    ],
    'Bash',
    { command: 'ls' },
  );

  assert.deepEqual(output, [
    {
      type: 'addRules',
      behavior: 'allow',
      destination: 'session',
      rules: [{ toolName: 'Bash', ruleContent: 'ls' }],
    },
  ]);
  assert.deepEqual(sanitizeSessionPermissionUpdates([{ type: 'addRules', behavior: 'allow', rules: [{ toolName: 'Bash' }] }], 'Bash', { command: 'ls' }), []);
  assert.deepEqual(sanitizeSessionPermissionUpdates('bogus', 'Bash', { command: 'ls' }), []);
  assert.deepEqual(sanitizeSessionPermissionUpdates([], 'Bash', { description: 'no path or command' }), []);
});

test('allowForSession fails closed with no updatedPermissions when sessionPermissionUpdates throws and never falls back to raw suggestions', async () => {
  const command = 'git status';
  let typeReads = 0;
  const candidate: PermissionUpdate = {
    get type(): 'addRules' {
      typeReads += 1;
      if (typeReads === 2) throw new Error('sessionPermissionUpdates failed');
      return 'addRules';
    },
    behavior: 'allow',
    destination: 'session',
    rules: [{ toolName: 'Bash', ruleContent: command }],
  };
  const fbThrow = makeFakeBridge({ onApproval: () => ({ decision: 'APPROVE', allowForSession: true }) });
  const allowThrow = assertAllow(
    await createCanUseTool({ service: fbThrow.service, sessionId: 'sess-helper-throw' })(
      'Bash',
      { command },
      makeContext(undefined, 'tu-1', { suggestions: [candidate] }),
    ),
  );
  assert.equal(
    typeReads,
    2,
    'helper threw on its first candidate.type read and raw suggestions were never re-sanitized as fallback',
  );
  assert.equal(allowThrow.updatedPermissions, undefined);
  assert.equal('updatedPermissions' in allowThrow, false);

  const fbSanitize = makeFakeBridge({ onApproval: () => ({ decision: 'APPROVE', allowForSession: true }) });
  const allowSanitize = assertAllow(
    await createCanUseTool({ service: fbSanitize.service, sessionId: 'sess-helper-sanitize' })(
      'Bash',
      { command },
      makeContext(undefined, 'tu-1', {
        suggestions: [
          {
            type: 'addRules',
            behavior: 'allow',
            destination: 'session',
            rules: [
              { toolName: 'Bash', ruleContent: 'git push origin main' },
              { toolName: 'Bash', ruleContent: command },
            ],
          },
        ],
      }),
    ),
  );
  assert.deepEqual(allowSanitize.updatedPermissions, [
    {
      type: 'addRules',
      behavior: 'allow',
      destination: 'session',
      rules: [{ toolName: 'Bash', ruleContent: command }],
    },
  ]);
});

test('normal deny, Deny & Stop interrupt, DEFER, and malformed outcomes obey interrupt rules', async () => {
  const outcomes: Array<{ outcome: unknown; interrupt: boolean }> = [
    { outcome: { decision: 'DENY', reason: 'Not allowed' }, interrupt: false },
    { outcome: { decision: 'DENY', reason: 'No', interrupt: false }, interrupt: false },
    { outcome: { decision: 'DENY', reason: 'Deny & Stop', interrupt: true }, interrupt: true },
    { outcome: { decision: 'DENY', interrupt: true }, interrupt: true },
    { outcome: { decision: 'DEFER', reason: 'Offline fallback' }, interrupt: false },
    { outcome: { decision: 'APPROVE' }, interrupt: false },
  ];

  for (const { outcome, interrupt } of outcomes) {
    const fb = makeFakeBridge({ onApproval: () => outcome as ApprovalOutcome });
    const canUseTool = createCanUseTool({ service: fb.service, sessionId: 's1' });
    const result = await canUseTool('Bash', { command: 'ls' }, makeContext());
    if (outcome && (outcome as ApprovalOutcome).decision === 'APPROVE') {
      assertAllow(result);
    } else {
      assertDeny(result, interrupt);
    }
  }

  for (const malformed of [undefined, null, {}, { decision: 'MAYBE' }, { decision: 'APPROVE', allowForSession: 'yes' }]) {
    const fb = makeFakeBridge({ onApproval: () => malformed as ApprovalOutcome });
    const canUseTool = createCanUseTool({ service: fb.service, sessionId: 's1' });
    assertDeny(await canUseTool('Bash', { command: 'ls' }, makeContext()), false);
  }

  const fbReject = makeFakeBridge({
    onApproval: () => Promise.reject(new Error('websocket closed unexpectedly')),
  });
  assertDeny(
    await createCanUseTool({ service: fbReject.service, sessionId: 's1' })(
      'Bash',
      { command: 'ls' },
      makeContext(),
    ),
    false,
  );

  const fbThrow = makeFakeBridge();
  fbThrow.service.requestApproval = (() => {
    throw new Error('sync bridge crash');
  }) as BridgeService['requestApproval'];
  assertDeny(
    await createCanUseTool({ service: fbThrow.service, sessionId: 's1' })(
      'Bash',
      { command: 'ls' },
      makeContext(),
    ),
    false,
  );
});

test('offline phone fails closed before and during approval and never calls bridge when offline', async () => {
  const fbOffline = makeFakeBridge({ phone: false });
  assertDeny(
    await createCanUseTool({ service: fbOffline.service, sessionId: 's1' })(
      'Bash',
      { command: 'ls' },
      makeContext(),
    ),
    false,
  );
  assert.equal(fbOffline.approvals.length, 0);

  const fbDisconnect = makeFakeBridge();
  fbDisconnect.onApproval = () => {
    fbDisconnect.phone = false;
    return { decision: 'APPROVE' };
  };
  assertDeny(
    await createCanUseTool({ service: fbDisconnect.service, sessionId: 's1' })(
      'Bash',
      { command: 'ls' },
      makeContext(),
    ),
    false,
  );

  const fbDenyAfterDisconnect = makeFakeBridge();
  fbDenyAfterDisconnect.onApproval = () => {
    fbDenyAfterDisconnect.phone = false;
    return { decision: 'DENY', interrupt: true };
  };
  assertDeny(
    await createCanUseTool({ service: fbDenyAfterDisconnect.service, sessionId: 's1' })(
      'Bash',
      { command: 'ls' },
      makeContext(),
    ),
    false,
  );

  const throwingHasPhone = Object.create(fbOffline.service) as BridgeService;
  throwingHasPhone.hasPhone = () => {
    throw new Error('socket state unavailable');
  };
  assertDeny(
    await createCanUseTool({ service: throwingHasPhone, sessionId: 's1' })(
      'Bash',
      { command: 'ls' },
      makeContext(),
    ),
    false,
  );
});

test('abort precheck, mid-flight abort, timeout, and listener cleanup all fail closed without leaks', async () => {
  const outerPre = new AbortController();
  const fbPre = makeFakeBridge();
  outerPre.abort();
  const preSignal = outerPre.signal;
  const preCount = getEventListeners(preSignal, 'abort').length;
  assertDeny(
    await createCanUseTool({ service: fbPre.service, sessionId: 's1' })(
      'Bash',
      { command: 'ls' },
      makeContext(preSignal),
    ),
    false,
  );
  assert.equal(fbPre.approvals.length, 0);
  assert.equal(getEventListeners(preSignal, 'abort').length, preCount);

  const outerAbort = new AbortController();
  const approvalStarted = deferred();
  const fbAbort = makeFakeBridge({
    onApproval: () => {
      approvalStarted.resolve();
      return new Promise<ApprovalOutcome>(() => {});
    },
  });
  const canUseAbort = createCanUseTool({ service: fbAbort.service, sessionId: 's1' });
  const outerSignal = outerAbort.signal;
  const beforeAbortListeners = getEventListeners(outerSignal, 'abort').length;
  const pendingPromise = canUseAbort('Bash', { command: 'ls' }, makeContext(outerSignal));
  await approvalStarted.promise;
  assert.ok(getEventListeners(outerSignal, 'abort').length > beforeAbortListeners);
  outerAbort.abort();
  const abortedResult = await pendingPromise;
  assertDeny(abortedResult, false);
  assert.equal(getEventListeners(outerSignal, 'abort').length, beforeAbortListeners);
  assert.equal(fbAbort.approvals[0].signal?.aborted, true);

  const fbTimeout = makeFakeBridge({
    onApproval: () => new Promise<ApprovalOutcome>(() => {}),
  });
  const timeoutSignal = new AbortController().signal;
  const beforeTimeoutListeners = getEventListeners(timeoutSignal, 'abort').length;
  const timeoutResult = await createCanUseTool({
    service: fbTimeout.service,
    sessionId: 's1',
    approvalTimeoutMs: 40,
  })('Bash', { command: 'ls' }, makeContext(timeoutSignal));
  assertDeny(timeoutResult, false);
  assert.match(timeoutResult.behavior === 'deny' ? timeoutResult.message : '', /timed out/i);
  assert.equal(getEventListeners(timeoutSignal, 'abort').length, beforeTimeoutListeners);
  assert.equal(fbTimeout.approvals[0].signal?.aborted, true);

  let unhandled: unknown = null;
  const onUnhandled = (reason: unknown): void => {
    unhandled = reason;
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const fbLateReject = makeFakeBridge({
      onApproval: () =>
        new Promise<ApprovalOutcome>((_resolve, reject) => {
          setTimeout(() => reject(new Error('late bridge rejection')), 80);
        }),
    });
    const lateResult = await createCanUseTool({
      service: fbLateReject.service,
      sessionId: 's1',
      approvalTimeoutMs: 25,
    })('Bash', { command: 'ls' }, makeContext());
    assertDeny(lateResult, false);
    await new Promise((resolve) => setTimeout(resolve, 110));
    assert.equal(unhandled, null, 'late bridge rejection must be handled');
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }

  const okSignal = new AbortController().signal;
  const beforeOk = getEventListeners(okSignal, 'abort').length;
  const fbOk = makeFakeBridge({ onApproval: () => ({ decision: 'APPROVE' }) });
  assertAllow(
    await createCanUseTool({ service: fbOk.service, sessionId: 's1' })(
      'Bash',
      { command: 'ls' },
      makeContext(okSignal),
    ),
  );
  assert.equal(getEventListeners(okSignal, 'abort').length, beforeOk);
});

test('AskUserQuestion preserves original questions and exact single/multi/custom answer maps', async () => {
  const questions = sampleQuestions();
  const cases: Array<Record<string, string>> = [
    { 'Pick a color?': 'Blue', 'Pick toppings?': 'Cheese, Olives' },
    { 'Pick toppings?': 'Basil, Extra cheese', 'Pick a color?': 'Purple custom color' },
    { 'Pick a color?': 'My custom shade', 'Pick toppings?': 'Custom A, Custom B' },
  ];

  for (const answers of cases) {
    const fb = makeFakeBridge({
      onApproval: () => ({ decision: 'APPROVE', allowForSession: true, answers: { ...answers } }),
    });
    const input = { questions };
    const result = await createCanUseTool({ service: fb.service, sessionId: 'q-sess' })(
      'AskUserQuestion',
      input,
      makeContext(undefined, 'tu-1', {
        suggestions: [
          { type: 'addRules', behavior: 'allow', destination: 'session', rules: [{ toolName: 'AskUserQuestion' }] },
        ],
      }),
    );
    const allow = assertAllow(result);
    assert.ok(allow.updatedInput);
    assert.equal(allow.updatedInput.questions, questions, 'original questions array reference preserved');
    assert.deepEqual(allow.updatedInput.answers, answers);
    assert.equal('updatedPermissions' in allow, false, 'questions never get updatedPermissions');

    assert.equal(fb.approvals.length, 1);
    assert.equal(fb.approvals[0].questions, questions);
    assert.equal(fb.approvals[0].mode, 'AGENT_SDK');
    assert.equal(fb.approvals[0].sessionId, 'q-sess');
    assert.equal('suggestions' in fb.approvals[0], false);
  }
});

test('AskUserQuestion fails closed on missing/extra/blank/non-string answers and non-APPROVE outcomes', async () => {
  const questions = sampleQuestions();
  const goodAnswers = { 'Pick a color?': 'Red', 'Pick toppings?': 'Cheese' };
  const badAnswerMaps: unknown[] = [
    { 'Pick a color?': 'Red' },
    { ...goodAnswers, extra: 'unexpected' },
    { 'Pick a color?': '', 'Pick toppings?': 'Cheese' },
    { 'Pick a color?': '   ', 'Pick toppings?': 'Cheese' },
    { 'Pick a color?': 123, 'Pick toppings?': 'Cheese' },
    { 'Pick a color?': null, 'Pick toppings?': 'Cheese' },
    undefined,
    ['Red', 'Cheese'],
    Object.assign(Object.create({ 'Pick a color?': 'Red' }), { 'Pick toppings?': 'Cheese' }),
  ];

  for (const badAnswers of badAnswerMaps) {
    const fb = makeFakeBridge({
      onApproval: () => ({ decision: 'APPROVE', answers: badAnswers as Record<string, string> }),
    });
    const result = await createCanUseTool({ service: fb.service, sessionId: 's1' })(
      'AskUserQuestion',
      { questions },
      makeContext(),
    );
    assertDeny(result, false);
  }

  const nonApproveCases: Array<{ outcome: ApprovalOutcome; interrupt: boolean }> = [
    { outcome: { decision: 'DENY', interrupt: true, reason: 'Stop task' }, interrupt: true },
    { outcome: { decision: 'DENY', interrupt: false }, interrupt: false },
    { outcome: { decision: 'DENY', answers: goodAnswers }, interrupt: false },
    { outcome: { decision: 'DEFER' }, interrupt: false },
  ];
  for (const { outcome, interrupt } of nonApproveCases) {
    const fb = makeFakeBridge({ onApproval: () => outcome });
    const result = await createCanUseTool({ service: fb.service, sessionId: 's1' })(
      'AskUserQuestion',
      { questions },
      makeContext(),
    );
    assertDeny(result, interrupt);
  }
});

test('AskUserQuestion rejects malformed question payloads without calling bridge', async () => {
  const badPayloads: unknown[] = [
    undefined,
    [],
    'not-an-array',
    [{ header: 'H', question: '', options: [{ label: 'A', description: 'd' }] }],
    [
      { header: 'H1', question: 'Same?', options: [{ label: 'A', description: 'd' }] },
      { header: 'H2', question: 'Same?', options: [{ label: 'B', description: 'd' }] },
    ],
    [{ header: 'H', question: 'Q?', options: [] }],
    [{ header: 'H', question: 'Q?', options: [{ label: '', description: 'd' }] }],
  ];

  for (const bad of badPayloads) {
    const fb = makeFakeBridge();
    const result = await createCanUseTool({ service: fb.service, sessionId: 's1' })(
      'AskUserQuestion',
      { questions: bad } as Record<string, unknown>,
      makeContext(),
    );
    assertDeny(result, false);
    assert.equal(fb.approvals.length, 0);
  }
});

test('runSdk reconciles init session ID, sets AGENT_SDK capabilities, finishes SUCCESS with duration, closes in finally', async () => {
  const fb = makeFakeBridge({ onApproval: () => ({ decision: 'APPROVE' }) });
  const fakeQuery = new FakeQuery(fb.order);
  fakeQuery.push(initMsg('runtime-sess-1'));
  fakeQuery.push(resultSuccess('runtime-sess-1', 1234, 'All checks passed'));
  fakeQuery.end();

  const status = await runSdk(fb.service, 'Run the test suite please', { cwd: process.cwd() }, queryDeps(fakeQuery));

  assert.equal(status, 'SUCCESS');
  assert.equal(fakeQuery.closeCalls, 1);
  assert.equal(fb.finishes.length, 1);
  const fin = fb.finishes[0];
  assert.equal(fin.sessionId, 'runtime-sess-1');
  assert.equal(fin.status, 'SUCCESS');
  assert.equal(fin.durationMs, 1234);
  assert.ok(fin.summary.includes('All checks passed'));
  assert.ok(fin.summary.includes('1.23s'));

  assert.ok(fb.updates.length > 0);
  assert.ok(
    fb.updates.every((u) => u.sessionId === 'runtime-sess-1'),
    'no orphan updates under provisional session ID',
  );
  assert.deepEqual(fb.updates[0].patch.capabilities, { canInterrupt: true, mode: 'AGENT_SDK' });
  assert.equal(fb.interruptHandlers.size, 0, 'all interrupt handlers unregistered');
  assert.deepEqual(
    fb.order.filter((entry) => entry.startsWith('register:')),
    ['register:runtime-sess-1'],
    'runtime interrupt registered exactly once and never for a provisional ID',
  );
  assert.deepEqual(fb.order.filter((entry) => entry.startsWith('dispose:')), ['dispose:runtime-sess-1']);

  const opts = fakeQuery.options;
  assert.ok(opts);
  assert.equal(typeof opts.canUseTool, 'function');
  assert.equal(opts.permissionMode, 'default');
  assert.equal(opts.allowDangerouslySkipPermissions, false);
  assert.deepEqual(opts.allowedTools, []);
  assert.deepEqual(opts.settingSources, []);
  assert.deepEqual(opts.plugins, []);
  assert.equal(opts.cwd, process.cwd());

  assert.ok(opts.settings && typeof opts.settings === 'object');
  const settings = opts.settings as Record<string, unknown>;
  assert.equal('disableAllHooks' in settings, false);
  assert.equal('hooks' in settings, false);
  assert.deepEqual(settings.enabledPlugins, {});
  assert.deepEqual(settings.permissions, {
    defaultMode: 'default',
    disableBypassPermissionsMode: 'disable',
    allow: [],
  });

  const hookKeys = Object.keys(opts.hooks ?? {});
  assert.ok(hookKeys.length > 0);
  const supported: readonly string[] = HOOK_EVENTS;
  for (const key of hookKeys) {
    assert.ok(supported.includes(key), `hook key ${key} must be a supported HookEvent`);
  }
  for (const forbidden of ['TaskCreated', 'TaskCompleted', 'Notification', 'StopFailure', 'PermissionRequest']) {
    assert.equal(hookKeys.includes(forbidden), false, `must not register ${forbidden} hook`);
  }
  for (const matchers of Object.values(opts.hooks ?? {})) {
    for (const matcher of matchers ?? []) {
      for (const cb of matcher.hooks) {
        const output = await cb({} as unknown as HookInput, undefined, { signal: new AbortController().signal });
        assert.deepEqual(output, {});
      }
    }
  }
});

test('runSdk falls back to result.session_id when init is absent', async () => {
  const fb = makeFakeBridge();
  const fakeQuery = new FakeQuery();
  fakeQuery.push(resultSuccess('from-result-id', 500, 'finished'));
  fakeQuery.end();

  assert.equal(await runSdk(fb.service, 'hello', {}, queryDeps(fakeQuery)), 'SUCCESS');

  assert.deepEqual(fb.order.filter((e) => e.startsWith('register:')), ['register:from-result-id']);
  assert.equal(fb.finishes.length, 1);
  assert.equal(fb.finishes[0].sessionId, 'from-result-id');
  assert.equal(fb.finishes[0].status, 'SUCCESS');
  assert.equal(fb.finishes[0].durationMs, 500);
  assert.equal(fakeQuery.closeCalls, 1);
});

test('runSdk reports error results, thrown stream errors, and missing results as ERROR and closes query', async () => {
  const fbErr = makeFakeBridge();
  const qErr = new FakeQuery();
  qErr.push(initMsg('sess-err'));
  qErr.push(resultError('sess-err', 777, ['typecheck failed on line 4']));
  qErr.end();
  assert.equal(await runSdk(fbErr.service, 'run task', {}, queryDeps(qErr)), 'ERROR');
  assert.equal(fbErr.finishes.length, 1);
  assert.equal(fbErr.finishes[0].status, 'ERROR');
  assert.equal(fbErr.finishes[0].durationMs, 777);
  assert.ok(fbErr.finishes[0].summary.includes('typecheck failed on line 4'));
  assert.equal(qErr.closeCalls, 1);

  const fbThrow = makeFakeBridge();
  const qThrow = new FakeQuery();
  qThrow.push(initMsg('sess-throw'));
  qThrow.fail(new Error('transport connection reset'));
  assert.equal(await runSdk(fbThrow.service, 'run task', {}, queryDeps(qThrow)), 'ERROR');
  assert.equal(fbThrow.finishes.length, 1);
  assert.equal(fbThrow.finishes[0].sessionId, 'sess-throw');
  assert.equal(fbThrow.finishes[0].status, 'ERROR');
  assert.ok(fbThrow.finishes[0].summary.includes('transport connection reset'));
  assert.equal(typeof fbThrow.finishes[0].durationMs, 'number');
  assert.equal(qThrow.closeCalls, 1);
  assert.equal(fbThrow.interruptHandlers.size, 0);

  const fbEmpty = makeFakeBridge();
  const qEmpty = new FakeQuery();
  qEmpty.push(initMsg('sess-empty'));
  qEmpty.end();
  assert.equal(await runSdk(fbEmpty.service, 'run task', {}, queryDeps(qEmpty)), 'ERROR');
  assert.equal(fbEmpty.finishes.length, 1);
  assert.equal(fbEmpty.finishes[0].status, 'ERROR');
  assert.ok((fbEmpty.finishes[0].durationMs ?? -1) >= 0);
  assert.equal(qEmpty.closeCalls, 1);

  const fbFactoryThrow = makeFakeBridge();
  const factoryStatus = await runSdk(
    fbFactoryThrow.service,
    'run task',
    {},
    {
      queryFn: () => {
        throw new Error('CLI binary missing');
      },
    },
  );
  assert.equal(factoryStatus, 'ERROR');
  assert.equal(fbFactoryThrow.finishes.length, 1);
  assert.equal(fbFactoryThrow.finishes[0].status, 'ERROR');
  assert.ok(fbFactoryThrow.finishes[0].summary.includes('CLI binary missing'));
  assert.equal(fbFactoryThrow.updates.length, 0, 'no provisional session update created before init');
  assert.equal(fbFactoryThrow.order.filter((e) => e.startsWith('register:')).length, 0);
});

test('auth modes explicitly select accessTokenFromEnv vs qodercliAuth and handle missing PAT safely', async () => {
  const pat = 'pat-value-for-unit-test-1234567890';
  await withEnv('QODER_PERSONAL_ACCESS_TOKEN', pat, async () => {
    for (const mode of ['auto', 'token'] as const) {
      const fb = makeFakeBridge();
      const q = new FakeQuery();
      q.push(resultSuccess('s-auth', 10, 'ok'));
      q.end();
      assert.equal(await runSdk(fb.service, 'p', { authMode: mode }, queryDeps(q)), 'SUCCESS');
      assert.equal(q.options?.auth?.type, 'accessToken', `authMode ${mode} with PAT`);
      assert.equal(fb.finishes[0].status, 'SUCCESS');
    }

    const fbLocal = makeFakeBridge();
    const qLocal = new FakeQuery();
    qLocal.push(resultSuccess('s-auth', 10, 'ok'));
    qLocal.end();
    assert.equal(await runSdk(fbLocal.service, 'p', { authMode: 'local' }, queryDeps(qLocal)), 'SUCCESS');
    assert.deepEqual(qLocal.options?.auth, { type: 'qodercli' });
  });

  await withEnv('QODER_PERSONAL_ACCESS_TOKEN', undefined, async () => {
    const fbAuto = makeFakeBridge();
    const qAuto = new FakeQuery();
    qAuto.push(resultSuccess('s-auto', 10, 'ok'));
    qAuto.end();
    assert.equal(await runSdk(fbAuto.service, 'p', { authMode: 'auto' }, queryDeps(qAuto)), 'SUCCESS');
    assert.deepEqual(qAuto.options?.auth, { type: 'qodercli' }, 'auto without PAT explicitly uses qodercliAuth');

    let queryCalled = false;
    const fbToken = makeFakeBridge();
    const missingPatStatus = await runSdk(
      fbToken.service,
      'p',
      { authMode: 'token' },
      {
        queryFn: () => {
          queryCalled = true;
          return new FakeQuery();
        },
      },
    );
    assert.equal(missingPatStatus, 'ERROR');
    assert.equal(queryCalled, false, 'token mode without PAT must not start query');
    assert.equal(fbToken.finishes.length, 1);
    assert.equal(fbToken.finishes[0].status, 'ERROR');
    assert.ok(fbToken.finishes[0].summary.includes('QODER_PERSONAL_ACCESS_TOKEN'));
  });
});

test('terminal output and summaries redact PAT secrets and auth expiry is reported as ERROR', async () => {
  const pat = 'pq-super-secret-pat-abcdef123456';
  const captured: string[] = [];
  const origLog = console.log;
  const origError = console.error;
  console.log = (...args: unknown[]) => {
    captured.push(args.map(String).join(' '));
  };
  console.error = (...args: unknown[]) => {
    captured.push(args.map(String).join(' '));
  };

  try {
    await withEnv('QODER_PERSONAL_ACCESS_TOKEN', pat, async () => {
      const fb = makeFakeBridge();
      const q = new FakeQuery();
      q.fail(new Error(`401 Unauthorized for PAT ${pat} using Bearer ${pat}`));
      assert.equal(await runSdk(fb.service, 'secret test', { authMode: 'token' }, queryDeps(q)), 'ERROR');
      assert.equal(fb.finishes[0].status, 'ERROR');
      assert.equal(fb.finishes[0].summary.includes(pat), false);
      assert.equal(captured.join('\n').includes(pat), false);
      assert.ok(fb.finishes[0].summary.includes('[REDACTED]'));
      assert.equal(q.closeCalls, 1);

      const fbExpired = makeFakeBridge();
      const qExpired = new FakeQuery();
      qExpired.push(initMsg('sess-auth-exp'));
      await (async () => {
        const runPromise = runSdk(fbExpired.service, 'expiring task', { authMode: 'token' }, queryDeps(qExpired));
        await new Promise((resolve) => setImmediate(resolve));
        const onAuthExpired = qExpired.options?.onAuthExpired;
        assert.equal(typeof onAuthExpired, 'function');
        onAuthExpired?.();
        qExpired.push(resultSuccess('sess-auth-exp', 250, 'should not override auth failure'));
        qExpired.end();
        assert.equal(await runPromise, 'ERROR');
      })();
      assert.equal(fbExpired.finishes[0].status, 'ERROR');
      assert.ok(/auth/i.test(fbExpired.finishes[0].summary));
      assert.equal(fbExpired.finishes[0].durationMs, 250);
      assert.equal(qExpired.closeCalls, 1);
    });
  } finally {
    console.log = origLog;
    console.error = origError;
  }
});

test('STOP dismisses session first, calls query.interrupt(), aborts pending canUseTool, and unregisters cleanly', async () => {
  const sessionReady = deferred();
  const approvalStarted = deferred();
  const fb = makeFakeBridge({
    onApproval: () => {
      approvalStarted.resolve();
      return new Promise<ApprovalOutcome>(() => {});
    },
  });
  const baseUpdate = fb.service.updateSession;
  fb.service.updateSession = (sessionId: string, patch: SessionPatch): Session => {
    const result = baseUpdate(sessionId, patch);
    if (sessionId === 'sess-stop' && patch.capabilities?.mode === 'AGENT_SDK') sessionReady.resolve();
    return result;
  };

  const fakeQuery = new FakeQuery(fb.order);
  fakeQuery.push(initMsg('sess-stop'));

  const runPromise = runSdk(fb.service, 'long running task', {}, queryDeps(fakeQuery));
  await sessionReady.promise;

  const canUseTool = fakeQuery.options?.canUseTool;
  assert.equal(typeof canUseTool, 'function');
  const pendingCanUse = canUseTool!('Bash', { command: 'sleep 60' }, makeContext(undefined, 'tu-stop'));
  await approvalStarted.promise;
  const bridgeReqSignal = fb.approvals[0].signal;
  assert.ok(bridgeReqSignal && !bridgeReqSignal.aborted);

  const registeredEntries = fb.order.filter((e) => e.startsWith('register:'));
  assert.deepEqual(registeredEntries, ['register:sess-stop'], 'only runtime session interrupt registered');
  assert.equal(fb.interruptHandlers.get('sess-stop') !== undefined, true);

  const stopHandler = fb.interruptHandlers.get('sess-stop');
  assert.ok(stopHandler);
  await stopHandler();

  const pendingResult = await pendingCanUse;
  assert.equal(pendingResult.behavior, 'deny');
  if (pendingResult.behavior === 'deny') {
    assert.equal(pendingResult.interrupt, false);
    assert.ok(pendingResult.message.trim().length > 0);
    assert.equal(pendingResult.toolUseID, 'tu-stop');
  }
  assert.equal(bridgeReqSignal.aborted, true, 'pending approval signal aborted so bridge can dismiss');
  assert.equal(fakeQuery.interruptCalls, 1);

  const dismissIndex = fb.order.indexOf('dismiss:sess-stop');
  const interruptIndex = fb.order.indexOf('interrupt');
  assert.ok(dismissIndex >= 0, 'dismissSession called for runtime session');
  assert.ok(interruptIndex > dismissIndex, 'dismissSession must happen before query.interrupt()');
  assert.ok(fb.dismissals[0].reason.trim().length > 0);

  fakeQuery.end();
  assert.equal(await runPromise, 'ERROR');

  assert.equal(fb.interruptHandlers.size, 0, 'all interrupt handlers unregistered after run');
  assert.equal(fakeQuery.closeCalls, 1);
  assert.equal(fb.finishes.length, 1);
  assert.equal(fb.finishes[0].status, 'ERROR');
  assert.ok(/stopped/i.test(fb.finishes[0].summary));
  assert.ok(fb.order.indexOf('close') < fb.order.indexOf('finish:sess-stop'), 'query.close runs before finish reporting');
});

test('runSdk STOP followed by a late success result finishes ERROR stopped with correct ID, disabled capabilities, and close once', async () => {
  const sessionReady = deferred();
  const fb = makeFakeBridge();
  const baseUpdate = fb.service.updateSession;
  fb.service.updateSession = (sessionId: string, patch: SessionPatch): Session => {
    const result = baseUpdate(sessionId, patch);
    if (sessionId === 'sess-stop-late' && patch.capabilities?.canInterrupt === true) sessionReady.resolve();
    return result;
  };

  const fakeQuery = new FakeQuery(fb.order);
  fakeQuery.push(initMsg('sess-stop-late'));
  const runPromise = runSdk(fb.service, 'task stopped before late success', {}, queryDeps(fakeQuery));
  await sessionReady.promise;

  const stopHandler = fb.interruptHandlers.get('sess-stop-late');
  assert.ok(stopHandler);
  await stopHandler();
  assert.equal(fakeQuery.interruptCalls, 1);

  fakeQuery.push(resultSuccess('sess-stop-late', 456, 'LATE_SUCCESS_AFTER_STOP'));
  fakeQuery.end();
  assert.equal(await runPromise, 'ERROR');

  assert.equal(fakeQuery.closeCalls, 1);
  assert.equal(fakeQuery.interruptCalls, 1);
  assert.equal(fb.finishes.length, 1);
  const fin = fb.finishes[0];
  assert.equal(fin.sessionId, 'sess-stop-late');
  assert.equal(fin.status, 'ERROR');
  assert.equal(fin.durationMs, 456);
  assert.match(fin.summary, /stopped/i);
  assert.equal(fin.summary.includes('LATE_SUCCESS_AFTER_STOP'), false);

  const lastUpdate = fb.updates[fb.updates.length - 1];
  assert.equal(lastUpdate.sessionId, 'sess-stop-late');
  assert.equal(lastUpdate.patch.state, 'ERROR');
  assert.deepEqual(lastUpdate.patch.capabilities, { canInterrupt: false, mode: 'AGENT_SDK' });
  assert.equal(fb.interruptHandlers.size, 0);
  assert.deepEqual(fb.dismissals, [{ sessionId: 'sess-stop-late', reason: 'Stopped from Pocket Qoder' }]);
  assert.ok(fb.order.indexOf('close') < fb.order.indexOf('finish:sess-stop-late'));
});

test('observational hooks and system task messages update telemetry without auto-allowing', async () => {
  const sessionReady = deferred();
  const fb = makeFakeBridge();
  const baseUpdate = fb.service.updateSession;
  fb.service.updateSession = (sessionId: string, patch: SessionPatch): Session => {
    const result = baseUpdate(sessionId, patch);
    if (sessionId === 'sess-tel' && patch.capabilities?.mode === 'AGENT_SDK') sessionReady.resolve();
    return result;
  };

  const fakeQuery = new FakeQuery();
  fakeQuery.push(initMsg('sess-tel'));
  const runPromise = runSdk(fb.service, 'telemetry task', {}, queryDeps(fakeQuery));
  await sessionReady.promise;

  const hooks: NonNullable<Options['hooks']> = fakeQuery.options?.hooks ?? {};
  const callHook = async (event: HookEvent, payload: HookInput): Promise<void> => {
    assert.equal(payload.hook_event_name, event);
    const matchers = hooks[event];
    assert.ok(matchers && matchers.length > 0);
    for (const matcher of matchers) {
      for (const cb of matcher.hooks) {
        const out = await cb(payload, 'tu-h', {
          signal: new AbortController().signal,
        });
        assert.deepEqual(out, {}, 'observational hooks must return empty object with no stop verdict');
      }
    }
  };
  const subagentStart = (agentId: string): HookInput => ({
    hook_event_name: 'SubagentStart',
    session_id: 'sess-tel',
    transcript_path: '/tmp/t.jsonl',
    cwd: '/repo',
    agent_id: agentId,
    agent_type: 'general',
  });
  const subagentStop = (agentId: string, stopHookActive: boolean): HookInput => ({
    hook_event_name: 'SubagentStop',
    session_id: 'sess-tel',
    transcript_path: '/tmp/t.jsonl',
    cwd: '/repo',
    agent_id: agentId,
    agent_type: 'general',
    stop_hook_active: stopHookActive,
    agent_transcript_path: '/tmp/agent-t.jsonl',
  });

  await callHook('PreToolUse', {
    hook_event_name: 'PreToolUse',
    session_id: 'sess-tel',
    transcript_path: '/tmp/t.jsonl',
    cwd: '/repo',
    tool_name: 'Bash',
    tool_input: { command: 'npm test' },
    tool_use_id: 't-1',
  });
  assert.equal(lastPatchValue(fb, 'state'), 'TOOL_EXEC');
  assert.deepEqual(lastPatchValue(fb, 'activeTool'), { name: 'Bash', detail: 'npm test' });

  for (const fp of ['/repo/a.ts', '/repo/a.ts', '/repo/b.ts']) {
    await callHook('PostToolUse', {
      hook_event_name: 'PostToolUse',
      session_id: 'sess-tel',
      transcript_path: '/tmp/t.jsonl',
      cwd: '/repo',
      tool_name: 'Write',
      tool_input: { file_path: fp, content: 'x' },
      tool_response: {},
      tool_use_id: 't-w',
    });
  }
  assert.equal(lastPatchValue(fb, 'filesChanged'), 2);

  await callHook('SubagentStart', subagentStart('a1'));
  assert.equal(lastPatchValue(fb, 'activeSubagents'), 1);
  await callHook('SubagentStart', subagentStart('a1'));
  assert.equal(lastPatchValue(fb, 'activeSubagents'), 1, 'duplicate SubagentStart for a1 is idempotent');
  await callHook('SubagentStart', subagentStart('a2'));
  assert.equal(lastPatchValue(fb, 'activeSubagents'), 2);

  await callHook('SubagentStop', subagentStop('unknown-agent', false));
  assert.equal(lastPatchValue(fb, 'activeSubagents'), 2, 'stop for unknown agent_id removes no active subagent');

  for (let i = 0; i < 3; i++) {
    await callHook('SubagentStop', subagentStop('a1', false));
    assert.equal(lastPatchValue(fb, 'activeSubagents'), 1, 'repeated a1 stops leave a2 active');
  }

  await callHook('SubagentStop', subagentStop('a2', false));
  assert.equal(lastPatchValue(fb, 'activeSubagents'), 0, 'count reaches zero only after a2 stops');
  await callHook('SubagentStop', subagentStop('a1', true));
  assert.equal(lastPatchValue(fb, 'activeSubagents'), 0, 'duplicate stop with stop_hook_active=true stays at zero');

  await callHook('SubagentStart', subagentStart('a3'));
  assert.equal(lastPatchValue(fb, 'activeSubagents'), 1);
  await callHook('SubagentStop', subagentStop('a3', true));
  assert.equal(
    lastPatchValue(fb, 'activeSubagents'),
    0,
    'stop_hook_active reflects hook-loop state, not a verdict; tracker records observed stops only, not exact process liveness',
  );

  fakeQuery.push({
    type: 'system',
    subtype: 'task_started',
    task_id: 'task-1',
    description: 'subtask 1',
  } as unknown as SDKMessage);
  fakeQuery.push({
    type: 'system',
    subtype: 'task_started',
    task_id: 'task-2',
    description: 'subtask 2',
  } as unknown as SDKMessage);
  fakeQuery.push({
    type: 'system',
    subtype: 'task_notification',
    task_id: 'task-1',
    status: 'completed',
  } as unknown as SDKMessage);
  fakeQuery.push({
    type: 'system',
    subtype: 'task_updated',
    task_id: 'task-2',
    patch: { status: 'failed' },
  } as unknown as SDKMessage);
  fakeQuery.push(resultSuccess('sess-tel', 321, 'telemetry done'));
  fakeQuery.end();
  assert.equal(await runPromise, 'SUCCESS');

  assert.equal(lastPatchValue(fb, 'activeTasks'), 0);
  assert.ok(
    fb.updates.some((u) => u.patch.activeTasks === 2),
    'active task count tracked concurrent tasks',
  );
  assert.equal(fb.finishes[0].status, 'SUCCESS');
  assert.equal(fb.finishes[0].durationMs, 321);
  assert.equal(fakeQuery.closeCalls, 1);
});

test('canUseTool inside runSdk uses reconciled runtime session ID and supervised ApprovalRequest fields', async () => {
  const sessionReady = deferred();
  const fb = makeFakeBridge({
    onApproval: () => ({ decision: 'APPROVE' }),
  });
  const baseUpdate = fb.service.updateSession;
  fb.service.updateSession = (sessionId: string, patch: SessionPatch): Session => {
    const result = baseUpdate(sessionId, patch);
    if (sessionId === 'runtime-sess-9' && patch.capabilities?.mode === 'AGENT_SDK') sessionReady.resolve();
    return result;
  };

  const fakeQuery = new FakeQuery();
  fakeQuery.push(initMsg('runtime-sess-9'));
  const runPromise = runSdk(fb.service, 'tool call', {}, queryDeps(fakeQuery));
  await sessionReady.promise;

  const canUseTool = fakeQuery.options?.canUseTool;
  assert.ok(canUseTool);
  const input = { command: 'npm run build' };
  const result = await canUseTool('Bash', input, makeContext(undefined, 'tu-1', { title: 'Build project' }));
  const allow = assertAllow(result);
  assert.equal(allow.updatedInput, input);

  assert.equal(fb.approvals.length, 1);
  assert.equal(fb.approvals[0].sessionId, 'runtime-sess-9');
  assert.equal(fb.approvals[0].mode, 'AGENT_SDK');
  assert.equal(fb.approvals[0].title, 'Build project');
  assert.equal(lastPatchValue(fb, 'state') !== undefined, true);

  fakeQuery.push(resultSuccess('runtime-sess-9', 150, 'built'));
  fakeQuery.end();
  assert.equal(await runPromise, 'SUCCESS');
  assert.equal(fb.finishes[0].status, 'SUCCESS');
  assert.equal(fakeQuery.closeCalls, 1);
});

test('runSdk never registers interrupt or pushes updates before init, and binds runtime ID exactly once', async () => {
  const fb = makeFakeBridge();
  const fakeQuery = new FakeQuery();
  const runPromise = runSdk(fb.service, 'pre-init silence', {}, queryDeps(fakeQuery));

  // Let runSdk settle into awaiting the stream before any init message exists.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fb.order.length, 0, 'nothing registered or pushed before init/result');
  assert.equal(fb.interruptHandlers.size, 0);

  fakeQuery.push(initMsg('runtime-exact-1'));
  fakeQuery.push(initMsg('runtime-exact-1'));
  fakeQuery.push(resultSuccess('runtime-exact-1', 80, 'done'));
  fakeQuery.end();
  assert.equal(await runPromise, 'SUCCESS');

  assert.deepEqual(fb.order.filter((e) => e.startsWith('register:')), ['register:runtime-exact-1']);
  assert.ok(fb.updates.every((u) => u.sessionId === 'runtime-exact-1'));
  assert.equal(fb.finishes.length, 1);
  assert.equal(fb.finishes[0].sessionId, 'runtime-exact-1');
});

test('runSdk skips starting query if host closedSignal is already aborted', async () => {
  const fb = makeFakeBridge();
  fb.closeHost();
  let queryCalled = false;
  const status = await runSdk(
    fb.service,
    'already closed',
    {},
    {
      queryFn: () => {
        queryCalled = true;
        return new FakeQuery();
      },
    },
  );
  assert.equal(status, 'ERROR');
  assert.equal(queryCalled, false, 'query factory must not spawn a process after host closed');
  assert.equal(fb.updates.length, 0);
  assert.equal(fb.order.filter((e) => e.startsWith('register:')).length, 0);
});

test('host close via closedSignal aborts active canUseTool, aborts query controller, ends stream, and returns ERROR once', async () => {
  const sessionReady = deferred();
  const approvalStarted = deferred();
  const fb = makeFakeBridge({
    onApproval: () => {
      approvalStarted.resolve();
      return new Promise<ApprovalOutcome>(() => {});
    },
  });
  const baseUpdate = fb.service.updateSession;
  fb.service.updateSession = (sessionId: string, patch: SessionPatch): Session => {
    const result = baseUpdate(sessionId, patch);
    if (sessionId === 'sess-host-close' && patch.capabilities?.canInterrupt === true) sessionReady.resolve();
    return result;
  };

  const fakeQuery = new FakeQuery();
  fakeQuery.push(initMsg('sess-host-close'));
  let seenAbortSignal: AbortSignal | undefined;
  const baselineListeners = getEventListeners(fb.closedController.signal, 'abort').length;

  const runPromise = runSdk(
    fb.service,
    'host shutdown task',
    {},
    {
      queryFn: (params) => {
        fakeQuery.options = params.options;
        const acSignal = params.options?.abortController?.signal;
        assert.ok(acSignal, 'queryOptions.abortController must be supplied');
        seenAbortSignal = acSignal;
        acSignal.addEventListener('abort', () => fakeQuery.end(), { once: true });
        return fakeQuery;
      },
    },
  );
  await sessionReady.promise;

  const canUseTool = fakeQuery.options?.canUseTool;
  assert.ok(canUseTool);
  const pendingCanUse = canUseTool('Bash', { command: 'sleep 60' }, makeContext(undefined, 'tu-host-close'));
  await approvalStarted.promise;
  assert.equal(fb.approvals.length, 1);
  assert.equal(fb.approvals[0].signal!.aborted, false);

  fb.closeHost();

  const toolResult = await pendingCanUse;
  assert.equal(toolResult.behavior, 'deny');
  if (toolResult.behavior === 'deny') {
    assert.equal(toolResult.interrupt, false);
    assert.equal(toolResult.toolUseID, 'tu-host-close');
  }
  assert.equal(fb.approvals[0].signal!.aborted, true, 'pending approval controller aborted on host close');
  assert.equal(seenAbortSignal?.aborted, true, 'query abortController signal aborted on host close');
  assert.equal(await runPromise, 'ERROR');

  assert.equal(fakeQuery.closeCalls, 1, 'query.close called exactly once');
  assert.equal(fb.interruptHandlers.size, 0, 'runtime interrupt unregistered');
  assert.equal(fb.finishes.length, 1);
  assert.equal(fb.finishes[0].status, 'ERROR');
  assert.equal(fb.finishes[0].sessionId, 'sess-host-close');
  assert.match(fb.finishes[0].summary, /Host bridge closed/i);
  assert.equal(getEventListeners(fb.closedController.signal, 'abort').length, baselineListeners, 'no closedSignal listener leak');

  // Midstream tool calls after host shutdown fail closed without enqueueing bridge approvals.
  const lateTool = await canUseTool('Bash', { command: 'echo after-close' }, makeContext(undefined, 'tu-after-close'));
  assertDeny(lateTool, false, 'tu-after-close');
  assert.equal(fb.approvals.length, 1, 'no new approval requests after host close');
});

test('PostToolUseFailure hook and permission_denied stream emit redacted ERROR observations without permission decisions', async () => {
  const pat = 'pat-telemetry-secret-abcdef123456789';
  await withEnv('QODER_PERSONAL_ACCESS_TOKEN', pat, async () => {
    const sessionReady = deferred();
    const fb = makeFakeBridge();
    const baseUpdate = fb.service.updateSession;
    fb.service.updateSession = (sessionId: string, patch: SessionPatch): Session => {
      const result = baseUpdate(sessionId, patch);
      if (sessionId === 'sess-tel-fail' && patch.capabilities?.mode === 'AGENT_SDK') sessionReady.resolve();
      return result;
    };

    const fakeQuery = new FakeQuery();
    fakeQuery.push(initMsg('sess-tel-fail'));
    const runPromise = runSdk(fb.service, 'telemetry failure observations', {}, queryDeps(fakeQuery));
    await sessionReady.promise;

    const hooks = fakeQuery.options?.hooks ?? {};
    const failureMatchers = hooks.PostToolUseFailure;
    assert.ok(failureMatchers && failureMatchers.length > 0, 'PostToolUseFailure hook registered');

    for (const matcher of failureMatchers) {
      for (const cb of matcher.hooks) {
        const out = await cb(
          {
            hook_event_name: 'PostToolUseFailure',
            session_id: 'sess-tel-fail',
            transcript_path: '/tmp/t.jsonl',
            cwd: '/repo',
            tool_name: 'Bash',
            tool_input: { command: 'npm test' },
            tool_use_id: 'tu-fail-1',
            error: `command failed using PAT ${pat} with Bearer ${pat}\nsecond line`,
            is_interrupt: false,
          } as HookInput,
          'tu-fail-1',
          { signal: new AbortController().signal },
        );
        assert.deepEqual(out, {}, 'PostToolUseFailure hook returns no permission/stop decision');
      }
    }

    assert.equal(lastPatchValue(fb, 'state'), 'ERROR');
    const failureSummary = String(lastPatchValue(fb, 'taskSummary'));
    assert.ok(failureSummary.includes('Bash failed:'), `unexpected summary: ${failureSummary}`);
    assert.ok(failureSummary.includes('[REDACTED]'), `summary not redacted: ${failureSummary}`);
    assert.equal(failureSummary.includes(pat), false, 'PAT leaked in PostToolUseFailure summary');
    assert.equal(/\s{2,}|\n/.test(failureSummary), false, 'summary collapsed to single line');
    assert.equal(fb.approvals.length, 0, 'PostToolUseFailure triggered no approval requests');

    fakeQuery.push({
      type: 'system',
      subtype: 'permission_denied',
      tool_name: 'Bash',
      tool_use_id: 'tu-pd-1',
      message: `Denied by policy token ${pat}`,
      decision_reason: `policy rule blocked token ${pat}`,
      uuid: '00000000-0000-0000-0000-0000000000pd',
      session_id: 'sess-tel-fail',
    } as unknown as SDKMessage);
    // Agent recovers and finishes successfully: telemetry observations must not fail the turn.
    fakeQuery.push(resultSuccess('sess-tel-fail', 410, 'Recovered cleanly'));
    fakeQuery.end();
    assert.equal(await runPromise, 'SUCCESS');

    const denialPatch = fb.updates.find(
      (u) =>
        u.patch.state === 'ERROR' &&
        typeof u.patch.taskSummary === 'string' &&
        u.patch.taskSummary.includes('Permission denied Bash'),
    );
    assert.ok(denialPatch, 'permission_denied stream produced an ERROR observation patch');
    const denialSummary = String(denialPatch.patch.taskSummary);
    assert.ok(denialSummary.includes('[REDACTED]'), `denial summary not redacted: ${denialSummary}`);
    assert.equal(denialSummary.includes(pat), false, 'PAT leaked in permission_denied summary');
    assert.equal(fb.approvals.length, 0, 'permission_denied observation made no permission decisions');
    assert.equal(fb.finishes[0].status, 'SUCCESS');
    assert.equal(fakeQuery.closeCalls, 1);
  });
});

test('runSdk forwards non-blank model option to queryOptions and omits absent/blank model', async () => {
  const qModel = new FakeQuery();
  qModel.push(initMsg('m-1'));
  qModel.push(resultSuccess('m-1', 50));
  qModel.end();
  const fbModel = makeFakeBridge();
  assert.equal(await runSdk(fbModel.service, 'hi', { model: '  Kimi-K3.2-Flash  ' }, queryDeps(qModel)), 'SUCCESS');
  assert.equal(qModel.options?.model, 'Kimi-K3.2-Flash');

  const qDefault = new FakeQuery();
  qDefault.push(initMsg('m-2'));
  qDefault.push(resultSuccess('m-2', 50));
  qDefault.end();
  const fbDefault = makeFakeBridge();
  assert.equal(await runSdk(fbDefault.service, 'hi', { model: '   ' }, queryDeps(qDefault)), 'SUCCESS');
  assert.equal(qDefault.options && 'model' in qDefault.options, false);
});
