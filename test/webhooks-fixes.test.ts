import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Collection } from "discord.js";
import { discord } from "../src/client.js";
import webhooks from "../src/tools/webhooks.js";

const GUILD = "111111111111111111";
const CHANNEL = "333333333333333333";
const WEBHOOK = "444444444444444444";
const SECRET = "super-secret-webhook-token";

afterEach(() => {
  mock.restoreAll();
  delete process.env.DISCORD_ALLOWED_GUILDS;
});

const handler = (name: string) => webhooks.handlers.get(name)!;

// ─── discord_list_webhooks ───────────────────────────────────────────────────

function fakeWebhooks() {
  return new Collection([
    [
      WEBHOOK,
      {
        id: WEBHOOK,
        name: "deploys",
        channelId: CHANNEL,
        token: SECRET,
        owner: { username: "ci", tag: "ci#0" },
      },
    ],
  ]);
}

function stubListSources() {
  mock.method(
    discord.channels,
    "fetch",
    async () => ({ guildId: GUILD, fetchWebhooks: async () => fakeWebhooks() }) as never,
  );
  mock.method(
    discord.guilds,
    "fetch",
    async () => ({ id: GUILD, fetchWebhooks: async () => fakeWebhooks() }) as never,
  );
}

test("list_webhooks withholds tokens unless include_tokens is set", async () => {
  stubListSources();
  for (const scope of [{ channel_id: CHANNEL }, { guild_id: GUILD }]) {
    const hidden = await handler("discord_list_webhooks")(scope);
    const [entry] = (hidden.structuredContent as { webhooks: Record<string, unknown>[] }).webhooks;
    assert.equal(entry.token, null, JSON.stringify(scope));
    assert.equal(entry.name, "deploys");
    assert.equal(entry.creator, "ci#0");
    assert.ok(
      !JSON.stringify(hidden).includes(SECRET),
      "the token must not leak through the text block either",
    );

    const shown = await handler("discord_list_webhooks")({ ...scope, include_tokens: true });
    const [withToken] = (shown.structuredContent as { webhooks: Record<string, unknown>[] })
      .webhooks;
    assert.equal(withToken.token, SECRET, JSON.stringify(scope));
  }
});

test("list_webhooks advertises include_tokens as an optional, default-off flag", () => {
  const definition = webhooks.definitions.find((d) => d.name === "discord_list_webhooks")!;
  const schema = definition.inputSchema as {
    required?: string[];
    properties: Record<string, Record<string, unknown>>;
  };
  assert.equal(schema.properties.include_tokens.default, false);
  assert.ok(!schema.required?.includes("include_tokens"));
  assert.match(String(schema.properties.include_tokens.description), /SENSITIVE/);
  assert.equal(definition.annotations?.readOnlyHint, true);
});
