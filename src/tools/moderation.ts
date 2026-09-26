import { AuditLogEvent, GuildMember, Role } from "discord.js";
import { z } from "zod";
import { discord } from "../client.js";
import { defineTool, defineModule, guildId, intIn, snowflake, structured } from "./define.js";

/** Longest stringified old/new value kept per change; big overwrite arrays are cut here. */
const MAX_CHANGE_VALUE_LENGTH = 300;

const auditLogChange = z.object({
  key: z.string(),
  old: z.string().optional(),
  new: z.string().optional(),
});

const auditLogEntry = z.object({
  id: z.string(),
  action: z.number(),
  executor: z.string().nullable(),
  executorId: z.string().nullable(),
  target: z.string().nullable(),
  targetId: z.string().nullable(),
  reason: z.string().nullable(),
  createdAt: z.string(),
  changes: z.array(auditLogChange),
  extra: z.record(z.string(), z.union([z.string(), z.number()])).nullable(),
});

/** Stringifies one audit-log change value compactly: strings as-is, the rest as JSON, capped. */
function compactValue(value: unknown): string {
  const text =
    typeof value === "string"
      ? value
      : (JSON.stringify(value, (_key, v: unknown) => (typeof v === "bigint" ? v.toString() : v)) ??
        String(value));
  return text.length > MAX_CHANGE_VALUE_LENGTH
    ? `${text.slice(0, MAX_CHANGE_VALUE_LENGTH - 1)}…`
    : text;
}

/**
 * Flattens an entry's `extra` into plain fields. discord.js puts a Role or GuildMember
 * there for overwrite events (reduced to its id/type) and nests channels as objects
 * (reduced to `<key>Id`); scalars pass through.
 */
function compactExtra(extra: unknown): Record<string, string | number> | null {
  if (extra === null || typeof extra !== "object") return null;
  if (extra instanceof Role) return { id: extra.id, name: extra.name, type: "role" };
  if (extra instanceof GuildMember) return { id: extra.id, type: "member" };
  const out: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(extra)) {
    if (typeof value === "string" || typeof value === "number") {
      // Uncached overwrite targets carry AuditLogOptionsType: "0" = role, "1" = member.
      if (key === "type" && value === "0") out[key] = "role";
      else if (key === "type" && value === "1") out[key] = "member";
      else out[key] = value;
    } else if (
      value &&
      typeof value === "object" &&
      typeof (value as { id?: unknown }).id === "string"
    ) {
      out[`${key}Id`] = (value as { id: string }).id;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Tool definitions for server moderation (audit log). */
const tools = [
  defineTool({
    name: "discord_get_audit_log",
    description:
      "Fetch the server's audit log, the record of administrative actions (bans, kicks, role/channel changes, etc.) with who performed them, on what, and exactly what changed. Newest first; filter by action type and/or by the user who performed the action, and page back with `before`. Requires the View Audit Log permission. Returns { entries: [...], nextCursor } where each entry has id, action (AuditLogEvent number), executor (tag) and executorId, targetId (plus target, the same ID, kept for compatibility), reason, createdAt, changes ([{ key, old, new }] with values stringified and long ones truncated) and extra (event-specific details such as channelId or count, or null). Read-only.",
    annotations: { title: "Get audit log", readOnlyHint: true, openWorldHint: true },
    schema: z.object({
      guild_id: guildId,
      limit: intIn(1, 100)
        .default(25)
        .describe("How many recent entries to fetch (1–100). Default 25."),
      action_type: z
        .union([z.enum(AuditLogEvent), z.int().min(1)])
        .optional()
        .describe(
          "Optional Discord AuditLogEvent numeric ID to filter by (e.g. 22 = MemberBanAdd). Accepts event IDs newer than the bundled enum. Omit for all action types.",
        ),
      user_id: snowflake
        .optional()
        .describe(
          "Only return actions performed by this user (the executor's user ID, snowflake). Omit for everyone.",
        ),
      before: snowflake
        .optional()
        .describe(
          "Pagination cursor: an audit log entry ID (snowflake). Returns only older entries; pass the previous response's nextCursor to page back.",
        ),
    }),
    outputSchema: z.object({ entries: z.array(auditLogEntry), nextCursor: z.string().nullable() }),
    handle: async ({ guild_id, limit, action_type, user_id, before }) => {
      const guild = await discord.guilds.fetch(guild_id);
      const logs = await guild.fetchAuditLogs({
        limit,
        type: action_type,
        user: user_id,
        before,
      });
      const entries = logs.entries.map((entry) => ({
        id: entry.id,
        action: entry.action,
        executor: entry.executor?.tag ?? null,
        executorId: entry.executorId ?? null,
        target: entry.targetId ?? null,
        targetId: entry.targetId ?? null,
        reason: entry.reason,
        createdAt: entry.createdAt.toISOString(),
        changes: entry.changes.map((change) => ({
          key: change.key,
          ...("old" in change ? { old: compactValue(change.old) } : {}),
          ...("new" in change ? { new: compactValue(change.new) } : {}),
        })),
        extra: compactExtra(entry.extra),
      }));
      const nextCursor = logs.entries.size === limit ? (logs.entries.lastKey() ?? null) : null;
      return structured({ entries, nextCursor });
    },
  }),
];

export default defineModule(tools);
