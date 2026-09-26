import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ZodError } from "zod";
import { ChannelType } from "discord.js";
import { discord } from "../src/client.js";
import forums from "../src/tools/forums.js";

const GUILD = "111111111111111111";
const FORUM = "333333333333333333";
const THREAD = "444444444444444444";
const TAG_A = "700000000000000001";
const TAG_B = "700000000000000002";
const EMOJI = "800000000000000001";

afterEach(() => mock.restoreAll());

const handler = (name: string) => forums.handlers.get(name)!;
const textOf = (res: { content: { text?: string }[] }) => res.content[0]?.text ?? "";

function stubChannel(channel: Record<string, unknown>) {
  mock.method(discord.channels, "fetch", async () => ({ guildId: GUILD, ...channel }) as never);
}

/** A forum (or media) channel stub holding two tags that records every setAvailableTags payload. */
function stubForum(type = ChannelType.GuildForum) {
  const sets: unknown[][] = [];
  stubChannel({
    id: FORUM,
    name: "help",
    type,
    availableTags: [
      { id: TAG_A, name: "bug", moderated: true, emoji: { id: EMOJI, name: null } },
      { id: TAG_B, name: "question", moderated: false, emoji: { id: null, name: "❓" } },
    ],
    setAvailableTags: async (tags: unknown[]) => void sets.push(tags),
    threads: {
      create: async (opts: { name: string }) => ({ id: THREAD, name: opts.name }),
    },
  });
  return sets;
}

test("set_forum_tags keeps existing tags by id or exact name, so posts keep their tags", async () => {
  const sets = stubForum();
  const res = await handler("discord_set_forum_tags")({
    forum_channel_id: FORUM,
    tags: [
      { name: "bug" },
      { id: TAG_B, name: "questions" },
      { name: "feature", emoji_name: "✨" },
    ],
  });
  assert.deepEqual(sets, [
    [
      // Omitted emoji/moderated on a kept tag keep their current values, custom emoji included.
      { id: TAG_A, name: "bug", moderated: true, emoji: { id: EMOJI, name: null } },
      { id: TAG_B, name: "questions", moderated: false, emoji: { id: null, name: "❓" } },
      { name: "feature", moderated: false, emoji: { id: null, name: "✨" } },
    ],
  ]);
  assert.match(textOf(res), /3 tags \(2 kept, 1 created, 0 removed\)/);
});

test("set_forum_tags removes omitted tags, clears an emoji on null, and sets a custom emoji", async () => {
  const sets = stubForum();
  const res = await handler("discord_set_forum_tags")({
    forum_channel_id: FORUM,
    tags: [
      { id: TAG_A, name: "bug", emoji_id: null, moderated: false },
      { name: "new", emoji_id: EMOJI },
    ],
  });
  assert.deepEqual(sets[0], [
    { id: TAG_A, name: "bug", moderated: false, emoji: null },
    { name: "new", moderated: false, emoji: { id: EMOJI, name: null } },
  ]);
  assert.match(textOf(res), /1 removed: question/);
});

test("set_forum_tags does not reuse an id that another entry already claimed", async () => {
  const sets = stubForum();
  // Rename "bug" to "defect" and create a fresh "bug": the new entry must not steal TAG_A.
  await handler("discord_set_forum_tags")({
    forum_channel_id: FORUM,
    tags: [{ id: TAG_A, name: "defect" }, { name: "bug" }],
  });
  const payload = sets[0] as { id?: string; name: string }[];
  assert.equal(payload[0].id, TAG_A);
  assert.equal(payload[1].id, undefined);
});

test("set_forum_tags is idempotent: repeating a call re-sends the same ids", async () => {
  const sets = stubForum();
  const args = { forum_channel_id: FORUM, tags: [{ name: "bug" }, { name: "question" }] };
  await handler("discord_set_forum_tags")(args);
  await handler("discord_set_forum_tags")(args);
  assert.deepEqual(sets[0], sets[1]);
  assert.deepEqual(
    (sets[0] as { id?: string }[]).map((t) => t.id),
    [TAG_A, TAG_B],
  );
  const d = forums.definitions.find((t) => t.name === "discord_set_forum_tags")!;
  assert.equal(d.annotations?.idempotentHint, true);
});

test("set_forum_tags rejects an unknown or duplicated id before writing", async () => {
  const sets = stubForum();
  await assert.rejects(
    () =>
      handler("discord_set_forum_tags")({
        forum_channel_id: FORUM,
        tags: [{ id: "799999999999999999", name: "x" }],
      }),
    /not a tag of #help/,
  );
  await assert.rejects(
    () =>
      handler("discord_set_forum_tags")({
        forum_channel_id: FORUM,
        tags: [
          { id: TAG_A, name: "x" },
          { id: TAG_A, name: "y" },
        ],
      }),
    /more than once/,
  );
  assert.equal(sets.length, 0);
});

test("set_forum_tags enforces Discord's limits at parse time", async () => {
  const sets = stubForum();
  const call = (tags: unknown[]) =>
    handler("discord_set_forum_tags")({ forum_channel_id: FORUM, tags });
  for (const tags of [
    Array.from({ length: 21 }, (_, i) => ({ name: `t${i}` })),
    [{ name: "x".repeat(21) }],
    [{ name: "" }],
    [{ name: "both", emoji_id: EMOJI, emoji_name: "✨" }],
  ]) {
    await assert.rejects(() => call(tags), ZodError, JSON.stringify(tags).slice(0, 60));
  }
  assert.equal(sets.length, 0);
  const d = forums.definitions.find((t) => t.name === "discord_set_forum_tags")!;
  const tagsSchema = (d.inputSchema as { properties: Record<string, { maxItems?: number }> })
    .properties.tags;
  assert.equal(tagsSchema.maxItems, 20);
});

test("get_forum_tags returns emoji_id and emoji_name so custom emoji round-trip", async () => {
  stubForum();
  const res = await handler("discord_get_forum_tags")({ forum_channel_id: FORUM });
  assert.deepEqual(res.structuredContent, {
    tags: [
      { id: TAG_A, name: "bug", emoji_id: EMOJI, emoji_name: null, moderated: true },
      { id: TAG_B, name: "question", emoji_id: null, emoji_name: "❓", moderated: false },
    ],
  });
});

test("media channels are accepted by the forum tools and listed with their type", async () => {
  stubForum(ChannelType.GuildMedia);
  const tags = await handler("discord_get_forum_tags")({ forum_channel_id: FORUM });
  assert.ok(!tags.isError);
  const post = await handler("discord_create_forum_post")({
    forum_channel_id: FORUM,
    title: "Screenshot",
    content: "hi",
  });
  assert.match(textOf(post), /created/);

  mock.method(
    discord.guilds,
    "fetch",
    async () =>
      ({
        channels: {
          fetch: async () =>
            new Map<string, unknown>([
              [
                "1",
                {
                  id: "1",
                  name: "forum",
                  type: ChannelType.GuildForum,
                  topic: null,
                  parentId: null,
                },
              ],
              [
                "2",
                { id: "2", name: "media", type: ChannelType.GuildMedia, topic: "t", parentId: "9" },
              ],
              [
                "3",
                { id: "3", name: "text", type: ChannelType.GuildText, topic: null, parentId: null },
              ],
              ["4", null],
            ]),
        },
      }) as never,
  );
  const listed = await handler("discord_get_forum_channels")({ guild_id: GUILD });
  assert.deepEqual(listed.structuredContent, {
    channels: [
      { id: "1", name: "forum", type: "forum", topic: null, parentId: null },
      { id: "2", name: "media", type: "media", topic: "t", parentId: "9" },
    ],
  });
});

test("create_forum_post and update_forum_post cap applied_tags at 5", async () => {
  stubForum();
  const six = Array.from({ length: 6 }, (_, i) => `70000000000000001${i}`);
  await assert.rejects(
    () =>
      handler("discord_create_forum_post")({
        forum_channel_id: FORUM,
        title: "t",
        content: "c",
        applied_tags: six,
      }),
    ZodError,
  );
  await assert.rejects(
    () => handler("discord_update_forum_post")({ thread_id: THREAD, applied_tags: six }),
    ZodError,
  );
});

test("create_forum_post documents Send Messages, the permission Discord checks for posts", () => {
  const d = forums.definitions.find((t) => t.name === "discord_create_forum_post")!;
  assert.match(d.description, /Send Messages/);
  assert.doesNotMatch(d.description, /Create Public Threads/);
});

/** A message stub with the fields summarizeMessage reads. */
function fakeMessage(id: string, at: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    author: { tag: "user" },
    content: `msg ${id}`,
    embeds: [],
    attachments: { size: 0 },
    createdAt: new Date(at),
    createdTimestamp: at,
    ...extra,
  };
}

function stubThread(extra: Record<string, unknown>) {
  const fetches: Record<string, unknown>[] = [];
  const edits: Record<string, unknown>[] = [];
  stubChannel({
    id: THREAD,
    name: "post",
    isThread: () => true,
    archived: false,
    locked: false,
    messageCount: 150,
    appliedTags: [TAG_A],
    createdAt: new Date(0),
    messages: {
      fetch: async (opts: Record<string, unknown>) => {
        fetches.push(opts);
        return new Map([
          ["2", fakeMessage("500000000000000002", 2000)],
          ["1", fakeMessage("500000000000000001", 1000)],
        ]);
      },
    },
    edit: async (opts: Record<string, unknown>) => void edits.push(opts),
    ...extra,
  });
  return { fetches, edits };
}

test("get_forum_post returns the starter message separately, with embeds and attachment counts", async () => {
  const starterCalls: unknown[] = [];
  const { fetches } = stubThread({
    fetchStarterMessage: async (opts: unknown) => {
      starterCalls.push(opts);
      return fakeMessage(THREAD, 0, {
        content: "",
        embeds: [{ data: { title: "Bug report", color: 0x5865f2 } }],
        attachments: { size: 2 },
      });
    },
  });
  const res = await handler("discord_get_forum_post")({ thread_id: THREAD, limit: 2 });
  assert.ok(!res.isError, textOf(res));
  const out = res.structuredContent as {
    starterMessage: Record<string, unknown> | null;
    messages: { id: string; embeds: unknown[]; attachments: number }[];
  };
  // Absent embed parts are undefined keys, dropped on the wire: compare the JSON form.
  assert.deepEqual(JSON.parse(JSON.stringify(out.starterMessage)), {
    id: THREAD,
    author: "user",
    content: "",
    embeds: [{ title: "Bug report", color: "#5865f2" }],
    attachments: 2,
    timestamp: new Date(0).toISOString(),
  });
  assert.deepEqual(
    out.messages.map((m) => m.id),
    ["500000000000000001", "500000000000000002"],
    "replies stay oldest-to-newest",
  );
  assert.deepEqual(out.messages[0].embeds, []);
  assert.equal(out.messages[0].attachments, 0);
  assert.equal(fetches[0].cache, false);
  assert.deepEqual(starterCalls, [{ cache: false }], "the starter fetch must not fill the cache");
});

test("get_forum_post reports a deleted starter message as null instead of failing", async () => {
  stubThread({
    fetchStarterMessage: async () => {
      throw new Error("Unknown Message");
    },
  });
  const res = await handler("discord_get_forum_post")({ thread_id: THREAD });
  assert.ok(!res.isError, textOf(res));
  assert.equal((res.structuredContent as { starterMessage: unknown }).starterMessage, null);
});

test("update_forum_post reopens an archived post for the edit, then archives it again", async () => {
  const { edits } = stubThread({ archived: true });
  const res = await handler("discord_update_forum_post")({
    thread_id: THREAD,
    title: "renamed",
    applied_tags: [TAG_B],
  });
  assert.deepEqual(edits, [
    { name: "renamed", appliedTags: [TAG_B], archived: false },
    { archived: true },
  ]);
  assert.match(textOf(res), /archived again/);
});

test("update_forum_post leaves an archived post open when archived:false is passed", async () => {
  const { edits } = stubThread({ archived: true });
  await handler("discord_update_forum_post")({ thread_id: THREAD, locked: true, archived: false });
  assert.deepEqual(edits, [{ locked: true, archived: false }]);
});

test("update_forum_post edits an open post in one request", async () => {
  const { edits } = stubThread({ archived: false });
  await handler("discord_update_forum_post")({ thread_id: THREAD, title: "t", archived: true });
  assert.deepEqual(edits, [{ name: "t", archived: true }]);
});

test("update_forum_post rejects an empty update and skips a no-op archive", async () => {
  const { edits } = stubThread({ archived: true });
  await assert.rejects(
    () => handler("discord_update_forum_post")({ thread_id: THREAD }),
    /Nothing to update/,
  );
  const res = await handler("discord_update_forum_post")({ thread_id: THREAD, archived: true });
  assert.match(textOf(res), /already archived/);
  assert.equal(edits.length, 0);
});

test("delete_forum_post: default previews and never deletes; dry_run:false deletes", async () => {
  let deletions = 0;
  stubThread({ delete: async () => void deletions++ });
  const preview = await handler("discord_delete_forum_post")({ thread_id: THREAD });
  assert.match(textOf(preview), /Dry run/);
  assert.equal(deletions, 0, "dry run must not delete");
  await handler("discord_delete_forum_post")({ thread_id: THREAD, dry_run: false });
  assert.equal(deletions, 1);

  const d = forums.definitions.find((t) => t.name === "discord_delete_forum_post")!;
  const schema = d.inputSchema as {
    properties: Record<string, { default?: unknown }>;
    required?: string[];
  };
  assert.equal(schema.properties.dry_run.default, true);
  assert.ok(!schema.required?.includes("dry_run"));
});
