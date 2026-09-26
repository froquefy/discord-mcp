import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Collection } from "discord.js";
import { discord } from "../src/client.js";
import moderation from "../src/tools/moderation.js";

const GUILD = "111111111111111111";
const EXECUTOR = "222222222222222222";
const TARGET = "333333333333333333";
const CHANNEL = "444444444444444444";
const ENTRY_NEW = "555555555555555556";
const ENTRY_OLD = "555555555555555555";

afterEach(() => mock.restoreAll());

function entry(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    action: 24,
    executor: { tag: "mod#0" },
    executorId: EXECUTOR,
    targetId: TARGET,
    reason: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    changes: [],
    extra: null,
    ...overrides,
  };
}

function stubAuditLog(entries: ReturnType<typeof entry>[]) {
  const calls: Record<string, unknown>[] = [];
  mock.method(
    discord.guilds,
    "fetch",
    async () =>
      ({
        id: GUILD,
        fetchAuditLogs: async (options: Record<string, unknown>) => {
          calls.push(options);
          return { entries: new Collection(entries.map((e) => [e.id, e])) };
        },
      }) as never,
  );
  return calls;
}

const run = (args: Record<string, unknown>) =>
  moderation.handlers.get("discord_get_audit_log")!({ guild_id: GUILD, ...args });

test("get_audit_log forwards the executor filter and the before cursor", async () => {
  const calls = stubAuditLog([]);
  await run({ user_id: EXECUTOR, before: ENTRY_OLD, action_type: 22, limit: 10 });
  assert.deepEqual(calls[0], { limit: 10, type: 22, user: EXECUTOR, before: ENTRY_OLD });

  await run({});
  assert.equal(calls[1].user, undefined);
  assert.equal(calls[1].before, undefined);
});

test("get_audit_log returns ids, compact changes and flattened extra", async () => {
  stubAuditLog([
    entry(ENTRY_NEW, {
      reason: "cleanup",
      changes: [
        { key: "nick", old: "before", new: "after" },
        { key: "$add", new: [{ id: "1", name: "Mods" }] },
        { key: "topic", old: "x".repeat(1000) },
      ],
      extra: { channel: { id: CHANNEL, name: "general" }, count: 3 },
    }),
    entry(ENTRY_OLD, {
      executor: null,
      executorId: null,
      targetId: null,
      extra: { id: TARGET, name: "Role", type: "0" },
    }),
  ]);
  const res = await run({});
  const [first, second] = (res.structuredContent as { entries: Record<string, unknown>[] }).entries;

  assert.equal(first.executorId, EXECUTOR);
  assert.equal(first.targetId, TARGET);
  assert.equal(first.target, TARGET, "target keeps its old meaning");
  assert.equal(first.reason, "cleanup");
  const changes = first.changes as { key: string; old?: string; new?: string }[];
  assert.deepEqual(changes[0], { key: "nick", old: "before", new: "after" });
  assert.deepEqual(changes[1], { key: "$add", new: '[{"id":"1","name":"Mods"}]' });
  assert.ok(!("old" in changes[1]), "absent sides stay absent");
  assert.ok(changes[2].old!.length <= 300 && changes[2].old!.endsWith("…"), "long values capped");
  assert.deepEqual(first.extra, { channelId: CHANNEL, count: 3 });

  assert.equal(second.executor, null);
  assert.equal(second.executorId, null);
  assert.deepEqual(second.changes, []);
  assert.deepEqual(second.extra, { id: TARGET, name: "Role", type: "role" });
});

test("get_audit_log returns a nextCursor only when the page is full", async () => {
  stubAuditLog([entry(ENTRY_NEW), entry(ENTRY_OLD)]);
  const full = await run({ limit: 2 });
  assert.equal((full.structuredContent as { nextCursor: unknown }).nextCursor, ENTRY_OLD);
  const partial = await run({ limit: 3 });
  assert.equal((partial.structuredContent as { nextCursor: unknown }).nextCursor, null);
});
