import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ChannelType, Collection } from "discord.js";
import { discord } from "../src/client.js";
import discovery from "../src/tools/discovery.js";

const GUILD = "111111111111111111";
const TEXT = "300000000000000001";
const FORUM = "300000000000000002";

afterEach(() => mock.restoreAll());

const handler = (name: string) => discovery.handlers.get(name)!;

type Chan = {
  id: string;
  name: string;
  type: ChannelType;
  rawPosition: number;
  parentId: string | null;
};

const ch = (
  id: string,
  name: string,
  type: ChannelType,
  rawPosition: number,
  parentId: string | null = null,
): Chan => ({ id, name, type, rawPosition, parentId });

/** A guild whose REST channel list is `fetched` and whose cache additionally holds `cachedExtra`. */
function stubGuild(fetched: Chan[], cachedExtra: Chan[] = []) {
  const cache = new Collection<string, Chan>([...fetched, ...cachedExtra].map((c) => [c.id, c]));
  const guild = {
    id: GUILD,
    name: "guild",
    description: null,
    memberCount: 10,
    roles: { cache: { size: 3 } },
    premiumTier: 0,
    premiumSubscriptionCount: 0,
    createdAt: new Date(0),
    ownerId: "999999999999999999",
    channels: {
      cache,
      fetch: async () => new Collection<string, Chan>(fetched.map((c) => [c.id, c])),
    },
  };
  mock.method(discord.guilds, "fetch", async () => guild as never);
  return guild;
}

test("list_channels groups by category id in Discord client order, with modern type names", async () => {
  const SEP_A = "400000000000000001";
  const SEP_B = "400000000000000002";
  const NO_CAT = "400000000000000003";
  stubGuild(
    [
      // Two decorative separators share a name; a third category is literally "No Category".
      ch(SEP_A, "══╣ ╠══", ChannelType.GuildCategory, 1),
      ch(SEP_B, "══╣ ╠══", ChannelType.GuildCategory, 0),
      ch(NO_CAT, "No Category", ChannelType.GuildCategory, 2),
      // In SEP_A: voice rawPosition 0 must still sort below every text-like channel.
      ch("500000000000000001", "voice", ChannelType.GuildVoice, 0, SEP_A),
      ch("500000000000000002", "news", ChannelType.GuildAnnouncement, 3, SEP_A),
      ch("500000000000000003", "general", ChannelType.GuildText, 1, SEP_A),
      ch("500000000000000004", "stage", ChannelType.GuildStageVoice, 1, SEP_A),
      ch("500000000000000006", "forum", ChannelType.GuildForum, 1, SEP_A), // position tie: id order
      ch("500000000000000007", "in-b", ChannelType.GuildText, 0, SEP_B),
      ch("500000000000000008", "in-no-cat", ChannelType.GuildMedia, 0, NO_CAT),
      ch("500000000000000009", "rules", ChannelType.GuildText, 0),
      ch("500000000000000010", "lobby", ChannelType.GuildVoice, 0),
    ],
    // Threads the cache picked up must not appear as channels of their parent.
    [ch("600000000000000001", "a thread", ChannelType.PublicThread, NaN, "500000000000000003")],
  );
  const res = await handler("discord_list_channels")({ guild_id: GUILD });
  assert.ok(!res.isError, res.content[0]?.text);
  const out = res.structuredContent as {
    categories: {
      id: string;
      name: string;
      position: number;
      channels: Record<string, unknown>[];
    }[];
    uncategorized: Record<string, unknown>[];
  };
  assert.deepEqual(
    out.categories.map((c) => [c.id, c.position]),
    [
      [SEP_B, 0],
      [SEP_A, 1],
      [NO_CAT, 2],
    ],
  );
  assert.deepEqual(out.categories[1].channels, [
    { id: "500000000000000003", name: "general", type: "GuildText", position: 0, parent_id: SEP_A },
    { id: "500000000000000006", name: "forum", type: "GuildForum", position: 1, parent_id: SEP_A },
    {
      id: "500000000000000002",
      name: "news",
      type: "GuildAnnouncement",
      position: 2,
      parent_id: SEP_A,
    },
    { id: "500000000000000001", name: "voice", type: "GuildVoice", position: 0, parent_id: SEP_A },
    {
      id: "500000000000000004",
      name: "stage",
      type: "GuildStageVoice",
      position: 1,
      parent_id: SEP_A,
    },
  ]);
  assert.deepEqual(
    out.categories[0].channels.map((c) => c.name),
    ["in-b"],
    "same-named categories must not merge",
  );
  assert.deepEqual(
    out.categories[2].channels.map((c) => c.type),
    ["GuildMedia"],
  );
  assert.deepEqual(out.uncategorized, [
    { id: "500000000000000009", name: "rules", type: "GuildText", position: 0, parent_id: null },
    { id: "500000000000000010", name: "lobby", type: "GuildVoice", position: 0, parent_id: null },
  ]);
  assert.ok(!JSON.stringify(out).includes("a thread"), "threads are not channels");
});

test("get_guild_info and find_channel_by_name ignore cached threads", async () => {
  stubGuild(
    [ch(TEXT, "general", ChannelType.GuildText, 0), ch(FORUM, "help", ChannelType.GuildForum, 1)],
    [ch("600000000000000001", "general chat thread", ChannelType.PublicThread, 0, TEXT)],
  );
  const info = await handler("discord_get_guild_info")({ guild_id: GUILD });
  assert.equal((info.structuredContent as { channelCount: number }).channelCount, 2);

  const found = await handler("discord_find_channel_by_name")({ guild_id: GUILD, name: "GENERAL" });
  assert.deepEqual(found.structuredContent, {
    matches: [{ id: TEXT, name: "general", type: "GuildText", parent_id: null }],
  });
});

test("list_guilds reports an unavailable guild instead of failing the whole call", async () => {
  const up = {
    id: "700000000000000001",
    available: true,
    name: "up",
    memberCount: 5,
    iconURL: () => null,
  };
  const down = { id: "700000000000000002", available: false, iconURL: () => undefined };
  discord.guilds.cache.set(up.id, up as never);
  discord.guilds.cache.set(down.id, down as never);
  try {
    const res = await handler("discord_list_guilds")({});
    assert.ok(!res.isError, res.content[0]?.text);
    assert.deepEqual(res.structuredContent, {
      guilds: [
        { id: up.id, name: "up", memberCount: 5, icon: null, available: true },
        { id: down.id, name: null, memberCount: null, icon: null, available: false },
      ],
    });
  } finally {
    discord.guilds.cache.delete(up.id);
    discord.guilds.cache.delete(down.id);
  }
});

test("get_guild_info reports the fresh approximate member count", async () => {
  const guild = Object.assign(stubGuild([]), { approximateMemberCount: 3574 });
  const fetch = mock.method(discord.guilds, "fetch", async () => guild as never);
  const info = await handler("discord_get_guild_info")({ guild_id: GUILD });
  assert.deepEqual(fetch.mock.calls[0].arguments[0], {
    guild: GUILD,
    withCounts: true,
    force: true,
  });
  assert.equal((info.structuredContent as { memberCount: number }).memberCount, 3574);
});
