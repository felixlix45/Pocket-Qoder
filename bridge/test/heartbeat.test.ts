import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { BridgeService } from '../src/service.js';
import { heartbeatPacketSchema } from '../src/schemas.js';
import {
  connectPhone,
  hookBaseBody,
  PhoneClient,
  postHook,
  sleep,
  startBridge,
  waitUntil,
} from './helpers.js';

test('default heartbeat timeout 45s and downstream interval 15s; options validated', async () => {
  const s = new BridgeService({ logger: { info() {}, warn() {}, error() {} } });
  assert.equal(s.heartbeatTimeoutMs, 45_000);
  assert.equal(s.heartbeatIntervalMs, 15_000);
  await s.close();
  assert.throws(() => new BridgeService({ heartbeatTimeoutMs: 0 }), /> 0/);
  assert.throws(() => new BridgeService({ heartbeatTimeoutMs: -5 }), /> 0/);
  assert.throws(() => new BridgeService({ heartbeatIntervalMs: 0 }), /> 0/);
  assert.throws(() => new BridgeService({ heartbeatIntervalMs: -5 }), /> 0/);
  assert.throws(() => new BridgeService({ heartbeatIntervalMs: Number.NaN }), /> 0/);
  assert.throws(() => new BridgeService({ heartbeatIntervalMs: Number.POSITIVE_INFINITY }), /> 0/);
});

test('downstream heartbeat frames are strict valid protocol packets on the housekeeping cadence', async (t) => {
  const { service, wsPort, pairToken } = await startBridge(t, {
    heartbeatIntervalMs: 120,
    heartbeatTimeoutMs: 1500,
  });
  const phone = await connectPhone(wsPort, pairToken);
  assert.equal(phone.messages[0]!.type, 'session_snapshot');
  assert.equal(phone.countType('heartbeat'), 0, 'no immediate heartbeat ahead of initial snapshot');

  const upstream = setInterval(() => {
    phone.send({ type: 'heartbeat', sessionId: '*', timestamp: Date.now() });
  }, 80);
  t.after(() => clearInterval(upstream));

  try {
    await waitUntil(() => phone.countType('heartbeat') >= 4, 3000);
  } finally {
    clearInterval(upstream);
  }

  const beats = phone.ofType('heartbeat');
  for (const beat of beats) {
    heartbeatPacketSchema.parse(beat);
    assert.deepEqual(Object.keys(beat).sort(), ['sessionId', 'timestamp', 'type']);
    assert.equal(beat.type, 'heartbeat');
    assert.equal(beat.sessionId, '*');
    assert.ok(Number.isInteger(beat.timestamp) && Number(beat.timestamp) >= 0);
  }
  const stamps = beats.map((b) => Number(b.timestamp));
  for (let i = 1; i < stamps.length; i++) {
    assert.ok(stamps[i]! >= stamps[i - 1]!, 'timestamps monotonically non-decreasing');
  }
  const avgGap = (stamps[stamps.length - 1]! - stamps[0]!) / (stamps.length - 1);
  assert.ok(avgGap >= 70, `heartbeats not spaced at configured interval (avg gap ${avgGap}ms)`);

  const sample = beats[0]!;
  assert.equal(heartbeatPacketSchema.safeParse({ ...sample, extra: true }).success, false);
  assert.equal(heartbeatPacketSchema.safeParse({ ...sample, sessionId: 'nope' }).success, false);
  assert.equal(service.hasPhone(), true);
  phone.close();
});

test('downstream heartbeats keep arriving while silent auto-pong phone still expires on upstream liveness', async (t) => {
  const { service, wsPort, pairToken } = await startBridge(t, {
    heartbeatIntervalMs: 50,
    heartbeatTimeoutMs: 400,
  });
  const phone = new PhoneClient(wsPort, pairToken);
  await phone.waitFor((m) => m.type === 'session_snapshot');

  await waitUntil(() => phone.countType('heartbeat') >= 2, 1000);
  assert.equal(service.hasPhone(), true, 'downstream frames arriving while upstream still inside deadline');
  for (const beat of phone.ofType('heartbeat')) heartbeatPacketSchema.parse(beat);

  await phone.closedWithin(2000);
  await waitUntil(() => !service.hasPhone(), 2000);
  for (const beat of phone.ofType('heartbeat')) {
    assert.equal(heartbeatPacketSchema.safeParse(beat).success, true);
  }
});

test('scaled 3-interval deadline tolerates single-interval jitter and expires on starvation despite auto-pong', async (t) => {
  // 450ms deadline models 45s (3x a 150ms scaled phone cadence).
  const { service, wsPort, pairToken } = await startBridge(t, { heartbeatTimeoutMs: 450 });
  const phone = await connectPhone(wsPort, pairToken);

  // Gaps exceed one 150ms cadence interval (jitter) but stay well inside 450ms.
  for (const gap of [170, 210, 180, 200]) {
    await sleep(gap);
    phone.send({ type: 'heartbeat', sessionId: '*', timestamp: Date.now() });
  }
  assert.equal(service.hasPhone(), true, 'single-interval heartbeat jitter must not kill controller');
  assert.equal(phone.closeInfo, null);

  // Starvation: auto-pong continues via ws library, but app heartbeat is required.
  await phone.closedWithin(2000);
  await waitUntil(() => !service.hasPhone(), 2000);
});

test('valid heartbeat packets keep controller alive; ping/pong works at protocol level', async (t) => {
  const { service, wsPort, pairToken } = await startBridge(t, { heartbeatTimeoutMs: 400 });
  const phone = await connectPhone(wsPort, pairToken);

  // Protocol ping from phone -> server must reply pong.
  const pongPromise = once(phone.ws, 'pong');
  phone.ws.ping('hello');
  await pongPromise;

  const hb = setInterval(() => {
    phone.send({ type: 'heartbeat', sessionId: '*', timestamp: Date.now() });
  }, 100);

  await sleep(950);
  clearInterval(hb);
  assert.equal(service.hasPhone(), true);
  assert.equal(phone.closeInfo, null);

  // Once heartbeats stop, expires shortly after 400ms.
  await phone.closedWithin(2000);
  await waitUntil(() => !service.hasPhone(), 2000);
});

test('app heartbeat timeout is NOT fooled by protocol auto-pong, malformed JSON, bad heartbeats, or unknown commands', async (t) => {
  const { service, wsPort, pairToken } = await startBridge(t, { heartbeatTimeoutMs: 350 });

  // 1. Client only auto-responds to WS ping with pong (ws default) and never sends app heartbeat.
  const silentPhone = new PhoneClient(wsPort, pairToken);
  await silentPhone.waitFor((m) => m.type === 'session_snapshot');
  assert.equal(service.hasPhone(), true);
  await silentPhone.closedWithin(2500);
  await waitUntil(() => !service.hasPhone(), 2000);

  // 2. Flooding malformed messages, wrong-session heartbeats, and unknown types does NOT refresh liveness.
  const spamPhone = new PhoneClient(wsPort, pairToken);
  await spamPhone.waitFor((m) => m.type === 'session_snapshot');
  const spam = setInterval(() => {
    spamPhone.sendRaw('not json');
    spamPhone.send({ type: 'heartbeat', sessionId: 'not-star', timestamp: Date.now() });
    spamPhone.send({ type: 'ping', sessionId: '*' });
    spamPhone.send({ type: 'heartbeat', sessionId: '*', timestamp: 'bad-type' });
    spamPhone.send({ type: 'interrupt_session', sessionId: '', timestamp: Date.now() });
  }, 50);

  await spamPhone.closedWithin(2500);
  clearInterval(spam);
  await waitUntil(() => !service.hasPhone(), 2000);
});

test('heartbeat expiration settles pending HTTP with 200 {} and SDK with DENY immediately', async (t) => {
  const { service, wsPort, hookPort, hookToken, pairToken } = await startBridge(t, {
    heartbeatTimeoutMs: 350,
    approvalTimeoutMs: 20_000,
  });
  const phone = await connectPhone(wsPort, pairToken);

  const httpP = postHook(hookPort, 'PermissionRequest', {
    ...hookBaseBody('hb-http-s', 'PermissionRequest'),
    tool_name: 'Bash',
    tool_input: { command: 'ls' },
  }, { token: hookToken });
  await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === 'hb-http-s');

  const sdkP = service.requestApproval({
    sessionId: 'hb-sdk-s',
    toolName: 'Bash',
    toolInput: { command: 'pwd' },
    mode: 'AGENT_SDK',
  });
  await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === 'hb-sdk-s');
  assert.equal(service.getPendingCount(), 2);

  // Stop sending heartbeats -> phone expires due to heartbeat timeout (~350ms), well before 20s approval timeout.
  const start = performance.now();
  await phone.closedWithin(3000);
  const httpRes = await httpP;
  const sdkRes = await sdkP;
  const elapsed = performance.now() - start;

  assert.ok(elapsed < 3000, `settlement after heartbeat timeout took too long (${elapsed}ms)`);
  assert.equal(httpRes.status, 200);
  assert.deepEqual(httpRes.json, {});
  assert.equal(sdkRes.decision, 'DENY');
  assert.equal(service.hasPhone(), false);
  assert.equal(service.getPendingCount(), 0);
});
