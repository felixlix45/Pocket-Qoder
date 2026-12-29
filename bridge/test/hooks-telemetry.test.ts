import assert from 'node:assert/strict';
import test from 'node:test';
import { SUPPORTED_HOOK_EVENTS } from '../src/schemas.js';
import type { BridgeService } from '../src/service.js';
import {
  connectPhone,
  hookBaseBody,
  postHook,
  sleep,
  startBridge,
  waitUntil,
} from './helpers.js';

function bodyFor(event: string, sessionId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...hookBaseBody(sessionId, event),
    ...extra,
  };
}

function current(service: BridgeService, sessionId: string) {
  return service.getSession(sessionId)!;
}

test('all 18 supported hook events return HTTP 200 {} (offline/non-blocking)', async (t) => {
  const { hookPort, hookToken } = await startBridge(t);
  assert.equal(SUPPORTED_HOOK_EVENTS.length, 18);

  for (const event of SUPPORTED_HOOK_EVENTS) {
    const extra: Record<string, unknown> = {};
    if (['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'PermissionDenied'].includes(event)) {
      extra.tool_name = 'Bash';
      extra.tool_input = { command: 'echo hi' };
    }
    if (event === 'UserPromptSubmit') extra.prompt = 'Hello agent';
    if (event === 'FileChanged') extra.file_path = '/repo/src/a.ts';
    if (event === 'CwdChanged') {
      extra.old_cwd = 'D:/work/old-repo';
      extra.new_cwd = 'D:/work/new-repo';
    }
    if (event === 'QueryEnd') extra.reason = 'end_turn';
    if (event === 'StopFailure') extra.error = 'rate_limit';
    if (event === 'SessionStart') extra.source = 'startup';

    const res = await postHook(hookPort, event, bodyFor(event, 'all-ev-s', extra), { token: hookToken });
    assert.equal(res.status, 200, `${event} status`);
    assert.deepEqual(res.json, {}, `${event} body`);
  }
});

test('CwdChanged updates repoName from new_cwd without losing pending state, capabilities, or interrupt handler', async (t) => {
  const { service, wsPort, hookPort, hookToken, pairToken } = await startBridge(t, { approvalTimeoutMs: 60_000 });
  const phone = await connectPhone(wsPort, pairToken);

  // HTTP session with an active pending approval.
  const httpSid = 'cwd-http-s';
  await postHook(hookPort, 'UserPromptSubmit', bodyFor('UserPromptSubmit', httpSid, {
    cwd: 'D:/work/old-repo',
    prompt: 'refactor things',
  }), { token: hookToken });
  assert.equal(current(service, httpSid).repoName, 'old-repo');

  const pendingHttp = postHook(hookPort, 'PermissionRequest', bodyFor('PermissionRequest', httpSid, {
    tool_name: 'Bash',
    tool_input: { command: 'npm test' },
  }), { token: hookToken });
  const req = await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === httpSid);

  const cwdRes = await postHook(hookPort, 'CwdChanged', bodyFor('CwdChanged', httpSid, {
    cwd: 'D:/work/old-repo',
    old_cwd: 'D:/work/old-repo',
    new_cwd: 'D:/work/new-repo/',
  }), { token: hookToken });
  assert.equal(cwdRes.status, 200);
  assert.deepEqual(cwdRes.json, {});
  const afterHttpCwd = current(service, httpSid);
  assert.equal(afterHttpCwd.repoName, 'new-repo');
  assert.equal(afterHttpCwd.state, 'APPROVAL_NEEDED');
  assert.deepEqual(afterHttpCwd.capabilities, { canInterrupt: false, mode: 'HTTP_HOOKS' });
  assert.equal(service.getPendingCount(), 1);

  phone.send({
    type: 'approval_decision',
    sessionId: httpSid,
    requestId: req.requestId,
    timestamp: Date.now(),
    decision: 'APPROVE',
  });
  assert.equal((await pendingHttp).status, 200);
  assert.equal(service.getPendingCount(), 0);

  // SDK session capabilities and interrupt registration survive CwdChanged.
  const sdkSid = 'cwd-sdk-s';
  let stops = 0;
  const unregister = service.registerInterrupt(sdkSid, async () => {
    stops++;
  });
  const sdkApproval = service.requestApproval({
    sessionId: sdkSid,
    toolName: 'Bash',
    toolInput: { command: 'npm run build' },
    mode: 'AGENT_SDK',
  });
  const sdkReq = await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === sdkSid);

  const sdkCwdRes = await postHook(hookPort, 'CwdChanged', bodyFor('CwdChanged', sdkSid, {
    cwd: 'D:/work/old-repo',
    old_cwd: 'D:/work/old-repo',
    new_cwd: 'D:/work/sdk-moved',
  }), { token: hookToken });
  assert.equal(sdkCwdRes.status, 200);
  const afterSdkCwd = current(service, sdkSid);
  assert.equal(afterSdkCwd.repoName, 'sdk-moved');
  assert.equal(afterSdkCwd.state, 'APPROVAL_NEEDED');
  assert.deepEqual(afterSdkCwd.capabilities, { canInterrupt: true, mode: 'AGENT_SDK' });
  assert.equal(service.getPendingCount(), 1);

  phone.send({
    type: 'interrupt_session',
    sessionId: sdkSid,
    timestamp: Date.now(),
  });
  await waitUntil(() => stops === 1);
  phone.send({
    type: 'approval_decision',
    sessionId: sdkSid,
    requestId: sdkReq.requestId,
    timestamp: Date.now(),
    decision: 'DENY',
  });
  assert.equal((await sdkApproval).decision, 'DENY');
  assert.equal(service.getPendingCount(), 0);
  unregister();

  // Schema validation: missing new_cwd rejected with 400.
  const bad = await postHook(hookPort, 'CwdChanged', bodyFor('CwdChanged', 'cwd-bad-s', {
    old_cwd: 'D:/work/a',
  }), { token: hookToken });
  assert.equal(bad.status, 400);

  phone.close();
});

test('subagent and task IDs tracked in Sets (idempotent, no blind +/- counters)', async (t) => {
  const { service, hookPort, hookToken } = await startBridge(t);
  const sid = 'sets-s';
  const send = (event: string, extra: Record<string, unknown>) =>
    postHook(hookPort, event, bodyFor(event, sid, extra), { token: hookToken });

  // Subagents.
  await send('SubagentStart', { agent_id: 'a1', agent_type: 'Explore' });
  assert.equal(current(service, sid).activeSubagents, 1);
  await send('SubagentStart', { agent_id: 'a1', agent_type: 'Explore' }); // duplicate id
  assert.equal(current(service, sid).activeSubagents, 1);
  await send('SubagentStart', { agent_id: 'a2', agent_type: 'Plan' });
  assert.equal(current(service, sid).activeSubagents, 2);
  await send('SubagentStop', { agent_id: 'never-started' });
  assert.equal(current(service, sid).activeSubagents, 2);
  await send('SubagentStop', { agent_id: 'a1' });
  assert.equal(current(service, sid).activeSubagents, 1);
  await send('SubagentStop', { agent_id: 'a1' }); // repeat stop never goes negative
  assert.equal(current(service, sid).activeSubagents, 1);

  // Tasks.
  await send('TaskCreated', { task_id: 't1', task_subject: 'Write code' });
  await send('TaskCreated', { task_id: 't1', task_subject: 'Write code' });
  assert.equal(current(service, sid).activeTasks, 1);
  await send('TaskCreated', { task_id: 't2', task_subject: 'Test code' });
  assert.equal(current(service, sid).activeTasks, 2);
  await send('TaskCompleted', { task_id: 'ghost-task' });
  assert.equal(current(service, sid).activeTasks, 2);
  await send('TaskCompleted', { task_id: 't1' });
  assert.equal(current(service, sid).activeTasks, 1);
  await send('TaskCompleted', { task_id: 't1' });
  assert.equal(current(service, sid).activeTasks, 1);
});

test('filesChanged counts unique successful write paths only (no Bash guessing, dedupes FileChanged)', async (t) => {
  const { service, wsPort, hookPort, hookToken, pairToken } = await startBridge(t);
  const sid = 'files-s';
  const send = (event: string, extra: Record<string, unknown>) =>
    postHook(hookPort, event, bodyFor(event, sid, extra), { token: hookToken });

  await send('PreToolUse', { tool_name: 'Write', tool_input: { file_path: '/repo/a.ts', content: 'x' } });
  assert.equal(current(service, sid).filesChanged, 0, 'PreToolUse must not count files');

  await send('PostToolUse', { tool_name: 'Write', tool_input: { file_path: '/repo/a.ts' }, tool_response: { success: true } });
  assert.equal(current(service, sid).filesChanged, 1);

  // FileChanged for same path dedupes against PostToolUse path set.
  await send('FileChanged', { file_path: '/repo/a.ts', event: 'change' });
  assert.equal(current(service, sid).filesChanged, 1);

  await send('PostToolUse', { tool_name: 'Edit', tool_input: { file_path: '/repo/a.ts' }, tool_response: { success: true } });
  assert.equal(current(service, sid).filesChanged, 1);

  await send('PostToolUse', { tool_name: 'Write', tool_input: { file_path: '/repo/b.ts' }, tool_response: { success: true } });
  assert.equal(current(service, sid).filesChanged, 2);

  // Bash never invents file edits.
  await send('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'echo hi > /repo/bash-created.ts' } });
  assert.equal(current(service, sid).filesChanged, 2);

  // Failed write not counted.
  await send('PostToolUse', {
    tool_name: 'Write',
    tool_input: { file_path: '/repo/failed.ts' },
    tool_response: { success: false, error: 'permission denied' },
  });
  assert.equal(current(service, sid).filesChanged, 2);

  // NotebookEdit via notebook_path counted.
  await send('PostToolUse', { tool_name: 'NotebookEdit', tool_input: { notebook_path: '/repo/nb.ipynb' } });
  assert.equal(current(service, sid).filesChanged, 3);

  // Unique path from FileChanged counted once even across multiple events.
  await send('FileChanged', { file_path: '/repo/external.ts', event: 'add' });
  await send('FileChanged', { file_path: '/repo/external.ts', event: 'change' });
  assert.equal(current(service, sid).filesChanged, 4);

  // session_result carries unique filesChanged.
  const phone = await connectPhone(wsPort, pairToken);
  await postHook(hookPort, 'QueryEnd', bodyFor('QueryEnd', sid, { reason: 'end_turn', duration_ms: 1500 }), { token: hookToken });
  const resultPkt = await phone.waitFor((m) => m.type === 'session_result' && m.sessionId === sid);
  assert.equal(resultPkt.status, 'SUCCESS');
  assert.equal(resultPkt.filesChanged, 4);
  assert.equal(resultPkt.durationMs, 1500);
  phone.close();
});

test('Notification permission_prompt filtered completely and duplicate notifications deduped', async (t) => {
  const { service, wsPort, hookPort, hookToken, pairToken } = await startBridge(t);
  const sid = 'notif-s';
  const phone = await connectPhone(wsPort, pairToken);

  await postHook(hookPort, 'UserPromptSubmit', bodyFor('UserPromptSubmit', sid, { prompt: 'Refactor auth module' }), {
    token: hookToken,
  });
  await phone.waitFor((m) => m.type === 'agent_state' && m.sessionId === sid);
  const summaryBefore = current(service, sid).taskSummary;
  assert.equal(summaryBefore, 'Refactor auth module');
  const countBefore = phone.countType('agent_state');

  // permission_prompt Notification is a duplicate of PermissionRequest: must be ignored entirely.
  const r1 = await postHook(hookPort, 'Notification', bodyFor('Notification', sid, {
    notification_type: 'permission_prompt',
    message: 'Qoder needs permission to run Bash',
  }), { token: hookToken });
  assert.equal(r1.status, 200);
  assert.deepEqual(r1.json, {});
  await sleep(150);
  assert.equal(phone.countType('agent_state'), countBefore, 'permission_prompt Notification must emit zero agent_state');

  // Normal notification updates taskSummary without changing state.
  await postHook(hookPort, 'Notification', bodyFor('Notification', sid, {
    notification_type: 'idle_prompt',
    message: 'Agent is waiting for input',
  }), { token: hookToken });
  await phone.waitFor((m) => m.type === 'agent_state' && m.sessionId === sid && String(m.taskSummary).includes('Agent is waiting for input'));
  assert.equal(current(service, sid).state, 'THINKING');

  // Exact duplicate notification within 5s is deduped (no new agent_state).
  const countAfterFirst = phone.countType('agent_state');
  await postHook(hookPort, 'Notification', bodyFor('Notification', sid, {
    notification_type: 'idle_prompt',
    message: 'Agent is waiting for input',
  }), { token: hookToken });
  await sleep(150);
  assert.equal(phone.countType('agent_state'), countAfterFirst, 'duplicate Notification was not deduped');

  phone.close();
});

test('Stop is tentative celebration -> IDLE after 5s-equivalent timer; QueryEnd maps honest outcomes', async (t) => {
  const { service, wsPort, hookPort, hookToken, pairToken } = await startBridge(t, { celebrationMs: 150 });
  const sid = 'stop-s';
  const phone = await connectPhone(wsPort, pairToken);

  // Stop alone -> tentative SUCCESS state, NO session_result, then IDLE after celebration window.
  await postHook(hookPort, 'Stop', bodyFor('Stop', sid, { last_assistant_message: 'Tentative finish' }), { token: hookToken });
  assert.equal(current(service, sid).state, 'SUCCESS');
  assert.equal(phone.countType('session_result'), 0, 'Stop alone must not emit session_result');
  await waitUntil(() => current(service, sid).state === 'IDLE', 2000);

  // Stop followed by QueryEnd error -> ERROR result, celebration timer cancelled (never flips back to IDLE).
  await postHook(hookPort, 'Stop', bodyFor('Stop', sid, { last_assistant_message: 'Almost' }), { token: hookToken });
  assert.equal(current(service, sid).state, 'SUCCESS');
  await postHook(hookPort, 'QueryEnd', bodyFor('QueryEnd', sid, { reason: 'error' }), { token: hookToken });
  await phone.waitFor((m) => m.type === 'session_result' && m.status === 'ERROR');
  assert.equal(current(service, sid).state, 'ERROR');
  await sleep(250);
  assert.equal(current(service, sid).state, 'ERROR', 'stale Stop celebration timer overwrote final QueryEnd ERROR');

  // Stop followed by QueryEnd abort -> cancellation is honest, never SUCCESS.
  const resultsBeforeAbort = phone.ofType('session_result').length;
  await postHook(hookPort, 'Stop', bodyFor('Stop', sid, {}), { token: hookToken });
  await postHook(hookPort, 'QueryEnd', bodyFor('QueryEnd', sid, { reason: 'abort' }), { token: hookToken });
  assert.equal(current(service, sid).state, 'IDLE');
  assert.match(current(service, sid).taskSummary.toLowerCase(), /cancel/);
  await sleep(220);
  const resultsAfterAbort = phone.ofType('session_result').slice(resultsBeforeAbort);
  assert.equal(resultsAfterAbort.filter((r) => r.status === 'SUCCESS').length, 0, 'abort must not produce SUCCESS result');

  // max_turns and repeated_tool_call_denied -> ERROR (non-success).
  await postHook(hookPort, 'QueryEnd', bodyFor('QueryEnd', sid, { reason: 'max_turns' }), { token: hookToken });
  await postHook(hookPort, 'QueryEnd', bodyFor('QueryEnd', sid, { reason: 'repeated_tool_call_denied' }), { token: hookToken });
  await waitUntil(() => phone.ofType('session_result').filter((r) => r.status === 'ERROR').length >= 3);
  assert.equal(current(service, sid).state, 'ERROR');

  // Unknown QueryEnd reason -> never claims SUCCESS.
  const succBefore = phone.ofType('session_result').filter((r) => r.status === 'SUCCESS').length;
  await postHook(hookPort, 'QueryEnd', bodyFor('QueryEnd', sid, { reason: 'some_future_reason' }), { token: hookToken });
  assert.equal(current(service, sid).state, 'IDLE');
  assert.equal(phone.ofType('session_result').filter((r) => r.status === 'SUCCESS').length, succBefore);

  // StopFailure -> ERROR with error detail.
  await postHook(hookPort, 'StopFailure', bodyFor('StopFailure', sid, { error: 'rate_limit' }), { token: hookToken });
  assert.equal(current(service, sid).state, 'ERROR');
  const errResults = phone.ofType('session_result').filter((r) => String(r.summary).includes('rate_limit'));
  assert.ok(errResults.length >= 1, 'StopFailure summary should mention error');

  phone.close();
});

test('QueryEnd responds immediately and cleans pending approvals for its session', async (t) => {
  const { service, wsPort, hookPort, hookToken, pairToken } = await startBridge(t, { approvalTimeoutMs: 60_000 });
  const sid = 'qe-fast';
  const phone = await connectPhone(wsPort, pairToken);

  const pendingHttp = postHook(hookPort, 'PermissionRequest', {
    ...hookBaseBody(sid, 'PermissionRequest'),
    tool_name: 'Bash',
    tool_input: { command: 'ls' },
  }, { token: hookToken });
  await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === sid);
  assert.equal(service.getPendingCount(), 1);

  const qeRes = await postHook(hookPort, 'QueryEnd', bodyFor('QueryEnd', sid, { reason: 'end_turn' }), { token: hookToken });
  assert.equal(qeRes.status, 200);
  assert.deepEqual(qeRes.json, {});
  assert.ok(qeRes.durationMs < 1000, `QueryEnd took ${qeRes.durationMs}ms`);

  // Pending permission request for that session was dismissed and deferred to terminal (200 {}).
  const httpOutcome = await pendingHttp;
  assert.equal(httpOutcome.status, 200);
  assert.deepEqual(httpOutcome.json, {});
  assert.equal(service.getPendingCount(), 0);
  await waitUntil(() => phone.countType('approval_dismissed') === 1);

  phone.close();
});

test('SessionStart sets HTTP_HOOKS canInterrupt=false capabilities; SessionEnd dismisses only its own session', async (t) => {
  const { service, wsPort, hookPort, hookToken, pairToken } = await startBridge(t, { approvalTimeoutMs: 60_000 });
  const phone = await connectPhone(wsPort, pairToken);

  await postHook(hookPort, 'SubagentStart', bodyFor('SubagentStart', 's-end-1', { agent_id: 'sub-1' }), { token: hookToken });
  await postHook(hookPort, 'SessionStart', bodyFor('SessionStart', 's-end-1', { source: 'startup' }), { token: hookToken });
  const sAfterStart = current(service, 's-end-1');
  assert.deepEqual(sAfterStart.capabilities, { canInterrupt: false, mode: 'HTTP_HOOKS' });
  assert.equal(sAfterStart.activeSubagents, 0);
  assert.equal(sAfterStart.repoName, 'demo-project');

  await postHook(hookPort, 'SubagentStart', bodyFor('SubagentStart', 's-end-1', { agent_id: 'sub-2' }), { token: hookToken });
  assert.equal(current(service, 's-end-1').activeSubagents, 1);

  // Two different sessions with pending HTTP approvals.
  const endHttp = postHook(hookPort, 'PermissionRequest', {
    ...hookBaseBody('s-end-1', 'PermissionRequest'),
    tool_name: 'Bash',
    tool_input: { command: 'ls' },
  }, { token: hookToken });
  await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === 's-end-1');

  const keepHttp = postHook(hookPort, 'PermissionRequest', {
    ...hookBaseBody('s-keep', 'PermissionRequest'),
    tool_name: 'Bash',
    tool_input: { command: 'pwd' },
  }, { token: hookToken });
  const keepPkt = (await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === 's-keep')) as Record<string, unknown>;

  await postHook(hookPort, 'SessionEnd', bodyFor('SessionEnd', 's-end-1', { reason: 'other' }), { token: hookToken });

  const endRes = await endHttp;
  assert.equal(endRes.status, 200);
  assert.deepEqual(endRes.json, {});
  const sEnded = current(service, 's-end-1');
  assert.equal(sEnded.activeSubagents, 0);
  assert.equal(sEnded.capabilities.canInterrupt, false);
  assert.notEqual(sEnded.state, 'APPROVAL_NEEDED');

  // Other session's pending approval is untouched.
  assert.ok(service.getPendingRequestIds().includes(String(keepPkt.requestId)));
  assert.equal(current(service, 's-keep').state, 'APPROVAL_NEEDED');
  phone.send({
    type: 'approval_decision',
    sessionId: 's-keep',
    requestId: keepPkt.requestId,
    timestamp: Date.now(),
    decision: 'APPROVE',
  });
  const keepRes = await keepHttp;
  assert.deepEqual(keepRes.json, {
    hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
  });

  phone.close();
});
