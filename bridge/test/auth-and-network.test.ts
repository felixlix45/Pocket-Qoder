import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { NetworkInterfaceInfo } from 'node:os';
import test from 'node:test';
import { BridgeService } from '../src/service.js';
import {
  buildPairingUri,
  buildWebSocketUrl,
  resolveAdvertisedHost,
  validateAdvertisedHost,
} from '../src/network.js';
import { generateToken, timingSafeTokenEqual } from '../src/auth.js';
import {
  connectPhone,
  hookBaseBody,
  PhoneClient,
  postHook,
  sleep,
  startBridge,
  waitUntil,
} from './helpers.js';

function iface(address: string, internal = false, family: 'IPv4' | 'IPv6' = 'IPv4'): NetworkInterfaceInfo {
  return {
    address,
    netmask: '255.255.255.0',
    family,
    mac: '00:11:22:33:44:55',
    internal,
    cidr: `${address}/24`,
  } as NetworkInterfaceInfo;
}

test('tokens are random and compared timing-safely', () => {
  const a = generateToken();
  const b = generateToken();
  assert.notEqual(a, b);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(timingSafeTokenEqual(a, a), true);
  assert.equal(timingSafeTokenEqual(`${a}00`, a), false);
  assert.equal(timingSafeTokenEqual(a.slice(0, -1), a), false);
  assert.equal(timingSafeTokenEqual(a.toUpperCase(), a), false);
  assert.equal(timingSafeTokenEqual(undefined, a), false);
  assert.equal(timingSafeTokenEqual('', a), false);
});

test('hook host must bind loopback only and tokens must be non-trivial', () => {
  assert.throws(() => new BridgeService({ hookHost: '0.0.0.0' }), /loopback/i);
  assert.throws(() => new BridgeService({ hookHost: '192.168.1.20' }), /loopback/i);
  assert.throws(() => new BridgeService({ hookToken: 'short' }), /16/);
  assert.throws(() => new BridgeService({ pairToken: '' }), /16/);

  const s = new BridgeService({
    hookToken: 'h'.repeat(32),
    pairToken: 'p'.repeat(32),
    logger: { info() {}, warn() {}, error() {} },
  });
  assert.notEqual(s.hookToken, s.pairToken);
  return s.close();
});

test('HTTP hook auth: bearer token required, cross-token rejected, Origin rejected', async (t) => {
  const { hookPort, hookToken, pairToken } = await startBridge(t);
  const body = hookBaseBody('auth-http-s1', 'SessionStart');

  const noToken = await postHook(hookPort, 'SessionStart', body);
  assert.equal(noToken.status, 401);

  const wrongToken = await postHook(hookPort, 'SessionStart', body, { token: randomBytes(32).toString('hex') });
  assert.equal(wrongToken.status, 401);

  const crossToken = await postHook(hookPort, 'SessionStart', body, { token: pairToken });
  assert.equal(crossToken.status, 401);

  const malformedScheme = await postHook(hookPort, 'SessionStart', body, {
    token: null,
    headers: { authorization: hookToken },
  });
  assert.equal(malformedScheme.status, 401);

  const originPost = await postHook(hookPort, 'SessionStart', body, {
    token: hookToken,
    headers: { origin: 'http://evil.local' },
  });
  assert.equal(originPost.status, 403);

  const valid = await postHook(hookPort, 'SessionStart', body, { token: hookToken });
  assert.equal(valid.status, 200);
  assert.deepEqual(valid.json, {});
});

test('WS auth: bad/missing/cross tokens and Origin rejected without snapshot or controller state', async (t) => {
  const { service, wsPort, hookToken, pairToken } = await startBridge(t);

  const missing = new PhoneClient(wsPort, null);
  const missingClose = await missing.closedWithin(2000);
  assert.equal(missingClose.code, 4401);
  assert.equal(missing.messages.length, 0);

  const bad = new PhoneClient(wsPort, 'wrong-token-123456');
  assert.equal((await bad.closedWithin(2000)).code, 4401);

  const cross = new PhoneClient(wsPort, hookToken);
  assert.equal((await cross.closedWithin(2000)).code, 4401);

  const originBrowser = new PhoneClient(wsPort, pairToken, { origin: 'https://evil.example.com' });
  assert.equal((await originBrowser.closedWithin(2000)).code, 4403);

  const originNull = new PhoneClient(wsPort, pairToken, { origin: 'null' });
  assert.equal((await originNull.closedWithin(2000)).code, 4403);

  assert.equal(service.hasPhone(), false);
  assert.equal(missing.messages.length, 0);
  assert.equal(bad.messages.length, 0);
  assert.equal(cross.messages.length, 0);
  assert.equal(originBrowser.messages.length, 0);

  // Service still works for legitimate controller afterwards.
  const good = await connectPhone(wsPort, pairToken);
  assert.equal(service.hasPhone(), true);
  assert.equal(good.messages[0]?.type, 'session_snapshot');
  good.close();
  await good.closedWithin(2000);
});

test('one controlling phone: second rejected with 4409, first keeps working, reconnect after close works', async (t) => {
  const { service, wsPort, hookPort, hookToken, pairToken } = await startBridge(t);
  const phone1 = await connectPhone(wsPort, pairToken);
  assert.equal(service.hasPhone(), true);

  const phone2 = new PhoneClient(wsPort, pairToken);
  const secondClose = await phone2.closedWithin(2000);
  assert.equal(secondClose.code, 4409);
  assert.equal(phone2.countType('session_snapshot'), 0);

  assert.equal(phone1.closeInfo, null);
  assert.equal(service.hasPhone(), true);

  // Approval goes to phone1, never to rejected phone2.
  const approvalPromise = postHook(hookPort, 'PermissionRequest', {
    ...hookBaseBody('single-ctrl-s', 'PermissionRequest'),
    tool_name: 'Bash',
    tool_input: { command: 'npm test' },
  }, { token: hookToken });
  const reqPacket = await phone1.waitFor((m) => m.type === 'approval_required');
  await sleep(80);
  assert.equal(phone2.countType('approval_required'), 0);

  phone1.send({
    type: 'approval_decision',
    sessionId: reqPacket.sessionId,
    requestId: reqPacket.requestId,
    timestamp: Date.now(),
    decision: 'APPROVE',
  });
  const res = await approvalPromise;
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, {
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: { behavior: 'allow' },
    },
  });

  phone1.close();
  await phone1.closedWithin(2000);
  await waitUntil(() => !service.hasPhone(), 2000);

  const phone3 = await connectPhone(wsPort, pairToken);
  assert.equal(service.hasPhone(), true);
  assert.equal(phone3.countType('session_snapshot'), 1);
  phone3.close();
});

test('logger never receives raw hook or pair tokens during normal and error flows', async (t) => {
  const logs: string[] = [];
  const { service, hookPort, wsPort, hookToken, pairToken } = await startBridge(t, {
    approvalTimeoutMs: 300,
    logger: {
      info: (m) => logs.push(m),
      warn: (m) => logs.push(m),
      error: (m) => logs.push(m),
    },
  });

  const phone = await connectPhone(wsPort, pairToken);
  const badHttp = await postHook(hookPort, 'SessionStart', hookBaseBody('log-s', 'SessionStart'), { token: 'bad' });
  assert.equal(badHttp.status, 401);
  const badWs = new PhoneClient(wsPort, pairToken + 'x');
  await badWs.closedWithin(2000);

  // Pending HTTP approval that times out (exercises warn/info paths).
  const timeoutRes = await postHook(hookPort, 'PermissionRequest', {
    ...hookBaseBody('log-s2', 'PermissionRequest'),
    tool_name: 'Bash',
    tool_input: { command: 'echo hello' },
  }, { token: hookToken });
  assert.equal(timeoutRes.status, 200);
  assert.deepEqual(timeoutRes.json, {});

  phone.close();
  await phone.closedWithin(2000);
  await service.close();

  const joined = logs.join('\n');
  assert.ok(!joined.includes(hookToken), 'hook token leaked to logger');
  assert.ok(!joined.includes(pairToken), 'pair token leaked to logger');
});

test('multi-NIC advertisement filters virtual adapters and handles Tailscale, override, fallback', () => {
  const mixed = {
    'vEthernet (WSL)': [iface('172.25.32.1')],
    DockerNAT: [iface('172.17.0.1')],
    'VMware Network Adapter VMnet1': [iface('192.168.64.1')],
    Loopback: [iface('127.0.0.1', true)],
    'Tailscale': [iface('100.101.102.103')],
    'Wi-Fi': [iface('192.168.1.42'), iface('fe80::1234', false, 'IPv6')],
  };
  const picked = resolveAdvertisedHost({ interfaces: mixed });
  assert.equal(picked.host, '192.168.1.42');
  assert.equal(picked.kind, 'lan');

  const tailscaleOnlyLan = resolveAdvertisedHost({
    interfaces: {
      'vEthernet (WSL)': [iface('172.25.32.1')],
      Tailscale: [iface('100.64.12.9')],
      '10-net': [iface('10.0.0.15')],
    },
  });
  assert.equal(tailscaleOnlyLan.host, '100.64.12.9');
  assert.equal(tailscaleOnlyLan.kind, 'tailscale');

  const tenOnly = resolveAdvertisedHost({
    interfaces: {
      'vEthernet (Default Switch)': [iface('172.20.0.1')],
      'Local Area Connection': [iface('10.20.30.40')],
    },
  });
  assert.equal(tenOnly.host, '10.20.30.40');

  const fallback = resolveAdvertisedHost({
    interfaces: {
      'vEthernet (WSL)': [iface('172.25.32.1')],
      'Ethernet 2 (VirtualBox)': [iface('192.168.56.1')],
      Loopback: [iface('127.0.0.1', true)],
    },
  });
  assert.equal(fallback.host, '127.0.0.1');
  assert.equal(fallback.kind, 'loopback-fallback');
  assert.ok(fallback.warning && fallback.warning.length > 20);
  assert.match(fallback.warning, /adb reverse|--host/);

  const override = resolveAdvertisedHost({ overrideHost: 'desk.tail1234.ts.net', interfaces: mixed });
  assert.deepEqual(override, { host: 'desk.tail1234.ts.net', kind: 'override' });

  assert.throws(() => validateAdvertisedHost('evil.example.com/path?x=1'), /Invalid/);
  assert.throws(() => validateAdvertisedHost('a&b.com'), /Invalid/);
  assert.throws(() => validateAdvertisedHost('host:8787'), /Invalid/);
  assert.throws(() => validateAdvertisedHost('   '), /Invalid/);

  assert.equal(buildWebSocketUrl('::1', 8787), 'ws://[::1]:8787');
  assert.equal(
    buildPairingUri('192.168.1.42', 8787, 'tok123'),
    'pocketqoder://pair?url=ws://192.168.1.42:8787&token=tok123',
  );
});

test('--host override changes advertisement in pairing URI without changing 0.0.0.0 WS bind', async (t) => {
  const hookToken = 'h'.repeat(32);
  const pairToken = 'p'.repeat(32);
  const service = new BridgeService({
    host: 'my-desk.local',
    wsPort: 0,
    hookPort: 0,
    hookToken,
    pairToken,
    logger: { info() {}, warn() {}, error() {} },
  });
  t.after(() => service.close());
  await service.start();

  assert.equal(service.advertisedHost, 'my-desk.local');
  assert.equal(service.wsUrl, `ws://my-desk.local:${service.wsPort}`);
  assert.ok(service.pairingUri.includes(`url=ws://my-desk.local:${service.wsPort}`));
  assert.ok(service.pairingUri.includes(`token=${pairToken}`));

  // Phone on 127.0.0.1 can still connect because WS binds 0.0.0.0.
  const phone = await connectPhone(service.wsPort, pairToken);
  assert.equal(service.hasPhone(), true);
  phone.close();
});
