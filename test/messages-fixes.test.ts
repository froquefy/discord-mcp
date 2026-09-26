import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ZodError } from "zod";
import { Collection, MessageType } from "discord.js";
import { discord } from "../src/client.js";
import messages from "../src/tools/messages.js";

const GUILD = "111111111111111111";
const CHANNEL = "333333333333333333";
const MESSAGE = "555555555555555555";
const USER = "222222222222222222";
const DAY = 24 * 60 * 60 * 1000;

afterEach(() => mock.restoreAll());

const handler = (name: string) => messages.handlers.get(name)!;
const textOf = (res: { content: { text?: string }[] }) => res.content[0]?.text ?? "";

/** Stubs the channel lookup with a message-capable guild channel carrying `extra`. */
function stubChannel(extra: Record<string, unknown>) {
  const channel = {
    id: CHANNEL,
    name: "chan",
    guildId: GUILD,
    type: 0,
    isDMBased: () => false,
    isTextBased: () => true,
    isThread: () => false,
    ...extra,
  };
  return mock.method(discord.channels, "fetch", async () => channel as never);
}

// ─── discord_remove_reactions ────────────────────────────────────────────────

/** A message whose reaction cache holds one 👍 reaction, recording every removal call. */
function stubReactions() {
  const calls: string[] = [];
  const reaction = {
    users: { remove: async (id: string) => void calls.push(`user:${id}`) },
    remove: async () => void calls.push("emoji"),
  };
  const msg = {
    id: MESSAGE,
    reactions: {
      cache: new Map([["👍", reaction]]),
      removeAll: async () => void calls.push("all"),
    },
  };
  const fetches = stubChannel({ messages: { fetch: async () => msg } });
  return { calls, fetches };
}

test("remove_reactions rejects user_id without emoji instead of removing every reaction", async () => {
  const { calls, fetches } = stubReactions();
  await assert.rejects(
    () =>
      handler("discord_remove_reactions")({
        channel_id: CHANNEL,
        message_id: MESSAGE,
        user_id: USER,
      }),
    (error: unknown) => {
      assert.ok(error instanceof ZodError);
      assert.match(error.issues.map((i) => i.message).join(" "), /user_id requires emoji/);
      return true;
    },
  );
  assert.deepEqual(calls, [], "nothing may be removed");
  assert.equal(fetches.mock.callCount(), 0, "the call must not reach Discord");
});

test("remove_reactions rejects an empty emoji rather than treating it as 'all'", async () => {
  const { calls } = stubReactions();
  await assert.rejects(
    () =>
      handler("discord_remove_reactions")({
        channel_id: CHANNEL,
        message_id: MESSAGE,
        emoji: "",
        user_id: USER,
      }),
    ZodError,
  );
  assert.deepEqual(calls, []);
});

test("remove_reactions still dispatches the three documented modes", async () => {
  const { calls } = stubReactions();
  const base = { channel_id: CHANNEL, message_id: MESSAGE };
  await handler("discord_remove_reactions")({ ...base, emoji: "👍", user_id: USER });
  await handler("discord_remove_reactions")({ ...base, emoji: "👍" });
  await handler("discord_remove_reactions")(base);
  assert.deepEqual(calls, [`user:${USER}`, "emoji", "all"]);
});

// ─── discord_bulk_delete_messages ────────────────────────────────────────────

const FRESH = "444444444444444441";
const REPLY = "444444444444444442";
const STARTER = "444444444444444443";
const OLD = "444444444444444444";
const CALL = "444444444444444445";

function fakeMessage(id: string, type: MessageType, ageMs: number) {
  return [id, { id, type, createdTimestamp: Date.now() - ageMs }] as const;
}

/** Stubs a channel whose history holds the given messages and records bulkDelete calls. */
function stubHistory(entries: ReturnType<typeof fakeMessage>[]) {
  const fetchOptions: Record<string, unknown>[] = [];
  const bulkCalls: [Collection<string, unknown>, boolean][] = [];
  stubChannel({
    messages: {
      fetch: async (options: Record<string, unknown>) => {
        fetchOptions.push(options);
        return new Collection(entries);
      },
    },
    bulkDelete: async (messagesToDelete: Collection<string, unknown>, filterOld: boolean) => {
      bulkCalls.push([messagesToDelete, filterOld]);
      return messagesToDelete;
    },
  });
  return { fetchOptions, bulkCalls };
}

test("bulk_delete previews and deletes exactly the same deletable set", async () => {
  const { fetchOptions, bulkCalls } = stubHistory([
    fakeMessage(FRESH, MessageType.Default, 1000),
    fakeMessage(REPLY, MessageType.Reply, 2000),
    fakeMessage(STARTER, MessageType.ThreadStarterMessage, 3000),
    fakeMessage(CALL, MessageType.Call, 4000),
    fakeMessage(OLD, MessageType.Default, 15 * DAY),
  ]);

  const preview = textOf(
    await handler("discord_bulk_delete_messages")({ channel_id: CHANNEL, count: 5 }),
  );
  assert.match(preview, /Dry run: 2 of the 5/);
  assert.match(preview, /1 older than 14 days and 2 undeletable system messages skipped/);
  assert.ok(preview.includes(FRESH) && preview.includes(REPLY), "preview lists the deletable IDs");
  for (const id of [STARTER, CALL, OLD])
    assert.ok(!preview.includes(id), `${id} must not be listed`);
  assert.equal(bulkCalls.length, 0, "a dry run must not delete");

  const done = textOf(
    await handler("discord_bulk_delete_messages")({
      channel_id: CHANNEL,
      count: 5,
      dry_run: false,
    }),
  );
  assert.equal(bulkCalls.length, 1);
  const [sent, filterOld] = bulkCalls[0];
  assert.deepEqual(
    [...sent.keys()].sort(),
    [FRESH, REPLY].sort(),
    "the previewed set is the one sent",
  );
  assert.equal(filterOld, true, "the age is re-checked at send time");
  assert.match(done, /Deleted 2 messages/);
  for (const options of fetchOptions) {
    assert.equal(options.limit, 5);
    assert.equal(options.cache, false);
  }
});

test("bulk_delete with nothing deletable reports it and makes no delete call", async () => {
  const { bulkCalls } = stubHistory([
    fakeMessage(STARTER, MessageType.ThreadStarterMessage, 1000),
    fakeMessage(OLD, MessageType.Default, 20 * DAY),
  ]);
  const preview = textOf(
    await handler("discord_bulk_delete_messages")({ channel_id: CHANNEL, count: 2 }),
  );
  assert.match(preview, /Dry run: 0 of the 2/);
  const result = await handler("discord_bulk_delete_messages")({
    channel_id: CHANNEL,
    count: 2,
    dry_run: false,
  });
  assert.ok(!result.isError);
  assert.match(textOf(result), /Nothing to delete/);
  assert.equal(bulkCalls.length, 0, "an empty payload must not reach Discord");
});
