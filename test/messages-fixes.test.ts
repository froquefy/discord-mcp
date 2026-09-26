import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ZodError } from "zod";
import { ChannelType, Collection, MessageType, Routes } from "discord.js";
import { discord } from "../src/client.js";
import messages from "../src/tools/messages.js";

const GUILD = "111111111111111111";
const CHANNEL = "333333333333333333";
const MESSAGE = "555555555555555555";
const USER = "222222222222222222";
const DAY = 24 * 60 * 60 * 1000;

afterEach(() => mock.restoreAll());

const handler = (name: string) => messages.handlers.get(name)!;
const textOf = (res: { content: { text?: string }[] }) => res.content[0]?.text ?? "";

/** Stubs the channel lookup with a message-capable guild channel carrying `extra`. */
function stubChannel(extra: Record<string, unknown>) {
  const channel = {
    id: CHANNEL,
    name: "chan",
    guildId: GUILD,
    type: 0,
    isDMBased: () => false,
    isTextBased: () => true,
    isThread: () => false,
    ...extra,
  };
  return mock.method(discord.channels, "fetch", async () => channel as never);
}

// ─── discord_remove_reactions ────────────────────────────────────────────────

/** A message whose reaction cache holds one 👍 reaction, recording every removal call. */
function stubReactions() {
  const calls: string[] = [];
  const reaction = {
    users: { remove: async (id: string) => void calls.push(`user:${id}`) },
    remove: async () => void calls.push("emoji"),
  };
  const msg = {
    id: MESSAGE,
    reactions: {
      cache: new Map([["👍", reaction]]),
      removeAll: async () => void calls.push("all"),
    },
  };
  const fetches = stubChannel({ messages: { fetch: async () => msg } });
  return { calls, fetches };
}

test("remove_reactions rejects user_id without emoji instead of removing every reaction", async () => {
  const { calls, fetches } = stubReactions();
  await assert.rejects(
    () =>
      handler("discord_remove_reactions")({
        channel_id: CHANNEL,
        message_id: MESSAGE,
        user_id: USER,
      }),
    (error: unknown) => {
      assert.ok(error instanceof ZodError);
      assert.match(error.issues.map((i) => i.message).join(" "), /user_id requires emoji/);
      return true;
    },
  );
  assert.deepEqual(calls, [], "nothing may be removed");
  assert.equal(fetches.mock.callCount(), 0, "the call must not reach Discord");
});

test("remove_reactions rejects an empty emoji rather than treating it as 'all'", async () => {
  const { calls } = stubReactions();
  await assert.rejects(
    () =>
      handler("discord_remove_reactions")({
        channel_id: CHANNEL,
        message_id: MESSAGE,
        emoji: "",
        user_id: USER,
      }),
    ZodError,
  );
  assert.deepEqual(calls, []);
});

test("remove_reactions still dispatches the three documented modes", async () => {
  const { calls } = stubReactions();
  const base = { channel_id: CHANNEL, message_id: MESSAGE };
  await handler("discord_remove_reactions")({ ...base, emoji: "👍", user_id: USER });
  await handler("discord_remove_reactions")({ ...base, emoji: "👍" });
  await handler("discord_remove_reactions")(base);
  assert.deepEqual(calls, [`user:${USER}`, "emoji", "all"]);
});

// ─── discord_bulk_delete_messages ────────────────────────────────────────────

const FRESH = "444444444444444441";
const REPLY = "444444444444444442";
const STARTER = "444444444444444443";
const OLD = "444444444444444444";
const CALL = "444444444444444445";

function fakeMessage(id: string, type: MessageType, ageMs: number) {
  return [id, { id, type, createdTimestamp: Date.now() - ageMs }] as const;
}

/** Stubs a channel whose history holds the given messages and records bulkDelete calls. */
function stubHistory(entries: ReturnType<typeof fakeMessage>[]) {
  const fetchOptions: Record<string, unknown>[] = [];
  const bulkCalls: [Collection<string, unknown>, boolean][] = [];
  stubChannel({
    messages: {
      fetch: async (options: Record<string, unknown>) => {
        fetchOptions.push(options);
        return new Collection(entries);
      },
    },
    bulkDelete: async (messagesToDelete: Collection<string, unknown>, filterOld: boolean) => {
      bulkCalls.push([messagesToDelete, filterOld]);
      return messagesToDelete;
    },
  });
  return { fetchOptions, bulkCalls };
}

test("bulk_delete previews and deletes exactly the same deletable set", async () => {
  const { fetchOptions, bulkCalls } = stubHistory([
    fakeMessage(FRESH, MessageType.Default, 1000),
    fakeMessage(REPLY, MessageType.Reply, 2000),
    fakeMessage(STARTER, MessageType.ThreadStarterMessage, 3000),
    fakeMessage(CALL, MessageType.Call, 4000),
    fakeMessage(OLD, MessageType.Default, 15 * DAY),
  ]);

  const preview = textOf(
    await handler("discord_bulk_delete_messages")({ channel_id: CHANNEL, count: 5 }),
  );
  assert.match(preview, /Dry run: 2 of the 5/);
  assert.match(preview, /1 older than 14 days and 2 undeletable system messages skipped/);
  assert.ok(preview.includes(FRESH) && preview.includes(REPLY), "preview lists the deletable IDs");
  for (const id of [STARTER, CALL, OLD])
    assert.ok(!preview.includes(id), `${id} must not be listed`);
  assert.equal(bulkCalls.length, 0, "a dry run must not delete");

  const done = textOf(
    await handler("discord_bulk_delete_messages")({
      channel_id: CHANNEL,
      count: 5,
      dry_run: false,
    }),
  );
  assert.equal(bulkCalls.length, 1);
  const [sent, filterOld] = bulkCalls[0];
  assert.deepEqual(
    [...sent.keys()].sort(),
    [FRESH, REPLY].sort(),
    "the previewed set is the one sent",
  );
  assert.equal(filterOld, true, "the age is re-checked at send time");
  assert.match(done, /Deleted 2 messages/);
  for (const options of fetchOptions) {
    assert.equal(options.limit, 5);
    assert.equal(options.cache, false);
  }
});

test("bulk_delete with nothing deletable reports it and makes no delete call", async () => {
  const { bulkCalls } = stubHistory([
    fakeMessage(STARTER, MessageType.ThreadStarterMessage, 1000),
    fakeMessage(OLD, MessageType.Default, 20 * DAY),
  ]);
  const preview = textOf(
    await handler("discord_bulk_delete_messages")({ channel_id: CHANNEL, count: 2 }),
  );
  assert.match(preview, /Dry run: 0 of the 2/);
  const result = await handler("discord_bulk_delete_messages")({
    channel_id: CHANNEL,
    count: 2,
    dry_run: false,
  });
  assert.ok(!result.isError);
  assert.match(textOf(result), /Nothing to delete/);
  assert.equal(bulkCalls.length, 0, "an empty payload must not reach Discord");
});

// ─── discord_search_guild_messages ───────────────────────────────────────────

const THREAD = "888888888888888888";
const ELSEWHERE = "121212121212121212";

function rawHit(id: string, channelId: string, content: string) {
  return {
    id,
    type: 0,
    content,
    timestamp: "2026-09-01T10:00:00.000000+00:00",
    channel_id: channelId,
    author: { id: USER, username: "alice", discriminator: "0" },
    embeds: [],
    attachments: [],
  };
}

/** Stubs the search route with `body` and the guild channel cache; returns the recorded GETs. */
function stubSearch(body: unknown) {
  const gets: { route: string; query: URLSearchParams }[] = [];
  mock.method(discord.rest, "get", (async (route: string, options: { query: URLSearchParams }) => {
    gets.push({ route, query: options.query });
    return body;
  }) as never);
  mock.method(
    discord.guilds,
    "fetch",
    async () => ({ channels: { cache: new Map([[CHANNEL, { name: "general" }]]) } }) as never,
  );
  return gets;
}

const search = (args: Record<string, unknown>) =>
  handler("discord_search_guild_messages")({ guild_id: GUILD, ...args });

test("search_guild_messages forwards every paging and filter parameter", async () => {
  const gets = stubSearch({ total_results: 0, doing_deep_historical_index: false, messages: [] });
  await search({
    query: "release",
    channel_id: CHANNEL,
    author_id: USER,
    has: ["image", "-link"],
    min_id: "400000000000000000",
    max_id: "500000000000000000",
    sort_order: "asc",
    include_nsfw: true,
    offset: 50,
    limit: 10,
  });
  assert.equal(gets.length, 1);
  assert.equal(gets[0].route, Routes.guildMessagesSearch(GUILD));
  const q = gets[0].query;
  assert.equal(q.get("content"), "release");
  assert.equal(q.get("channel_id"), CHANNEL);
  assert.equal(q.get("author_id"), USER);
  assert.deepEqual(q.getAll("has"), ["image", "-link"], "each has value is its own parameter");
  assert.equal(q.get("min_id"), "400000000000000000");
  assert.equal(q.get("max_id"), "500000000000000000");
  assert.equal(q.get("sort_order"), "asc");
  assert.equal(q.get("include_nsfw"), "true");
  assert.equal(q.get("offset"), "50");
  assert.equal(q.get("limit"), "10");
});

test("search_guild_messages sends only what was asked, and query is optional", async () => {
  const gets = stubSearch({ total_results: 0, doing_deep_historical_index: false, messages: [] });
  await search({ has: ["file"] });
  assert.deepEqual([...gets[0].query.keys()].sort(), ["has", "limit"]);
  assert.equal(gets[0].query.get("limit"), "25");
});

test("search_guild_messages returns total_results and names thread hits from the response", async () => {
  stubSearch({
    total_results: 42,
    doing_deep_historical_index: false,
    messages: [
      [rawHit("900000000000000001", CHANNEL, "in a channel")],
      [rawHit("900000000000000002", THREAD, "in a forum post")],
      [rawHit("900000000000000003", ELSEWHERE, "in an uncached channel")],
    ],
    threads: [{ id: THREAD, name: "bug-report", type: 11 }],
  });
  const result = await search({ query: "in" });
  assert.ok(!result.isError, JSON.stringify(result.content));
  const out = result.structuredContent as {
    total_results: number;
    matches: { channel_id: string; channel_name: string; author: string }[];
  };
  assert.equal(out.total_results, 42);
  assert.deepEqual(
    out.matches.map((m) => m.channel_name),
    ["general", "bug-report", "unknown"],
  );
  assert.equal(out.matches[0].author, "alice");
});

test("search_guild_messages reports an index that is still building", async () => {
  stubSearch({
    message: "Index not yet available.",
    code: 110000,
    documents_indexed: 0,
    retry_after: 3,
  });
  await assert.rejects(() => search({ query: "x" }), /still building.*Retry in 3s/);
});

test("search_guild_messages rejects out-of-range offsets and unknown has types", async () => {
  const gets = stubSearch({ total_results: 0, doing_deep_historical_index: false, messages: [] });
  await assert.rejects(() => search({ query: "x", offset: 9976 }), ZodError);
  await assert.rejects(() => search({ query: "x", has: ["gif"] }), ZodError);
  await assert.rejects(() => search({ query: "x", sort_order: "newest" }), ZodError);
  assert.equal(gets.length, 0);
});

// ─── discord_fetch_pinned_messages ───────────────────────────────────────────

function fakePin(n: number, pinnedAt: number) {
  const id = String(700000000000000000n + BigInt(n));
  return {
    message: {
      id,
      author: { tag: "user" },
      content: `pin ${n}`,
      embeds: [],
      createdAt: new Date(pinnedAt - 1000),
      type: MessageType.Default,
      reference: null,
      messageSnapshots: new Collection(),
    },
    pinnedAt: new Date(pinnedAt),
  };
}

test("fetch_pinned_messages follows hasMore with the oldest pinnedAt as the cursor", async () => {
  const start = Date.parse("2026-09-01T00:00:00Z");
  const first = Array.from({ length: 50 }, (_, i) => fakePin(i, start - i * 60_000));
  const second = Array.from({ length: 3 }, (_, i) => fakePin(50 + i, start - (50 + i) * 60_000));
  const calls: Record<string, unknown>[] = [];
  stubChannel({
    messages: {
      fetchPins: async (options: Record<string, unknown>) => {
        calls.push(options);
        return calls.length === 1
          ? { items: first, hasMore: true }
          : { items: second, hasMore: false };
      },
    },
  });
  const result = await handler("discord_fetch_pinned_messages")({ channel_id: CHANNEL });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].before, undefined, "the first page starts at the newest pin");
  assert.equal(
    (calls[1].before as Date).toISOString(),
    first.at(-1)!.pinnedAt.toISOString(),
    "the next page starts before the oldest pin received",
  );
  assert.equal(calls[0].limit, 50);
  assert.equal(calls[0].cache, false);
  const { messages: pins } = result.structuredContent as { messages: { id: string }[] };
  assert.equal(pins.length, 53, "every page is returned");
  assert.equal(pins[0].id, first[0].message.id);
  assert.equal(pins.at(-1)!.id, second.at(-1)!.message.id);
});

test("fetch_pinned_messages stops when the cursor does not advance", async () => {
  const page = [fakePin(1, Date.parse("2026-09-01T00:00:00Z"))];
  let calls = 0;
  stubChannel({
    messages: {
      fetchPins: async () => {
        calls++;
        return { items: page, hasMore: true };
      },
    },
  });
  await handler("discord_fetch_pinned_messages")({ channel_id: CHANNEL });
  assert.equal(calls, 2, "a repeated page must end the walk instead of looping");
});

// ─── discord_create_thread ───────────────────────────────────────────────────

function stubThreadParent(type: ChannelType, isThread = false) {
  const creates: Record<string, unknown>[] = [];
  stubChannel({
    type,
    parentId: isThread ? "666666666666666666" : null,
    isThread: () => isThread,
    threads: {
      create: async (options: Record<string, unknown>) => {
        creates.push(options);
        return { id: "777777777777777777", name: options.name };
      },
    },
  });
  return creates;
}

test("create_thread creates standalone threads in text and announcement channels", async () => {
  for (const type of [ChannelType.GuildText, ChannelType.GuildAnnouncement]) {
    const creates = stubThreadParent(type);
    const result = await handler("discord_create_thread")({ channel_id: CHANNEL, name: "topic" });
    assert.match(textOf(result), /Thread "topic" created/, ChannelType[type]);
    assert.equal(creates.length, 1);
    assert.equal(creates[0].name, "topic");
    assert.equal(creates[0].autoArchiveDuration, 1440);
    // discord.js picks the thread type from the parent; forcing PublicThread breaks announcements.
    assert.equal(creates[0].type, undefined);
    mock.restoreAll();
  }
});

test("create_thread explains why a thread or a voice channel cannot hold a standalone thread", async () => {
  const inThread = stubThreadParent(ChannelType.PublicThread, true);
  await assert.rejects(
    () => handler("discord_create_thread")({ channel_id: CHANNEL, name: "t" }),
    /is itself a thread.*666666666666666666/,
  );
  assert.equal(inThread.length, 0);
  mock.restoreAll();

  const inVoice = stubThreadParent(ChannelType.GuildVoice);
  await assert.rejects(
    () => handler("discord_create_thread")({ channel_id: CHANNEL, name: "t" }),
    /only be created in text or announcement channels.*GuildVoice/,
  );
  assert.equal(inVoice.length, 0);
});

// ─── discord_edit_embed ──────────────────────────────────────────────────────

const BOT = "999999999999999999";

/** Stubs a bot-authored message carrying `embeds` and records what edit() receives. */
function stubEmbedMessage(embeds: Record<string, unknown>[]) {
  const edits: { embeds: Record<string, unknown>[] }[] = [];
  const msg = {
    id: MESSAGE,
    author: { id: BOT },
    embeds: embeds.map((data) => ({ toJSON: () => ({ ...data }) })),
    edit: async (options: { embeds: Record<string, unknown>[] }) => void edits.push(options),
  };
  stubChannel({ messages: { fetch: async () => msg } });
  const client = discord as unknown as { user: unknown };
  const previous = client.user;
  client.user = { id: BOT };
  return { edits, restore: () => void (client.user = previous) };
}

const titles = (edit: { embeds: Record<string, unknown>[] }) => edit.embeds.map((e) => e.title);
const editEmbed = (args: Record<string, unknown>) =>
  handler("discord_edit_embed")({ channel_id: CHANNEL, message_id: MESSAGE, ...args });

test("edit_embed replaces only the chosen embed and keeps the others", async () => {
  const { edits, restore } = stubEmbedMessage([{ title: "a" }, { title: "b" }, { title: "c" }]);
  try {
    await editEmbed({ title: "first" });
    await editEmbed({ title: "second", embed_index: 1 });
    await editEmbed({ title: "added", embed_index: 3 });
    assert.deepEqual(titles(edits[0]), ["first", "b", "c"], "the default index is 0");
    assert.deepEqual(titles(edits[1]), ["a", "second", "c"]);
    assert.deepEqual(titles(edits[2]), ["a", "b", "c", "added"], "index == count appends");
  } finally {
    restore();
  }
});

test("edit_embed adds the first embed to a message that has none", async () => {
  const { edits, restore } = stubEmbedMessage([]);
  try {
    const result = await editEmbed({ title: "new" });
    assert.deepEqual(titles(edits[0]), ["new"]);
    assert.match(textOf(result), /added/);
  } finally {
    restore();
  }
});

test("edit_embed rejects an index past the end and a merged total over 6000", async () => {
  const { edits, restore } = stubEmbedMessage([{ title: "a", description: "x".repeat(4096) }]);
  try {
    await assert.rejects(() => editEmbed({ title: "t", embed_index: 2 }), /out of range.*1 embed/);
    // The new embed alone is valid; only the sum with the kept embed is over.
    await assert.rejects(
      () => editEmbed({ description: "y".repeat(2000), embed_index: 1 }),
      /6097 characters/,
    );
    assert.equal(edits.length, 0, "a rejected edit must not reach Discord");
  } finally {
    restore();
  }
});

// ─── discord_get_reactions ───────────────────────────────────────────────────

test("get_reactions forwards the after cursor to page past 100 reactors", async () => {
  const fetches: Record<string, unknown>[] = [];
  const reaction = {
    users: {
      fetch: async (options: Record<string, unknown>) => {
        fetches.push(options);
        return new Collection([[USER, { id: USER, username: "alice", bot: false }]]);
      },
    },
  };
  const msg = { id: MESSAGE, reactions: { cache: new Map([["👍", reaction]]) } };
  stubChannel({ messages: { fetch: async () => msg } });
  const base = { channel_id: CHANNEL, message_id: MESSAGE, emoji: "👍" };

  await handler("discord_get_reactions")(base);
  const page = await handler("discord_get_reactions")({
    ...base,
    limit: 100,
    after: "400000000000000000",
  });
  assert.deepEqual(fetches, [
    { limit: 25, after: undefined },
    { limit: 100, after: "400000000000000000" },
  ]);
  assert.deepEqual(page.structuredContent, {
    reactions: [{ id: USER, username: "alice", bot: false }],
  });
  await assert.rejects(
    () => handler("discord_get_reactions")({ ...base, after: "not-an-id" }),
    ZodError,
  );
});
