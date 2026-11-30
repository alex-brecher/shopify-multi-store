import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
const readJson = (rel) => JSON.parse(readFileSync(path.join(root, rel), "utf8"));
const plugin = readJson(".codex-plugin/plugin.json");
const pkg = readJson("package.json");

test("plugin manifest points mcpServers at a shipped file that is not .mcp.json", () => {
  assert.equal(typeof plugin.mcpServers, "string");
  assert.match(plugin.mcpServers, /^\.\//);
  assert.ok(!plugin.mcpServers.includes(".."));
  const rel = path.normalize(plugin.mcpServers);
  assert.notEqual(rel, ".mcp.json");
  assert.ok(existsSync(path.join(root, rel)), `${rel} must exist`);
  assert.ok(pkg.files.includes(rel), `${rel} must be in package.json files`);
  assert.ok(!pkg.files.includes(".mcp.json"), ".mcp.json must not ship in the npm package");
});

test("plugin MCP config defines only the local stdio server, with no gateway entry", () => {
  const raw = readFileSync(path.join(root, path.normalize(plugin.mcpServers)), "utf8");
  const config = JSON.parse(raw);
  assert.deepEqual(Object.keys(config.mcpServers), ["shopify-multi-store"]);
  const server = config.mcpServers["shopify-multi-store"];
  assert.equal(server.command, "node");
  assert.deepEqual(server.args, ["./dist/index.js"]);
  const forbidden = new Set(["url", "headers", "authorization"]);
  const walk = (value) => {
    if (Array.isArray(value)) return value.forEach(walk);
    if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        assert.ok(!forbidden.has(key.toLowerCase()), `unexpected key ${key}`);
        walk(child);
      }
    }
  };
  walk(config);
  assert.doesNotMatch(raw, /Bearer|AGENTSROOM|127\.0\.0\.1|localhost/i);
});

test(".mcp.json is git-ignored", () => {
  const lines = readFileSync(path.join(root, ".gitignore"), "utf8").split(/\r?\n/).map((l) => l.trim());
  assert.ok(lines.includes(".mcp.json") || lines.includes("/.mcp.json"));
});

test("plugin manifest version matches package.json", () => {
  assert.equal(plugin.version, pkg.version);
});
