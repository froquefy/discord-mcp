import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { selectModules, applyToolGates } from "../src/tools/index.js";

afterEach(() => {
  delete process.env.DISCORD_MCP_READ_ONLY;
  delete process.env.DISCORD_MCP_DISABLED_TOOLS;
});

const names = () =>
  applyToolGates(selectModules()).flatMap((m) => m.definitions.map((d) => d.name));

test("no gates set exposes every selected tool", () => {
  const all = selectModules().flatMap((m) => m.definitions.map((d) => d.name));
  assert.deepEqual(names(), all);
});

test("read-only mode keeps only readOnlyHint tools, in definitions and handlers alike", () => {
  process.env.DISCORD_MCP_READ_ONLY = "true";
  const gated = applyToolGates(selectModules());
  const exposed = gated.flatMap((m) => m.definitions);
  assert.ok(exposed.length > 0);
  assert.ok(exposed.every((d) => d.annotations?.readOnlyHint === true));
  assert.ok(exposed.some((d) => d.name === "discord_read_messages"));
  for (const mod of gated) {
    assert.deepEqual(
      [...mod.handlers.keys()].sort(),
      mod.definitions.map((d) => d.name).sort(),
      "a hidden tool must not stay callable",
    );
  }
  assert.ok(!exposed.some((d) => d.name === "discord_bulk_ban"));
  assert.ok(!exposed.some((d) => d.name === "discord_send_message"));
});

test("disabled tools are removed and the rest stay", () => {
  process.env.DISCORD_MCP_DISABLED_TOOLS = " discord_bulk_ban,discord_prune_members ";
  const exposed = names();
  assert.ok(!exposed.includes("discord_bulk_ban"));
  assert.ok(!exposed.includes("discord_prune_members"));
  assert.ok(exposed.includes("discord_ban_member"));
});

test("an unknown disabled tool name fails at startup", () => {
  process.env.DISCORD_MCP_DISABLED_TOOLS = "discord_bulk_bann";
  assert.throws(
    () => names(),
    /Invalid DISCORD_MCP_DISABLED_TOOLS: unknown tool\(s\) "discord_bulk_bann"/,
  );
});
