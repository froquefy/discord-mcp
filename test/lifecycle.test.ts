import { test } from "node:test";
import assert from "node:assert/strict";
import { Events, RateLimitError } from "discord.js";

import "./env-setup.js";
import { discord, ensureConnected } from "../src/client.js";
import { formatToolError } from "../src/errors.js";

/** Replaces discord.login for one test; `impl` decides how the attempt goes. */
async function withLogin(
  impl: () => Promise<string>,
  body: (calls: () => number) => Promise<void>,
) {
  const original = discord.login.bind(discord);
  let calls = 0;
  discord.login = async () => {
    calls++;
    return impl();
  };
  try {
    await body(() => calls);
  } finally {
    discord.login = original;
  }
}

const activeSweepers = () =>
  Object.entries(discord.sweepers.intervals)
    .filter(([, timer]) => timer !== null)
    .map(([key]) => key)
    .sort();

test("a failed login re-arms the cache sweepers Client#destroy stops", async () => {
  const before = activeSweepers();
  assert.ok(before.includes("messages") && before.includes("guildMembers"));
  await withLogin(
    async () => {
      // What discord.js does itself when ws.connect() throws.
      await discord.destroy();
      throw new Error("An invalid token was provided.");
    },
    async () => {
      await assert.rejects(ensureConnected(), /Discord login failed: An invalid token/);
    },
  );
  assert.deepEqual(activeSweepers(), before, "every configured sweeper must run again");
  assert.equal((discord.ws as unknown as { destroyed: boolean }).destroyed, false);
});

test("a fatal gateway close during login fails fast with the close-code hint", async () => {
  const baseline = discord.listenerCount(Events.ShardDisconnect);
  await withLogin(
    async () => {
      setImmediate(() => discord.emit(Events.ShardDisconnect, { code: 4014 } as never, 0));
      return "token";
    },
    async () => {
      const started = Date.now();
      await assert.rejects(ensureConnected(), /code 4014: a privileged intent is not enabled/);
      assert.ok(Date.now() - started < 5_000, "must not wait for the 30s READY timeout");
    },
  );
  assert.equal(
    discord.listenerCount(Events.ShardDisconnect),
    baseline,
    "the attempt must remove its own listener",
  );
  assert.equal(discord.listenerCount(Events.ClientReady), 0);
});

test("a live session whose gateway dies logs in again on the next call", async () => {
  await withLogin(
    async () => {
      setImmediate(() => discord.emit(Events.ClientReady, discord as never));
      return "token";
    },
    async (calls) => {
      await ensureConnected();
      await ensureConnected();
      assert.equal(calls(), 1, "a live session is reused");

      discord.emit(Events.ShardDisconnect, { code: 4004 } as never, 0);
      await ensureConnected();
      assert.equal(calls(), 2, "a dead session must not be trusted");
    },
  );
});

test("rate limits longer than a few seconds, and sublimits, reject instead of waiting", () => {
  const reject = discord.rest.options.rejectOnRateLimit as (limit: object) => boolean;
  assert.equal(typeof reject, "function");
  assert.equal(
    reject({ retryAfter: 1_000, sublimitTimeout: 0 }),
    false,
    "short waits are absorbed",
  );
  assert.equal(reject({ retryAfter: 60_000, sublimitTimeout: 0 }), true);
  assert.equal(reject({ retryAfter: 1_000, sublimitTimeout: 300_000 }), true);
});

test("a RateLimitError becomes an actionable message, not a blank one", () => {
  const err = new RateLimitError({
    timeToReset: 0,
    limit: 2,
    method: "patch",
    hash: "h",
    url: "https://discord.com/api/v10/channels/1",
    route: "/channels/:id",
    majorParameter: "1",
    global: false,
    retryAfter: 1_000,
    sublimitTimeout: 540_000,
    scope: "user",
  });
  assert.equal(
    formatToolError(err),
    "Discord rate limit (route sublimit) on PATCH /channels/:id: retry in about 540s. The action was not performed; do not retry sooner.",
  );
});
