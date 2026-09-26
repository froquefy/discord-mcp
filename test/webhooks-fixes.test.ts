import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ZodError } from "zod";
import { Collection, WebhookClient } from "discord.js";
import { discord } from "../src/client.js";
import webhooks from "../src/tools/webhooks.js";

const GUILD = "111111111111111111";
const CHANNEL = "333333333333333333";
const WEBHOOK = "444444444444444444";
const MESSAGE = "555555555555555555";
const THREAD = "666666666666666666";
const TAG = "777777777777777777";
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

// ─── discord_create_webhook ──────────────────────────────────────────────────

function stubWebhookChannel(isThread: boolean) {
  const creates: unknown[] = [];
  mock.method(
    discord.channels,
    "fetch",
    async () =>
      ({
        guildId: GUILD,
        parentId: isThread ? CHANNEL : null,
        isThread: () => isThread,
        // discord.js really does expose createWebhook on threads at runtime.
        createWebhook: async (options: unknown) => {
          creates.push(options);
          return { id: WEBHOOK, name: "hook", token: SECRET };
        },
      }) as never,
  );
  return creates;
}

test("create_webhook rejects a thread and points at its parent channel", async () => {
  const creates = stubWebhookChannel(true);
  await assert.rejects(
    () => handler("discord_create_webhook")({ channel_id: THREAD, name: "hook" }),
    new RegExp(`is a thread.*parent channel \\(${CHANNEL}\\).*thread_id=${THREAD}`),
  );
  assert.equal(creates.length, 0, "no webhook may be created on a thread");
});

test("create_webhook still creates webhooks on ordinary channels", async () => {
  const creates = stubWebhookChannel(false);
  await handler("discord_create_webhook")({ channel_id: CHANNEL, name: "hook" });
  assert.equal(creates.length, 1);
});

// ─── thread targeting in the webhook message tools ───────────────────────────

const creds = { webhook_id: WEBHOOK, webhook_token: "tok" };

/** Replaces the WebhookClient REST methods and records their arguments. */
function stubWebhookClient() {
  const calls: Record<string, unknown[]> = {};
  const record =
    (name: string, result: unknown) =>
    async (...args: unknown[]) => {
      calls[name] = args;
      return result;
    };
  const sent = { id: MESSAGE, channel_id: THREAD, content: "", embeds: [], timestamp: "t" };
  mock.method(WebhookClient.prototype, "send", record("send", sent) as never);
  mock.method(WebhookClient.prototype, "editMessage", record("editMessage", sent) as never);
  mock.method(
    WebhookClient.prototype,
    "deleteMessage",
    record("deleteMessage", undefined) as never,
  );
  mock.method(WebhookClient.prototype, "fetchMessage", record("fetchMessage", sent) as never);
  return calls;
}

test("send_webhook_message passes thread_id, thread_name and applied_tags through", async () => {
  const calls = stubWebhookClient();
  const inThread = await handler("discord_send_webhook_message")({
    ...creds,
    content: "hi",
    thread_id: THREAD,
  });
  assert.equal((calls.send[0] as Record<string, unknown>).threadId, THREAD);
  assert.match(inThread.content[0].text!, new RegExp(`in thread ${THREAD}`));

  const newPost = await handler("discord_send_webhook_message")({
    ...creds,
    content: "hi",
    thread_name: "Release notes",
    applied_tags: [TAG],
  });
  const options = calls.send[0] as Record<string, unknown>;
  assert.equal(options.threadName, "Release notes");
  assert.deepEqual(options.appliedTags, [TAG]);
  assert.equal(options.threadId, undefined);
  assert.match(newPost.content[0].text!, /new post "Release notes"/);
});

test("send_webhook_message rejects contradictory thread options before sending", async () => {
  const calls = stubWebhookClient();
  for (const extra of [
    { thread_id: THREAD, thread_name: "x" },
    { applied_tags: [TAG] },
    { thread_id: THREAD, applied_tags: [TAG] },
  ]) {
    await assert.rejects(
      () => handler("discord_send_webhook_message")({ ...creds, content: "hi", ...extra }),
      ZodError,
      JSON.stringify(extra),
    );
  }
  assert.equal(calls.send, undefined, "nothing may be sent");
});

test("edit, delete and fetch webhook message address the thread when given", async () => {
  const calls = stubWebhookClient();
  const target = { ...creds, message_id: MESSAGE, thread_id: THREAD };
  await handler("discord_edit_webhook_message")({ ...target, content: "edited" });
  await handler("discord_delete_webhook_message")(target);
  await handler("discord_fetch_webhook_message")(target);
  assert.equal(calls.editMessage[0], MESSAGE);
  assert.equal((calls.editMessage[1] as Record<string, unknown>).threadId, THREAD);
  assert.deepEqual(calls.deleteMessage, [MESSAGE, THREAD]);
  assert.deepEqual(calls.fetchMessage, [MESSAGE, { threadId: THREAD }]);
});

test("edit, delete and fetch webhook message leave the thread unset by default", async () => {
  const calls = stubWebhookClient();
  const target = { ...creds, message_id: MESSAGE };
  await handler("discord_edit_webhook_message")({ ...target, content: "edited" });
  await handler("discord_delete_webhook_message")(target);
  await handler("discord_fetch_webhook_message")(target);
  assert.equal((calls.editMessage[1] as Record<string, unknown>).threadId, undefined);
  assert.deepEqual(calls.deleteMessage, [MESSAGE, undefined]);
  assert.deepEqual(calls.fetchMessage, [MESSAGE, { threadId: undefined }]);
});
