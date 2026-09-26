import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { discord } from "../src/client.js";
import invites from "../src/tools/invites.js";

const GUILD = "111111111111111111";

afterEach(() => mock.restoreAll());

/** An Invite-shaped stub; the metadata fields default to what GET /invites/{code} leaves unset. */
function fakeInvite(extra: Record<string, unknown> = {}) {
  return {
    code: "abc123",
    url: "https://discord.gg/abc123",
    guild: { id: GUILD, name: "guild" },
    channelId: "333333333333333333",
    channel: { name: "general" },
    inviter: null,
    uses: null,
    maxUses: null,
    maxAge: null,
    temporary: null,
    createdAt: null,
    expiresAt: null,
    ...extra,
  };
}

test("get_invite reports metadata the endpoint omits as null, not 0/false", async () => {
  mock.method(discord, "fetchInvite", async () => fakeInvite() as never);
  const res = await invites.handlers.get("discord_get_invite")!({
    invite_code: "https://discord.gg/abc123",
  });
  assert.ok(!res.isError, res.content[0]?.text);
  const out = res.structuredContent as Record<string, unknown>;
  for (const field of ["uses", "max_uses", "max_age", "temporary", "created_at"]) {
    assert.equal(out[field], null, `${field} is unknown here, so it must not read as 0/false`);
  }
});

test("list_invites keeps real counters, including a genuine 0 = unlimited", async () => {
  const invite = fakeInvite({
    uses: 3,
    maxUses: 0,
    maxAge: 86400,
    temporary: false,
    createdAt: new Date(0),
    expiresAt: new Date(86_400_000),
  });
  mock.method(
    discord.guilds,
    "fetch",
    async () => ({ invites: { fetch: async () => new Map([["abc123", invite]]) } }) as never,
  );
  const res = await invites.handlers.get("discord_list_invites")!({ guild_id: GUILD });
  const [out] = (res.structuredContent as { invites: Record<string, unknown>[] }).invites;
  assert.equal(out.uses, 3);
  assert.equal(out.max_uses, 0);
  assert.equal(out.max_age, 86400);
  assert.equal(out.temporary, false);
  assert.equal(out.expires_at, new Date(86_400_000).toISOString());
});
