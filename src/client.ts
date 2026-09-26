import { join, resolve } from "node:path";
import { config as loadEnv } from "dotenv";
import {
  Client,
  Events,
  GatewayIntentBits,
  GuildChannel,
  Options,
  type MessageMentionOptions,
  PermissionsBitField,
  Status,
  Sweepers,
  type CloseEvent,
  type GuildTextBasedChannel,
} from "discord.js";
import { SWEEP } from "./constants.js";

// MCP clients spawn the server from their own working directory, so a .env next to
// the package (the documented location for from-source installs) is read too. The
// working directory's file wins when both define a key.
loadEnv({ path: [resolve(process.cwd(), ".env"), join(__dirname, "..", ".env")], quiet: true });

/**
 * Initializes the Discord.js client with the gateway intents (privileged ones
 * are opt-out via env) and exposes shared helpers used across all tool modules.
 */

// ─── Discord Client ────────────────────────────────────────────────────────────

const DISCORD_TOKEN = process.env.DISCORD_TOKEN;

/** Maximum time to wait for the gateway to reach READY before giving up. */
const LOGIN_TIMEOUT_MS = 30_000;

/** Longest rate-limit wait absorbed silently; longer limits fail the call. */
const MAX_RATE_LIMIT_WAIT_MS = 5_000;

/** What the gateway close codes that end a session for good usually mean. */
const FATAL_CLOSE_HINTS: Record<number, string> = {
  4004: "the token is invalid or was reset; update DISCORD_TOKEN",
  4013: "invalid intents were requested",
  4014: "a privileged intent is not enabled in the Developer Portal; enable Server Members / Message Content there, or set DISCORD_GUILD_MEMBERS=false / DISCORD_MESSAGE_CONTENT=false",
};

/**
 * Reads a boolean env flag. Unset means `fallback`; false/0/no/off disables, anything
 * else enables. Used to opt out of the two privileged intents when they are not enabled
 * in the Discord Developer Portal (otherwise the gateway closes with code 4014 on connect).
 */
function envEnabled(name: string, fallback = true): boolean {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") return fallback;
  return !/^(false|0|no|off)$/i.test(value.trim());
}

const messageContentEnabled = envEnabled("DISCORD_MESSAGE_CONTENT");
export const guildMembersEnabled = envEnabled("DISCORD_GUILD_MEMBERS");

/**
 * Mentions a message sent by this server may ping. @everyone and @here stay inert
 * unless the operator opts in with DISCORD_ALLOW_MASS_MENTIONS, so text relayed from
 * other users (or a prompt injection) cannot ping a whole server. An env var, not a
 * tool argument: the model must not be able to lift the restriction itself.
 * Applied to the bot client and to every WebhookClient.
 */
export const allowedMentions: MessageMentionOptions = envEnabled(
  "DISCORD_ALLOW_MASS_MENTIONS",
  false,
)
  ? { parse: ["users", "roles", "everyone"], repliedUser: true }
  : { parse: ["users", "roles"], repliedUser: true };

export const discord = new Client({
  allowedMentions,
  // No GuildMessages: nothing consumes MessageCreate, yet it caches every message plus
  // its author. GuildMembers must stay: GUILD_MEMBER_REMOVE is the only eviction event.
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildScheduledEvents,
    ...(messageContentEnabled ? [GatewayIntentBits.MessageContent] : []),
    ...(guildMembersEnabled ? [GatewayIntentBits.GuildMembers] : []),
  ],
  rest: {
    retries: 3,
    timeout: 15_000,
    // Waiting out a long rate limit blocks the tool call for minutes (channel renames
    // allow 2 per 10 min) and the request still fires after the MCP client gave up, so
    // the model retries into a growing queue. Fail fast instead; formatToolError says
    // when to retry.
    rejectOnRateLimit: (limit) =>
      limit.sublimitTimeout > 0 || limit.retryAfter > MAX_RATE_LIMIT_WAIT_MS,
  },
  sweepers: {
    ...Options.DefaultSweeperSettings,
    messages: SWEEP.messages,
    threads: SWEEP.threads,
    users: {
      interval: SWEEP.users.interval,
      filter: () => (user) => user.id !== user.client.user?.id,
    },
    guildMembers: {
      interval: SWEEP.guildMembers.interval,
      filter: () => (member) => member.id !== member.client.user?.id,
    },
    // Nothing reads guild.invites.cache back, and fetch() never clears stale entries.
    invites: { interval: SWEEP.invites.interval, filter: () => () => true },
  },
});

let discordReady = false;
let loginPromise: Promise<void> | null = null;
/** Set when a live session's gateway closed for good; the next login starts from a reset client. */
let sessionDead = false;

// Without an 'error' listener, an emitted client error crashes the Node process.
discord.on(Events.Error, (err) => console.error("Discord client error:", err.message));
discord.on(Events.ShardError, (err) => console.error("Discord shard error:", err.message));
// discord.js emits ShardDisconnect only for close codes it will not reconnect from, and
// keeps reporting its last status afterwards, so isReady() stays true on a dead gateway.
// (Events.Invalidated is declared but never emitted in discord.js 14.) A login attempt
// in flight handles its own disconnect, see login().
discord.on(Events.ShardDisconnect, (event: CloseEvent) => {
  if (!discordReady) return;
  const hint = FATAL_CLOSE_HINTS[event.code];
  console.error(
    `Discord gateway closed with code ${event.code}${hint ? ` (${hint})` : ""} and will not reconnect; the next tool call logs in again.`,
  );
  discordReady = false;
  sessionDead = true;
});

// ─── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Tears the client down so no half-open session survives, then re-arms what
 * Client#destroy disables for good: the cache sweepers and REST sweepers stop, and the
 * WebSocket manager stays flagged destroyed with its last status. discord.js itself
 * calls destroy() when login() fails, so a retry on the same client would otherwise run
 * with no sweepers at all and let every cache grow without bound.
 */
async function resetClient(): Promise<void> {
  await discord.destroy();
  discord.sweepers = new Sweepers(discord as Client<true>, discord.options.sweepers ?? {});
  (discord.rest as unknown as { setupSweepers(): void }).setupSweepers();
  const ws = discord.ws as unknown as { destroyed: boolean; status: Status };
  ws.destroyed = false;
  ws.status = Status.Idle;
}

/** One login attempt: resolves on READY, rejects on failure, fatal close, or timeout. */
async function login(token: string): Promise<void> {
  if (sessionDead) {
    await resetClient();
    sessionDead = false;
  }
  let cleanup = () => {};
  const ready = new Promise<void>((resolve, reject) => {
    const onReady = () => resolve();
    const onDisconnect = (event: CloseEvent) => {
      const hint = FATAL_CLOSE_HINTS[event.code];
      reject(
        new Error(`Discord closed the gateway with code ${event.code}${hint ? `: ${hint}` : ""}.`),
      );
    };
    const timer = setTimeout(
      () =>
        reject(
          new Error(
            `Discord did not reach READY within ${LOGIN_TIMEOUT_MS / 1000}s. Check the token and network, and that the Server Members / Message Content privileged intents are enabled in the Developer Portal (or disabled here via DISCORD_GUILD_MEMBERS=false / DISCORD_MESSAGE_CONTENT=false).`,
          ),
        ),
      LOGIN_TIMEOUT_MS,
    );
    discord.once(Events.ClientReady, onReady);
    discord.on(Events.ShardDisconnect, onDisconnect);
    cleanup = () => {
      clearTimeout(timer);
      discord.off(Events.ClientReady, onReady);
      discord.off(Events.ShardDisconnect, onDisconnect);
    };
  });
  ready.catch(() => {});

  try {
    try {
      await discord.login(token);
    } catch (err) {
      throw new Error(`Discord login failed: ${(err as Error).message}`, { cause: err });
    }
    await ready;
  } catch (err) {
    cleanup();
    // A timed-out attempt may still be connecting: destroy it so a late READY cannot
    // land after a retry has started a second identify (which replays every guild).
    await resetClient();
    throw err;
  }
  cleanup();
}

/**
 * Lazily connects to Discord on first tool call.
 * Allows the MCP server to start and respond to ListTools without a connection.
 */
export async function ensureConnected(): Promise<void> {
  if (discordReady) return;

  if (!DISCORD_TOKEN) {
    throw new Error("DISCORD_TOKEN is required. Set it in your MCP client config or a .env file.");
  }

  // Cleared only once the attempt settles: a second login replays every guild into the caches.
  if (!loginPromise) {
    loginPromise = login(DISCORD_TOKEN).then(
      () => {
        discordReady = true;
        loginPromise = null;
        console.error(`✅  Discord bot connected as ${discord.user?.tag}`);
      },
      (err: unknown) => {
        loginPromise = null;
        throw err;
      },
    );
  }

  await loginPromise;
}

/** Reads DISCORD_ALLOWED_GUILDS lazily so module import order cannot freeze an empty list. */
function allowedGuilds(): string[] {
  return (process.env.DISCORD_ALLOWED_GUILDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

/** True when DISCORD_ALLOWED_GUILDS contains at least one guild ID. */
export function allowListActive(): boolean {
  return allowedGuilds().length > 0;
}

/** True if the guild is in DISCORD_ALLOWED_GUILDS, or when no allow-list is configured (empty list allows all guilds). */
export function isGuildAllowed(guildId: string): boolean {
  const list = allowedGuilds();
  return list.length === 0 || list.includes(guildId);
}

/**
 * Central allow-list gate for resources reached without a guild_id input
 * (channel/thread/webhook IDs resolve to a guild only after fetching).
 */
export function assertAllowedGuild(guildId: string | null | undefined): void {
  if (guildId && !isGuildAllowed(guildId))
    throw new Error(`Guild ${guildId} is not in the DISCORD_ALLOWED_GUILDS allow-list.`);
}

/** Fetches a channel and enforces the guild allow-list before returning it. */
export async function fetchChannelChecked(channelId: string, { force = false } = {}) {
  const channel = await discord.channels.fetch(channelId, { force });
  if (channel && "guildId" in channel) assertAllowedGuild(channel.guildId);
  return channel;
}

/**
 * Fetches a channel by ID and guarantees it is a guild channel that holds
 * messages: text, announcement, voice/stage text, or a thread of any kind.
 * @param channelId - Discord snowflake ID of the channel.
 * @throws {Error} If the channel does not exist or is not a message-capable guild channel.
 */
export async function getTextChannel(channelId: string): Promise<GuildTextBasedChannel> {
  const id = validateId(channelId, "channel_id");
  const channel = await fetchChannelChecked(id);
  if (!channel || channel.isDMBased() || !channel.isTextBased())
    throw new Error(`Channel ${id} is not a message-capable guild channel or doesn't exist.`);
  return channel;
}

/**
 * Fetches a channel by ID and guarantees it is a non-thread guild channel
 * (text, voice, category, announcement, stage, forum…).
 * @param channelId - Discord snowflake ID of the channel.
 * @throws {Error} If the channel does not exist or is not a guild channel.
 */
export async function getGuildChannel(channelId: string): Promise<GuildChannel> {
  const id = validateId(channelId, "channel_id");
  const channel = await fetchChannelChecked(id);
  if (!channel || !(channel instanceof GuildChannel))
    throw new Error(`Channel ${id} is not a guild channel or doesn't exist.`);
  return channel;
}

/**
 * Parses permission flag names from an array or a JSON-encoded array string
 * (some MCP clients serialize arrays), validating every name against
 * PermissionsBitField.Flags so unknown flags fail with the culprit named.
 */
export function parsePermissionNames(value: string[] | string | undefined): string[] {
  if (value === undefined) return [];
  let names: unknown = value;
  if (typeof value === "string") {
    try {
      names = JSON.parse(value);
    } catch {
      throw new Error(
        `Invalid permission list: "${value}" is not a JSON array. Pass an array like ["SendMessages"].`,
      );
    }
  }
  if (!Array.isArray(names) || !names.every((n) => typeof n === "string"))
    throw new Error("Invalid permission list: expected an array of permission flag names.");
  for (const name of names) {
    // Own keys only: `in` would also accept inherited names like "toString" or "__proto__".
    if (!Object.hasOwn(PermissionsBitField.Flags, name))
      throw new Error(
        `Unknown permission flag: "${name}". Use Discord PermissionsBitField flag names like "SendMessages".`,
      );
  }
  return names;
}

/**
 * Validates that a value is a proper Discord snowflake ID (17-20 digit number).
 * @param value - The raw value to validate.
 * @param label - A human-readable label used in the error message (e.g. "guild_id").
 * @returns The validated ID as a string.
 * @throws {Error} If the value is not a valid snowflake.
 */
export function validateId(value: unknown, label: string): string {
  const id = String(value ?? "");
  if (!/^\d{17,20}$/.test(id))
    throw new Error(`Invalid ${label}: "${id}". Must be a Discord snowflake ID (17-20 digits).`);
  return id;
}

/**
 * Converts a PermissionsBitField into a human-readable array of permission names.
 * By default only the bits actually set are listed, so an Administrator role reads
 * back as ["Administrator", ...its other set bits] rather than every flag: a list
 * that a caller edits and writes back must not turn Administrator into its expansion.
 * The deprecated alias ManageEmojisAndStickers (same bit as ManageGuildExpressions)
 * is never listed.
 * @param perms - The bitfield to serialize.
 * @param options.expandAdministrator - List every flag when Administrator is set. Only
 * for EFFECTIVE permissions (what a member can actually do), never for a role's or an
 * overwrite's own permission set.
 * @returns Array of permission flag names (e.g. ["SendMessages", "ViewChannel"]).
 */
export function serializePermissions(
  perms: Readonly<PermissionsBitField>,
  { expandAdministrator = false }: { expandAdministrator?: boolean } = {},
): string[] {
  const deprecatedAliases = new Set(["ManageEmojisAndStickers"]);
  return Object.keys(PermissionsBitField.Flags).filter(
    (flag) =>
      !deprecatedAliases.has(flag) &&
      perms.has(flag as keyof typeof PermissionsBitField.Flags, expandAdministrator),
  );
}

/**
 * Builds a PermissionsBitField from an array of permission flag names.
 * Inverse of {@link serializePermissions}.
 * @param names - Permission flag names (e.g. ["SendMessages", "ViewChannel"]).
 * @returns A PermissionsBitField with those flags set.
 */
export function deserializePermissions(names: string[]): PermissionsBitField {
  return new PermissionsBitField(
    names.map((p) => PermissionsBitField.Flags[p as keyof typeof PermissionsBitField.Flags]),
  );
}
