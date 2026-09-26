import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ZodError } from "zod";
import { Collection, DiscordAPIError, SnowflakeUtil } from "discord.js";
import { discord } from "../src/client.js";
import dm from "../src/tools/dm.js";

const ALLOWED = "111111111111111111";
const ALLOWED_2 = "121212121212121212";
const FOREIGN = "131313131313131313";
const USER = "222222222222222222";
const MESSAGE = "555555555555555555";

const inserted: string[] = [];

afterEach(() => {
  mock.restoreAll();
  delete process.env.DISCORD_ALLOWED_GUILDS;
  for (const id of inserted.splice(0)) discord.guilds.cache.delete(id);
});

function apiError(code: number, message: string, status = 404): DiscordAPIError {
  return new DiscordAPIError({ code, message }, code, status, "GET", "/guilds/x/members/y", {
    body: undefined,
    files: undefined,
  });
}

/**
 * Puts a fake guild in the client's guild cache whose single-member fetch resolves
 * (member) or rejects with `error`; returns the options each fetch received.
 */
function addGuild(id: string, outcome: "member" | Error): Record<string, unknown>[] {
  const calls: Record<string, unknown>[] = [];
  const guild = {
    id,
    members: {
      fetch: async (options: Record<string, unknown>) => {
        calls.push(options);
        if (outcome === "member") return { id: USER };
        throw outcome;
      },
    },
  };
  discord.guilds.cache.set(id, guild as never);
  inserted.push(id);
  return calls;
}

/** Stubs the recipient lookup with a user whose DM send is recorded. */
function stubUser() {
  const sends: unknown[] = [];
  const user = {
    id: USER,
    username: "bob",
    send: async (c: unknown) => (sends.push(c), { id: MESSAGE }),
  };
  const fetches = mock.method(discord.users, "fetch", async () => user as never);
  return { sends, fetches };
}

const sendDm = () => dm.handlers.get("discord_send_dm")!({ user_id: USER, content: "hi" });

test("without an allow-list, DMs skip the membership check", async () => {
  const memberCalls = addGuild(FOREIGN, apiError(10007, "Unknown Member"));
  const { sends } = stubUser();
  await sendDm();
  assert.equal(sends.length, 1);
  assert.equal(memberCalls.length, 0, "no membership lookup without an allow-list");
});

test("with an allow-list, a member of an allowed guild can be DMed", async () => {
  process.env.DISCORD_ALLOWED_GUILDS = ALLOWED;
  const memberCalls = addGuild(ALLOWED, "member");
  const { sends } = stubUser();
  await sendDm();
  assert.equal(sends.length, 1);
  assert.equal(memberCalls.length, 1);
  assert.equal(memberCalls[0].user, USER);
  assert.equal(memberCalls[0].force, true, "the check must not trust a stale member cache");
  assert.equal(memberCalls[0].cache, false);
});

test("with an allow-list, membership of a non-allowed guild does not count", async () => {
  process.env.DISCORD_ALLOWED_GUILDS = ALLOWED;
  const foreignCalls = addGuild(FOREIGN, "member");
  addGuild(ALLOWED, apiError(10007, "Unknown Member"));
  const { sends, fetches } = stubUser();
  await assert.rejects(sendDm, /not a member of any DISCORD_ALLOWED_GUILDS server/);
  assert.equal(foreignCalls.length, 0, "non-allowed guilds are never consulted");
  assert.equal(fetches.mock.callCount(), 0, "the recipient must not even be resolved");
  assert.equal(sends.length, 0);
});

test("with an allow-list, the check tries every allowed guild before refusing", async () => {
  process.env.DISCORD_ALLOWED_GUILDS = `${ALLOWED},${ALLOWED_2}`;
  addGuild(ALLOWED, apiError(10007, "Unknown Member"));
  addGuild(ALLOWED_2, "member");
  const { sends } = stubUser();
  await sendDm();
  assert.equal(sends.length, 1);
});

test("with an allow-list, a failed membership check fails closed", async () => {
  process.env.DISCORD_ALLOWED_GUILDS = ALLOWED;
  addGuild(ALLOWED, apiError(50001, "Missing Access", 403));
  const { sends } = stubUser();
  await assert.rejects(sendDm, /Could not verify that user .* Missing Access/);
  assert.equal(sends.length, 0);
});

test("with an allow-list and no allowed guild in cache, DMs are refused", async () => {
  process.env.DISCORD_ALLOWED_GUILDS = ALLOWED;
  const { sends } = stubUser();
  await assert.rejects(sendDm, /not a member/);
  assert.equal(sends.length, 0);
});

test("every DM tool enforces the allow-list", async () => {
  process.env.DISCORD_ALLOWED_GUILDS = ALLOWED;
  addGuild(ALLOWED, apiError(10007, "Unknown Member"));
  const { fetches } = stubUser();
  const calls: [string, Record<string, unknown>][] = [
    ["discord_send_dm", { content: "x" }],
    ["discord_send_dm_embed", { title: "x" }],
    ["discord_edit_dm", { message_id: MESSAGE, content: "x" }],
    ["discord_edit_dm_embed", { message_id: MESSAGE, title: "x" }],
    ["discord_delete_dm", { message_id: MESSAGE }],
    ["discord_read_dms", {}],
    ["discord_reply_dm", { message_id: MESSAGE, content: "x" }],
  ];
  assert.equal(calls.length, dm.definitions.length, "every DM tool is covered");
  for (const [name, extra] of calls) {
    await assert.rejects(
      () => dm.handlers.get(name)!({ user_id: USER, ...extra }),
      /not a member/,
      name,
    );
  }
  assert.equal(fetches.mock.callCount(), 0);
});

// ─── discord_read_dms paging ─────────────────────────────────────────────────

const OLDEST = "444444444444444444";

/** Stubs the DM channel and records the options every history fetch receives. */
function captureDmFetches(): Record<string, unknown>[] {
  const calls: Record<string, unknown>[] = [];
  const channel = {
    messages: {
      fetch: async (options: Record<string, unknown>) => {
        calls.push(options);
        return new Collection();
      },
    },
  };
  mock.method(
    discord.users,
    "fetch",
    async () => ({ id: USER, username: "bob", createDM: async () => channel }) as never,
  );
  return calls;
}

const readDms = (args: Record<string, unknown>) =>
  dm.handlers.get("discord_read_dms")!({ user_id: USER, ...args });

test("read_dms sends no cursor by default and passes each cursor through", async () => {
  const calls = captureDmFetches();
  await readDms({});
  await readDms({ before: OLDEST, limit: 100 });
  await readDms({ after: OLDEST });
  await readDms({ around: OLDEST });
  assert.deepEqual(
    calls.map((c) => [c.before, c.after, c.around]),
    [
      [undefined, undefined, undefined],
      [OLDEST, undefined, undefined],
      [undefined, OLDEST, undefined],
      [undefined, undefined, OLDEST],
    ],
  );
  assert.equal(calls[1].limit, 100);
  assert.ok(
    calls.every((c) => c.cache === false),
    "DM history must not fill the cache",
  );
});

test("read_dms converts since into an after snowflake", async () => {
  const calls = captureDmFetches();
  await readDms({ since: "2026-08-01T00:00:00Z" });
  assert.equal(
    new Date(Number(SnowflakeUtil.timestampFrom(calls[0].after as string))).toISOString(),
    "2026-08-01T00:00:00.000Z",
  );
});

test("read_dms rejects more than one cursor before any API call", async () => {
  const calls = captureDmFetches();
  await assert.rejects(
    () => readDms({ before: OLDEST, since: "2026-08-01" }),
    (error: unknown) => {
      assert.ok(error instanceof ZodError);
      assert.match(error.issues.map((i) => i.message).join(" "), /at most one/i);
      return true;
    },
  );
  assert.equal(calls.length, 0);
});
