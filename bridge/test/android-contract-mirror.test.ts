import assert from 'node:assert/strict';
import test from 'node:test';
import type { BridgeService } from '../src/service.js';
import { createCanUseTool } from '../src/sdk-runner.js';
import {
  ANDROID_HEARTBEAT_INTERVAL_MS,
  ANDROID_INBOUND_WATCHDOG_TIMEOUT_MS,
  AndroidPhoneMirror,
  assertAllFramesValid,
  CompanionReducerMirror,
  initialAndroidState,
  parseDownstreamAndroid,
  validateAndroidAnswers,
} from './android-mirror.js';
import {
  hookBaseBody,
  postHook,
  postHookNode,
  sleep,
  startBridge,
  waitUntil,
} from './helpers.js';

const ALLOW_BODY = {
  hookSpecificOutput: {
    hookEventName: 'PermissionRequest',
    decision: { behavior: 'allow' },
  },
};

function permBody(sessionId: string, command: string): Record<string, unknown> {
  return {
    ...hookBaseBody(sessionId, 'PermissionRequest'),
    tool_name: 'Bash',
    tool_input: { command },
  };
}

function lastAgentStateWire(
  mirror: AndroidPhoneMirror,
  sessionId: string,
): Record<string, unknown> | undefined {
  const list = mirror.rawMessages.filter((m) => m.type === 'agent_state' && m.sessionId === sessionId);
  return list[list.length - 1];
}

// Ordered WS barrier: once this tagged agent_state is applied, all earlier bridge packets were processed.
async function syncBarrier(
  service: BridgeService,
  mirror: AndroidPhoneMirror,
  sid: string,
  tag: string,
): Promise<void> {
  service.updateSession(sid, { taskSummary: tag });
  await waitUntil(() => lastAgentStateWire(mirror, sid)?.taskSummary === tag, 3000);
}

async function assertRestoredStateEverywhere(
  service: BridgeService,
  mirror: AndroidPhoneMirror,
  sid: string,
  expected: string,
): Promise<void> {
  await waitUntil(
    () => mirror.sessionState(sid)?.state === expected && lastAgentStateWire(mirror, sid)?.state === expected,
    3000,
  );
  assert.equal(service.getSession(sid)?.state, expected, 'bridge session state');
  assert.equal(mirror.sessionState(sid)?.state, expected, 'mirror session state');
  assert.equal(lastAgentStateWire(mirror, sid)?.state, expected, 'last emitted agent_state.state');
}

function track<T>(p: Promise<T>): { promise: Promise<T>; settled: () => boolean } {
  let done = false;
  const wrapped = p.then(
    (v) => {
      done = true;
      return v;
    },
    (e: unknown) => {
      done = true;
      throw e;
    },
  );
  return { promise: wrapped, settled: () => done };
}

test('Android codec mirror enforces ProtocolCodec contracts and CompanionReducer semantics', () => {
  assert.equal(ANDROID_HEARTBEAT_INTERVAL_MS, 15_000);
  assert.equal(ANDROID_INBOUND_WATCHDOG_TIMEOUT_MS, 45_000);

  assert.deepEqual(parseDownstreamAndroid('{"type":"heartbeat","sessionId":"*","timestamp":7}'), {
    kind: 'ServerHeartbeat',
  });
  for (const bad of [
    '',
    '   ',
    'not json',
    '[]',
    '{"type":"heartbeat","sessionId":"*","timestamp":7,"extra":1}',
    '{"type":"heartbeat","sessionId":"abc","timestamp":7}',
    '{"type":"heartbeat","sessionId":"*","timestamp":-1}',
    '{"type":"heartbeat","sessionId":"*","timestamp":1.5}',
    '{"type":"heartbeat","sessionId":"*","timestamp":"7"}',
    '{"type":"heartbeat","sessionId":"*"}',
    '{"type":"heartbeat","timestamp":7}',
    '{"type":"","sessionId":"*","timestamp":7}',
    '{"type":"unknown","sessionId":"*","timestamp":7}',
  ]) {
    assert.equal(parseDownstreamAndroid(bad), null, `should reject: ${bad}`);
  }

  const baseSession = {
    type: 'agent_state',
    sessionId: 's1',
    timestamp: 100,
    state: 'THINKING',
    repoName: 'repo',
    taskSummary: '',
    activeSubagents: 0,
    filesChanged: 0,
    capabilities: { canInterrupt: true, mode: 'AGENT_SDK' },
  };
  const parsedMin = parseDownstreamAndroid(JSON.stringify(baseSession));
  assert.ok(parsedMin && parsedMin.kind === 'AgentStateUpdate');
  assert.equal(parsedMin.session.activeTool, null);
  assert.equal(parsedMin.session.activeTasks, 0);

  assert.equal(
    parseDownstreamAndroid(JSON.stringify({ ...baseSession, activeTool: null })),
    null,
    'JSON null activeTool must be rejected by Android codec (bridge must omit it)',
  );
  assert.equal(
    parseDownstreamAndroid(JSON.stringify({ ...baseSession, activeTool: { name: 'Bash', detail: 'ls' } })) !== null,
    true,
  );
  assert.equal(parseDownstreamAndroid(JSON.stringify({ ...baseSession, activeTool: { name: '' } })), null);
  assert.equal(
    parseDownstreamAndroid(JSON.stringify({ ...baseSession, capabilities: { canInterrupt: true, mode: 'BAD' } })),
    null,
  );
  assert.equal(parseDownstreamAndroid(JSON.stringify({ ...baseSession, state: 'BOGUS' })), null);
  assert.equal(parseDownstreamAndroid(JSON.stringify({ ...baseSession, extra: 1 })), null);

  const qBase = {
    type: 'question_required',
    sessionId: 's1',
    requestId: 'r1',
    timestamp: 5,
    title: 'Question',
    questions: [{ header: 'H', question: 'Pick?', options: [{ label: 'A', description: 'a' }] }],
  };
  assert.ok(parseDownstreamAndroid(JSON.stringify(qBase)) !== null);
  assert.equal(parseDownstreamAndroid(JSON.stringify({ ...qBase, questions: [] })), null);
  assert.equal(
    parseDownstreamAndroid(JSON.stringify({ ...qBase, questions: [{ question: 'Pick?', options: [] }] })),
    null,
    'Android requires header key present on questions',
  );

  const dBase = { type: 'approval_dismissed', sessionId: 's1', requestId: 'r1', timestamp: 9, reason: '' };
  assert.ok(parseDownstreamAndroid(JSON.stringify(dBase)) !== null, 'empty reason string allowed by codec');
  assert.equal(parseDownstreamAndroid(JSON.stringify({ ...dBase, reason: undefined })), null);
  assert.equal(parseDownstreamAndroid(JSON.stringify({ ...dBase, requestId: '' })), null);
  assert.equal(parseDownstreamAndroid(JSON.stringify({ ...dBase, extra: true })), null);

  assert.equal(
    parseDownstreamAndroid(
      JSON.stringify({ type: 'session_snapshot', sessionId: 'not-star', timestamp: 1, sessions: [], pendingApprovals: [] }),
    ),
    null,
  );

  const cardA = parseDownstreamAndroid(JSON.stringify(qBase));
  assert.ok(cardA && cardA.kind === 'ApprovalUpsert');
  const cardB = parseDownstreamAndroid(
    JSON.stringify({
      type: 'approval_required',
      sessionId: 's1',
      requestId: 'r2',
      timestamp: 6,
      title: 'Bash',
      actionType: 'Bash',
      preview: 'ls',
      riskLevel: 'LOW',
      supportsSessionAllow: false,
    }),
  );
  assert.ok(cardB && cardB.kind === 'ApprovalUpsert');

  let st = initialAndroidState();
  st = CompanionReducerMirror.onSnapshot(st, [], [cardA.card, cardB.card]);
  st = CompanionReducerMirror.onSubmitted(st, cardA.card.requestId);
  assert.equal(st.pendingApprovals.length, 2, 'onSubmitted must keep card in pendingApprovals');
  assert.equal(CompanionReducerMirror.isActionableHead(st, cardA.card.requestId), null);
  st = CompanionReducerMirror.onApprovalDismissed(st, cardA.card.requestId);
  assert.deepEqual(st.pendingApprovals.map((c) => c.requestId), ['r2']);
  assert.equal(st.submittedRequestIds.has('r1'), false);
  assert.ok(CompanionReducerMirror.isActionableHead(st, 'r2') !== null);

  assert.equal(validateAndroidAnswers(cardA.card, { 'Pick?': 'A' }), true);
  assert.equal(validateAndroidAnswers(cardA.card, { 'Pick?': ' ' }), false);
  assert.equal(validateAndroidAnswers(cardA.card, { 'Pick?': 'A', extra: 'x' }), false);
  assert.equal(validateAndroidAnswers(cardA.card, {}), false);
});

test('HTTP approval queue with Android mirror: submitted head clears via one dismissal without reconnect, next card actionable', async (t) => {
  const { service, wsPort, hookPort, hookToken, pairToken } = await startBridge(t, {
    approvalTimeoutMs: 15_000,
  });
  const mirror = await AndroidPhoneMirror.connect(wsPort, pairToken);
  t.after(() => mirror.ws.close());

  const sid = 'mirror-queue-s';
  await postHook(hookPort, 'UserPromptSubmit', { ...hookBaseBody(sid, 'UserPromptSubmit'), prompt: 'run checks' }, { token: hookToken });
  await assertRestoredStateEverywhere(service, mirror, sid, 'THINKING');

  const pA = track(postHook(hookPort, 'PermissionRequest', permBody(sid, 'echo card-A'), { token: hookToken }));
  await waitUntil(() => mirror.state.pendingApprovals.length === 1, 3000);
  const pB = track(postHook(hookPort, 'PermissionRequest', permBody(sid, 'echo card-B'), { token: hookToken }));
  await waitUntil(() => mirror.state.pendingApprovals.length === 2, 3000);
  await syncBarrier(service, mirror, sid, 'barrier-both-queued');

  const aId = mirror.state.pendingApprovals[0]!.requestId;
  const bId = mirror.state.pendingApprovals[1]!.requestId;
  assert.notEqual(aId, bId);
  assert.equal(service.getPendingCount(), 2);
  assert.equal(mirror.overlayView().head?.requestId, aId);
  assert.equal(mirror.overlayView().canAct, true);
  assert.ok(mirror.isActionableHead(aId) !== null);
  assert.equal(mirror.dismissEvents().length, 0);
  assert.equal(service.getSession(sid)?.state, 'APPROVAL_NEEDED');

  assert.equal(mirror.tapApprove(), true);
  assert.equal(mirror.state.submittedRequestIds.has(aId), true);
  assert.equal(mirror.overlayView().isSubmitted, true);
  assert.equal(mirror.overlayView().canAct, false, 'card locked while awaiting bridge dismissal');
  assert.equal(mirror.isActionableHead(aId), null);
  assert.equal(mirror.tapApprove(), false, 'double tap blocked while submitted');
  assert.equal(mirror.tapDeny(), false);

  const resA = await pA.promise;
  assert.equal(resA.status, 200);
  assert.deepEqual(resA.json, ALLOW_BODY);

  await waitUntil(
    () => mirror.state.pendingApprovals.length === 1 && mirror.dismissEvents().length === 1,
    3000,
  );
  await assertRestoredStateEverywhere(service, mirror, sid, 'APPROVAL_NEEDED');
  const d1 = mirror.dismissEvents()[0]!;
  assert.equal(d1.requestId, aId);
  assert.equal(d1.sessionId, sid);
  assert.ok(d1.reason.length > 0);

  assert.equal(mirror.state.pendingApprovals[0]!.requestId, bId);
  assert.equal(mirror.state.submittedRequestIds.has(aId), false, 'dismissal cleared submittedRequestIds');
  assert.equal(mirror.state.submittedRequestIds.size, 0);
  assert.equal(mirror.locallySubmitted.size, 0, 'overlay locallySubmitted pruned to live cards');
  assert.equal(mirror.isActionableHead(bId)?.requestId, bId);
  assert.equal(mirror.overlayView().canAct, true, 'next card B immediately actionable without reconnect');

  assert.equal(mirror.state.connected, true);
  assert.equal(mirror.closeInfo, null);
  assert.equal(mirror.countRawType('session_snapshot'), 1, 'no reconnect/resnapshot needed to clear card');

  const now = Date.now();
  mirror.sendRaw({ type: 'approval_decision', sessionId: sid, requestId: aId, decision: 'DENY', timestamp: now });
  mirror.sendRaw({ type: 'approval_decision', sessionId: sid, requestId: aId, decision: 'APPROVE', timestamp: now });
  mirror.sendRaw({ type: 'approval_decision', sessionId: 'wrong-session', requestId: bId, decision: 'DENY', timestamp: now });
  mirror.sendRaw({ type: 'approval_decision', sessionId: sid, requestId: 'req_unknown', decision: 'DENY', timestamp: now });
  mirror.sendRaw({ type: 'question_answer', sessionId: sid, requestId: bId, answers: { x: 'y' }, timestamp: now });
  await sleep(80);

  assert.equal(pB.settled(), false, 'B must still be pending after late/wrong-session noise');
  assert.equal(service.getPendingCount(), 1);
  assert.equal(mirror.dismissEvents().length, 1);
  assert.equal(mirror.state.pendingApprovals.length, 1);
  assert.equal(mirror.overlayView().canAct, true);

  assert.equal(mirror.tapDeny(), true);
  const resB = await pB.promise;
  assert.equal(resB.status, 200);
  const denyOut = resB.json as { hookSpecificOutput: { decision: { behavior: string; message: string } } };
  assert.equal(denyOut.hookSpecificOutput.decision.behavior, 'deny');
  assert.ok(denyOut.hookSpecificOutput.decision.message.length > 0);

  await waitUntil(
    () => mirror.state.pendingApprovals.length === 0 && mirror.dismissEvents().length === 2,
    3000,
  );
  await assertRestoredStateEverywhere(service, mirror, sid, 'THINKING');
  const dismissals = mirror.dismissEvents();
  assert.deepEqual(dismissals.map((d) => d.requestId), [aId, bId], 'exactly ONE dismissal per settlement in order');
  assert.ok(dismissals.every((d) => d.sessionId === sid && d.reason.length > 0));
  assert.equal(new Set(dismissals.map((d) => d.requestId)).size, 2);
  assert.equal(service.getPendingCount(), 0);
  assert.equal(mirror.overlayView().head, null);
  assert.equal(mirror.state.submittedRequestIds.size, 0);
  assert.equal('activeTool' in service.getSession(sid)!, false);

  await sleep(50);
  assert.equal(mirror.dismissEvents().length, 2);
  assertAllFramesValid(mirror);
});

test('Mixed question + approval same session: QUESTION_NEEDED head guard, answer rederives next head, wrong replies ignored', async (t) => {
  const { service, wsPort, pairToken } = await startBridge(t, { approvalTimeoutMs: 15_000 });
  const mirror = await AndroidPhoneMirror.connect(wsPort, pairToken);
  t.after(() => mirror.ws.close());

  const sid = 'mixed-question-approval-s';
  service.updateSession(sid, {
    state: 'TOOL_EXEC',
    activeTool: { name: 'Bash', detail: 'npm test' },
    capabilities: { mode: 'AGENT_SDK', canInterrupt: true },
  });
  await assertRestoredStateEverywhere(service, mirror, sid, 'TOOL_EXEC');
  const rawBeforeEnqueue = mirror.rawMessages.length;

  const questions = [
    { header: 'Scope', question: 'Which scope?', options: [{ label: 'Core', description: 'Core only' }] },
    { header: 'Scope', question: 'Which runner?', options: [{ label: 'Unit', description: 'Unit tests' }] },
  ];

  const qP = track(
    service.requestApproval({
      sessionId: sid,
      toolName: 'AskUserQuestion',
      toolInput: { questions },
      mode: 'AGENT_SDK',
    }),
  );
  await waitUntil(() => mirror.state.pendingApprovals.length === 1, 3000);
  const qId = mirror.state.pendingApprovals[0]!.requestId;

  const aP = track(
    service.requestApproval({
      sessionId: sid,
      toolName: 'Bash',
      toolInput: { command: 'npm run build' },
      mode: 'AGENT_SDK',
    }),
  );
  await waitUntil(() => mirror.state.pendingApprovals.length === 2, 3000);
  const aId = mirror.state.pendingApprovals[1]!.requestId;

  for (const patch of [
    { state: 'THINKING' as const },
    { state: 'TOOL_EXEC' as const, activeTool: { name: 'Grep', detail: 'foo' } },
    { state: 'APPROVAL_NEEDED' as const },
    { state: 'IDLE' as const },
  ]) {
    const returned = service.updateSession(sid, patch);
    assert.equal(returned.state, 'QUESTION_NEEDED');
    assert.equal(service.getSession(sid)?.state, 'QUESTION_NEEDED');
  }
  service.updateSession(sid, { state: 'TOOL_EXEC', activeTool: { name: 'Bash', detail: 'npm test' } });
  await syncBarrier(service, mirror, sid, 'barrier-question-head');

  const emittedAfterEnqueue = mirror.rawMessages.slice(rawBeforeEnqueue).filter((m) => m.type === 'agent_state');
  assert.ok(emittedAfterEnqueue.length >= 6);
  assert.ok(emittedAfterEnqueue.every((m) => m.state === 'QUESTION_NEEDED'), 'no agent_state dropped pending QUESTION_NEEDED head');
  assert.equal(mirror.sessionState(sid)?.state, 'QUESTION_NEEDED');
  assert.equal(mirror.sessionState(sid)?.activeTool?.name, 'Bash');

  mirror.sendRaw({
    type: 'question_answer',
    sessionId: 'other-session',
    requestId: qId,
    answers: { 'Which scope?': 'Core', 'Which runner?': 'Unit' },
    timestamp: Date.now(),
  });
  mirror.sendRaw({
    type: 'question_answer',
    sessionId: sid,
    requestId: qId,
    answers: { 'Which scope?': 'Core' },
    timestamp: Date.now(),
  });
  mirror.sendRaw({
    type: 'question_answer',
    sessionId: sid,
    requestId: qId,
    answers: { 'Which scope?': 'Core', 'Which runner?': '   ' },
    timestamp: Date.now(),
  });
  mirror.sendRaw({
    type: 'approval_decision',
    sessionId: sid,
    requestId: qId,
    decision: 'APPROVE',
    timestamp: Date.now(),
  });
  await sleep(60);
  assert.equal(service.getPendingCount(), 2);
  assert.equal(mirror.dismissEvents().length, 0);
  assert.equal(qP.settled(), false);
  assert.equal(aP.settled(), false);

  assert.equal(mirror.tapSubmitAnswers({ 'Which scope?': 'Core', 'Which runner?': 'Unit' }), true);
  assert.equal(mirror.state.submittedRequestIds.has(qId), true);
  assert.equal(mirror.tapSubmitAnswers({ 'Which scope?': 'Core', 'Which runner?': 'Unit' }), false);

  const qOut = await qP.promise;
  assert.equal(qOut.decision, 'APPROVE');
  assert.deepEqual(qOut.answers, { 'Which scope?': 'Core', 'Which runner?': 'Unit' });

  await waitUntil(
    () => mirror.state.pendingApprovals.length === 1 && mirror.dismissEvents().length === 1,
    3000,
  );
  await assertRestoredStateEverywhere(service, mirror, sid, 'APPROVAL_NEEDED');
  assert.equal(mirror.dismissEvents()[0]!.requestId, qId);
  assert.equal(mirror.dismissEvents()[0]!.sessionId, sid);
  assert.equal(mirror.state.submittedRequestIds.has(qId), false);
  assert.equal(mirror.overlayView().head?.requestId, aId);
  assert.equal(mirror.overlayView().canAct, true);
  assert.ok(mirror.isActionableHead(aId) !== null);

  assert.equal(mirror.tapApprove(), true);
  const aOut = await aP.promise;
  assert.equal(aOut.decision, 'APPROVE');

  await waitUntil(
    () => mirror.state.pendingApprovals.length === 0 && mirror.dismissEvents().length === 2,
    3000,
  );
  await assertRestoredStateEverywhere(service, mirror, sid, 'TOOL_EXEC');
  assert.deepEqual(mirror.dismissEvents().map((d) => d.requestId), [qId, aId]);
  assert.equal(service.getSession(sid)?.activeTool?.name, 'Bash');
  assert.equal(mirror.sessionState(sid)?.activeTool?.name, 'Bash');
  assert.equal(mirror.state.connected, true);
  assert.equal(mirror.countRawType('session_snapshot'), 1);
  assertAllFramesValid(mirror);
});

test('HTTP hooks cannot override pending head (PreToolUse/UserPromptSubmit/SessionStart); HTTP client abort settles cleanly', async (t) => {
  const { service, wsPort, hookPort, hookToken, pairToken } = await startBridge(t, {
    approvalTimeoutMs: 15_000,
  });
  const mirror = await AndroidPhoneMirror.connect(wsPort, pairToken);
  t.after(() => mirror.ws.close());

  const sid = 'http-guard-abort-s';
  await postHook(hookPort, 'UserPromptSubmit', { ...hookBaseBody(sid, 'UserPromptSubmit'), prompt: 'initial task' }, { token: hookToken });
  await assertRestoredStateEverywhere(service, mirror, sid, 'THINKING');
  const rawBeforeHooks = mirror.rawMessages.length;

  const h1 = postHookNode(hookPort, 'PermissionRequest', permBody(sid, 'echo h1-cmd'), hookToken);
  await waitUntil(() => mirror.state.pendingApprovals.length === 1, 3000);
  const h2 = postHookNode(hookPort, 'PermissionRequest', permBody(sid, 'echo h2-cmd'), hookToken);
  await waitUntil(() => mirror.state.pendingApprovals.length === 2, 3000);
  const h1Id = mirror.state.pendingApprovals[0]!.requestId;
  const h2Id = mirror.state.pendingApprovals[1]!.requestId;

  await postHook(hookPort, 'PreToolUse', { ...hookBaseBody(sid, 'PreToolUse'), tool_name: 'Bash', tool_input: { command: 'ls' } }, { token: hookToken });
  await postHook(hookPort, 'UserPromptSubmit', { ...hookBaseBody(sid, 'UserPromptSubmit'), prompt: 'follow-up' }, { token: hookToken });
  await postHook(hookPort, 'SessionStart', { ...hookBaseBody(sid, 'SessionStart'), source: 'compact' }, { token: hookToken });
  await postHook(hookPort, 'PostToolUse', { ...hookBaseBody(sid, 'PostToolUse'), tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: {} }, { token: hookToken });
  await postHook(hookPort, 'UserPromptSubmit', { ...hookBaseBody(sid, 'UserPromptSubmit'), prompt: 'reseed thinking' }, { token: hookToken });

  // Ordered WS barrier via updateSession taskSummary tag (state stays APPROVAL_NEEDED via guard).
  service.updateSession(sid, { taskSummary: 'barrier-hooks-done' });
  await waitUntil(() => lastAgentStateWire(mirror, sid)?.taskSummary === 'barrier-hooks-done', 3000);

  assert.equal(service.getSession(sid)?.state, 'APPROVAL_NEEDED');
  assert.equal(mirror.sessionState(sid)?.state, 'APPROVAL_NEEDED');
  const emittedAfterQueue = mirror.rawMessages.slice(rawBeforeHooks).filter((m) => m.type === 'agent_state');
  assert.ok(emittedAfterQueue.length >= 6);
  assert.ok(emittedAfterQueue.every((m) => m.state === 'APPROVAL_NEEDED'), 'no hook emitted non-pending state while cards pending');

  // Destroy H1's HTTP client socket while pending -> bridge aborts H1 only.
  h1.destroy();
  await h1.promise;
  await waitUntil(
    () => mirror.dismissEvents().length === 1 && mirror.state.pendingApprovals.length === 1,
    3000,
  );
  await assertRestoredStateEverywhere(service, mirror, sid, 'APPROVAL_NEEDED');
  assert.equal(mirror.dismissEvents()[0]!.requestId, h1Id);
  assert.equal(mirror.dismissEvents()[0]!.sessionId, sid);
  assert.equal(service.getPendingCount(), 1);
  assert.equal(mirror.overlayView().head?.requestId, h2Id);
  assert.equal(mirror.overlayView().canAct, true);
  assert.ok(mirror.isActionableHead(h2Id) !== null);

  assert.equal(mirror.tapApprove(), true);
  const h2Res = await h2.promise;
  assert.equal(h2Res.status, 200);
  assert.deepEqual(h2Res.json, ALLOW_BODY);

  await waitUntil(
    () => mirror.state.pendingApprovals.length === 0 && mirror.dismissEvents().length === 2,
    3000,
  );
  await assertRestoredStateEverywhere(service, mirror, sid, 'THINKING');
  assert.deepEqual(mirror.dismissEvents().map((d) => d.requestId), [h1Id, h2Id]);
  assertAllFramesValid(mirror);
});

test('Timeout and host signal abort emit one dismissal plus restored state, clear submitted marks, and keep sibling actionable', async (t) => {
  const { service, wsPort, pairToken } = await startBridge(t, {
    approvalTimeoutMs: 450,
  });
  const mirror = await AndroidPhoneMirror.connect(wsPort, pairToken);
  t.after(() => mirror.ws.close());

  const sid = 'sdk-timeout-abort-s';
  service.updateSession(sid, { state: 'THINKING' });
  await assertRestoredStateEverywhere(service, mirror, sid, 'THINKING');

  const pA = track(
    service.requestApproval({
      sessionId: sid,
      toolName: 'Bash',
      toolInput: { command: 'echo slow-A' },
      mode: 'AGENT_SDK',
    }),
  );
  await waitUntil(() => mirror.state.pendingApprovals.length === 1, 3000);
  const aId = mirror.state.pendingApprovals[0]!.requestId;

  await sleep(160);
  const acB = new AbortController();
  const pB = track(
    service.requestApproval({
      sessionId: sid,
      toolName: 'Bash',
      toolInput: { command: 'echo slow-B' },
      mode: 'AGENT_SDK',
      signal: acB.signal,
    }),
  );
  await waitUntil(() => mirror.state.pendingApprovals.length === 2, 3000);
  const bId = mirror.state.pendingApprovals[1]!.requestId;

  mirror.state = CompanionReducerMirror.onSubmitted(mirror.state, aId);
  assert.equal(mirror.state.submittedRequestIds.has(aId), true);

  const outA = await pA.promise;
  assert.equal(outA.decision, 'DENY');
  assert.equal(outA.interrupt, false);
  assert.ok(outA.reason && outA.reason.length > 0);

  await waitUntil(
    () => mirror.dismissEvents().length === 1 && mirror.state.pendingApprovals.length === 1,
    3000,
  );
  await assertRestoredStateEverywhere(service, mirror, sid, 'APPROVAL_NEEDED');
  assert.equal(mirror.dismissEvents()[0]!.requestId, aId);
  assert.equal(mirror.dismissEvents()[0]!.sessionId, sid);
  assert.equal(mirror.state.submittedRequestIds.has(aId), false, 'dismissal clears raced submitted mark');
  assert.equal(mirror.overlayView().head?.requestId, bId);
  assert.equal(mirror.isActionableHead(bId)?.requestId, bId);
  assert.equal(mirror.overlayView().canAct, true, 'sibling B actionable after A times out');
  assert.equal(pB.settled(), false, 'B not settled by A timeout');
  assert.equal(service.getPendingCount(), 1);

  mirror.state = CompanionReducerMirror.onSubmitted(mirror.state, bId);
  acB.abort();
  const outB = await pB.promise;
  assert.equal(outB.decision, 'DENY');
  assert.ok(outB.reason && outB.reason.length > 0);

  await waitUntil(
    () => mirror.dismissEvents().length === 2 && mirror.state.pendingApprovals.length === 0,
    3000,
  );
  await assertRestoredStateEverywhere(service, mirror, sid, 'THINKING');
  assert.deepEqual(mirror.dismissEvents().map((d) => d.requestId), [aId, bId]);
  assert.ok(mirror.dismissEvents().every((d) => d.sessionId === sid && d.reason.length > 0));
  assert.equal(mirror.state.submittedRequestIds.size, 0);
  assert.equal(service.getPendingCount(), 0);
  const lastDismissIdx = mirror.rawMessages.lastIndexOf(
    mirror.rawMessages.filter((m) => m.type === 'approval_dismissed').pop()!,
  );
  const lastStateIdx = mirror.rawMessages.lastIndexOf(lastAgentStateWire(mirror, sid)!);
  assert.ok(lastStateIdx > lastDismissIdx, 'restored agent_state arrives after dismissal');

  service.updateSession(sid, { state: 'IDLE' });
  const pC = track(
    service.requestApproval({
      sessionId: sid,
      toolName: 'Read',
      toolInput: { file_path: '/tmp/file.txt' },
      mode: 'AGENT_SDK',
    }),
  );
  await waitUntil(() => mirror.state.pendingApprovals.length === 1, 3000);
  service.updateSession(sid, { activeTool: { name: 'Read', detail: 'file.txt' } });
  assert.equal(service.getSession(sid)?.state, 'APPROVAL_NEEDED');
  assert.equal(service.getSession(sid)?.activeTool?.name, 'Read');

  const outC = await pC.promise;
  assert.equal(outC.decision, 'DENY');
  await waitUntil(
    () => mirror.dismissEvents().length === 3 && mirror.state.pendingApprovals.length === 0,
    3000,
  );
  await assertRestoredStateEverywhere(service, mirror, sid, 'IDLE');
  assert.equal(mirror.dismissEvents()[2]!.sessionId, sid);
  assert.equal('activeTool' in service.getSession(sid)!, false, 'no own activeTool key on restored IDLE session');
  assert.equal('activeTool' in lastAgentStateWire(mirror, sid)!, false, 'wire omits activeTool (never JSON null)');
  assert.equal(mirror.sessionState(sid)?.activeTool, null);
  assert.equal(mirror.dismissEvents().length, 3);
  assert.equal(new Set(mirror.dismissEvents().map((d) => d.requestId)).size, 3);
  assertAllFramesValid(mirror);
});

test('Duplicate question text rejected before enqueue, session creation, or session mutation; canUseTool denies cleanly', async (t) => {
  const { service, wsPort, pairToken } = await startBridge(t, { approvalTimeoutMs: 10_000 });
  const mirror = await AndroidPhoneMirror.connect(wsPort, pairToken);
  t.after(() => mirror.ws.close());
  const baselineRawCount = mirror.rawMessages.length; // initial session_snapshot only

  const q1 = { header: 'Header A', question: 'Duplicate text?', options: [{ label: '1', description: 'one' }] };
  const q2 = { header: 'Header B', question: 'Duplicate text?', options: [{ label: '2', description: 'two' }] };

  assert.equal(service.getSessionCount(), 0);
  await assert.rejects(
    async () =>
      service.requestApproval({
        sessionId: 'dup-fresh-session',
        toolName: 'AskUserQuestion',
        toolInput: {},
        mode: 'AGENT_SDK',
        questions: [q1, q2],
      }),
    { name: 'TypeError', message: /Duplicate question text/ },
  );
  await assert.rejects(
    async () =>
      service.requestApproval({
        sessionId: 'dup-fresh-session',
        toolName: 'AskUserQuestion',
        toolInput: { questions: [q1, q2] },
        mode: 'AGENT_SDK',
      }),
    { name: 'TypeError', message: /Duplicate question text/ },
  );
  await assert.rejects(
    async () =>
      service.requestApproval({
        sessionId: 'blank-q-session',
        toolName: 'AskUserQuestion',
        toolInput: {},
        mode: 'AGENT_SDK',
        questions: [{ ...q1, question: '   ' }],
      }),
    { name: 'TypeError', message: /must not be blank/ },
  );

  await sleep(60);
  assert.equal(service.getSessionCount(), 0, 'rejected duplicate/blank questions created no session');
  assert.equal(service.getSession('dup-fresh-session'), undefined);
  assert.equal(service.getPendingCount(), 0);
  assert.equal(mirror.rawMessages.length, baselineRawCount, 'no frames emitted before rejection beyond initial snapshot');
  assert.equal(mirror.countRawType('agent_state'), 0);
  assert.equal(mirror.countRawType('question_required'), 0);

  service.updateSession('existing-session-dup', {
    state: 'THINKING',
    taskSummary: 'keep me',
    capabilities: { mode: 'HTTP_HOOKS', canInterrupt: false },
  });
  await waitUntil(() => mirror.sessionState('existing-session-dup')?.state === 'THINKING', 3000);
  const beforeSession = service.getSession('existing-session-dup');
  const rawCountBefore = mirror.rawMessages.length;
  await assert.rejects(
    async () =>
      service.requestApproval({
        sessionId: 'existing-session-dup',
        toolName: 'AskUserQuestion',
        toolInput: { questions: [q1, q2] },
        mode: 'AGENT_SDK',
        questions: [q1, q2],
      }),
    { name: 'TypeError', message: /Duplicate question text/ },
  );
  await sleep(50);
  assert.deepEqual(service.getSession('existing-session-dup'), beforeSession, 'no partial session mutation on rejected input');
  assert.equal(mirror.rawMessages.length, rawCountBefore, 'no packets emitted for rejected duplicate questions');
  assert.equal(service.getPendingCount(), 0);

  const cut = createCanUseTool({ service });
  const toolRes = await cut(
    'AskUserQuestion',
    { questions: [q1, q2] },
    { signal: new AbortController().signal, toolUseID: 'toolu_dup_check' },
  );
  assert.equal(toolRes.behavior, 'deny');
  if (toolRes.behavior === 'deny') {
    assert.ok(toolRes.message.trim().length > 0);
    assert.equal(toolRes.interrupt, false);
    assert.equal(toolRes.toolUseID, 'toolu_dup_check');
  }
  assert.equal(service.getPendingCount(), 0);
  assert.equal(mirror.countRawType('question_required'), 0);
  assert.equal(mirror.countRawType('approval_required'), 0);

  const validP = service.requestApproval({
    sessionId: 'valid-shared-header-s',
    toolName: 'AskUserQuestion',
    toolInput: {},
    mode: 'AGENT_SDK',
    questions: [
      { header: 'SameHeader', question: 'First distinct?', options: [{ label: 'A', description: 'a' }] },
      { header: 'SameHeader', question: 'Second distinct?', options: [{ label: 'B', description: 'b' }] },
    ],
  });
  await waitUntil(() => mirror.state.pendingApprovals.length === 1, 3000);
  assert.equal(mirror.tapSubmitAnswers({ 'First distinct?': 'A', 'Second distinct?': 'B' }), true);
  const validOut = await validP;
  assert.equal(validOut.decision, 'APPROVE');
  await waitUntil(() => mirror.dismissEvents().length === 1 && mirror.state.pendingApprovals.length === 0, 3000);
  assert.equal(mirror.dismissEvents().length, 1);
  assertAllFramesValid(mirror);
});
