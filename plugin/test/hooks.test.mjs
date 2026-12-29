import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pluginRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const hooksPath = path.join(pluginRoot, "hooks", "hooks.json");

const EXPECTED_EVENTS = [
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PermissionDenied",
  "PostToolUse",
  "PostToolUseFailure",
  "SubagentStart",
  "SubagentStop",
  "TaskCreated",
  "TaskCompleted",
  "Notification",
  "Stop",
  "StopFailure",
  "SessionStart",
  "SessionEnd",
  "QueryEnd",
  "FileChanged",
  "CwdChanged"
];

// Event names listed in the official Hooks reference event-overview table (29 events).
const OFFICIAL_CLI_HOOK_EVENTS = new Set([
  "ConfigChange",
  "CwdChanged",
  "Elicitation",
  "ElicitationResult",
  "FileChanged",
  "InstructionsLoaded",
  "Notification",
  "PermissionDenied",
  "PermissionRequest",
  "PostCompact",
  "PostModelSwitch",
  "PostToolUse",
  "PostToolUseFailure",
  "PreCompact",
  "PreModelSwitch",
  "PreToolUse",
  "QueryEnd",
  "SessionEnd",
  "SessionStart",
  "Stop",
  "StopFailure",
  "SubagentStart",
  "SubagentStop",
  "TaskCompleted",
  "TaskCreated",
  "TeammateIdle",
  "UserPromptSubmit",
  "WorktreeCreate",
  "WorktreeRemove"
]);

const ALLOWED_ENTRY_KEYS = ["allowedEnvVars", "headers", "timeout", "type", "url"];
const BRIDGE_DEFAULT_SAFETY_TIMEOUT_SECONDS = 120;
const ENV_VAR_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function loadHooks() {
  const raw = fs.readFileSync(hooksPath, "utf8");
  assert.notEqual(raw.charCodeAt(0), 0xfeff, "hooks.json must not contain a UTF-8 BOM");
  return { raw, doc: JSON.parse(raw) };
}

test("hooks.json uses top-level { hooks: ... } wrapper with exactly the 18 Mode A events", () => {
  const { doc } = loadHooks();
  assert.ok(isPlainObject(doc), "hooks.json root must be an object");
  assert.deepEqual(Object.keys(doc), ["hooks"], "root must contain only the outer 'hooks' key");
  assert.ok(isPlainObject(doc.hooks), "'hooks' value must be an object keyed by event name");

  assert.deepEqual([...Object.keys(doc.hooks)].sort(), [...EXPECTED_EVENTS].sort());
  for (const eventName of Object.keys(doc.hooks)) {
    assert.ok(OFFICIAL_CLI_HOOK_EVENTS.has(eventName), `unsupported hook event: ${eventName}`);
  }
});

test("every event has one matcher-free, non-async group with one HTTP hook entry", () => {
  const { doc } = loadHooks();

  for (const [eventName, groups] of Object.entries(doc.hooks)) {
    assert.ok(Array.isArray(groups) && groups.length === 1, `${eventName} must have exactly one group`);
    const group = groups[0];
    assert.ok(isPlainObject(group), `${eventName} group must be an object`);
    assert.deepEqual(
      Object.keys(group),
      ["hooks"],
      `${eventName} group must omit matcher, async, sequential, and other group flags`
    );
    assert.ok(Array.isArray(group.hooks) && group.hooks.length === 1, `${eventName} must have one entry`);

    const entry = group.hooks[0];
    assert.ok(isPlainObject(entry), `${eventName} entry must be an object`);
    assert.deepEqual(
      Object.keys(entry).sort(),
      ALLOWED_ENTRY_KEYS,
      `${eventName} entry must only have type, url, headers, allowedEnvVars, timeout (no async/command/etc.)`
    );
    assert.equal(entry.type, "http", `${eventName} must be type http`);
  }
});

test("every hook posts to its own explicit loopback 127.0.0.1:8788 /hooks/<Event> URL", () => {
  const { doc } = loadHooks();
  const urls = [];

  for (const [eventName, groups] of Object.entries(doc.hooks)) {
    const entry = groups[0].hooks[0];
    const expectedUrl = `http://127.0.0.1:8788/hooks/${eventName}`;
    assert.equal(entry.url, expectedUrl, `${eventName} url mismatch`);

    const parsed = new URL(entry.url);
    assert.equal(parsed.protocol, "http:");
    assert.equal(parsed.hostname, "127.0.0.1");
    assert.equal(parsed.port, "8788");
    assert.equal(parsed.pathname, `/hooks/${eventName}`);
    assert.equal(parsed.search, "");
    assert.equal(parsed.hash, "");
    assert.equal(parsed.username, "");
    assert.equal(parsed.password, "");
    assert.ok(!entry.url.includes("$"), `${eventName} url must not interpolate env vars`);

    urls.push(entry.url);
  }

  assert.equal(new Set(urls).size, EXPECTED_EVENTS.length, "hook URLs must be unique per event");
});

test("Authorization header and allowedEnvVars match token contract with valid env references", () => {
  const { doc, raw } = loadHooks();

  for (const [eventName, groups] of Object.entries(doc.hooks)) {
    const entry = groups[0].hooks[0];

    assert.ok(isPlainObject(entry.headers), `${eventName} headers must be an object`);
    assert.deepEqual(entry.headers, {
      Authorization: "Bearer ${POCKET_QODER_TOKEN}"
    });

    assert.ok(Array.isArray(entry.allowedEnvVars), `${eventName} allowedEnvVars must be an array`);
    assert.deepEqual(entry.allowedEnvVars, ["POCKET_QODER_TOKEN"]);

    const referencedVars = [];
    for (const value of Object.values(entry.headers)) {
      assert.equal(typeof value, "string");
      for (const m of value.matchAll(/\$\{([^}]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g)) {
        referencedVars.push(m[1] ?? m[2]);
      }
    }
    assert.deepEqual(referencedVars, ["POCKET_QODER_TOKEN"], `${eventName} must reference token once`);

    for (const varName of referencedVars) {
      assert.match(varName, ENV_VAR_NAME_PATTERN, `${eventName} env var must be UPPER_SNAKE_CASE per CLI docs`);
      assert.ok(entry.allowedEnvVars.includes(varName), `${eventName} references ${varName} not in allowedEnvVars`);
    }
  }

  assert.ok(
    !/Bearer\s+(?!\$\{POCKET_QODER_TOKEN\})[A-Za-z0-9_.-]{8,}/.test(raw),
    "hooks.json must not hardcode a literal bearer token"
  );
});

test("timeouts are positive integer seconds: PermissionRequest 600s sync, observational hooks short bounded", () => {
  const { doc } = loadHooks();

  for (const [eventName, groups] of Object.entries(doc.hooks)) {
    const entry = groups[0].hooks[0];
    assert.equal(typeof entry.timeout, "number", `${eventName} timeout must be a number, not string`);
    assert.ok(Number.isInteger(entry.timeout) && entry.timeout > 0, `${eventName} timeout must be positive integer`);

    if (eventName === "PermissionRequest") {
      assert.equal(entry.timeout, 600, "PermissionRequest timeout must be 600s");
      assert.ok(
        entry.timeout > BRIDGE_DEFAULT_SAFETY_TIMEOUT_SECONDS,
        "CLI PermissionRequest timeout must exceed bridge 120s approval safety timeout"
      );
      assert.notEqual(entry.async, true, "PermissionRequest must stay synchronous");
    } else {
      assert.ok(
        entry.timeout >= 1 && entry.timeout <= 15,
        `${eventName} observational timeout must be short and bounded (<=15s, QueryEnd shared-wait ceiling)`
      );
    }
  }

  assert.equal(doc.hooks.QueryEnd[0].hooks[0].timeout, 5, "QueryEnd uses 5s shared default wait ceiling");
  assert.equal(doc.hooks.FileChanged[0].hooks[0].timeout, 5);
  assert.equal(doc.hooks.CwdChanged[0].hooks[0].timeout, 5);
});
