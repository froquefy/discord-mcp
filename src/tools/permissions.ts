import { PermissionOverwriteOptions, GuildChannel, OverwriteType } from "discord.js";
import { z } from "zod";
import { discord, getGuildChannel, serializePermissions, parsePermissionNames } from "../client.js";
import { defineTool, defineModule, snowflake, guildId, structured } from "./define.js";

/**
 * Flag names as an array, or a JSON-encoded array string (some clients serialize
 * arrays). Parsed and validated at schema time, so handlers receive a string[]
 * (empty when omitted) and unknown flag names fail as argument errors.
 */
const permFlags = z
  .union([z.array(z.string()), z.string()])
  .optional()
  .transform((value, ctx) => {
    try {
      return parsePermissionNames(value);
    } catch (err) {
      ctx.addIssue({ code: "custom", message: (err as Error).message });
      return z.NEVER;
    }
  });

/** The allow / deny lists shared by the two set_*_permission tools. */
const overwriteFlagsShape = {
  allow: permFlags.describe(
    "Permission flag names to allow, e.g. ['SendMessages','ViewChannel'] (or the same array JSON-encoded as a string). Uses Discord PermissionsBitField flag names.",
  ),
  deny: permFlags.describe(
    "Permission flag names to deny, e.g. ['SendMessages'] (or the same array JSON-encoded as a string).",
  ),
  reason: z.string().optional().describe("Optional reason recorded in the server audit log."),
};

type OverwriteFlags = { allow: string[]; deny: string[] };

/**
 * Object-level checks for the allow/deny lists: at least one flag must be given
 * (an empty call would only create an empty overwrite), and no flag may appear in
 * both lists (discord.js would silently let the deny win).
 */
function checkOverwriteFlags(args: OverwriteFlags, ctx: z.RefinementCtx): void {
  if (args.allow.length + args.deny.length === 0)
    ctx.addIssue({
      code: "custom",
      message: "Provide at least one permission flag in allow or deny.",
    });
  const overlap = overlappingFlags(args);
  if (overlap.length > 0)
    ctx.addIssue({
      code: "custom",
      message: `A flag can be in only one of allow and deny; found in both: ${overlap.join(", ")}.`,
    });
}

/** Flag names that appear in both the allow and the deny list. */
function overlappingFlags({ allow, deny }: OverwriteFlags): string[] {
  const denied = new Set(deny);
  return [...new Set(allow)].filter((flag) => denied.has(flag));
}

/** Maps the lists onto discord.js overwrite options: true = allow, false = deny. */
function toOverwriteOptions({ allow, deny }: OverwriteFlags): PermissionOverwriteOptions {
  const options: Record<string, boolean> = {};
  for (const p of allow) options[p] = true;
  for (const p of deny) options[p] = false;
  return options as PermissionOverwriteOptions;
}

/** Human-readable summary of what an overwrite update changed. */
function describeChange({ allow, deny }: OverwriteFlags): string {
  return [
    allow.length ? `allowed: ${allow.join(", ")}` : "",
    deny.length ? `denied: ${deny.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("; ");
}

const channelOverwriteSummary = z.object({
  id: z.string(),
  type: z.string(),
  allow: z.array(z.string()),
  deny: z.array(z.string()),
});

const auditOverwriteSummary = z.object({
  entity: z.string(),
  type: z.string(),
  allow: z.array(z.string()),
  deny: z.array(z.string()),
});

/** Tool definitions for viewing and managing per-channel permission overwrites. */
const tools = [
  defineTool({
    name: "discord_get_channel_permissions",
    description:
      "List every permission overwrite on a channel, per role and per member, with the allowed and denied permission flags for each. Read-only. Use discord_audit_permissions for a server-wide report across all channels.",
    annotations: { title: "Get channel permissions", readOnlyHint: true, openWorldHint: true },
    schema: z.object({
      channel_id: snowflake.describe("ID (snowflake) of the channel to inspect."),
    }),
    outputSchema: z.object({
      overwrites: z.array(channelOverwriteSummary),
    }),
    handle: async ({ channel_id }) => {
      const channel = await getGuildChannel(channel_id);
      const overwrites = channel.permissionOverwrites.cache.map((ow) => ({
        id: ow.id,
        type: ow.type === 0 ? "role" : "member",
        allow: serializePermissions(ow.allow),
        deny: serializePermissions(ow.deny),
      }));
      return structured({ overwrites });
    },
  }),
  defineTool({
    name: "discord_set_role_permission",
    description:
      "Add or update a per-channel permission overwrite for a role, allowing and/or denying specific permissions. Merges with the role's existing overwrite (flags you don't list are left as they are); a flag may not be both allowed and denied, and at least one flag is required. Denying View Channel to @everyone (whose role ID is the server ID) also locks the bot out unless it holds an allow overwrite of its own; grant that with discord_set_member_permission before the deny. Requires the Manage Roles permission. Use discord_set_member_permission to target a single member instead.",
    annotations: {
      title: "Set role channel permission",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    schema: z
      .object({
        channel_id: snowflake.describe("ID (snowflake) of the channel to set the overwrite on."),
        role_id: snowflake.describe(
          "ID (snowflake) of a role in the channel's server to grant/deny permissions for. The @everyone role's ID is the server ID.",
        ),
        ...overwriteFlagsShape,
      })
      .superRefine(checkOverwriteFlags),
    handle: async ({ channel_id, role_id, allow, deny, reason }) => {
      const channel = await getGuildChannel(channel_id);
      const role = await channel.guild.roles.fetch(role_id);
      if (!role)
        throw new Error(
          `Role ${role_id} does not exist in the server of #${channel.name}; role_id must be a role of that server (the @everyone role's ID is the server ID). To target a user, use discord_set_member_permission.`,
        );
      // An explicit type skips discord.js's cache-only role/user resolution.
      await channel.permissionOverwrites.edit(role.id, toOverwriteOptions({ allow, deny }), {
        type: OverwriteType.Role,
        reason,
      });
      return {
        content: [
          {
            type: "text",
            text: `✅ Permissions updated for role "${role.name}" on #${channel.name} (${describeChange({ allow, deny })}).`,
          },
        ],
      };
    },
  }),
  defineTool({
    name: "discord_set_member_permission",
    description:
      "Add or update a per-channel permission overwrite for a single member, allowing and/or denying specific permissions. Merges with the member's existing overwrite (flags you don't list are left as they are); a flag may not be both allowed and denied, and at least one flag is required. Works whether or not the user is cached. Requires the Manage Roles permission. Use discord_set_role_permission to target a whole role instead.",
    annotations: {
      title: "Set member channel permission",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    schema: z
      .object({
        channel_id: snowflake.describe("ID (snowflake) of the channel to set the overwrite on."),
        user_id: snowflake.describe("ID (snowflake) of the member to grant/deny permissions for."),
        ...overwriteFlagsShape,
      })
      .superRefine(checkOverwriteFlags),
    handle: async ({ channel_id, user_id, allow, deny, reason }) => {
      const channel = await getGuildChannel(channel_id);
      // An explicit type skips discord.js's cache-only user resolution, which fails
      // for any user not currently cached ("not a User nor a Role").
      await channel.permissionOverwrites.edit(user_id, toOverwriteOptions({ allow, deny }), {
        type: OverwriteType.Member,
        reason,
      });
      return {
        content: [
          {
            type: "text",
            text: `✅ Permissions updated for member ${user_id} on #${channel.name} (${describeChange({ allow, deny })}).`,
          },
        ],
      };
    },
  }),
  defineTool({
    name: "discord_reset_channel_permissions",
    description:
      "Remove ALL permission overwrites on a channel, so only role/server-level permissions apply. Does NOT re-sync with the category; use discord_lock_channel_permissions for that. IRREVERSIBLE: the cleared overwrites cannot be recovered. Requires the Manage Roles permission.",
    annotations: {
      title: "Reset channel permissions",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    schema: z.object({
      channel_id: snowflake.describe(
        "ID (snowflake) of the channel whose overwrites will be cleared.",
      ),
      reason: z.string().optional().describe("Optional reason recorded in the server audit log."),
    }),
    handle: async ({ channel_id, reason }) => {
      const channel = await getGuildChannel(channel_id);
      await channel.permissionOverwrites.set([], reason);
      return {
        content: [
          { type: "text", text: `✅ All permission overwrites cleared on #${channel.name}.` },
        ],
      };
    },
  }),
  defineTool({
    name: "discord_copy_permissions",
    description:
      "Replace the target channel's permission overwrites with a copy of the source channel's. Both channels must be in the same server (role and member overwrites do not carry across servers). The target's existing overwrites are overwritten wholesale. Requires the Manage Roles permission. Returns a confirmation.",
    annotations: {
      title: "Copy channel permissions",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    schema: z.object({
      source_channel_id: snowflake.describe(
        "ID (snowflake) of the channel to copy overwrites from.",
      ),
      target_channel_id: snowflake.describe(
        "ID (snowflake) of the channel whose overwrites will be replaced; must be in the same server as the source.",
      ),
      reason: z.string().optional().describe("Optional reason recorded in the server audit log."),
    }),
    handle: async ({ source_channel_id, target_channel_id, reason }) => {
      const source = await getGuildChannel(source_channel_id);
      const target = await getGuildChannel(target_channel_id);
      // Role IDs (including @everyone, whose ID is the source server's ID) do not exist in
      // another server, so a cross-server copy would silently drop them and could open
      // a private target channel to everyone.
      if (source.guildId !== target.guildId)
        throw new Error(
          `#${source.name} and #${target.name} are in different servers; permission overwrites can only be copied between channels of the same server.`,
        );
      const overwrites = source.permissionOverwrites.cache.map((ow) => ({
        id: ow.id,
        type: ow.type,
        allow: ow.allow,
        deny: ow.deny,
      }));
      await target.permissionOverwrites.set(overwrites, reason);
      return {
        content: [
          { type: "text", text: `✅ Permissions copied from #${source.name} to #${target.name}.` },
        ],
      };
    },
  }),
  defineTool({
    name: "discord_audit_permissions",
    description:
      "Generate a server-wide permission report: for every channel that has overwrites, lists each role/member and their allowed/denied permissions (entity names resolved). Read-only. Returns { channels: [...] } with channel, channelId, overwrites. Use discord_get_channel_permissions for a single channel.",
    annotations: { title: "Audit permissions", readOnlyHint: true, openWorldHint: true },
    schema: z.object({
      guild_id: guildId,
    }),
    outputSchema: z.object({
      channels: z.array(
        z.object({
          channel: z.string(),
          channelId: z.string(),
          overwrites: z.array(auditOverwriteSummary),
        }),
      ),
    }),
    handle: async ({ guild_id }) => {
      const guild = await discord.guilds.fetch(guild_id);
      await guild.channels.fetch();
      await guild.roles.fetch();
      const memberIdsNeeded = new Set<string>();
      guild.channels.cache.forEach((ch) => {
        if (ch instanceof GuildChannel) {
          ch.permissionOverwrites.cache.forEach((ow) => {
            if (ow.type === 1) memberIdsNeeded.add(ow.id);
          });
        }
      });
      // From the fetch results, not the cache: a sweep can fire before the read-back.
      const fetched = await Promise.all(
        [...memberIdsNeeded].map((id) => guild.members.fetch(id).catch(() => null)),
      );
      const memberTags = new Map(fetched.filter((m) => m !== null).map((m) => [m.id, m.user.tag]));
      const report: Record<string, unknown>[] = [];
      guild.channels.cache
        .filter((c) => c instanceof GuildChannel)
        .forEach((ch) => {
          const gch = ch as GuildChannel;
          const overwrites = gch.permissionOverwrites.cache.map((ow) => {
            const isRole = ow.type === 0;
            const entity = isRole
              ? (guild.roles.cache.get(ow.id)?.name ?? ow.id)
              : (memberTags.get(ow.id) ?? ow.id);
            return {
              entity,
              type: isRole ? "role" : "member",
              allow: serializePermissions(ow.allow),
              deny: serializePermissions(ow.deny),
            };
          });
          if (overwrites.length > 0)
            report.push({ channel: gch.name, channelId: gch.id, overwrites });
        });
      return structured({ channels: report });
    },
  }),
];

export default defineModule(tools);
