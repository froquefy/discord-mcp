import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ZodError } from "zod";
import { embedLength } from "discord.js";
import { discord } from "../src/client.js";
import {
  buildEmbed,
  embedArraySchema,
  embedInputLength,
  embedObjectSchema,
  EMBED_LIMITS,
} from "../src/embeds.js";
import messages from "../src/tools/messages.js";
import dm from "../src/tools/dm.js";
import webhooks from "../src/tools/webhooks.js";

const CHANNEL = "333333333333333333";
const USER = "222222222222222222";

afterEach(() => mock.restoreAll());

const text = (n: number) => "x".repeat(n);

function issuesOf(error: unknown): string {
  assert.ok(error instanceof ZodError, `expected a ZodError, got ${String(error)}`);
  return error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(" | ");
}

test("each embed field is capped at Discord's limit, with the field named", () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ title: text(EMBED_LIMITS.title + 1) }, "title"],
    [{ description: text(EMBED_LIMITS.description + 1) }, "description"],
    [{ footer: text(EMBED_LIMITS.footer + 1) }, "footer"],
    [{ author: { name: text(EMBED_LIMITS.authorName + 1) } }, "author.name"],
    [{ author: { name: "" } }, "author.name"],
    [{ fields: [{ name: "", value: "v" }] }, "fields.0.name"],
    [{ fields: [{ name: text(EMBED_LIMITS.fieldName + 1), value: "v" }] }, "fields.0.name"],
    [{ fields: [{ name: "n", value: "" }] }, "fields.0.value"],
    [{ fields: [{ name: "n", value: text(EMBED_LIMITS.fieldValue + 1) }] }, "fields.0.value"],
    [
      {
        fields: Array.from({ length: EMBED_LIMITS.fields + 1 }, () => ({ name: "n", value: "v" })),
      },
      "fields",
    ],
  ];
  for (const [input, path] of cases) {
    const parsed = embedObjectSchema.safeParse(input);
    assert.equal(parsed.success, false, JSON.stringify(input).slice(0, 80));
    assert.ok(
      parsed.error!.issues.some((i) => i.path.join(".") === path),
      `expected an issue at ${path}, got ${issuesOf(parsed.error)}`,
    );
  }
});

test("each embed field accepts exactly its limit", () => {
  const parsed = embedObjectSchema.safeParse({
    title: text(EMBED_LIMITS.title),
    fields: Array.from({ length: EMBED_LIMITS.fields }, () => ({
      name: text(1),
      value: text(1),
    })),
    author: { name: text(EMBED_LIMITS.authorName) },
  });
  assert.ok(parsed.success, parsed.success ? "" : issuesOf(parsed.error));
});

test("the limits are advertised in the JSON Schema", () => {
  const send = messages.definitions.find((d) => d.name === "discord_send_embed")!;
  const props = (send.inputSchema as { properties: Record<string, Record<string, unknown>> })
    .properties;
  assert.equal(props.title.maxLength, 256);
  assert.equal(props.description.maxLength, 4096);
  assert.equal(props.footer.maxLength, 2048);
  assert.equal(props.fields.maxItems, 25);
});

test("embedInputLength counts exactly what discord.js embedLength counts", () => {
  const input = {
    title: "Title",
    description: "Some description",
    url: "https://example.com/not-counted",
    fields: [
      { name: "a", value: "bb" },
      { name: "ccc", value: "dddd", inline: true },
    ],
    footer: "footer",
    author: { name: "author" },
  };
  assert.equal(embedInputLength(input), embedLength(buildEmbed(input).toJSON()));
});

test("embedArraySchema rejects a message whose embeds total more than 6000 characters", () => {
  const over = embedArraySchema.safeParse([
    { description: text(4000) },
    { description: text(2001) },
  ]);
  assert.equal(over.success, false);
  assert.match(issuesOf(over.error), /6001 characters.*6000/);
  assert.ok(
    embedArraySchema.safeParse([{ description: text(4000) }, { description: text(2000) }]).success,
    "exactly 6000 characters is allowed",
  );
});

test("single-embed tools reject an over-total embed before any API call", async () => {
  const fetches = mock.method(discord.channels, "fetch", async () => {
    throw new Error("must not be reached");
  });
  const userFetch = mock.method(discord.users, "fetch", async () => {
    throw new Error("must not be reached");
  });
  // Every field is within its own limit; only the sum is over.
  const embed = {
    title: text(EMBED_LIMITS.title),
    description: text(EMBED_LIMITS.description),
    footer: text(EMBED_LIMITS.footer),
  };
  const calls: [string, () => Promise<unknown>][] = [
    [
      "discord_send_embed",
      () => messages.handlers.get("discord_send_embed")!({ channel_id: CHANNEL, ...embed }),
    ],
    [
      "discord_edit_embed",
      () =>
        messages.handlers.get("discord_edit_embed")!({
          channel_id: CHANNEL,
          message_id: CHANNEL,
          ...embed,
        }),
    ],
    [
      "discord_send_multiple_embeds",
      () =>
        messages.handlers.get("discord_send_multiple_embeds")!({
          channel_id: CHANNEL,
          embeds: [embed],
        }),
    ],
    [
      "discord_send_dm_embed",
      () => dm.handlers.get("discord_send_dm_embed")!({ user_id: USER, ...embed }),
    ],
    [
      "discord_edit_dm_embed",
      () =>
        dm.handlers.get("discord_edit_dm_embed")!({ user_id: USER, message_id: CHANNEL, ...embed }),
    ],
    [
      "discord_send_webhook_message",
      () =>
        webhooks.handlers.get("discord_send_webhook_message")!({
          webhook_id: CHANNEL,
          webhook_token: "tok",
          embeds: [embed],
        }),
    ],
    [
      "discord_edit_webhook_message",
      () =>
        webhooks.handlers.get("discord_edit_webhook_message")!({
          webhook_id: CHANNEL,
          webhook_token: "tok",
          message_id: CHANNEL,
          embeds: [embed],
        }),
    ],
  ];
  for (const [name, call] of calls) {
    await assert.rejects(
      call,
      (error: unknown) => {
        assert.match(issuesOf(error), /6000/, name);
        return true;
      },
      name,
    );
  }
  assert.equal(fetches.mock.callCount(), 0);
  assert.equal(userFetch.mock.callCount(), 0);
});
