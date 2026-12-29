import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SUPPORTED_HOOK_EVENTS } from '../src/schemas.js';
import { connectPhone, hookBaseBody, postHook, startBridge } from './helpers.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const hooksJsonPath = path.join(repoRoot, 'plugin', 'hooks', 'hooks.json');

interface HttpHookSpec {
  type: string;
  url: string;
  headers?: Record<string, string>;
}

interface HookMatcherSpec {
  hooks: HttpHookSpec[];
}

function validPayload(event: string, sessionId: string): Record<string, unknown> {
  const body = hookBaseBody(sessionId, event);
  if (['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'PermissionDenied'].includes(event)) {
    body.tool_name = 'Bash';
    body.tool_input = { command: 'echo hi' };
  }
  if (event === 'PostToolUseFailure') body.error = 'exit code 1';
  if (event === 'PermissionDenied') body.reason = 'policy denied';
  if (event === 'UserPromptSubmit') body.prompt = 'plugin config prompt';
  if (event === 'FileChanged') body.file_path = '/repo/src/index.ts';
  if (event === 'CwdChanged') {
    body.old_cwd = '/repo/old-dir';
    body.new_cwd = '/repo/new-dir';
  }
  if (event === 'QueryEnd') body.reason = 'end_turn';
  if (event === 'StopFailure') body.error = 'rate_limit';
  if (event === 'SessionStart') body.source = 'startup';
  return body;
}

function configuredHttpHooks(): Array<{ event: string; pathname: string; spec: HttpHookSpec }> {
  const raw = JSON.parse(readFileSync(hooksJsonPath, 'utf8')) as {
    hooks: Record<string, HookMatcherSpec[]>;
  };
  assert.ok(raw.hooks && typeof raw.hooks === 'object');

  const entries: Array<{ event: string; pathname: string; spec: HttpHookSpec }> = [];
  for (const [event, matchers] of Object.entries(raw.hooks)) {
    assert.ok(Array.isArray(matchers) && matchers.length > 0, `${event} has hook matchers`);
    for (const matcher of matchers) {
      for (const spec of matcher.hooks) {
        if (spec.type !== 'http') continue;
        const url = new URL(spec.url);
        assert.equal(spec.headers?.Authorization, 'Bearer ${POCKET_QODER_TOKEN}');
        entries.push({ event, pathname: url.pathname, spec });
      }
    }
  }
  return entries;
}

test('every HTTP event in plugin/hooks/hooks.json is supported by bridge schemas and serviced with 200', async (t) => {
  const entries = configuredHttpHooks();
  assert.ok(entries.length >= 18, `expected plugin HTTP hooks, got ${entries.length}`);

  const pluginEvents = [...new Set(entries.map((e) => e.event))].sort();
  assert.deepEqual(pluginEvents, [...SUPPORTED_HOOK_EVENTS].sort());

  const { hookPort, hookToken } = await startBridge(t);

  // Pass 1: offline (no phone connected) — every configured URL must return 200, never 404 or 400.
  for (const { event, pathname } of entries) {
    assert.equal(pathname, `/hooks/${event}`, `${event} configured URL path`);
    const res = await postHook(hookPort, event, validPayload(event, `offline-${event}`), {
      token: hookToken,
      pathOverride: pathname,
    });
    assert.equal(res.status, 200, `${event} offline status (body=${res.text})`);
    assert.deepEqual(res.json, {});
  }
});

test('every HTTP event in plugin/hooks/hooks.json is serviced with 200 with a phone connected', async (t) => {
  const entries = configuredHttpHooks();
  const { wsPort, hookPort, hookToken, pairToken } = await startBridge(t, { approvalTimeoutMs: 60_000 });
  const phone = await connectPhone(wsPort, pairToken);

  for (const [index, { event, pathname }] of entries.entries()) {
    const sessionId = `online-${index}-${event}`;
    const body = validPayload(event, sessionId);

    if (event === 'PermissionRequest') {
      const pending = postHook(hookPort, event, body, { token: hookToken, pathOverride: pathname });
      const req = await phone.waitFor((m) => m.type === 'approval_required' && m.sessionId === sessionId);
      phone.send({
        type: 'approval_decision',
        sessionId,
        requestId: req.requestId,
        timestamp: Date.now(),
        decision: 'APPROVE',
      });
      const res = await pending;
      assert.equal(res.status, 200, `${event} online status (body=${res.text})`);
      assert.deepEqual(res.json, {
        hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
      });
    } else {
      const res = await postHook(hookPort, event, body, { token: hookToken, pathOverride: pathname });
      assert.equal(res.status, 200, `${event} online status (body=${res.text})`);
      assert.notEqual(res.status, 404);
    }
  }

  phone.close();
});
