import assert from 'node:assert/strict';
import test from 'node:test';
import {
  agentStatePacketSchema,
  approvalDismissedPacketSchema,
  approvalRequiredPacketSchema,
  heartbeatPacketSchema,
  pendingPacketSchema,
  questionRequiredPacketSchema,
  sessionResultPacketSchema,
  sessionSnapshotPacketSchema,
} from '../src/schemas.js';
import type { Question } from '../src/service.js';
import {
  connectPhone,
  hookBaseBody,
  postHook,
  sleep,
  startBridge,
  waitUntil,
} from './helpers.js';

const QUESTIONS: Question[] = [
  {
    header: 'Runtime',
    question: 'Which runtime should we target?',
    options: [
      { label: 'Node.js 20', description: 'LTS release', preview: 'node 20' },
      { label: 'Node.js 22', description: 'Newer LTS' },
    ],
    multiSelect: false,
  },
  {
    header: 'Checks',
    question: 'Which checks should run?',
    options: [
      { label: 'Typecheck', description: 'tsc --noEmit' },
      { label: 'Unit tests', description: 'node --test' },
    ],
    multiSelect: true,
  },
];

function decisionPkt(sessionId: string, requestId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'approval_decision',
    sessionId,
    requestId,
    timestamp: Date.now(),
    decision: 'APPROVE',
    ...extra,
  };
}

test('wire protocol packets conform to strict schemas and carry required fields', async (t) => {
  const { service, wsPort, pairToken } = await startBridge(t);
  service.updateSession('key-s1', {
    repoName: 'pocket-qoder',
    state: 'THINKING',
    taskSummary: 'Getting ready',
    activeSubagents: 1,
    filesChanged: 2,
    capabilities: { canInterrupt: false, mode: 'HTTP_HOOKS' },
  });

  const phone = await connectPhone(wsPort, pairToken);
  service.updateSession('key-s1', { state: 'TOOL_EXEC', activeTool: { name: 'Bash', detail: 'npm test' } });

  // Approval that will be approved.
  const pApprove = service.requestApproval({
    sessionId: 'key-s1',
    toolName: 'Bash',
    toolInput: { command: 'ls -la' },
    mode: 'HTTP_HOOKS',
  });
  const approvalPkt = await phone.waitFor((m) => m.type === 'approval_required');
  approvalRequiredPacketSchema.parse(approvalPkt);
  pendingPacketSchema.parse(approvalPkt);
  assert.equal(approvalPkt.actionType, 'BASH_COMMAND');
  assert.equal(typeof approvalPkt.riskLevel, 'string');

  // Question that will be answered.
  const pQuestion = service.requestApproval({
    sessionId: 'key-s2',
    toolName: 'AskUserQuestion',
    toolInput: {},
    mode: 'AGENT_SDK',
    questions: QUESTIONS,
  });
  const questionPkt = await phone.waitFor((m) => m.type === 'question_required');
  questionRequiredPacketSchema.parse(questionPkt);
  pendingPacketSchema.parse(questionPkt);
  assert.ok(questionPkt.title);

  // Trigger a dismiss via dismissSession on a third request.
  const pDismiss = service.requestApproval({
    sessionId: 'key-s3',
    toolName: 'Bash',
    toolInput: { command: 'echo dismiss' },
    mode: 'HTTP_HOOKS',
  });
  const dismissTarget = await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === 'key-s3');
  service.dismissSession('key-s3', 'Dismissed for schema test');
  await phone.waitFor((m) => m.type === 'approval_dismissed' && m.requestId === dismissTarget.requestId);
  await pDismiss;

  phone.send(decisionPkt('key-s1', String(approvalPkt.requestId)));
  await pApprove;
  phone.send({
    type: 'question_answer',
    sessionId: 'key-s2',
    requestId: questionPkt.requestId,
    timestamp: Date.now(),
    answers: {
      'Which runtime should we target?': 'Node.js 22',
      'Which checks should run?': 'Typecheck, Unit tests',
    },
  });
  await pQuestion;

  service.finishSession('key-s1', 'SUCCESS', 'All done cleanly', 3210);
  await phone.waitFor((m) => m.type === 'session_result');

  phone.close();
  await phone.closedWithin(2000);
  await waitUntil(() => !service.hasPhone());

  const phone2 = await connectPhone(wsPort, pairToken);
  for (const msg of [...phone.messages, ...phone2.messages]) {
    switch (msg.type) {
      case 'session_snapshot': {
        sessionSnapshotPacketSchema.parse(msg);
        assert.equal(msg.sessionId, '*');
        assert.ok(Array.isArray(msg.sessions));
        assert.ok(Array.isArray(msg.pendingApprovals));
        break;
      }
      case 'agent_state':
        agentStatePacketSchema.parse(msg);
        assert.equal('session' in msg, false, 'agent_state must be flat Session fields');
        assert.ok('capabilities' in msg && 'repoName' in msg && 'state' in msg);
        break;
      case 'approval_required':
        approvalRequiredPacketSchema.parse(msg);
        break;
      case 'question_required':
        questionRequiredPacketSchema.parse(msg);
        break;
      case 'approval_dismissed':
        approvalDismissedPacketSchema.parse(msg);
        assert.ok(String(msg.reason).length > 0);
        break;
      case 'session_result': {
        sessionResultPacketSchema.parse(msg);
        assert.equal(msg.status, 'SUCCESS');
        assert.equal(msg.filesChanged, 2);
        assert.equal(msg.durationMs, 3210);
        break;
      }
      case 'heartbeat':
        heartbeatPacketSchema.parse(msg);
        assert.equal(msg.sessionId, '*');
        break;
      default:
        assert.fail(`Unexpected packet type: ${String(msg.type)}`);
    }
  }

  const snap = phone2.messages[0]!;
  const s1 = (snap.sessions as Array<Record<string, unknown>>).find((s) => s.sessionId === 'key-s1')!;
  assert.ok(s1);
  assert.equal(s1.repoName, 'pocket-qoder');
  phone2.close();
});

test('session_snapshot on connect reflects pre-existing and offline-updated sessions', async (t) => {
  const { service, wsPort, pairToken } = await startBridge(t);
  service.updateSession('pre-1', { repoName: 'alpha', state: 'THINKING', taskSummary: 'Before connect' });
  service.updateSession('pre-2', { repoName: 'beta', state: 'IDLE', taskSummary: 'Second session' });

  const phone1 = await connectPhone(wsPort, pairToken);
  const snap1 = phone1.messages[0] as { sessions: Array<{ sessionId: string; repoName: string; state: string }> };
  assert.equal(snap1.sessions.length, 2);
  assert.equal(snap1.sessions.find((s) => s.sessionId === 'pre-1')?.repoName, 'alpha');

  phone1.close();
  await phone1.closedWithin(2000);
  await waitUntil(() => !service.hasPhone());

  service.updateSession('pre-1', { state: 'TOOL_EXEC', taskSummary: 'Updated while phone offline', activeTool: { name: 'Read' } });
  service.updateSession('pre-3', { repoName: 'gamma', state: 'ERROR', taskSummary: 'Created while offline' });

  const phone2 = await connectPhone(wsPort, pairToken);
  const snap2 = phone2.messages[0] as { sessions: Array<{ sessionId: string; repoName: string; state: string; taskSummary: string }> };
  assert.equal(snap2.sessions.length, 3);
  const pre1 = snap2.sessions.find((s) => s.sessionId === 'pre-1')!;
  assert.equal(pre1.state, 'TOOL_EXEC');
  assert.equal(pre1.taskSummary, 'Updated while phone offline');
  phone2.close();
});

test('question_required validates exact non-blank keys, allows custom text answers, supports cancel', async (t) => {
  const { service, wsPort, pairToken } = await startBridge(t);
  const phone = await connectPhone(wsPort, pairToken);

  const p1 = service.requestApproval({
    sessionId: 'q-sess',
    toolName: 'AskUserQuestion',
    toolInput: { questions: QUESTIONS },
    mode: 'AGENT_SDK',
  });
  const qpkt = (await phone.waitFor((m) => m.type === 'question_required')) as Record<string, unknown>;
  const requestId = String(qpkt.requestId);
  assert.equal(qpkt.sessionId, 'q-sess');
  assert.equal(service.updateSession('q-sess', {}).state, 'QUESTION_NEEDED');
  assert.equal(phone.countType('approval_required'), 0);

  let settled = false;
  void p1.then(() => {
    settled = true;
  });

  const k1 = 'Which runtime should we target?';
  const k2 = 'Which checks should run?';

  const invalidPackets: Array<Record<string, unknown>> = [
    { type: 'question_answer', sessionId: 'q-sess', requestId, timestamp: Date.now(), answers: { [k1]: 'Node.js 20', [k2]: 'Unit tests', extraUnknown: 'hack' } },
    { type: 'question_answer', sessionId: 'q-sess', requestId, timestamp: Date.now(), answers: { [k1]: 'Node.js 20' } },
    { type: 'question_answer', sessionId: 'q-sess', requestId, timestamp: Date.now(), answers: { [k1]: 'Node.js 20', [k2]: '   ' } },
    { type: 'question_answer', sessionId: 'q-sess', requestId, timestamp: Date.now(), answers: { [k1]: 'Node.js 20', [k2]: '' } },
    { type: 'question_answer', sessionId: 'q-sess', requestId, timestamp: Date.now(), answers: { [k1]: 'Node.js 20', [k2]: 42 } },
    { type: 'question_answer', sessionId: 'wrong-session', requestId, timestamp: Date.now(), answers: { [k1]: 'Node.js 20', [k2]: 'Unit tests' } },
    { type: 'question_answer', sessionId: 'q-sess', requestId: 'req_unknown_q', timestamp: Date.now(), answers: { [k1]: 'Node.js 20', [k2]: 'Unit tests' } },
    { type: 'question_answer', sessionId: 'q-sess', requestId, timestamp: Date.now(), answers: { [k1]: 'Node.js 20', [k2]: 'Unit tests' }, injected: true },
    decisionPkt('q-sess', requestId, { decision: 'APPROVE' }), // APPROVE on question must be ignored
  ];

  for (const pkt of invalidPackets) {
    phone.send(pkt);
  }
  await sleep(200);
  assert.equal(settled, false, 'invalid question answers should not resolve approval');
  assert.ok(service.getPendingRequestIds().includes(requestId));
  assert.equal(service.getPendingCount(), 1);

  // Valid answer: option label + free-text custom answer (not among options).
  const customText = 'Run only on our staging cluster';
  phone.send({
    type: 'question_answer',
    sessionId: 'q-sess',
    requestId,
    timestamp: Date.now(),
    answers: {
      [k2]: 'Typecheck, Unit tests',
      [k1]: customText,
    },
  });
  const outcome1 = await p1;
  assert.deepEqual(outcome1, {
    decision: 'APPROVE',
    answers: {
      [k1]: customText,
      [k2]: 'Typecheck, Unit tests',
    },
  });
  assert.equal(service.getPendingCount(), 0);

  // Late duplicate question_answer after answered is harmless.
  phone.send({
    type: 'question_answer',
    sessionId: 'q-sess',
    requestId,
    timestamp: Date.now(),
    answers: { [k1]: 'Node.js 20', [k2]: 'Unit tests' },
  });
  assert.equal(service.getPendingCount(), 0);

  // Second question cancelled via approval_decision DENY -> DENY outcome (not DEFER).
  const p2 = service.requestApproval({
    sessionId: 'q-sess-2',
    toolName: 'AskUserQuestion',
    toolInput: { questions: [QUESTIONS[0]!] },
    mode: 'AGENT_SDK',
  });
  const qpkt2 = await phone.waitFor((m) => m.type === 'question_required' && m.sessionId === 'q-sess-2');
  phone.send(decisionPkt('q-sess-2', String(qpkt2.requestId), { decision: 'DENY', reason: 'Changed my mind' }));
  const outcome2 = await p2;
  assert.equal(outcome2.decision, 'DENY');
  assert.equal(outcome2.reason, 'Changed my mind');

  // question_answer cannot approve a non-question approval request.
  const pApproval = service.requestApproval({
    sessionId: 'normal-app',
    toolName: 'Bash',
    toolInput: { command: 'ls' },
    mode: 'HTTP_HOOKS',
  });
  const apkt = (await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === 'normal-app')) as Record<string, unknown>;
  phone.send({
    type: 'question_answer',
    sessionId: 'normal-app',
    requestId: apkt.requestId,
    timestamp: Date.now(),
    answers: { command: 'ls' },
  });
  await sleep(100);
  assert.ok(service.getPendingRequestIds().includes(String(apkt.requestId)));
  phone.send(decisionPkt('normal-app', String(apkt.requestId)));
  assert.equal((await pApproval).decision, 'APPROVE');

  phone.close();
});

test('approval_decision interrupt only allowed with DENY and only surfaced for SDK mode', async (t) => {
  const { service, wsPort, hookPort, hookToken, pairToken } = await startBridge(t);
  const phone = await connectPhone(wsPort, pairToken);

  const sdkP = service.requestApproval({
    sessionId: 'int-sdk',
    toolName: 'Bash',
    toolInput: { command: 'rm -rf build' },
    mode: 'AGENT_SDK',
  });
  const sdkPkt = await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === 'int-sdk');
  const sdkId = String(sdkPkt.requestId);

  // Schema rejects interrupt with APPROVE, unknown enum, extra fields, bad types.
  phone.send(decisionPkt('int-sdk', sdkId, { interrupt: true, decision: 'APPROVE' }));
  phone.send(decisionPkt('int-sdk', sdkId, { decision: 'MAYBE' }));
  phone.send(decisionPkt('int-sdk', sdkId, { unexpectedField: 'nope' }));
  phone.send(decisionPkt('int-sdk', sdkId, { allowForSession: 'yes' }));
  phone.send({ type: 'approval_decision', sessionId: 'int-sdk', requestId: sdkId, decision: 'APPROVE' }); // missing timestamp
  await sleep(150);
  assert.ok(service.getPendingRequestIds().includes(sdkId), 'schema-invalid decisions must be ignored');

  phone.send(decisionPkt('int-sdk', sdkId, { decision: 'DENY', interrupt: true, reason: 'Stop this now' }));
  const sdkOutcome = await sdkP;
  assert.deepEqual(sdkOutcome, { decision: 'DENY', reason: 'Stop this now', interrupt: true });

  // HTTP mode interrupt=true is NOT echoed in hook reply.
  const httpP = postHook(hookPort, 'PermissionRequest', {
    ...hookBaseBody('int-http', 'PermissionRequest'),
    tool_name: 'Bash',
    tool_input: { command: 'ls' },
  }, { token: hookToken });
  const httpPkt = (await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === 'int-http')) as Record<string, unknown>;
  phone.send(decisionPkt('int-http', String(httpPkt.requestId), { decision: 'DENY', interrupt: true }));
  const httpRes = await httpP;
  assert.equal(httpRes.status, 200);
  assert.deepEqual(httpRes.json, {
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: { behavior: 'deny', message: 'Denied from Pocket Qoder desk companion' },
    },
  });

  phone.close();
});

test('interrupt_session only invokes registered SDK handlers and unregister removes capability', async (t) => {
  const { service, wsPort, pairToken } = await startBridge(t);
  const phone = await connectPhone(wsPort, pairToken);

  let calls = 0;
  const unregister = service.registerInterrupt('sdk-int-1', async () => {
    calls++;
  });
  assert.equal(service.getSession('sdk-int-1')!.capabilities.canInterrupt, true);

  phone.send({ type: 'interrupt_session', sessionId: 'sdk-int-1', timestamp: Date.now() });
  phone.send({ type: 'interrupt_session', sessionId: 'unregistered-s', timestamp: Date.now() });
  phone.send({ type: 'interrupt_session', sessionId: '*', timestamp: Date.now() });
  await waitUntil(() => calls === 1, 2000);
  await sleep(80);
  assert.equal(calls, 1);

  // Handlers throwing sync / rejecting async must not crash bridge.
  const unregBad1 = service.registerInterrupt('sdk-bad-1', () => {
    throw new Error('sync boom');
  });
  const unregBad2 = service.registerInterrupt('sdk-bad-2', async () => {
    throw new Error('async boom');
  });
  phone.send({ type: 'interrupt_session', sessionId: 'sdk-bad-1', timestamp: Date.now() });
  phone.send({ type: 'interrupt_session', sessionId: 'sdk-bad-2', timestamp: Date.now() });
  await sleep(100);
  assert.equal(service.hasPhone(), true);

  unregBad1();
  unregBad2();
  unregister();
  assert.equal(service.getSession('sdk-int-1')!.capabilities.canInterrupt, false);

  phone.send({ type: 'interrupt_session', sessionId: 'sdk-int-1', timestamp: Date.now() });
  await sleep(100);
  assert.equal(calls, 1);

  phone.close();
});

test('requestApproval host AbortSignal cancels cleanly and pre-aborted signal never enqueues', async (t) => {
  const { service, wsPort, pairToken } = await startBridge(t);
  const phone = await connectPhone(wsPort, pairToken);

  const ac = new AbortController();
  const p = service.requestApproval({
    sessionId: 'sig-s',
    toolName: 'Bash',
    toolInput: { command: 'ls' },
    mode: 'AGENT_SDK',
    signal: ac.signal,
  });
  const pkt = (await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === 'sig-s')) as Record<string, unknown>;
  ac.abort();
  const outcome = await p;
  assert.equal(outcome.decision, 'DENY');
  assert.equal(service.getPendingCount(), 0);
  await waitUntil(() => phone.countType('approval_dismissed') === 1);
  assert.equal(phone.ofType('approval_dismissed')[0]!.requestId, pkt.requestId);

  // Pre-aborted signal -> immediate outcome, no approval_required emitted.
  const preAc = new AbortController();
  preAc.abort();
  const beforeCount = phone.countType('approval_required');
  const preOutcome = await service.requestApproval({
    sessionId: 'sig-pre',
    toolName: 'Bash',
    toolInput: { command: 'ls' },
    mode: 'AGENT_SDK',
    signal: preAc.signal,
  });
  assert.equal(preOutcome.decision, 'DENY');
  assert.equal(phone.countType('approval_required'), beforeCount);
  assert.equal(service.getPendingCount(), 0);

  phone.close();
});

test('dismissSession dismisses only the target session approvals and emits per-request dismiss', async (t) => {
  const { service, wsPort, pairToken } = await startBridge(t);
  const phone = await connectPhone(wsPort, pairToken);

  const s1Http = service.requestApproval({ sessionId: 'd-s1', toolName: 'Bash', toolInput: { command: 'a' }, mode: 'HTTP_HOOKS' });
  const s1Q = service.requestApproval({ sessionId: 'd-s1', toolName: 'AskUserQuestion', toolInput: {}, mode: 'AGENT_SDK', questions: [QUESTIONS[0]!] });
  const s2Sdk = service.requestApproval({ sessionId: 'd-s2', toolName: 'Bash', toolInput: { command: 'b' }, mode: 'AGENT_SDK' });

  await phone.waitFor((m) => m.type === 'question_required' && m.sessionId === 'd-s1');
  const s2Pkt = (await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === 'd-s2')) as Record<string, unknown>;
  assert.equal(service.getPendingCount(), 3);
  assert.equal(service.updateSession('d-s1', {}).state, 'APPROVAL_NEEDED');
  assert.equal(service.updateSession('d-s2', {}).state, 'APPROVAL_NEEDED');

  service.dismissSession('d-s1', 'Host cancelled s1');

  const [r1Http, r1Q] = await Promise.all([s1Http, s1Q]);
  assert.equal(r1Http.decision, 'DEFER');
  assert.equal(r1Http.reason, 'Host cancelled s1');
  assert.equal(r1Q.decision, 'DENY'); // SDK deny on dismissal
  assert.equal(r1Q.reason, 'Host cancelled s1');

  await waitUntil(() => phone.countType('approval_dismissed') === 2, 2000);
  const dismissedIds = phone.ofType('approval_dismissed').map((d) => d.sessionId);
  assert.deepEqual(dismissedIds, ['d-s1', 'd-s1']);
  assert.equal(service.getPendingCount(), 1);
  assert.notEqual(service.updateSession('d-s1', {}).state, 'APPROVAL_NEEDED');
  assert.equal(service.updateSession('d-s2', {}).state, 'APPROVAL_NEEDED');

  // s2 still answerable.
  phone.send(decisionPkt('d-s2', String(s2Pkt.requestId)));
  assert.equal((await s2Sdk).decision, 'APPROVE');

  phone.close();
});

test('retained sessions are bounded and pending approvals are never silently evicted', async (t) => {
  const { service, wsPort, pairToken } = await startBridge(t, { maxSessions: 4 });
  const phone = await connectPhone(wsPort, pairToken);

  const p1 = service.requestApproval({ sessionId: 'keep-1', toolName: 'Bash', toolInput: { command: 'one' }, mode: 'AGENT_SDK' });
  const p2 = service.requestApproval({ sessionId: 'keep-2', toolName: 'Bash', toolInput: { command: 'two' }, mode: 'AGENT_SDK' });
  await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === 'keep-1');
  await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === 'keep-2');

  // Flood with many finished/idle sessions beyond maxSessions: idle ones get pruned,
  // protected (pending-approval) sessions are never evicted.
  for (let i = 0; i < 15; i++) {
    service.updateSession(`flood-${i}`, { state: 'IDLE', taskSummary: `idle ${i}` });
  }
  assert.equal(service.getPendingCount(), 2, 'pending approvals must survive session bound pressure');
  assert.ok(service.getSessionCount() <= 4, `session count exceeded bound: ${service.getSessionCount()}`);
  assert.ok(service.getSession('keep-1'), 'session with pending approval must not be evicted');
  assert.ok(service.getSession('keep-2'), 'session with pending approval must not be evicted');

  const p1Packet = phone.ofType('approval_required').find((p) => p.sessionId === 'keep-1')!;
  const p2Packet = phone.ofType('approval_required').find((p) => p.sessionId === 'keep-2')!;
  phone.send(decisionPkt('keep-1', String(p1Packet.requestId)));
  phone.send(decisionPkt('keep-2', String(p2Packet.requestId)));
  assert.equal((await p1).decision, 'APPROVE');
  assert.equal((await p2).decision, 'APPROVE');

  // Once no longer protected, sessions stay bounded and newest stays in snapshot.
  service.updateSession('trigger-prune', { state: 'IDLE' });
  assert.ok(service.getSessionCount() <= 4);

  phone.close();
  await phone.closedWithin(2000);
  await waitUntil(() => !service.hasPhone());
  const phone3 = await connectPhone(wsPort, pairToken);
  const snap = phone3.messages[0] as { sessions: Array<{ sessionId: string }> };
  assert.ok(
    snap.sessions.length <= 4,
    `expected sessions bounded <= maxSessions (4), got ${snap.sessions.length}`,
  );
  assert.ok(snap.sessions.some((s) => s.sessionId === 'trigger-prune'));
  phone3.close();
});

test('malformed upstream WS messages and unknown command types are ignored; oversized frame closes cleanly', async (t) => {
  const { service, wsPort, pairToken } = await startBridge(t);
  const phone = await connectPhone(wsPort, pairToken);

  const pending = service.requestApproval({
    sessionId: 'malformed-ws-s',
    toolName: 'Bash',
    toolInput: { command: 'npm test' },
    mode: 'AGENT_SDK',
  });
  const pkt = (await phone.waitFor((m) => m.type === 'approval_required')) as Record<string, unknown>;
  const requestId = String(pkt.requestId);

  phone.sendRaw('this is not json {');
  phone.sendRaw('42');
  phone.sendRaw('null');
  phone.sendRaw('true');
  phone.sendRaw('["approval_decision"]');
  phone.sendRaw('{"type":"unknown_type"}');
  phone.send({ type: 'execute_command', sessionId: 'malformed-ws-s', command: 'touch /tmp/hacked' });
  phone.send({ type: 'run_bash', command: 'rm -rf /' });
  phone.send({ type: 'send_prompt', sessionId: 'malformed-ws-s', prompt: 'do bad things' });
  phone.send({ type: 'set_permission_mode', mode: 'bypassPermissions' });
  phone.sendRaw('{"type":"heartbeat","sessionId":"wrong","timestamp":' + Date.now() + '}');
  phone.sendBinary(Buffer.from('{"type":"heartbeat","sessionId":"*","timestamp":123}'));
  phone.send(decisionPkt('malformed-ws-s', requestId, { decision: 'ALLOW' }));
  phone.send(decisionPkt('malformed-ws-s', requestId, { timestamp: -5 }));

  await sleep(200);
  assert.equal(service.hasPhone(), true);
  assert.ok(service.getPendingRequestIds().includes(requestId));

  phone.send(decisionPkt('malformed-ws-s', requestId));
  assert.equal((await pending).decision, 'APPROVE');
  assert.equal(service.hasPhone(), true);
  phone.close();

  // Separate bridge with small maxWsMessageBytes to assert payload cap closes socket cleanly.
  const capped = await startBridge(t, { maxWsMessageBytes: 1024 });
  const phone2 = await connectPhone(capped.wsPort, capped.pairToken);
  phone2.sendRaw('x'.repeat(10_000));
  const closeInfo = await phone2.closedWithin(3000);
  assert.equal(closeInfo.code, 1009); // ws close code for message too big
  await waitUntil(() => !capped.service.hasPhone(), 2000);
});
