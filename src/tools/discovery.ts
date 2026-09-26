import {
  ChannelType,
  DiscordAPIError,
  RESTJSONErrorCodes,
  type AnyThreadChannel,
  type FetchedThreadsMore,
  type ForumChannel,
  type Guild,
  type MediaChannel,
  type NewsChannel,
  type NonThreadGuildBasedChannel,
  type TextChannel,
} from "discord.js";
import { z } from "zod";
import { discord, fetchChannelChecked, isGuildAllowed } from "../client.js";
import { defineTool, defineModule, guildId, intIn, snowflake, structured } from "./define.js";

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

/** Channels whose threads discord_list_threads can list. */
const THREAD_PARENT_TYPES: readonly ChannelType[] = [
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildForum,
  ChannelType.GuildMedia,
];

type ThreadParent = TextChannel | NewsChannel | ForumChannel | MediaChannel;

const threadEntry = z.object({
  id: z.string(),
  name: z.string(),
  parent_id: z.string().nullable(),
  parent_name: z.string().nullable(),
  type: z.string(),
  archived: z.boolean().nullable(),
  locked: z.boolean().nullable(),
  message_count: z.number().nullable(),
  member_count: z.number().nullable(),
  created_at: z.string().nullable(),
  archive_timestamp: z.string().nullable(),
  applied_tags: z.array(z.string()),
});

function summarizeThread(guild: Guild, t: AnyThreadChannel): z.infer<typeof threadEntry> {
  return {
    id: t.id,
    name: t.name,
    parent_id: t.parentId,
    parent_name: t.parentId ? (guild.channels.cache.get(t.parentId)?.name ?? null) : null,
    type: typeName(t.type),
    archived: t.archived ?? null,
    locked: t.locked ?? null,
    message_count: t.messageCount ?? null,
    member_count: t.memberCount ?? null,
    created_at: t.createdAt?.toISOString() ?? null,
    archive_timestamp: t.archivedAt?.toISOString() ?? null,
    applied_tags: t.appliedTags ?? [],
  };
}

/** True for the errors Discord returns when the bot may not list private archived threads. */
function isAccessDenied(err: unknown): boolean {
  return (
    err instanceof DiscordAPIError &&
    (err.code === RESTJSONErrorCodes.MissingAccess ||
      err.code === RESTJSONErrorCodes.MissingPermissions)
  );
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
      // guild.memberCount freezes at login without the Server Members intent; the
      // approximate count from a forced fetch is always current.
      const guild = await discord.guilds.fetch({ guild: guild_id, withCounts: true, force: true });
      // The channel cache also holds every thread seen since login.
      const channelCount = guild.channels.cache.filter((c) => !THREAD_TYPES.includes(c.type)).size;
      return structured({
        id: guild.id,
        name: guild.name,
        description: guild.description,
        memberCount: guild.approximateMemberCount ?? guild.memberCount,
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
      "List every channel in a server (threads excluded; use discord_list_threads), in the order the Discord client shows them. Returns { categories: [{ id, name, position, channels: [...] }], uncategorized: [...] }: categories in display order, each with its channels, and the channels outside any category. Each channel has id, name, type (GuildText, GuildVoice, GuildAnnouncement, GuildStageVoice, GuildForum, GuildMedia…), parent_id and position. Within a parent, text-like channels (text, announcement, forum, media) come first and voice-like channels (voice, stage) below them, and position is the zero-based index within that group, as discord_set_channel_position takes it; a category's position is its index among categories. Read-only. Use discord_find_channel_by_name to locate a specific channel.",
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
      "Find channels whose name contains a substring (case-insensitive). Threads are not searched; use discord_list_threads for those. Returns { matches: [...] } with id, name, type and parent_id (the category, or null). Read-only. Useful for resolving a channel_id when you only know the channel's name.",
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
  defineTool({
    name: "discord_list_threads",
    description:
      "List threads in a server: threads of text and announcement channels and posts of forum and media channels. By default returns the active (non-archived) threads of the whole server, or of one parent channel when channel_id is given. With include_archived (requires channel_id) it also returns one page of that channel's archived threads, most recently archived first; if has_more is true, pass next_before back as before for the next page (active threads are omitted when before is set). Private archived threads need the Manage Threads permission and are skipped without it (private_archived_skipped: true). Read-only. Returns { threads: [...], active_total, has_more, next_before, private_archived_skipped }; each thread has id, name, parent_id, parent_name, type (PublicThread, PrivateThread, AnnouncementThread), archived, locked, message_count, member_count, created_at, archive_timestamp, applied_tags. Use discord_read_messages with a thread id to read it.",
    annotations: { title: "List threads", readOnlyHint: true, openWorldHint: true },
    schema: z
      .object({
        guild_id: guildId,
        channel_id: snowflake
          .optional()
          .describe(
            "Only list threads of this parent channel (snowflake): a text, announcement, forum or media channel of guild_id. Required with include_archived.",
          ),
        include_archived: z
          .boolean()
          .default(false)
          .describe(
            "If true, also list the parent channel's archived threads, one page at a time. Requires channel_id: Discord lists archived threads per channel. Default false.",
          ),
        limit: intIn(1, 100)
          .default(50)
          .describe(
            "Maximum active threads returned (newest first; active_total gives the full count), and page size of archived threads (1–100). Default 50.",
          ),
        before: z.iso
          .datetime({ offset: true })
          .optional()
          .describe(
            "Archived-thread paging cursor: an ISO timestamp. Pass the previous response's next_before to get older archived threads. Requires include_archived; active threads are omitted when set.",
          ),
      })
      .refine(
        (a) => !a.include_archived || a.channel_id !== undefined,
        "include_archived requires channel_id: Discord lists archived threads per parent channel.",
      )
      .refine(
        (a) => a.before === undefined || a.include_archived,
        "before pages through archived threads, so it requires include_archived (and channel_id).",
      ),
    outputSchema: z.object({
      threads: z.array(threadEntry),
      active_total: z.number().nullable(),
      has_more: z.boolean(),
      next_before: z.string().nullable(),
      private_archived_skipped: z.boolean(),
    }),
    handle: async ({ guild_id, channel_id, include_archived, limit, before }) => {
      const guild = await discord.guilds.fetch(guild_id);
      let parent: ThreadParent | undefined;
      if (channel_id !== undefined) {
        const channel = await fetchChannelChecked(channel_id);
        if (!channel || !("guildId" in channel) || channel.guildId !== guild_id)
          throw new Error(`Channel ${channel_id} is not a channel of guild ${guild_id}.`);
        if (!THREAD_PARENT_TYPES.includes(channel.type))
          throw new Error(
            `Channel ${channel_id} is a ${typeName(channel.type)}, which holds no threads. Pass a text, announcement, forum or media channel.`,
          );
        parent = channel as ThreadParent;
      }

      const threads: z.infer<typeof threadEntry>[] = [];
      let activeTotal: number | null = null;
      if (before === undefined) {
        const active = [...(await guild.channels.fetchActiveThreads()).threads.values()]
          .filter((t) => channel_id === undefined || t.parentId === channel_id)
          .sort((a, b) => compareIds(b.id, a.id));
        activeTotal = active.length;
        threads.push(...active.slice(0, limit).map((t) => summarizeThread(guild, t)));
      }

      let hasMore = false;
      let nextBefore: string | null = null;
      let privateSkipped = false;
      if (include_archived && parent) {
        const pages: FetchedThreadsMore[] = [
          await parent.threads.fetchArchived({ type: "public", limit, before }),
        ];
        // Only text channels hold private threads; listing them all needs Manage Threads.
        if (parent.type === ChannelType.GuildText) {
          try {
            pages.push(
              await parent.threads.fetchArchived({
                type: "private",
                fetchAll: true,
                limit,
                before,
              }),
            );
          } catch (err) {
            if (!isAccessDenied(err)) throw err;
            privateSkipped = true;
          }
        }
        const archived = pages
          .flatMap((page) => [...page.threads.values()])
          .sort((a, b) => (b.archiveTimestamp ?? 0) - (a.archiveTimestamp ?? 0));
        const page = archived.slice(0, limit);
        hasMore = archived.length > limit || pages.some((p) => p.hasMore === true);
        nextBefore = hasMore ? (page.at(-1)?.archivedAt?.toISOString() ?? null) : null;
        threads.push(...page.map((t) => summarizeThread(guild, t)));
      }

      return structured({
        threads,
        active_total: activeTotal,
        has_more: hasMore,
        next_before: nextBefore,
        private_archived_skipped: privateSkipped,
      });
    },
  }),
];

export default defineModule(tools);
