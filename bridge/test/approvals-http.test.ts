import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { BridgeService } from '../src/service.js';
import { approvalDismissedPacketSchema } from '../src/schemas.js';
import {
  connectPhone,
  hookBaseBody,
  PhoneClient,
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

test('offline HTTP PermissionRequest returns 200 {} immediately without a phone and canInterrupt=false', async (t) => {
  const { service, hookPort, hookToken } = await startBridge(t);
  assert.equal(service.hasPhone(), false);

  const res = await postHook(hookPort, 'PermissionRequest', permBody('offline-s', 'echo hi'), {
    token: hookToken,
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, {});
  assert.ok(res.durationMs < 1000, `offline response took ${res.durationMs}ms`);
  assert.equal(service.getPendingCount(), 0);

  const sess = service.updateSession('offline-s', {});
  assert.equal(sess.state, 'IDLE');
  assert.deepEqual(sess.capabilities, { canInterrupt: false, mode: 'HTTP_HOOKS' });
});

test('constructor validates approvalTimeoutMs bounds and exposes defaults', async () => {
  assert.throws(() => new BridgeService({ approvalTimeoutMs: 600_000 }), /600000|600/);
  assert.throws(() => new BridgeService({ approvalTimeoutMs: 700_000 }), /less than/);
  assert.throws(() => new BridgeService({ approvalTimeoutMs: 0 }), /> 0/);
  assert.throws(() => new BridgeService({ approvalTimeoutMs: -10 }), /> 0/);

  const s = new BridgeService({ logger: { info() {}, warn() {}, error() {} } });
  assert.equal(s.approvalTimeoutMs, 120_000);
  assert.equal(s.heartbeatTimeoutMs, 45_000);
  await s.close();
});

test('concurrent approvals across sessions and within one session settle independently in FIFO order', async (t) => {
  const { service, wsPort, hookPort, hookToken, pairToken } = await startBridge(t);
  const phone = await connectPhone(wsPort, pairToken);

  const commandsA = ['echo a1', 'echo a2', 'echo a3'];
  const pA1 = postHook(hookPort, 'PermissionRequest', permBody('sess-A', commandsA[0]!), { token: hookToken });
  const pA2 = postHook(hookPort, 'PermissionRequest', permBody('sess-A', commandsA[1]!), { token: hookToken });
  const pA3 = postHook(hookPort, 'PermissionRequest', permBody('sess-A', commandsA[2]!), { token: hookToken });
  const pB1 = postHook(hookPort, 'PermissionRequest', permBody('sess-B', 'echo b1'), { token: hookToken });
  const pB2 = postHook(hookPort, 'PermissionRequest', permBody('sess-B', 'echo b2'), { token: hookToken });

  const reqs: Record<string, unknown>[] = [];
  for (let i = 0; i < 5; i++) {
    reqs.push(await phone.waitFor((m) => m.type === 'approval_required', 4000));
  }

  const bySession = (sid: string) => reqs.filter((r) => r.sessionId === sid);
  const reqsA = bySession('sess-A');
  const reqsB = bySession('sess-B');
  assert.equal(reqsA.length, 3);
  assert.equal(reqsB.length, 2);

  // FIFO order per session.
  assert.deepEqual(
    reqsA.map((r) => r.preview),
    commandsA,
  );
  const ids = reqs.map((r) => r.requestId);
  assert.equal(new Set(ids).size, 5, 'requestIds must be unique');
  assert.equal(service.getPendingCount(), 5);
  assert.equal(service.getSession('sess-A')!.state, 'APPROVAL_NEEDED');
  assert.equal(service.getSession('sess-B')!.state, 'APPROVAL_NEEDED');

  // Settle A2 out of order: A stays APPROVAL_NEEDED and A2 is dismissed on phone.
  phone.send({
    type: 'approval_decision',
    sessionId: 'sess-A',
    requestId: reqsA[1]!.requestId,
    timestamp: Date.now(),
    decision: 'APPROVE',
  });
  const rA2 = await pA2;
  assert.deepEqual(rA2.json, ALLOW_BODY);
  assert.equal(service.getSession('sess-A')!.state, 'APPROVAL_NEEDED');
  assert.equal(service.getPendingCount(), 4);
  await waitUntil(() => phone.countType('approval_dismissed') === 1, 2000);
  const a2Dismiss = phone.ofType('approval_dismissed')[0]!;
  approvalDismissedPacketSchema.parse(a2Dismiss);
  assert.equal(a2Dismiss.requestId, reqsA[1]!.requestId);
  assert.equal(a2Dismiss.sessionId, 'sess-A');
  assert.ok(String(a2Dismiss.reason).length > 0);
  await sleep(50);

  // Duplicate, late, unknown, and wrong-session decisions are harmless no-ops.
  const beforeMsgs = phone.messages.length;
  phone.send({
    type: 'approval_decision',
    sessionId: 'sess-A',
    requestId: reqsA[1]!.requestId,
    timestamp: Date.now(),
    decision: 'DENY',
  });
  phone.ws.send(
    JSON.stringify({
      type: 'approval_decision',
      sessionId: 'sess-B',
      requestId: reqsA[0]!.requestId,
      timestamp: Date.now(),
      decision: 'DENY',
    }),
  );
  phone.send({
    type: 'approval_decision',
    sessionId: 'sess-A',
    requestId: 'req_nonexistent_123456',
    timestamp: Date.now(),
    decision: 'APPROVE',
  });
  await sleep(150);
  assert.equal(service.getPendingCount(), 4, 'mismatched/duplicate decisions must not settle others');
  assert.equal(phone.messages.length, beforeMsgs, 'no packets emitted for ignored decisions');
  assert.equal(phone.countType('approval_dismissed'), 1);

  // Wrong sessionId for B1 ignored; correct one works.
  phone.send({
    type: 'approval_decision',
    sessionId: 'sess-A',
    requestId: reqsB[0]!.requestId,
    timestamp: Date.now(),
    decision: 'DENY',
  });
  await sleep(80);
  assert.equal(service.getPendingCount(), 4);

  phone.send({
    type: 'approval_decision',
    sessionId: 'sess-B',
    requestId: reqsB[0]!.requestId,
    timestamp: Date.now(),
    decision: 'DENY',
    reason: 'Custom deny from phone',
  });
  const rB1 = await pB1;
  assert.deepEqual(rB1.json, {
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: { behavior: 'deny', message: 'Custom deny from phone' },
    },
  });

  // Remaining A1, A3, B2.
  phone.send({
    type: 'approval_decision',
    sessionId: 'sess-A',
    requestId: reqsA[2]!.requestId,
    timestamp: Date.now(),
    decision: 'APPROVE',
  });
  phone.send({
    type: 'approval_decision',
    sessionId: 'sess-B',
    requestId: reqsB[1]!.requestId,
    timestamp: Date.now(),
    decision: 'APPROVE',
  });
  const rB2 = await pB2;
  assert.deepEqual(rB2.json, ALLOW_BODY);

  // Only A1 left -> still APPROVAL_NEEDED.
  assert.equal(service.getSession('sess-A')!.state, 'APPROVAL_NEEDED');
  phone.send({
    type: 'approval_decision',
    sessionId: 'sess-A',
    requestId: reqsA[0]!.requestId,
    timestamp: Date.now(),
    decision: 'APPROVE',
  });
  assert.deepEqual((await pA1).json, ALLOW_BODY);
  assert.deepEqual((await pA3).json, ALLOW_BODY);

  assert.equal(service.getPendingCount(), 0);
  assert.notEqual(service.getSession('sess-A')!.state, 'APPROVAL_NEEDED');
  assert.notEqual(service.getSession('sess-B')!.state, 'APPROVAL_NEEDED');
  await waitUntil(() => phone.countType('approval_dismissed') === 5, 2000);
  const dismissals = phone.ofType('approval_dismissed');
  const expectedSessionById = new Map(reqs.map((r) => [String(r.requestId), String(r.sessionId)]));
  assert.equal(new Set(dismissals.map((d) => d.requestId)).size, 5, 'each settled request dismissed exactly once');
  assert.deepEqual(
    dismissals.map((d) => d.requestId).sort(),
    [...expectedSessionById.keys()].sort(),
  );
  for (const d of dismissals) {
    approvalDismissedPacketSchema.parse(d);
    assert.equal(d.sessionId, expectedSessionById.get(String(d.requestId)));
    assert.ok(String(d.reason).trim().length > 0);
  }
  assert.equal(
    dismissals.find((d) => d.requestId === reqsB[0]!.requestId)!.reason,
    'Custom deny from phone',
  );
  await sleep(120);
  assert.equal(phone.countType('approval_dismissed'), 5);

  phone.close();
});

test('normal HTTP request completion does NOT trigger premature cancel (no req.close trap)', async (t) => {
  const { wsPort, hookPort, hookToken, pairToken } = await startBridge(t);
  const phone = await connectPhone(wsPort, pairToken);

  const httpPost = postHookNode(hookPort, 'PermissionRequest', permBody('noclose-s', 'npm run build'), hookToken);
  const pkt = await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === 'noclose-s');

  await sleep(250);
  assert.equal(phone.countType('approval_dismissed'), 0, 'request close after body completion must not dismiss');
  assert.equal(phone.countType('approval_dismissed'), 0);

  phone.send({
    type: 'approval_decision',
    sessionId: 'noclose-s',
    requestId: pkt.requestId,
    timestamp: Date.now(),
    decision: 'APPROVE',
  });
  const res = await httpPost.promise;
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, ALLOW_BODY);
  await waitUntil(() => phone.countType('approval_dismissed') === 1, 2000);
  const dismiss = phone.ofType('approval_dismissed')[0]!;
  approvalDismissedPacketSchema.parse(dismiss);
  assert.equal(dismiss.requestId, pkt.requestId);
  assert.equal(dismiss.sessionId, 'noclose-s');
  phone.close();
});

test('aborted HTTP client cancels pending approval, removes from queue, emits approval_dismissed once', async (t) => {
  const { service, wsPort, hookPort, hookToken, pairToken } = await startBridge(t);
  const phone = await connectPhone(wsPort, pairToken);

  // 1. Raw TCP socket destroy via node:http.
  const rawPost = postHookNode(hookPort, 'PermissionRequest', permBody('abort-s1', 'sleep 30'), hookToken);
  const pkt1 = (await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === 'abort-s1')) as Record<string, unknown>;
  rawPost.destroy();
  await rawPost.promise; // resolves with status 0 on client error

  await waitUntil(() => service.getPendingCount() === 0, 2000);
  await waitUntil(() => phone.countType('approval_dismissed') === 1, 2000);
  const d1 = phone.ofType('approval_dismissed')[0]!;
  assert.equal(d1.requestId, pkt1.requestId);
  assert.equal(d1.sessionId, 'abort-s1');
  assert.equal(typeof d1.reason, 'string');
  assert.ok((d1.reason as string).length > 0);
  await sleep(200);
  assert.equal(phone.countType('approval_dismissed'), 1, 'dismissed emitted more than once');
  const d1Idx = phone.messages.indexOf(d1);
  await waitUntil(
    () =>
      phone.messages
        .slice(d1Idx + 1)
        .some((m) => m.type === 'agent_state' && m.sessionId === 'abort-s1' && m.state !== 'APPROVAL_NEEDED'),
    2000,
  );

  // Late phone reply for aborted requestId is harmless.
  phone.send({
    type: 'approval_decision',
    sessionId: 'abort-s1',
    requestId: pkt1.requestId,
    timestamp: Date.now(),
    decision: 'APPROVE',
  });

  // 2. fetch + AbortController.abort() also aborts cleanly once.
  const ac = new AbortController();
  const fetchPost = postHook(hookPort, 'PermissionRequest', permBody('abort-s2', 'sleep 40'), {
    token: hookToken,
    signal: ac.signal,
  });
  const pkt2 = (await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === 'abort-s2')) as Record<string, unknown>;
  ac.abort();
  await fetchPost.catch(() => undefined);

  await waitUntil(() => service.getPendingCount() === 0, 2000);
  await waitUntil(() => phone.countType('approval_dismissed') === 2, 2000);
  await sleep(200);
  assert.equal(phone.countType('approval_dismissed'), 2);
  const dismiss2 = phone.ofType('approval_dismissed')[1]!;
  assert.equal(dismiss2.requestId, pkt2.requestId);
  assert.equal(service.getSession('abort-s2')!.state !== 'APPROVAL_NEEDED', true);
  await waitUntil(
    () =>
      phone.ofType('agent_state').some((m) => m.sessionId === 'abort-s2' && m.state !== 'APPROVAL_NEEDED'),
    2000,
  );
  const lastAbort2State = [...phone.ofType('agent_state')].reverse().find((m) => m.sessionId === 'abort-s2')!;
  assert.equal(lastAbort2State.state, service.getSession('abort-s2')!.state);

  phone.close();
});

test('last controller disconnect mid-approval returns HTTP 200 {} immediately and denies SDK; reconnect has no stale queue', async (t) => {
  const { service, wsPort, hookPort, hookToken, pairToken } = await startBridge(t);
  const phone = await connectPhone(wsPort, pairToken);

  const httpPromise = postHook(hookPort, 'PermissionRequest', permBody('disc-http-s', 'npm test'), { token: hookToken });
  await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === 'disc-http-s');
  const sdkPromise = service.requestApproval({
    sessionId: 'disc-sdk-s',
    toolName: 'Write',
    toolInput: { file_path: '/tmp/x.txt', content: 'hi' },
    mode: 'AGENT_SDK',
  });
  await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === 'disc-sdk-s');
  assert.equal(service.getPendingCount(), 2);

  const discStart = performance.now();
  phone.terminate();

  const httpRes = await httpPromise;
  const elapsed = performance.now() - discStart;
  assert.equal(httpRes.status, 200);
  assert.deepEqual(httpRes.json, {});
  assert.ok(elapsed < 2000, `disconnect deferral took ${elapsed}ms`);

  const sdkOutcome = await sdkPromise;
  assert.equal(sdkOutcome.decision, 'DENY');
  assert.equal(service.hasPhone(), false);
  assert.equal(service.getPendingCount(), 0);
  assert.notEqual(service.getSession('disc-http-s')!.state, 'APPROVAL_NEEDED');

  // Reconnect -> snapshot has no stale pendingApprovals and sessions are not APPROVAL_NEEDED.
  const phone2 = await connectPhone(wsPort, pairToken);
  const snap = phone2.messages[0]!;
  assert.deepEqual(snap.pendingApprovals, []);
  for (const s of snap.sessions as Array<Record<string, unknown>>) {
    assert.notEqual(s.state, 'APPROVAL_NEEDED');
    assert.notEqual(s.state, 'QUESTION_NEEDED');
  }
  phone2.close();
});

test('approval timeout returns HTTP 200 {} with one dismiss, and DENY for SDK mode', async (t) => {
  const { service, wsPort, hookPort, hookToken, pairToken } = await startBridge(t, {
    approvalTimeoutMs: 350,
  });
  const phone = await connectPhone(wsPort, pairToken);

  const start = performance.now();
  const httpRes = await postHook(hookPort, 'PermissionRequest', permBody('timeout-http', 'npm test'), {
    token: hookToken,
  });
  const elapsed = performance.now() - start;
  assert.equal(httpRes.status, 200);
  assert.deepEqual(httpRes.json, {});
  assert.ok(elapsed >= 250, `timed out suspiciously early (${elapsed}ms)`);
  assert.ok(elapsed < 2500, `timed out late (${elapsed}ms)`);

  await waitUntil(() => phone.countType('approval_dismissed') === 1, 2000);
  const dismiss = phone.ofType('approval_dismissed')[0]!;
  assert.equal(dismiss.sessionId, 'timeout-http');
  assert.match(String(dismiss.reason).toLowerCase(), /timed out|timeout/);
  approvalDismissedPacketSchema.parse(dismiss);
  const dHttpIdx = phone.messages.indexOf(dismiss);
  await waitUntil(
    () =>
      phone.messages
        .slice(dHttpIdx + 1)
        .some((m) => m.type === 'agent_state' && m.sessionId === 'timeout-http' && m.state !== 'APPROVAL_NEEDED'),
    2000,
  );

  const sdkOutcome = await service.requestApproval({
    sessionId: 'timeout-sdk',
    toolName: 'Bash',
    toolInput: { command: 'ls' },
    mode: 'AGENT_SDK',
  });
  assert.equal(sdkOutcome.decision, 'DENY');
  assert.match(String(sdkOutcome.reason ?? '').toLowerCase(), /timed out|timeout/);
  await waitUntil(() => phone.countType('approval_dismissed') === 2, 2000);
  assert.notEqual(service.getSession('timeout-http')!.state, 'APPROVAL_NEEDED');
  await waitUntil(
    () =>
      phone.ofType('agent_state').some((m) => m.sessionId === 'timeout-sdk' && m.state !== 'APPROVAL_NEEDED'),
    2000,
  );

  phone.close();
});

test('shutdown while HTTP approval in flight resolves pending HTTP with 200 {} and closes cleanly twice', async (t) => {
  const { service, wsPort, hookPort, hookToken, pairToken } = await startBridge(t);
  const phone = await connectPhone(wsPort, pairToken);

  const httpPromise = postHook(hookPort, 'PermissionRequest', permBody('close-s', 'npm test'), {
    token: hookToken,
    timeoutMs: 8000,
  });
  await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === 'close-s');

  const closeP1 = service.close();
  const closeP2 = service.close();
  assert.equal(closeP1, closeP2, 'close() must be idempotent and return same promise');

  const res = await httpPromise;
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, {});
  await closeP1;
  assert.equal(service.hasPhone(), false);
  assert.equal(service.getPendingCount(), 0);
});

test('malformed HTTP payloads, methods, paths, and oversized bodies rejected cleanly without enqueueing', async (t) => {
  const { service, wsPort, hookPort, hookToken, pairToken } = await startBridge(t, { maxBodyBytes: 1024 });
  const phone = await connectPhone(wsPort, pairToken);

  const base = permBody('bad-http-s', 'echo ok');
  const badCases: Array<() => Promise<number>> = [
    async () => (await postHook(hookPort, 'PermissionRequest', undefined, { token: hookToken, rawBody: '{"session_id":' })).status,
    async () => (await postHook(hookPort, 'PermissionRequest', [1, 2, 3], { token: hookToken })).status,
    async () => (await postHook(hookPort, 'PermissionRequest', null, { token: hookToken })).status,
    async () => (await postHook(hookPort, 'PermissionRequest', undefined, { token: hookToken })).status,
    async () => {
      const b = { ...base } as Record<string, unknown>;
      delete b.session_id;
      return (await postHook(hookPort, 'PermissionRequest', b, { token: hookToken })).status;
    },
    async () => (await postHook(hookPort, 'PermissionRequest', { ...base, session_id: 123 }, { token: hookToken })).status,
    async () => (await postHook(hookPort, 'PermissionRequest', { ...base, session_id: '' }, { token: hookToken })).status,
    async () => {
      const b = { ...base } as Record<string, unknown>;
      delete b.tool_name;
      return (await postHook(hookPort, 'PermissionRequest', b, { token: hookToken })).status;
    },
    async () => (await postHook(hookPort, 'PermissionRequest', { ...base, tool_input: 'str' }, { token: hookToken })).status,
    async () => (await postHook(hookPort, 'PermissionRequest', { ...base, tool_input: [] }, { token: hookToken })).status,
    async () => (await postHook(hookPort, 'PermissionRequest', { ...base, hook_event_name: 'PreToolUse' }, { token: hookToken })).status,
    async () => (await postHook(hookPort, 'PreToolUse', { ...base, hook_event_name: 'PreToolUse', tool_input: undefined }, { token: hookToken })).status,
  ];

  for (const run of badCases) {
    assert.equal(await run(), 400);
  }

  const getMethod = await postHook(hookPort, 'PermissionRequest', undefined, { token: hookToken, method: 'GET' });
  assert.equal(getMethod.status, 405);

  const unknownHook = await postHook(hookPort, 'NotARealEvent', base, { token: hookToken });
  assert.equal(unknownHook.status, 404);

  const badPath = await postHook(hookPort, 'PermissionRequest', base, { token: hookToken, pathOverride: '/not-hooks/PermissionRequest' });
  assert.equal(badPath.status, 404);

  // Content-Length over limit (fetch sends content-length header).
  const big = await postHook(hookPort, 'PermissionRequest', permBody('big-s', 'x'.repeat(5000)), { token: hookToken });
  assert.equal(big.status, 413);

  // Chunked streaming over limit (no content-length header).
  const chunkedStatus = await new Promise<number>((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: hookPort,
        path: '/hooks/PermissionRequest',
        method: 'POST',
        headers: {
          authorization: `Bearer ${hookToken}`,
          'content-type': 'application/json',
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      },
    );
    req.on('error', reject);
    const fullPayload = JSON.stringify(permBody('chunked-s', 'x'.repeat(5000)));
    for (let offset = 0; offset < fullPayload.length; offset += 200) {
      req.write(fullPayload.slice(offset, offset + 200));
    }
    req.end();
  });
  assert.ok(chunkedStatus === 413 || chunkedStatus === 400, `expected 413 for chunked oversized body, got ${chunkedStatus}`);

  assert.equal(service.getPendingCount(), 0);
  assert.equal(phone.countType('approval_required'), 0, 'no approval_required emitted for malformed payloads');

  // Server is still healthy after all 4xx rejections.
  const healthy = await postHook(hookPort, 'SessionStart', hookBaseBody('still-alive', 'SessionStart'), {
    token: hookToken,
  });
  assert.equal(healthy.status, 200);
  assert.deepEqual(healthy.json, {});

  phone.close();
});
