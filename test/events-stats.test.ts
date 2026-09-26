import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ChannelType, Collection, GuildChannel, GuildScheduledEventEntityType } from "discord.js";
import { discord } from "../src/client.js";
import scheduledEvents from "../src/tools/scheduledEvents.js";
import stats from "../src/tools/stats.js";

const GUILD = "111111111111111111";
const OTHER_GUILD = "222222222222222222";
const CHANNEL = "333333333333333333";
const EVENT = "444444444444444444";

afterEach(() => mock.restoreAll());

/** A channel that passes getGuildChannel's `instanceof GuildChannel` check. */
function guildChannelIn(guildId: string) {
  return Object.assign(Object.create(GuildChannel.prototype), {
    id: CHANNEL,
    guildId,
    isDMBased: () => false,
  });
}

function stubExternalEvent() {
  const createInviteURL = mock.fn(async () => "https://discord.gg/abc");
  const fetch = mock.fn(async () => ({
    entityType: GuildScheduledEventEntityType.External,
    createInviteURL,
  }));
  mock.method(discord.guilds, "fetch", async () => ({ scheduledEvents: { fetch } }) as never);
  return { createInviteURL, fetch };
}

test("create_event_invite refuses a channel from another guild", async () => {
  const { createInviteURL } = stubExternalEvent();
  mock.method(discord.channels, "fetch", async () => guildChannelIn(OTHER_GUILD) as never);
  await assert.rejects(
    scheduledEvents.handlers.get("discord_create_event_invite")!({
      guild_id: GUILD,
      event_id: EVENT,
      channel_id: CHANNEL,
    }),
    /does not belong to guild/,
  );
  assert.equal(createInviteURL.mock.callCount(), 0, "no invite may be minted");
});

test("create_event_invite accepts a channel of the event's own guild", async () => {
  const { createInviteURL } = stubExternalEvent();
  mock.method(discord.channels, "fetch", async () => guildChannelIn(GUILD) as never);
  const result = await scheduledEvents.handlers.get("discord_create_event_invite")!({
    guild_id: GUILD,
    event_id: EVENT,
    channel_id: CHANNEL,
  });
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
  assert.equal(createInviteURL.mock.callCount(), 1);
});

test("get_scheduled_event bypasses the cache, which never carries user_count", async () => {
  const fetch = mock.fn(async () => {
    throw new Error("stop after capturing the options");
  });
  mock.method(discord.guilds, "fetch", async () => ({ scheduledEvents: { fetch } }) as never);
  await assert.rejects(
    scheduledEvents.handlers.get("discord_get_scheduled_event")!({
      guild_id: GUILD,
      event_id: EVENT,
    }),
    /stop after capturing/,
  );
  assert.deepEqual(fetch.mock.calls[0].arguments[0], {
    guildScheduledEvent: EVENT,
    withUserCount: true,
    force: true,
  });
});

function stubGuild(memberFetch = async () => new Collection()) {
  const guildFetch = mock.fn(async () => ({
    name: "g",
    memberCount: 10,
    approximateMemberCount: 3574,
    approximatePresenceCount: 379,
    channels: {
      fetch: async () =>
        new Collection([
          ["1", { type: ChannelType.GuildText }],
          ["2", { type: ChannelType.GuildVoice }],
          ["3", { type: ChannelType.GuildCategory }],
          ["4", { type: ChannelType.GuildAnnouncement }],
          ["5", { type: ChannelType.GuildForum }],
        ]),
    },
    members: { fetch: memberFetch },
    roles: { cache: { size: 5 } },
    premiumTier: 3,
    premiumSubscriptionCount: 17,
    createdAt: new Date("2019-09-18T13:52:11.523Z"),
  }));
  mock.method(discord.guilds, "fetch", guildFetch as never);
  return guildFetch;
}

test("get_server_stats reports fresh approximate counts and skips the member list", async () => {
  const memberFetch = mock.fn(async () => new Collection());
  const guildFetch = stubGuild(memberFetch);
  const result = await stats.handlers.get("discord_get_server_stats")!({ guild_id: GUILD });
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
  assert.deepEqual(guildFetch.mock.calls[0].arguments[0], {
    guild: GUILD,
    withCounts: true,
    force: true,
  });
  const data = result.structuredContent as Record<string, unknown>;
  assert.equal(data.totalMembers, 3574, "the gateway memberCount can be frozen at login");
  assert.equal(data.onlineMembers, 379);
  assert.equal(data.humans, null);
  assert.equal(data.bots, null);
  assert.equal(memberFetch.mock.callCount(), 0, "no full member download unless asked");
  assert.deepEqual(data.channels, {
    total: 5,
    text: 1,
    voice: 1,
    categories: 1,
    announcement: 1,
    stage: 0,
    forum: 1,
    media: 0,
  });
});

test("get_server_stats counts humans and bots from the full member list on request", async () => {
  stubGuild(
    async () =>
      new Collection([
        ["a", { user: { bot: false } }],
        ["b", { user: { bot: true } }],
        ["c", { user: { bot: false } }],
      ]),
  );
  const result = await stats.handlers.get("discord_get_server_stats")!({
    guild_id: GUILD,
    include_bot_count: true,
  });
  const data = result.structuredContent as Record<string, unknown>;
  assert.equal(data.humans, 2);
  assert.equal(data.bots, 1);
});
