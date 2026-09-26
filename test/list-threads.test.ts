import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ZodError } from "zod";
import { ChannelType, Collection, DiscordAPIError } from "discord.js";
import { discord } from "../src/client.js";
import discovery from "../src/tools/discovery.js";

const GUILD = "111111111111111111";
const OTHER_GUILD = "222222222222222222";
const TEXT = "300000000000000001";
const FORUM = "300000000000000002";

afterEach(() => {
  mock.restoreAll();
  delete process.env.DISCORD_ALLOWED_GUILDS;
});

const listThreads = () => discovery.handlers.get("discord_list_threads")!;

/** A thread stub with the fields summarizeThread reads. */
function thread(id: string, parentId: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    name: `thread ${id.slice(-2)}`,
    parentId,
    type: ChannelType.PublicThread,
    archived: false,
    locked: false,
    messageCount: 4,
    memberCount: 2,
    createdAt: new Date(1_000),
    archivedAt: null,
    archiveTimestamp: null,
    appliedTags: [],
    ...extra,
  };
}

const archivedAt = (ms: number) => ({
  archived: true,
  archiveTimestamp: ms,
  archivedAt: new Date(ms),
});

type Page = { threads: ReturnType<typeof thread>[]; hasMore: boolean };

/** Stubs a guild with active threads and a parent channel whose archived pages are scripted. */
function stubThreads(options: {
  active: ReturnType<typeof thread>[];
  parentType?: ChannelType;
  parentGuild?: string;
  publicPage?: Page;
  privatePage?: Page | Error;
}) {
  const archiveCalls: Record<string, unknown>[] = [];
  const parent = {
    id: TEXT,
    name: "general",
    guildId: options.parentGuild ?? GUILD,
    type: options.parentType ?? ChannelType.GuildText,
    threads: {
      fetchArchived: async (opts: Record<string, unknown>) => {
        archiveCalls.push(opts);
        const page = opts.type === "private" ? options.privatePage : options.publicPage;
        if (page instanceof Error) throw page;
        const list = page?.threads ?? [];
        return {
          threads: new Collection(list.map((t) => [t.id, t])),
          hasMore: page?.hasMore ?? false,
        };
      },
    },
  };
  const guild = {
    id: GUILD,
    channels: {
      cache: new Collection([
        [TEXT, { name: "general" }],
        [FORUM, { name: "help" }],
      ]),
      fetchActiveThreads: async () => ({
        threads: new Collection(options.active.map((t) => [t.id, t])),
      }),
    },
  };
  mock.method(discord.guilds, "fetch", async () => guild as never);
  mock.method(discord.channels, "fetch", async () => parent as never);
  return archiveCalls;
}

test("list_threads lists active threads server-wide, newest first, with parent names", async () => {
  stubThreads({
    active: [
      thread("800000000000000001", TEXT),
      thread("800000000000000003", FORUM, { appliedTags: ["900000000000000001"] }),
      thread("800000000000000002", TEXT, { type: ChannelType.PrivateThread }),
    ],
  });
  const res = await listThreads()({ guild_id: GUILD, limit: 2 });
  assert.ok(!res.isError, res.content[0]?.text);
  const out = res.structuredContent as {
    threads: Record<string, unknown>[];
    active_total: number;
    has_more: boolean;
  };
  assert.equal(out.active_total, 3, "the total counts threads cut by limit");
  assert.deepEqual(out.threads[0], {
    id: "800000000000000003",
    name: "thread 03",
    parent_id: FORUM,
    parent_name: "help",
    type: "PublicThread",
    archived: false,
    locked: false,
    message_count: 4,
    member_count: 2,
    created_at: new Date(1_000).toISOString(),
    archive_timestamp: null,
    applied_tags: ["900000000000000001"],
  });
  assert.equal(out.threads[1].type, "PrivateThread");
  assert.equal(out.threads.length, 2);
  assert.equal(out.has_more, false);
});

test("list_threads filters active threads by parent and merges archived pages", async () => {
  const calls = stubThreads({
    active: [thread("800000000000000001", TEXT), thread("800000000000000002", FORUM)],
    publicPage: {
      threads: [
        thread("800000000000000010", TEXT, archivedAt(5_000)),
        thread("800000000000000011", TEXT, archivedAt(3_000)),
      ],
      hasMore: false,
    },
    privatePage: {
      threads: [
        thread("800000000000000012", TEXT, {
          ...archivedAt(4_000),
          type: ChannelType.PrivateThread,
        }),
      ],
      hasMore: false,
    },
  });
  const res = await listThreads()({
    guild_id: GUILD,
    channel_id: TEXT,
    include_archived: true,
    limit: 2,
  });
  const out = res.structuredContent as {
    threads: { id: string }[];
    has_more: boolean;
    next_before: string | null;
    private_archived_skipped: boolean;
  };
  assert.deepEqual(
    out.threads.map((t) => t.id),
    ["800000000000000001", "800000000000000010", "800000000000000012"],
    "the other parent's active thread is filtered out; archived pages merge by archive time",
  );
  assert.equal(out.has_more, true, "a third archived thread did not fit the page");
  assert.equal(out.next_before, new Date(4_000).toISOString());
  assert.equal(out.private_archived_skipped, false);
  assert.deepEqual(
    calls.map((c) => [c.type, c.fetchAll ?? false, c.limit]),
    [
      ["public", false, 2],
      ["private", true, 2],
    ],
  );

  // The next page omits active threads and forwards the cursor.
  const next = await listThreads()({
    guild_id: GUILD,
    channel_id: TEXT,
    include_archived: true,
    before: out.next_before,
  });
  assert.equal((next.structuredContent as { active_total: unknown }).active_total, null);
  assert.equal(calls[2].before, out.next_before);
});

test("list_threads skips private archived threads when the bot lacks Manage Threads", async () => {
  stubThreads({
    active: [],
    publicPage: {
      threads: [thread("800000000000000010", TEXT, archivedAt(5_000))],
      hasMore: false,
    },
    privatePage: new DiscordAPIError(
      { message: "Missing Access", code: 50001 },
      50001,
      403,
      "GET",
      "/channels/x/threads/archived/private",
      {},
    ),
  });
  const res = await listThreads()({ guild_id: GUILD, channel_id: TEXT, include_archived: true });
  assert.ok(!res.isError, res.content[0]?.text);
  const out = res.structuredContent as { threads: unknown[]; private_archived_skipped: boolean };
  assert.equal(out.threads.length, 1);
  assert.equal(out.private_archived_skipped, true);
});

test("list_threads asks only for public archived posts in forum channels", async () => {
  const calls = stubThreads({ active: [], parentType: ChannelType.GuildForum });
  await listThreads()({ guild_id: GUILD, channel_id: TEXT, include_archived: true });
  assert.deepEqual(
    calls.map((c) => c.type),
    ["public"],
  );
});

test("list_threads validates its arguments and the parent channel", async () => {
  stubThreads({ active: [] });
  await assert.rejects(
    () => listThreads()({ guild_id: GUILD, include_archived: true }),
    (err: unknown) => err instanceof ZodError && /requires channel_id/.test(err.message),
  );
  await assert.rejects(
    () => listThreads()({ guild_id: GUILD, channel_id: TEXT, before: "2026-01-01T00:00:00Z" }),
    ZodError,
  );
  mock.restoreAll();

  stubThreads({ active: [], parentGuild: OTHER_GUILD });
  await assert.rejects(
    () => listThreads()({ guild_id: GUILD, channel_id: TEXT }),
    /not a channel of guild/,
  );
  mock.restoreAll();

  stubThreads({ active: [], parentType: ChannelType.GuildVoice });
  await assert.rejects(
    () => listThreads()({ guild_id: GUILD, channel_id: TEXT }),
    /GuildVoice, which holds no threads/,
  );
});

test("list_threads enforces the guild allow-list and is read-only", async () => {
  process.env.DISCORD_ALLOWED_GUILDS = OTHER_GUILD;
  await assert.rejects(() => listThreads()({ guild_id: GUILD }), /allow-list/);
  const d = discovery.definitions.find((t) => t.name === "discord_list_threads")!;
  assert.equal(d.annotations?.readOnlyHint, true);
  assert.ok(d.outputSchema);
});
