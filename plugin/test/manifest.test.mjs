import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pluginRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const manifestPath = path.join(pluginRoot, ".qoder-plugin", "plugin.json");

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJson(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  assert.notEqual(raw.charCodeAt(0), 0xfeff, `${filePath} must not start with a UTF-8 BOM`);
  return JSON.parse(raw);
}

test("manifest lives at .qoder-plugin/plugin.json, not plugin root, and is valid JSON object", () => {
  assert.ok(fs.existsSync(manifestPath), "missing .qoder-plugin/plugin.json");
  assert.ok(!fs.existsSync(path.join(pluginRoot, "plugin.json")), "manifest must not be placed in plugin root");
  const manifest = readJson(manifestPath);
  assert.ok(isPlainObject(manifest), "plugin.json must be a JSON object");
});

test("manifest declares stable pocket-qoder metadata and hooks reference", () => {
  const manifest = readJson(manifestPath);

  assert.equal(manifest.name, "pocket-qoder");
  assert.match(manifest.name, /^[a-z][a-z0-9-]*$/, "plugin name should be kebab-case");
  assert.equal(manifest.version, "0.1.0");
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.equal(manifest.hooks, "./hooks/hooks.json");

  if (manifest.displayName !== undefined) {
    assert.equal(typeof manifest.displayName, "string");
    assert.ok(manifest.displayName.trim().length > 0);
  }
  if (manifest.description !== undefined) {
    assert.equal(typeof manifest.description, "string");
    assert.ok(manifest.description.trim().length > 0);
  }
  if (manifest.keywords !== undefined) {
    assert.ok(Array.isArray(manifest.keywords));
    for (const k of manifest.keywords) assert.equal(typeof k, "string");
  }
});

test("declared hooks path stays inside plugin root and resolves to hooks/hooks.json", () => {
  const manifest = readJson(manifestPath);
  const resolved = path.resolve(pluginRoot, manifest.hooks);
  const rel = path.relative(pluginRoot, resolved);

  assert.ok(!rel.startsWith("..") && !path.isAbsolute(rel), "hooks path escapes plugin root");
  assert.equal(rel, path.join("hooks", "hooks.json"));
  assert.ok(fs.existsSync(resolved), "referenced hooks/hooks.json does not exist");

  const hooksDoc = readJson(resolved);
  assert.ok(isPlainObject(hooksDoc) && isPlainObject(hooksDoc.hooks), "hooks file must parse to { hooks: { ... } }");
});

test("plugin bundles README covering required operator topics and no secret files", () => {
  const readmePath = path.join(pluginRoot, "README.md");
  assert.ok(fs.existsSync(readmePath), "plugin/README.md is required");
  const readme = fs.readFileSync(readmePath, "utf8");
  assert.ok(readme.length > 1000, "README should be substantive");

  for (const requiredTopic of [
    "POCKET_QODER_TOKEN",
    "allowedHttpHookUrls",
    "qodercli",
    "--plugin-dir",
    "plugins validate",
    "reload",
    "headlessFastMode",
    "PermissionRequest",
    "PermissionDenied",
    "QueryEnd",
    "FileChanged",
    "CwdChanged",
    "watchPaths",
    "supportsSessionAllow",
    "addRules",
    "Tailscale",
    "120",
    "600"
  ]) {
    assert.ok(readme.includes(requiredTopic), `README is missing required topic: ${requiredTopic}`);
  }

  const forbiddenFiles = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === ".env" || /\.(pem|key|p12)$/i.test(entry.name)) forbiddenFiles.push(full);
    }
  };
  walk(pluginRoot);
  assert.deepEqual(forbiddenFiles, [], "plugin must not bundle credential or key files");
});
