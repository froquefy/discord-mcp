import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ChannelType, Collection, GuildChannel } from "discord.js";
import { discord } from "../src/client.js";
import channels from "../src/tools/channels.js";

const GUILD = "111111111111111111";
const CHANNEL = "333333333333333333";
const CATEGORY = "444444444444444444";

afterEach(() => mock.restoreAll());

/** A GuildChannel-shaped stub that passes getGuildChannel's instanceof check. */
function fakeGuildChannel(props: Record<string, unknown>): GuildChannel {
  return Object.assign(Object.create(GuildChannel.prototype), {
    id: CHANNEL,
    guildId: GUILD,
    name: "chan",
    parentId: null,
    ...props,
  });
}

function stubChannel(channel: unknown): { fetches: number } {
  const counter = { fetches: 0 };
  mock.method(discord.channels, "fetch", async () => {
    counter.fetches++;
    return channel as never;
  });
  return counter;
}

const handler = (name: string) => channels.handlers.get(name)!;
const textOf = (res: { content: { text?: string }[] }) => res.content[0]?.text ?? "";

test("clone_channel without new_name sends no name key, so the source name is kept", async () => {
  const calls: Record<string, unknown>[] = [];
  const channel = fakeGuildChannel({
    type: ChannelType.GuildText,
    clone: async (options: Record<string, unknown>) => {
      calls.push(options);
      return { id: "555555555555555555", name: options.name ?? "chan" };
    },
  });
  stubChannel(channel);

  await handler("discord_clone_channel")({ channel_id: CHANNEL });
  assert.ok(!("name" in calls[0]), "a name: undefined key overrides clone()'s default name");

  await handler("discord_clone_channel")({ channel_id: CHANNEL, new_name: "copy" });
  assert.deepEqual(calls[1], { name: "copy" });
});

test("edit_channel applies topic and slowmode to every channel type that supports them", async () => {
  const cases: [ChannelType, Record<string, unknown>, Record<string, unknown>][] = [
    [ChannelType.GuildAnnouncement, { topic: "news" }, { topic: "news" }],
    [
      ChannelType.GuildForum,
      { topic: "rules", slowmode: 30 },
      { topic: "rules", rateLimitPerUser: 30 },
    ],
    [ChannelType.GuildMedia, { topic: "rules" }, { topic: "rules" }],
    [ChannelType.GuildVoice, { slowmode: 5 }, { rateLimitPerUser: 5 }],
    [ChannelType.GuildStageVoice, { slowmode: 5, nsfw: true }, { rateLimitPerUser: 5, nsfw: true }],
    [ChannelType.GuildText, { topic: "", slowmode: 0 }, { topic: "", rateLimitPerUser: 0 }],
  ];
  for (const [type, args, expected] of cases) {
    const edits: unknown[] = [];
    stubChannel(fakeGuildChannel({ type, edit: async (o: unknown) => void edits.push(o) }));
    const res = await handler("discord_edit_channel")({ channel_id: CHANNEL, ...args });
    assert.deepEqual(edits, [expected], `type ${type}`);
    assert.match(textOf(res), /^✅/);
    mock.restoreAll();
  }
});

test("edit_channel rejects a field the channel type does not support instead of dropping it", async () => {
  const cases: [ChannelType, Record<string, unknown>, RegExp][] = [
    [ChannelType.GuildAnnouncement, { slowmode: 10 }, /announcement channel.*slowmode/],
    [ChannelType.GuildVoice, { topic: "x" }, /voice channel.*topic/],
    [ChannelType.GuildCategory, { name: "ok", nsfw: true }, /category.*nsfw/],
  ];
  for (const [type, args, pattern] of cases) {
    const edits: unknown[] = [];
    stubChannel(fakeGuildChannel({ type, edit: async (o: unknown) => void edits.push(o) }));
    await assert.rejects(
      () => handler("discord_edit_channel")({ channel_id: CHANNEL, ...args }),
      pattern,
    );
    assert.equal(edits.length, 0, "a partially unsupported request must not PATCH anything");
    mock.restoreAll();
  }
});

test("edit_channel with no fields fails before any API call", async () => {
  const counter = stubChannel(fakeGuildChannel({ type: ChannelType.GuildText }));
  await assert.rejects(
    () => handler("discord_edit_channel")({ channel_id: CHANNEL }),
    /Nothing to update/,
  );
  assert.equal(counter.fetches, 0);
});

/** A guild whose channel cache holds the given channels; each gets `guild` wired back. */
function guildWith(list: GuildChannel[]) {
  const cache = new Collection<string, GuildChannel>(list.map((c) => [c.id, c]));
  const guild = { id: GUILD, channels: { cache, resolve: (id: string) => cache.get(id) ?? null } };
  for (const c of list) Object.assign(c, { guild });
  return guild;
}

test("set_channel_position validates against the channel's own sorting group", async () => {
  const moves: number[] = [];
  const target = fakeGuildChannel({
    id: CHANNEL,
    type: ChannelType.GuildText,
    parentId: CATEGORY,
    setPosition: async (p: number) => void moves.push(p),
  });
  const siblings = [
    target,
    fakeGuildChannel({
      id: "600000000000000001",
      type: ChannelType.GuildAnnouncement,
      parentId: CATEGORY,
    }),
    fakeGuildChannel({
      id: "600000000000000002",
      type: ChannelType.GuildForum,
      parentId: CATEGORY,
    }),
    // Voice-like siblings and channels of another parent are numbered separately.
    fakeGuildChannel({
      id: "600000000000000003",
      type: ChannelType.GuildVoice,
      parentId: CATEGORY,
    }),
    fakeGuildChannel({ id: "600000000000000004", type: ChannelType.GuildText, parentId: null }),
    fakeGuildChannel({ id: CATEGORY, name: "Info", type: ChannelType.GuildCategory }),
    // A cached thread under the category is not part of any sorting group.
    fakeGuildChannel({
      id: "600000000000000005",
      type: ChannelType.PublicThread,
      parentId: CATEGORY,
    }),
  ];
  guildWith(siblings);
  stubChannel(target);

  await assert.rejects(
    () => handler("discord_set_channel_position")({ channel_id: CHANNEL, position: 3 }),
    /out of range.*3 text-like channels.*in category "Info".*0–2/,
  );
  assert.equal(moves.length, 0, "an out-of-range position must not reach the API");

  const res = await handler("discord_set_channel_position")({ channel_id: CHANNEL, position: 2 });
  assert.deepEqual(moves, [2]);
  assert.match(textOf(res), /position 2 of 3/);
});

test("set_channel_position counts voice-like channels and categories as their own groups", async () => {
  const voice = fakeGuildChannel({
    type: ChannelType.GuildStageVoice,
    parentId: null,
    setPosition: async () => {},
  });
  guildWith([
    voice,
    fakeGuildChannel({ id: "600000000000000001", type: ChannelType.GuildText, parentId: null }),
  ]);
  stubChannel(voice);
  await assert.rejects(
    () => handler("discord_set_channel_position")({ channel_id: CHANNEL, position: 1 }),
    /1 voice-like channels .*outside any category/,
  );
  mock.restoreAll();

  const category = fakeGuildChannel({
    type: ChannelType.GuildCategory,
    setPosition: async () => {},
  });
  guildWith([
    category,
    fakeGuildChannel({ id: "600000000000000001", type: ChannelType.GuildCategory }),
    fakeGuildChannel({ id: "600000000000000002", type: ChannelType.GuildText, parentId: CHANNEL }),
  ]);
  stubChannel(category);
  const res = await handler("discord_set_channel_position")({ channel_id: CHANNEL, position: 1 });
  assert.match(textOf(res), /of 2 categories in the server/);
});

test("lock_channel_permissions documents both permissions it needs", () => {
  const d = channels.definitions.find((t) => t.name === "discord_lock_channel_permissions")!;
  assert.match(d.description, /Manage Channels/);
  assert.match(d.description, /Manage Roles/);
});
