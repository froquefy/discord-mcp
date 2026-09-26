import { ChannelType, GuildChannel, NewsChannel, type GuildChannelEditOptions } from "discord.js";
import { z } from "zod";
import { discord, getGuildChannel, fetchChannelChecked } from "../client.js";
import { defineTool, defineModule, snowflake, guildId, intIn } from "./define.js";

/** Human-readable channel type names for error messages. */
const TYPE_LABELS: Partial<Record<ChannelType, string>> = {
  [ChannelType.GuildText]: "text channel",
  [ChannelType.GuildVoice]: "voice channel",
  [ChannelType.GuildCategory]: "category",
  [ChannelType.GuildAnnouncement]: "announcement channel",
  [ChannelType.GuildStageVoice]: "stage channel",
  [ChannelType.GuildForum]: "forum channel",
  [ChannelType.GuildMedia]: "media channel",
  [ChannelType.GuildDirectory]: "directory channel",
};

const typeLabel = (type: ChannelType) => TYPE_LABELS[type] ?? `channel of type ${type}`;

/** Channel types whose topic Discord lets you edit (Modify Channel: text, announcement, forum, media). */
const TOPIC_TYPES: ReadonlySet<ChannelType> = new Set([
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildForum,
  ChannelType.GuildMedia,
]);

/** Channel types that take a slowmode (rate_limit_per_user); announcement channels do not. */
const SLOWMODE_TYPES: ReadonlySet<ChannelType> = new Set([
  ChannelType.GuildText,
  ChannelType.GuildVoice,
  ChannelType.GuildStageVoice,
  ChannelType.GuildForum,
  ChannelType.GuildMedia,
]);

/** Channel types that carry an NSFW flag: every guild channel except categories and directories. */
const NSFW_TYPES: ReadonlySet<ChannelType> = new Set([
  ChannelType.GuildText,
  ChannelType.GuildVoice,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildStageVoice,
  ChannelType.GuildForum,
  ChannelType.GuildMedia,
]);

/**
 * The sorting groups Discord orders channels in: within one parent, text-like
 * channels come first and voice-like channels below them, each numbered from 0;
 * categories are ordered among themselves. Mirrors discord.js getSortableGroupTypes.
 */
const TEXT_LIKE: readonly ChannelType[] = [
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildForum,
  ChannelType.GuildMedia,
];
const VOICE_LIKE: readonly ChannelType[] = [ChannelType.GuildVoice, ChannelType.GuildStageVoice];

function sortableGroup(type: ChannelType): { types: readonly ChannelType[]; label: string } {
  if (TEXT_LIKE.includes(type))
    return { types: TEXT_LIKE, label: "text-like channels (text, announcement, forum, media)" };
  if (VOICE_LIKE.includes(type))
    return { types: VOICE_LIKE, label: "voice-like channels (voice, stage)" };
  if (type === ChannelType.GuildCategory) return { types: [type], label: "categories" };
  return { types: [type], label: `${typeLabel(type)}s` };
}

/**
 * The channels setPosition reorders `channel` among: the same sorting group and,
 * except for categories, the same parent. discord.js sorts exactly this set from the
 * cache before sending the positions PATCH, so its size bounds the valid positions.
 */
function positionSiblings(channel: GuildChannel): { size: number; label: string; scope: string } {
  const { types, label } = sortableGroup(channel.type);
  const isCategory = channel.type === ChannelType.GuildCategory;
  const size = channel.guild.channels.cache.filter(
    (c) => types.includes(c.type) && (isCategory || c.parentId === channel.parentId),
  ).size;
  const scope = isCategory
    ? "in the server"
    : channel.parent
      ? `in category "${channel.parent.name}"`
      : "outside any category";
  return { size, label, scope };
}

/** Tool definitions for guild channels: lifecycle, layout, following, and permission sync. */
const tools = [
  defineTool({
    name: "discord_create_channel",
    description:
      "Create a text channel, voice channel, or category in a server. Requires the Manage Channels permission. For forum channels use discord_create_forum_channel instead. Returns the new channel's name and ID.",
    annotations: {
      title: "Create channel",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    schema: z.object({
      guild_id: guildId.describe("Discord server (guild) ID (snowflake) to create the channel in."),
      name: z.string().describe("Name of the new channel (max 100 characters)."),
      type: z
        .enum(["text", "voice", "category"])
        .optional()
        .describe("Channel type to create. Defaults to 'text'."),
      topic: z
        .string()
        .optional()
        .describe("Optional channel topic/description. Applies to text channels only."),
      category_id: snowflake
        .optional()
        .describe("Optional category (snowflake) to nest the new channel under."),
    }),
    handle: async ({ guild_id, name, type, topic, category_id }) => {
      const guild = await discord.guilds.fetch(guild_id);
      const typeMap: Record<string, ChannelType> = {
        text: ChannelType.GuildText,
        voice: ChannelType.GuildVoice,
        category: ChannelType.GuildCategory,
      };
      const channelType = typeMap[type ?? "text"];
      const created = await guild.channels.create({
        name,
        type: channelType as
          ChannelType.GuildText | ChannelType.GuildVoice | ChannelType.GuildCategory,
        topic: channelType === ChannelType.GuildText ? topic : undefined,
        parent: category_id,
      });
      return {
        content: [
          { type: "text", text: `✅ Channel #${created.name} created (id: ${created.id}).` },
        ],
      };
    },
  }),
  defineTool({
    name: "discord_delete_channel",
    description:
      "Permanently delete a channel and all of its messages. IRREVERSIBLE. SAFE BY DEFAULT: dry_run is true unless explicitly set to false, so call it first to preview, then re-call with dry_run:false to actually delete. Requires the Manage Channels permission. An optional reason is recorded in the audit log.",
    annotations: {
      title: "Delete channel",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    schema: z.object({
      channel_id: snowflake.describe("ID (snowflake) of the channel to delete."),
      reason: z.string().optional().describe("Optional reason recorded in the server audit log."),
      dry_run: z
        .boolean()
        .default(true)
        .describe(
          "If true (default), only reports which channel would be deleted without deleting it. Set false to actually delete.",
        ),
    }),
    handle: async ({ channel_id, reason, dry_run }) => {
      const channel = await fetchChannelChecked(channel_id);
      if (!channel) throw new Error("Channel not found.");
      const channelName = "name" in channel ? channel.name : channel.id;
      if (dry_run) {
        return {
          content: [
            {
              type: "text",
              text: `🔍 Dry run: channel #${channelName} would be deleted. Re-call with dry_run:false to delete.`,
            },
          ],
        };
      }
      await channel.delete(reason);
      return { content: [{ type: "text", text: `✅ Channel #${channelName} deleted.` }] };
    },
  }),
  defineTool({
    name: "discord_edit_channel",
    description:
      "Update a channel's name, topic, slowmode, or NSFW flag. Only provided fields change, and at least one is required. topic applies to text, announcement, forum and media channels; slowmode to text, voice, stage, forum and media channels; nsfw to every channel type except categories. A field the channel's type does not support fails the call instead of being silently dropped. Requires the Manage Channels permission. Returns a confirmation naming the updated fields.",
    annotations: {
      title: "Edit channel",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    schema: z.object({
      channel_id: snowflake.describe("ID (snowflake) of the channel to edit."),
      name: z.string().min(1).max(100).optional().describe("New channel name (1–100 characters)."),
      topic: z
        .string()
        .max(4096)
        .optional()
        .describe(
          "New topic/description. Text and announcement channels allow up to 1024 characters, forum and media channels (their post guidelines) up to 4096. Pass an empty string to clear it.",
        ),
      slowmode: intIn(0, 21600)
        .optional()
        .describe(
          "Per-user message cooldown in seconds, 0–21600. 0 disables slowmode. Not supported on announcement channels or categories.",
        ),
      nsfw: z
        .boolean()
        .optional()
        .describe("Mark (true) or unmark (false) the channel as age-restricted (NSFW)."),
    }),
    handle: async ({ channel_id, name, topic, slowmode, nsfw }) => {
      const requested = { name, topic, slowmode, nsfw };
      const fields = Object.entries(requested)
        .filter(([, value]) => value !== undefined)
        .map(([field]) => field);
      if (fields.length === 0)
        throw new Error("Nothing to update: pass at least one of name, topic, slowmode or nsfw.");
      const channel = await getGuildChannel(channel_id);
      const supported: Record<string, ReadonlySet<ChannelType> | null> = {
        name: null,
        topic: TOPIC_TYPES,
        slowmode: SLOWMODE_TYPES,
        nsfw: NSFW_TYPES,
      };
      const unsupported = fields.filter((field) => supported[field]?.has(channel.type) === false);
      if (unsupported.length > 0)
        throw new Error(
          `#${channel.name} is a ${typeLabel(channel.type)}, which does not support ${unsupported.join(", ")}. Nothing was changed.`,
        );
      const editOptions: GuildChannelEditOptions = {};
      if (name !== undefined) editOptions.name = name;
      if (topic !== undefined) editOptions.topic = topic;
      if (slowmode !== undefined) editOptions.rateLimitPerUser = slowmode;
      if (nsfw !== undefined) editOptions.nsfw = nsfw;
      await channel.edit(editOptions);
      return {
        content: [
          { type: "text", text: `✅ Channel #${channel.name} updated (${fields.join(", ")}).` },
        ],
      };
    },
  }),
  defineTool({
    name: "discord_move_channel",
    description:
      "Move a channel into a category, or remove it from its category when category_id is omitted. Requires the Manage Channels permission. Use discord_set_channel_position to reorder within a category. Returns a confirmation.",
    annotations: {
      title: "Move channel",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    schema: z.object({
      channel_id: snowflake.describe("ID (snowflake) of the channel to move."),
      category_id: snowflake
        .optional()
        .describe("Target category (snowflake). Omit to move the channel out of any category."),
    }),
    handle: async ({ channel_id, category_id }) => {
      const channel = await getGuildChannel(channel_id);
      await channel.edit({ parent: category_id ?? null });
      return { content: [{ type: "text", text: `✅ Channel #${channel.name} moved.` }] };
    },
  }),
  defineTool({
    name: "discord_clone_channel",
    description:
      "Create a copy of a channel, including its name, topic, and permission overwrites (but not its messages). Requires the Manage Channels permission. Returns the cloned channel's name and ID.",
    annotations: {
      title: "Clone channel",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    schema: z.object({
      channel_id: snowflake.describe("ID (snowflake) of the channel to clone."),
      new_name: z
        .string()
        .optional()
        .describe("Optional name for the clone. Defaults to the source channel's name."),
    }),
    handle: async ({ channel_id, new_name }) => {
      const channel = await getGuildChannel(channel_id);
      // clone() spreads its options last, so a `name: undefined` key would override
      // the source name it defaults to and Discord would reject the nameless create.
      const cloned = await channel.clone(new_name ? { name: new_name } : {});
      return {
        content: [
          { type: "text", text: `✅ Channel cloned as #${cloned.name} (id: ${cloned.id}).` },
        ],
      };
    },
  }),
  defineTool({
    name: "discord_set_channel_position",
    description:
      "Set a channel's display order among its siblings. Discord orders channels in groups: within one category (or among the channels outside any category), text-like channels (text, announcement, forum, media) are numbered from 0 at the top and voice-like channels (voice, stage) are numbered separately from 0 below them; categories are ordered among categories. position is zero-based within the channel's own group, and a position past the end of that group fails instead of silently doing nothing. Use discord_move_channel to change which category it belongs to. Requires the Manage Channels permission. Returns a confirmation.",
    annotations: {
      title: "Set channel position",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    schema: z.object({
      channel_id: snowflake.describe("ID (snowflake) of the channel to reposition."),
      position: z
        .int()
        .min(0)
        .describe(
          "Zero-based position within the channel's group (0 = top): among the text-like or voice-like channels of the same category, or among categories. Must be less than the group's size.",
        ),
    }),
    handle: async ({ channel_id, position }) => {
      const channel = await getGuildChannel(channel_id);
      const { size, label, scope } = positionSiblings(channel);
      if (position >= size)
        throw new Error(
          `position ${position} is out of range: #${channel.name} is one of ${size} ${label} ${scope}, so valid positions are 0–${size - 1}.`,
        );
      await channel.setPosition(position);
      return {
        content: [
          {
            type: "text",
            text: `✅ Channel #${channel.name} moved to position ${position} of ${size} ${label} ${scope}.`,
          },
        ],
      };
    },
  }),
  defineTool({
    name: "discord_follow_announcement_channel",
    description:
      "Subscribe a target channel to an announcement (news) channel, so the source's published messages are reposted into the target. The source must be an announcement channel. Requires the Manage Webhooks permission in the target. Returns a confirmation.",
    annotations: {
      title: "Follow announcement channel",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    schema: z.object({
      source_channel_id: snowflake.describe(
        "ID (snowflake) of the announcement channel to follow.",
      ),
      target_channel_id: snowflake.describe(
        "ID (snowflake) of the channel that will receive published messages.",
      ),
    }),
    handle: async ({ source_channel_id, target_channel_id }) => {
      const source = await fetchChannelChecked(source_channel_id);
      if (!source || !(source instanceof NewsChannel))
        throw new Error("Source channel is not an announcement channel.");
      await fetchChannelChecked(target_channel_id);
      await source.addFollower(target_channel_id);
      return {
        content: [
          { type: "text", text: `✅ Now following announcement channel in target channel.` },
        ],
      };
    },
  }),
  defineTool({
    name: "discord_lock_channel_permissions",
    description:
      "Reset a channel's permission overwrites to exactly match its parent category (Discord's 'sync permissions'). The channel must be inside a category. Requires the Manage Channels and Manage Roles permissions. Returns a confirmation.",
    annotations: {
      title: "Sync channel permissions",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    schema: z.object({
      channel_id: snowflake.describe(
        "ID (snowflake) of the channel to sync with its parent category.",
      ),
    }),
    handle: async ({ channel_id }) => {
      const channel = await getGuildChannel(channel_id);
      await channel.lockPermissions();
      return {
        content: [
          {
            type: "text",
            text: `✅ Channel #${channel.name} permissions synced with parent category.`,
          },
        ],
      };
    },
  }),
];

export default defineModule(tools);
