import { ChannelType } from "discord.js";
import { z } from "zod";
import { discord, guildMembersEnabled } from "../client.js";
import { defineModule, defineTool, guildId, structured } from "./define.js";

/** Tool definitions for server statistics (members, channels, boosts). */
const tools = [
  defineTool({
    name: "discord_get_server_stats",
    description:
      "Get a snapshot of server metrics: total and online member counts, channel breakdown by type (threads excluded), role count, boost tier and count, and creation date. Member counts are Discord's approximate counts, fetched fresh on every call. Pass include_bot_count to also split members into humans and bots: that downloads the full member list over the gateway, needs the Server Members intent, and is slow on large servers; without it humans and bots are null. Read-only. Returns a JSON object.",
    annotations: { title: "Get server stats", readOnlyHint: true, openWorldHint: true },
    schema: z.object({
      guild_id: guildId,
      include_bot_count: z
        .boolean()
        .default(false)
        .describe(
          "If true, fetch every member to count humans vs bots. Requires the Server Members privileged intent (DISCORD_GUILD_MEMBERS not false). Default false.",
        ),
    }),
    outputSchema: z.object({
      name: z.string(),
      totalMembers: z.number(),
      onlineMembers: z.number().nullable(),
      humans: z.number().nullable(),
      bots: z.number().nullable(),
      channels: z.object({
        total: z.number(),
        text: z.number(),
        voice: z.number(),
        categories: z.number(),
        announcement: z.number(),
        stage: z.number(),
        forum: z.number(),
        media: z.number(),
      }),
      roles: z.number(),
      boostLevel: z.number(),
      boostCount: z.number(),
      createdAt: z.string(),
    }),
    handle: async ({ guild_id, include_bot_count }) => {
      // guild.memberCount only moves on GuildMembers-intent events, so it freezes at the
      // login-time value when that intent is off; a forced fetch with counts is always fresh.
      const guild = await discord.guilds.fetch({ guild: guild_id, withCounts: true, force: true });
      // GET /guilds/{id}/channels returns no threads, unlike guild.channels.cache.
      const channels = [...(await guild.channels.fetch()).values()].filter((c) => c !== null);
      const ofType = (type: ChannelType) => channels.filter((c) => c.type === type).length;

      let bots: number | null = null;
      let humans: number | null = null;
      if (include_bot_count) {
        if (!guildMembersEnabled)
          throw new Error(
            "include_bot_count needs the Server Members intent, which is disabled (DISCORD_GUILD_MEMBERS=false).",
          );
        const members = await guild.members.fetch();
        bots = members.filter((m) => m.user.bot).size;
        humans = members.size - bots;
      }
      const totalMembers = guild.approximateMemberCount ?? guild.memberCount;

      return structured({
        name: guild.name,
        totalMembers,
        onlineMembers: guild.approximatePresenceCount,
        humans,
        bots,
        channels: {
          total: channels.length,
          text: ofType(ChannelType.GuildText),
          voice: ofType(ChannelType.GuildVoice),
          categories: ofType(ChannelType.GuildCategory),
          announcement: ofType(ChannelType.GuildAnnouncement),
          stage: ofType(ChannelType.GuildStageVoice),
          forum: ofType(ChannelType.GuildForum),
          media: ofType(ChannelType.GuildMedia),
        },
        roles: guild.roles.cache.size - 1 /* excludes @everyone */,
        boostLevel: guild.premiumTier,
        boostCount: guild.premiumSubscriptionCount ?? 0,
        createdAt: guild.createdAt.toISOString(),
      });
    },
  }),
];

export default defineModule(tools);
