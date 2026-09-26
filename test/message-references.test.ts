import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Collection, MessageReferenceType, MessageType } from "discord.js";
import { discord } from "../src/client.js";
import messages from "../src/tools/messages.js";
import dm from "../src/tools/dm.js";

const GUILD = "111111111111111111";
const CHANNEL = "333333333333333333";
const SOURCE_CHANNEL = "343434343434343434";
const USER = "222222222222222222";
const PLAIN = "900000000000000001";
const REPLY = "900000000000000002";
const FORWARD = "900000000000000003";
const ORIGINAL = "800000000000000000";
const ORIGINAL_AT = "2026-08-15T12:00:00.000Z";

afterEach(() => mock.restoreAll());

function fakeMessage(
  id: string,
  offsetMs: number,
  extra: { type?: MessageType; content?: string; reference?: unknown; snapshots?: unknown[] } = {},
) {
  const createdTimestamp = Date.parse("2026-09-01T00:00:00Z") + offsetMs;
  return {
    id,
    type: extra.type ?? MessageType.Default,
    author: { tag: "alice", username: "alice" },
    content: extra.content ?? "",
    createdTimestamp,
    createdAt: new Date(createdTimestamp),
    attachments: new Collection(),
    embeds: [],
    pinned: false,
    reference: extra.reference ?? null,
    messageSnapshots: new Collection(
      (extra.snapshots ?? []).map((s, i) => [`${ORIGINAL}${i}`, s] as [string, unknown]),
    ),
  };
}

/** A plain message, a reply, and a forward whose own content is empty. */
function history() {
  return new Collection(
    [
      fakeMessage(PLAIN, 0, { content: "hello" }),
      fakeMessage(REPLY, 1000, {
        type: MessageType.Reply,
        content: "agreed",
        reference: {
          type: MessageReferenceType.Default,
          channelId: CHANNEL,
          guildId: GUILD,
          messageId: PLAIN,
        },
      }),
      fakeMessage(FORWARD, 2000, {
        reference: {
          type: MessageReferenceType.Forward,
          channelId: SOURCE_CHANNEL,
          guildId: GUILD,
          messageId: ORIGINAL,
        },
        snapshots: [
          {
            content: "the release is out",
            attachments: new Collection([["1", {}]]),
            embeds: [{ data: { title: "v2.3 changelog" } }],
            createdTimestamp: Date.parse(ORIGINAL_AT),
          },
        ],
      }),
    ].map((m) => [m.id, m]),
  );
}

function stubChannelHistory() {
  const channel = {
    id: CHANNEL,
    name: "chan",
    guildId: GUILD,
    isDMBased: () => false,
    isTextBased: () => true,
    messages: { fetch: async () => history() },
  };
  mock.method(discord.channels, "fetch", async () => channel as never);
}

const EXPECTED_FORWARD = {
  content: "the release is out",
  embeds: [{ title: "v2.3 changelog" }],
  attachments: 1,
  timestamp: ORIGINAL_AT,
  channel_id: SOURCE_CHANNEL,
  message_id: ORIGINAL,
};

type Summary = { id: string; reply_to?: string; forwarded?: unknown };
const byId = (list: Summary[]) => Object.fromEntries(list.map((m) => [m.id, m]));

test("read_messages exposes reply_to and forwarded, and omits them otherwise", async () => {
  stubChannelHistory();
  const result = await messages.handlers.get("discord_read_messages")!({ channel_id: CHANNEL });
  assert.ok(!result.isError, "the output must match the declared outputSchema");
  const out = byId((result.structuredContent as { messages: Summary[] }).messages);
  assert.equal(out[REPLY].reply_to, PLAIN);
  assert.equal(out[REPLY].forwarded, undefined);
  assert.deepEqual(out[FORWARD].forwarded, EXPECTED_FORWARD);
  assert.equal(out[FORWARD].reply_to, undefined, "a forward is not a reply");
  assert.ok(!("reply_to" in out[PLAIN]) && !("forwarded" in out[PLAIN]));
});

test("read_messages advertises the reference fields as optional", () => {
  const definition = messages.definitions.find((d) => d.name === "discord_read_messages")!;
  const item = (
    definition.outputSchema as {
      properties: { messages: { items: { properties: object; required: string[] } } };
    }
  ).properties.messages.items;
  assert.ok("reply_to" in item.properties && "forwarded" in item.properties);
  assert.ok(!item.required.includes("reply_to") && !item.required.includes("forwarded"));
});

test("search_messages matches a forward on the content it forwards", async () => {
  stubChannelHistory();
  const result = await messages.handlers.get("discord_search_messages")!({
    channel_id: CHANNEL,
    keyword: "RELEASE",
  });
  const matches = (result.structuredContent as { matches: Summary[] }).matches;
  assert.deepEqual(
    matches.map((m) => m.id),
    [FORWARD],
  );
  assert.deepEqual(matches[0].forwarded, EXPECTED_FORWARD);
});

test("search_guild_messages reads reply_to and forwarded from raw API messages", async () => {
  const raw = (id: string, extra: Record<string, unknown>) => ({
    id,
    type: 0,
    content: "",
    timestamp: "2026-09-01T00:00:00.000000+00:00",
    channel_id: CHANNEL,
    author: { id: USER, username: "alice", discriminator: "0" },
    embeds: [],
    attachments: [],
    ...extra,
  });
  mock.method(discord.rest, "get", (async () => ({
    total_results: 2,
    doing_deep_historical_index: false,
    messages: [
      [
        raw(REPLY, {
          type: MessageType.Reply,
          content: "agreed",
          message_reference: { type: 0, channel_id: CHANNEL, message_id: PLAIN },
        }),
      ],
      [
        raw(FORWARD, {
          message_reference: { type: 1, channel_id: SOURCE_CHANNEL, message_id: ORIGINAL },
          message_snapshots: [
            {
              message: {
                type: 0,
                content: "the release is out",
                attachments: [{ id: "1" }],
                embeds: [{ title: "v2.3 changelog" }],
                timestamp: ORIGINAL_AT,
              },
            },
          ],
        }),
      ],
    ],
  })) as never);
  mock.method(discord.guilds, "fetch", async () => ({ channels: { cache: new Map() } }) as never);
  const result = await messages.handlers.get("discord_search_guild_messages")!({
    guild_id: GUILD,
    query: "release",
  });
  assert.ok(!result.isError, JSON.stringify(result.content));
  const out = byId((result.structuredContent as { matches: Summary[] }).matches);
  assert.equal(out[REPLY].reply_to, PLAIN);
  assert.deepEqual(out[FORWARD].forwarded, EXPECTED_FORWARD);
});

test("read_dms exposes reply_to and forwarded too", async () => {
  mock.method(
    discord.users,
    "fetch",
    async () =>
      ({
        id: USER,
        username: "alice",
        createDM: async () => ({ messages: { fetch: async () => history() } }),
      }) as never,
  );
  const result = await dm.handlers.get("discord_read_dms")!({ user_id: USER });
  assert.ok(!result.isError, "the output must match the declared outputSchema");
  const out = byId((result.structuredContent as { messages: Summary[] }).messages);
  assert.equal(out[REPLY].reply_to, PLAIN);
  assert.deepEqual(out[FORWARD].forwarded, EXPECTED_FORWARD);
});
