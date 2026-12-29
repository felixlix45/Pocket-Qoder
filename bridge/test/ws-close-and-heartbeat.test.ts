import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import test from 'node:test';
import { BridgeService } from '../src/service.js';
import { heartbeatPacketSchema } from '../src/schemas.js';
import { createCanUseTool } from '../src/sdk-runner.js';
import {
  ANDROID_HEARTBEAT_INTERVAL_MS,
  ANDROID_INBOUND_WATCHDOG_TIMEOUT_MS,
  AndroidPhoneMirror,
  assertAllFramesValid,
  parseDownstreamAndroid,
} from './android-mirror.js';
import { hookBaseBody, postHook, silentLogger, sleep, startBridge, waitUntil } from './helpers.js';

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function permBody(sessionId: string, command: string): Record<string, unknown> {
  return {
    ...hookBaseBody(sessionId, 'PermissionRequest'),
    tool_name: 'Bash',
    tool_input: { command },
  };
}

test('service.close() on responsive Android client: clean 1013 close before 750ms fallback, settles HTTP (200 {}) and canUseTool (DENY), idempotent promise', async (t) => {
  const { service, wsPort, hookPort, hookToken, pairToken } = await startBridge(t, {
    approvalTimeoutMs: 30_000,
  });
  const mirror = await AndroidPhoneMirror.connect(wsPort, pairToken);

  const httpP = postHook(hookPort, 'PermissionRequest', permBody('close-http-s', 'echo http-close'), { token: hookToken });
  const canUse = createCanUseTool({ service, sessionId: 'close-sdk-s' });
  const sdkP = canUse('Bash', { command: 'echo sdk-close' }, { signal: new AbortController().signal, toolUseID: 'tu_close_sdk' });

  await waitUntil(() => service.getPendingCount() === 2 && mirror.state.pendingApprovals.length === 2, 3000);

  const t0 = performance.now();
  const closeP1 = service.close();
  const closeP2 = service.close();
  assert.equal(closeP1, closeP2, 'concurrent close() calls return the identical cached promise');

  const closeInfo = await mirror.closedWithin(650);
  const closedElapsed = performance.now() - t0;
  assert.equal(closeInfo.code, 1013, 'responsive controller closed with 1013, never 1006 terminate');
  assert.equal(closeInfo.reason, 'Bridge is shutting down');
  assert.ok(closedElapsed < 650, `responsive close took ${closedElapsed}ms (must precede 750ms terminate fallback)`);

  await withTimeout(closeP1, 2000, 'service.close()');
  assert.equal(service.close(), closeP1, 'close() after completion still returns the same promise');
  await service.close();

  const httpRes = await withTimeout(httpP, 2000, 'pending HTTP settle on close');
  assert.equal(httpRes.status, 200);
  assert.deepEqual(httpRes.json, {});

  const sdkRes = await withTimeout(sdkP, 2000, 'pending canUseTool settle on close');
  assert.equal(sdkRes.behavior, 'deny');
  if (sdkRes.behavior === 'deny') {
    assert.ok(sdkRes.message.trim().length > 0);
    assert.equal(sdkRes.interrupt, false);
    assert.equal(sdkRes.toolUseID, 'tu_close_sdk');
  }

  assert.equal(service.hasPhone(), false);
  assert.equal(service.getPendingCount(), 0);
  assert.equal(service.getSessionCount(), 0);
});

test('nonresponsive raw WS peer ignoring close handshake: server sends 1013 close frame promptly, waits ~750ms fallback before terminate, bounded close()', async (t) => {
  const { service, wsPort, pairToken } = await startBridge(t, {
    approvalTimeoutMs: 30_000,
    heartbeatTimeoutMs: 30_000,
  });

  const socket = net.createConnection({ host: '127.0.0.1', port: wsPort });
  t.after(() => socket.destroy());
  socket.setNoDelay(true);

  let rx = Buffer.alloc(0);
  let handshakeDone = false;
  const textFrames: Array<{ msg: Record<string, unknown>; at: number }> = [];
  const closeFrames: Array<{ code: number | null; reason: string; at: number }> = [];
  let socketClosed = false;
  let tcpCloseAt: number | null = null;
  let tcpEndAt: number | null = null;

  socket.on('data', (chunk: Buffer) => {
    const now = performance.now();
    rx = Buffer.concat([rx, chunk]);
    if (!handshakeDone) {
      const headerEnd = rx.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const headerText = rx.subarray(0, headerEnd).toString('latin1');
      assert.ok(headerText.startsWith('HTTP/1.1 101'), `expected 101 Switching Protocols, got ${headerText.split('\r\n')[0]}`);
      rx = rx.subarray(headerEnd + 4);
      handshakeDone = true;
    }

    let pos = 0;
    while (rx.length - pos >= 2) {
      const b0 = rx[pos]!;
      const b1 = rx[pos + 1]!;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = pos + 2;
      if (len === 126) {
        if (rx.length - pos < 4) break;
        len = rx.readUInt16BE(pos + 2);
        offset = pos + 4;
      } else if (len === 127) {
        if (rx.length - pos < 10) break;
        const big = rx.readBigUInt64BE(pos + 2);
        assert.ok(big <= BigInt(Number.MAX_SAFE_INTEGER));
        len = Number(big);
        offset = pos + 10;
      }
      let maskKey: Buffer | undefined;
      if (masked) {
        if (rx.length - offset < 4) break;
        maskKey = Buffer.from(rx.subarray(offset, offset + 4));
        offset += 4;
      }
      if (rx.length - offset < len) break;

      const payload = Buffer.from(rx.subarray(offset, offset + len));
      if (maskKey) {
        for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ maskKey[i % 4]!;
      }
      pos = offset + len;

      if (opcode === 0x1) {
        textFrames.push({ msg: JSON.parse(payload.toString('utf8')) as Record<string, unknown>, at: now });
      } else if (opcode === 0x8) {
        closeFrames.push({
          code: payload.length >= 2 ? payload.readUInt16BE(0) : null,
          reason: payload.subarray(2).toString('utf8'),
          at: now,
        });
        // Deliberately never send a close reply frame (nonresponsive peer for graceful close handshake).
      }
    }
    if (pos > 0) rx = rx.subarray(pos);
  });

  socket.on('end', () => {
    if (tcpEndAt === null) tcpEndAt = performance.now();
  });
  socket.on('error', () => {
    if (tcpEndAt === null) tcpEndAt = performance.now();
  });
  socket.once('close', () => {
    if (tcpEndAt === null) tcpEndAt = performance.now();
    tcpCloseAt = performance.now();
    socketClosed = true;
  });

  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', reject);
  });

  const key = randomBytes(16).toString('base64');
  socket.write(
    [
      `GET /?token=${encodeURIComponent(pairToken)} HTTP/1.1`,
      `Host: 127.0.0.1:${wsPort}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
      '',
      '',
    ].join('\r\n'),
  );

  await waitUntil(
    () => handshakeDone && textFrames.some((f) => f.msg.type === 'session_snapshot') && service.hasPhone(),
    3000,
  );

  const sdkPending = service.requestApproval({
    sessionId: 'raw-nonresponsive-s',
    toolName: 'Bash',
    toolInput: { command: 'ls -la' },
    mode: 'AGENT_SDK',
  });
  await waitUntil(() => textFrames.some((f) => f.msg.type === 'approval_required'), 3000);

  const t0 = performance.now();
  let closeSettled = false;
  let closeDoneAt: number | null = null;
  const closeP = service.close().then(() => {
    closeSettled = true;
    closeDoneAt = performance.now();
  });

  await waitUntil(() => closeFrames.length >= 1, 600);
  const firstClose = closeFrames[0]!;
  assert.equal(firstClose.code, 1013, 'server close frame carries status 1013');
  assert.equal(firstClose.reason, 'Bridge is shutting down');
  assert.ok(firstClose.at - t0 < 400, `close frame sent at ${(firstClose.at - t0).toFixed(1)}ms (expected prompt, <400ms)`);

  // Graceful close frame was delivered on the wire BEFORE transport teardown; peer socket still open.
  assert.equal(socketClosed, false, 'TCP must still be open when close frame arrives');
  assert.equal(closeSettled, false, 'close() must await graceful window, not resolve on close-frame write');

  // Halfway through the 750ms graceful window the server must NOT have terminated us yet.
  const targetMs = t0 + 300;
  const remainingTo300 = targetMs - performance.now();
  if (remainingTo300 > 0) await sleep(remainingTo300);
  assert.equal(socketClosed, false, 'server must not terminate nonresponsive peer before 750ms fallback');
  assert.equal(tcpCloseAt, null);
  assert.equal(closeSettled, false);
  assert.equal(closeFrames.length, 1);

  await withTimeout(closeP, 2200, 'service.close() bounded with nonresponsive peer');
  const closeDuration = closeDoneAt! - t0;
  assert.ok(closeDuration >= 700, `close() finished in ${closeDuration.toFixed(1)}ms (<700ms suggests early terminate)`);
  assert.ok(closeDuration < 2000, `close() exceeded bounded fallback window (${closeDuration.toFixed(1)}ms)`);

  await waitUntil(() => socketClosed, 1500);
  assert.ok(tcpCloseAt! - t0 >= 700, `TCP closed too early (${(tcpCloseAt! - t0).toFixed(1)}ms)`);
  assert.ok(tcpCloseAt! - t0 < 2000, `TCP did not close within bounded window (${(tcpCloseAt! - t0).toFixed(1)}ms)`);
  assert.ok(tcpCloseAt! > firstClose.at, '1013 close frame arrived on wire strictly before transport terminate');
  assert.equal(closeFrames.length, 1, 'terminate path does not emit a second close frame');

  const outcome = await withTimeout(sdkPending, 1000, 'pending approval settled on close');
  assert.equal(outcome.decision, 'DENY');
  assert.equal(outcome.interrupt, false);
});

test('downstream app heartbeat defaults match Android 15s/45s (3x); scaled beats are strict envelope, feed lastInboundAtMs, and never touch reducer cards/state', async (t) => {
  const defaultsService = new BridgeService({ logger: silentLogger });
  try {
    assert.equal(defaultsService.heartbeatIntervalMs, 15_000);
    assert.equal(defaultsService.heartbeatTimeoutMs, 45_000);
    assert.equal(defaultsService.heartbeatIntervalMs, ANDROID_HEARTBEAT_INTERVAL_MS);
    assert.equal(defaultsService.heartbeatTimeoutMs, ANDROID_INBOUND_WATCHDOG_TIMEOUT_MS);
    assert.equal(ANDROID_INBOUND_WATCHDOG_TIMEOUT_MS, 3 * ANDROID_HEARTBEAT_INTERVAL_MS);
  } finally {
    await defaultsService.close();
  }

  // Scaled 80ms downstream interval with generous bridge-side app deadline so test stays under bridge expiry.
  const { service, wsPort, pairToken } = await startBridge(t, {
    heartbeatIntervalMs: 80,
    heartbeatTimeoutMs: 2000,
  });
  const mirror = await AndroidPhoneMirror.connect(wsPort, pairToken);
  t.after(() => mirror.ws.close());

  const upstream = setInterval(() => {
    if (mirror.ws.readyState === mirror.ws.OPEN) {
      mirror.sendRaw({ type: 'heartbeat', sessionId: '*', timestamp: Date.now() });
    }
  }, 60);
  t.after(() => clearInterval(upstream));

  // Enqueue a pending card before beats so we verify ServerHeartbeat never mutates pending/submitted/state.
  const pendingP = service.requestApproval({
    sessionId: 'hb-mirror-card-s',
    toolName: 'Bash',
    toolInput: { command: 'echo while-beats' },
    mode: 'AGENT_SDK',
  });
  await waitUntil(() => mirror.state.pendingApprovals.length === 1, 3000);
  const cardId = mirror.state.pendingApprovals[0]!.requestId;

  await waitUntil(() => mirror.events.filter((e) => e.kind === 'ServerHeartbeat').length >= 4, 3000);
  await sleep(50);

  assert.equal(mirror.state.connected, true);
  assert.equal(mirror.closeInfo, null);
  assert.equal(mirror.state.pendingApprovals.length, 1);
  assert.equal(mirror.state.pendingApprovals[0]!.requestId, cardId);
  assert.equal(mirror.state.submittedRequestIds.size, 0);
  assert.equal(service.getSession('hb-mirror-card-s')?.state, 'APPROVAL_NEEDED');
  assert.equal(mirror.sessionState('hb-mirror-card-s')?.state, 'APPROVAL_NEEDED');
  assert.ok(Date.now() - mirror.lastInboundAtMs < 400, 'lastInboundAtMs refreshed by inbound downstream beats');

  const beats = mirror.rawMessages.filter((m) => m.type === 'heartbeat');
  assert.ok(beats.length >= 4);
  assert.equal(mirror.events.filter((e) => e.kind === 'ServerHeartbeat').length, beats.length);

  for (const beat of beats) {
    heartbeatPacketSchema.parse(beat);
    assert.deepEqual(Object.keys(beat).sort(), ['sessionId', 'timestamp', 'type']);
    assert.equal(beat.sessionId, '*');
    assert.equal(typeof beat.timestamp, 'number');
    assert.ok(Number.isInteger(beat.timestamp) && Number(beat.timestamp) >= 0);
    assert.deepEqual(parseDownstreamAndroid(JSON.stringify(beat)), { kind: 'ServerHeartbeat' });

    // Android codec rejects any deviation from strict heartbeat envelope.
    assert.equal(parseDownstreamAndroid(JSON.stringify({ ...beat, sessionId: 'hb-mirror-card-s' })), null);
    assert.equal(parseDownstreamAndroid(JSON.stringify({ ...beat, extra: 1 })), null);
    assert.equal(parseDownstreamAndroid(JSON.stringify({ ...beat, timestamp: -1 })), null);
    assert.equal(parseDownstreamAndroid(JSON.stringify({ ...beat, timestamp: 1.25 })), null);
    assert.equal(parseDownstreamAndroid(JSON.stringify({ ...beat, timestamp: 'now' })), null);
    const { timestamp: _omit, ...noTs } = beat;
    assert.equal(parseDownstreamAndroid(JSON.stringify(noTs)), null);
  }

  // Phone-side watchdog math (monoMs() - lastInboundAtMs >= 45_000) with real 15s/45s constants.
  const base = 1_000_000;
  assert.equal(base + 44_999 - base >= ANDROID_INBOUND_WATCHDOG_TIMEOUT_MS, false);
  assert.equal(base + 45_000 - base >= ANDROID_INBOUND_WATCHDOG_TIMEOUT_MS, true);

  // Clean settlement while heartbeats continue.
  assert.equal(mirror.tapApprove(), true);
  const out = await pendingP;
  assert.equal(out.decision, 'APPROVE');
  await waitUntil(() => mirror.dismissEvents().length === 1 && mirror.state.pendingApprovals.length === 0, 3000);
  assert.equal(mirror.dismissEvents()[0]!.requestId, cardId);
  assertAllFramesValid(mirror);
});

test('WS protocol ping/pong activity does NOT refresh Android message-level lastInboundAtMs or count as app heartbeat', async (t) => {
  const { service, wsPort, pairToken } = await startBridge(t, {
    heartbeatIntervalMs: 10_000, // no downstream app heartbeats during this ~400ms window
    heartbeatTimeoutMs: 600, // server WS ping interval clamps to 300ms and lastPingAt=0 pings on first tick
  });
  const mirror = await AndroidPhoneMirror.connect(wsPort, pairToken);
  t.after(() => mirror.ws.close());

  let wsPingCount = 0;
  mirror.ws.on('ping', () => {
    wsPingCount++;
  });

  const inboundAfterSnapshot = mirror.lastInboundAtMs;
  // Keep bridge-side upstream liveness happy so bridge does not terminate the socket during this test.
  const upstream = setInterval(() => {
    if (mirror.ws.readyState === mirror.ws.OPEN) {
      mirror.sendRaw({ type: 'heartbeat', sessionId: '*', timestamp: Date.now() });
    }
  }, 120);
  t.after(() => clearInterval(upstream));

  await waitUntil(() => wsPingCount >= 1, 1500);
  assert.equal(mirror.closeInfo, null);
  assert.equal(service.hasPhone(), true);
  assert.equal(mirror.lastInboundAtMs, inboundAfterSnapshot, 'protocol ping/pong must not refresh onMessage lastInboundAtMs');
  assert.equal(mirror.countRawType('heartbeat'), 0, 'no downstream app heartbeat was received');
  assert.equal(mirror.events.some((e) => e.kind === 'ServerHeartbeat'), false);
  assertAllFramesValid(mirror);
});
