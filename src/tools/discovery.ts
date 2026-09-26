import { ChannelType, type Guild, type NonThreadGuildBasedChannel } from "discord.js";
import { z } from "zod";
import { discord, isGuildAllowed } from "../client.js";
import { defineTool, defineModule, guildId, structured } from "./define.js";

/**
 * Modern channel type names. `ChannelType[n]` reverse-maps to the deprecated aliases
 * declared last in the enum (GuildNews for 5, GuildPublicThread for 11…).
 */
const CHANNEL_TYPE_NAMES: Partial<Record<ChannelType, string>> = {
  [ChannelType.GuildText]: "GuildText",
  [ChannelType.GuildVoice]: "GuildVoice",
  [ChannelType.GuildCategory]: "GuildCategory",
  [ChannelType.GuildAnnouncement]: "GuildAnnouncement",
  [ChannelType.AnnouncementThread]: "AnnouncementThread",
  [ChannelType.PublicThread]: "PublicThread",
  [ChannelType.PrivateThread]: "PrivateThread",
  [ChannelType.GuildStageVoice]: "GuildStageVoice",
  [ChannelType.GuildDirectory]: "GuildDirectory",
  [ChannelType.GuildForum]: "GuildForum",
  [ChannelType.GuildMedia]: "GuildMedia",
};

const typeName = (type: ChannelType) => CHANNEL_TYPE_NAMES[type] ?? `Unknown(${type})`;

const THREAD_TYPES: readonly ChannelType[] = [
  ChannelType.AnnouncementThread,
  ChannelType.PublicThread,
  ChannelType.PrivateThread,
];

/**
 * Discord's client orders the channels of one parent in two groups: text-like channels
 * on top, voice-like below, each by position then id (discord.js getSortableGroupTypes).
 */
const TEXT_LIKE: readonly ChannelType[] = [
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildForum,
  ChannelType.GuildMedia,
];
const VOICE_LIKE: readonly ChannelType[] = [ChannelType.GuildVoice, ChannelType.GuildStageVoice];

/** Sorting group rank: text-like, then voice-like, then anything else (directories…). */
function groupRank(type: ChannelType): number {
  if (TEXT_LIKE.includes(type)) return 0;
  if (VOICE_LIKE.includes(type)) return 1;
  return 2;
}

/** The group a channel's position counts within: other types each form their own. */
function groupKey(type: ChannelType): string {
  const rank = groupRank(type);
  return rank === 2 ? `type-${type}` : `rank-${rank}`;
}

function compareIds(a: string, b: string): number {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Position then id: the order discord.js `discordSort` and the Discord client use. */
function byPosition(
  a: { rawPosition: number; id: string },
  b: { rawPosition: number; id: string },
): number {
  return a.rawPosition - b.rawPosition || compareIds(a.id, b.id);
}

/**
 * The guild's channels as Discord returns them from GET /guilds/{id}/channels: no
 * threads, unlike guild.channels.cache, which also holds every thread seen so far.
 */
async function fetchNonThreadChannels(guild: Guild): Promise<NonThreadGuildBasedChannel[]> {
  const fetched = await guild.channels.fetch();
  return [...fetched.values()].filter(
    (c): c is NonThreadGuildBasedChannel => c !== null && !THREAD_TYPES.includes(c.type),
  );
}

const guildSummary = z.object({
  id: z.string(),
  name: z.string().nullable(),
  memberCount: z.number().nullable(),
  icon: z.string().nullable(),
  available: z.boolean(),
});

const channelSummary = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  parent_id: z.string().nullable(),
});

const listedChannel = channelSummary.extend({ position: z.number() });

/**
 * Sorts one parent's channels like the Discord client and numbers each within its
 * group, which is the position discord_set_channel_position takes.
 */
function listChildren(channels: NonThreadGuildBasedChannel[]): z.infer<typeof listedChannel>[] {
  // Types within the text-like or voice-like group interleave by position; only the
  // leftover types (each its own group) are kept apart by type.
  const sorted = [...channels].sort(
    (a, b) =>
      groupRank(a.type) - groupRank(b.type) ||
      (groupRank(a.type) === 2 ? a.type - b.type : 0) ||
      byPosition(a, b),
  );
  const counters = new Map<string, number>();
  return sorted.map((c) => {
    const group = groupKey(c.type);
    const position = counters.get(group) ?? 0;
    counters.set(group, position + 1);
    return { id: c.id, name: c.name, type: typeName(c.type), position, parent_id: c.parentId };
  });
}

/** Tool definitions for server/guild discovery and channel navigation. */
const tools = [
  defineTool({
    name: "discord_list_guilds",
    description:
      "List every Discord server (guild) the bot is a member of (id, name, member count, icon, available). Takes no arguments. Read-only. Start here to discover the guild_id needed by most other tools. A server hit by a Discord outage is listed with available:false and null name, member count and icon until it recovers.",
    annotations: { title: "List servers", readOnlyHint: true, openWorldHint: true },
    schema: z.object({}),
    outputSchema: z.object({ guilds: z.array(guildSummary) }),
    handle: async () => {
      const guilds = discord.guilds.cache
        .filter((g) => isGuildAllowed(g.id))
        .map((g) =>
          // An unavailable guild carries only its id until Discord sends it again.
          g.available
            ? {
                id: g.id,
                name: g.name,
                memberCount: g.memberCount,
                icon: g.iconURL() ?? null,
                available: true,
              }
            : { id: g.id, name: null, memberCount: null, icon: null, available: false },
        );
      return structured({ guilds });
    },
  }),
  defineTool({
    name: "discord_get_guild_info",
    description:
      "Get details about one server: name, description, member/channel/role counts (channels exclude threads), boost tier, owner, and creation date. Read-only. Use discord_get_server_stats for a finer breakdown (humans vs bots, channel types).",
    annotations: { title: "Get server info", readOnlyHint: true, openWorldHint: true },
    schema: z.object({
      guild_id: guildId,
    }),
    outputSchema: z.object({
      id: z.string(),
      name: z.string(),
      description: z.string().nullable(),
      memberCount: z.number(),
      channelCount: z.number(),
      roleCount: z.number(),
      boostLevel: z.number(),
      boostCount: z.number().nullable(),
      createdAt: z.string(),
      owner: z.string(),
    }),
    handle: async ({ guild_id }) => {
      const guild = await discord.guilds.fetch(guild_id);
      // The channel cache also holds every thread seen since login.
      const channelCount = guild.channels.cache.filter((c) => !THREAD_TYPES.includes(c.type)).size;
      return structured({
        id: guild.id,
        name: guild.name,
        description: guild.description,
        memberCount: guild.memberCount,
        channelCount,
        roleCount: guild.roles.cache.size,
        boostLevel: guild.premiumTier,
        boostCount: guild.premiumSubscriptionCount,
        createdAt: guild.createdAt.toISOString(),
        owner: guild.ownerId,
      });
    },
  }),
  defineTool({
    name: "discord_list_channels",
    description:
      "List every channel in a server (threads excluded), in the order the Discord client shows them. Returns { categories: [{ id, name, position, channels: [...] }], uncategorized: [...] }: categories in display order, each with its channels, and the channels outside any category. Each channel has id, name, type (GuildText, GuildVoice, GuildAnnouncement, GuildStageVoice, GuildForum, GuildMedia…), parent_id and position. Within a parent, text-like channels (text, announcement, forum, media) come first and voice-like channels (voice, stage) below them, and position is the zero-based index within that group, as discord_set_channel_position takes it; a category's position is its index among categories. Read-only. Use discord_find_channel_by_name to locate a specific channel.",
    annotations: { title: "List channels", readOnlyHint: true, openWorldHint: true },
    schema: z.object({
      guild_id: guildId,
    }),
    outputSchema: z.object({
      categories: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          position: z.number(),
          channels: z.array(listedChannel),
        }),
      ),
      uncategorized: z.array(listedChannel),
    }),
    handle: async ({ guild_id }) => {
      const guild = await discord.guilds.fetch(guild_id);
      const channels = await fetchNonThreadChannels(guild);
      const categoryList = channels
        .filter((c) => c.type === ChannelType.GuildCategory)
        .sort(byPosition);
      // Grouped by id: category names repeat (decorative separators) and may be anything.
      const children = new Map<string, NonThreadGuildBasedChannel[]>(
        categoryList.map((c) => [c.id, []]),
      );
      const uncategorized: NonThreadGuildBasedChannel[] = [];
      for (const c of channels) {
        if (c.type === ChannelType.GuildCategory) continue;
        const siblings = c.parentId === null ? undefined : children.get(c.parentId);
        (siblings ?? uncategorized).push(c);
      }
      return structured({
        categories: categoryList.map((cat, position) => ({
          id: cat.id,
          name: cat.name,
          position,
          channels: listChildren(children.get(cat.id) ?? []),
        })),
        uncategorized: listChildren(uncategorized),
      });
    },
  }),
  defineTool({
    name: "discord_find_channel_by_name",
    description:
      "Find channels whose name contains a substring (case-insensitive). Threads are not searched. Returns { matches: [...] } with id, name, type and parent_id (the category, or null). Read-only. Useful for resolving a channel_id when you only know the channel's name.",
    annotations: { title: "Find channel by name", readOnlyHint: true, openWorldHint: true },
    schema: z.object({
      guild_id: guildId,
      name: z.string().describe("Case-insensitive substring to match against channel names."),
    }),
    outputSchema: z.object({ matches: z.array(channelSummary) }),
    handle: async ({ guild_id, name }) => {
      const guild = await discord.guilds.fetch(guild_id);
      const keyword = name.toLowerCase();
      const matches = (await fetchNonThreadChannels(guild))
        .filter((c) => c.name.toLowerCase().includes(keyword))
        .map((c) => ({ id: c.id, name: c.name, type: typeName(c.type), parent_id: c.parentId }));
      return structured({ matches });
    },
  }),
];

export default defineModule(tools);
