import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ZodError } from "zod";
import {
  GuildChannel,
  OverwriteType,
  PermissionOverwriteManager,
  PermissionsBitField,
} from "discord.js";
import { discord } from "../src/client.js";
import permissions from "../src/tools/permissions.js";

const GUILD = "111111111111111111";
const OTHER_GUILD = "999999999999999999";
const USER = "222222222222222222";
const CHANNEL = "333333333333333333";
const OTHER_CHANNEL = "444444444444444444";
const ROLE = "555555555555555555";

const Flags = PermissionsBitField.Flags;

afterEach(() => mock.restoreAll());

function textOf(res: { content: { text?: string }[] }): string {
  return res.content[0]?.text ?? "";
}

/** A plain object that passes `instanceof GuildChannel`, as getGuildChannel requires. */
function fakeGuildChannel(props: Record<string, unknown>): GuildChannel {
  return Object.create(
    GuildChannel.prototype,
    Object.fromEntries(
      Object.entries(props).map(([key, value]) => [
        key,
        { value, writable: true, enumerable: true, configurable: true },
      ]),
    ),
  ) as GuildChannel;
}

type RoleStub = { id: string; name: string };

/**
 * A channel carrying a REAL PermissionOverwriteManager, so the tool runs discord.js's
 * own upsert/delete logic against an empty user cache; only the REST layer is stubbed.
 */
function channelWithRealOverwrites({
  guildRoles = [] as RoleStub[],
  id = CHANNEL,
  guildId = GUILD,
} = {}) {
  const roles = new Map(guildRoles.map((r) => [r.id, r]));
  const guild = {
    id: guildId,
    roles: {
      resolveId: (x: unknown) => (typeof x === "string" ? x : null),
      resolve: () => null,
      fetch: async (roleId: string) => roles.get(roleId) ?? null,
    },
  };
  const channel = fakeGuildChannel({ id, name: "chan", guildId, guild, client: discord });
  const Manager = PermissionOverwriteManager as unknown as new (
    channel: unknown,
  ) => PermissionOverwriteManager;
  const manager = new Manager(channel);
  Object.defineProperty(channel, "permissionOverwrites", { value: manager });
  return { channel, manager };
}

function stubChannels(...channels: GuildChannel[]) {
  mock.method(
    discord.channels,
    "fetch",
    async (channelId: string) => (channels.find((c) => c.id === channelId) ?? null) as never,
  );
}

type RestCall = {
  route: string;
  body?: { type: number; allow: bigint; deny: bigint };
  reason?: string;
};

function captureRest(method: "put" | "delete"): RestCall[] {
  const calls: RestCall[] = [];
  mock.method(discord.rest, method, async (route: string, options: Record<string, unknown>) => {
    const body = options.body as
      { type: number; allow: PermissionsBitField; deny: PermissionsBitField } | undefined;
    calls.push({
      route,
      reason: options.reason as string | undefined,
      body: body && { type: body.type, allow: body.allow.bitfield, deny: body.deny.bitfield },
    });
    return null;
  });
  return calls;
}

// ─── set_member_permission / set_role_permission ────────────────────────────────

test("set_member_permission works for an uncached user by sending type Member", async () => {
  const { channel } = channelWithRealOverwrites();
  stubChannels(channel);
  const puts = captureRest("put");
  assert.equal(discord.users.cache.get(USER), undefined, "the user must not be cached");

  await permissions.handlers.get("discord_set_member_permission")!({
    channel_id: CHANNEL,
    user_id: USER,
    allow: ["ViewChannel"],
    deny: '["SendMessages"]',
    reason: "why",
  });
  assert.equal(puts.length, 1);
  assert.match(puts[0].route, new RegExp(`/channels/${CHANNEL}/permissions/${USER}$`));
  assert.equal(puts[0].body?.type, OverwriteType.Member);
  assert.equal(puts[0].body?.allow, Flags.ViewChannel);
  assert.equal(puts[0].body?.deny, Flags.SendMessages);
  assert.equal(puts[0].reason, "why");
});

test("set_member_permission clear resets flags to inherit and merges the rest", async () => {
  const { channel, manager } = channelWithRealOverwrites();
  (manager as unknown as { _add(data: unknown): unknown })._add({
    id: USER,
    type: OverwriteType.Member,
    allow: String(Flags.ViewChannel | Flags.SendMessages),
    deny: String(Flags.AttachFiles),
  });
  stubChannels(channel);
  const puts = captureRest("put");

  const res = await permissions.handlers.get("discord_set_member_permission")!({
    channel_id: CHANNEL,
    user_id: USER,
    clear: ["SendMessages", "AttachFiles"],
  });
  assert.equal(puts[0].body?.allow, Flags.ViewChannel, "untouched allow is kept");
  assert.equal(puts[0].body?.deny, 0n, "cleared deny is removed");
  assert.match(textOf(res), /reset to inherit: SendMessages, AttachFiles/);
});

test("set_role_permission sends type Role for a role of the channel's server", async () => {
  const { channel } = channelWithRealOverwrites({ guildRoles: [{ id: ROLE, name: "Mods" }] });
  stubChannels(channel);
  const puts = captureRest("put");

  const res = await permissions.handlers.get("discord_set_role_permission")!({
    channel_id: CHANNEL,
    role_id: ROLE,
    allow: ["ManageMessages"],
  });
  assert.equal(puts[0].body?.type, OverwriteType.Role);
  assert.equal(puts[0].body?.allow, Flags.ManageMessages);
  assert.match(textOf(res), /Mods/);
});

test("set_role_permission rejects an ID that is not a role of the channel's server", async () => {
  const { channel } = channelWithRealOverwrites();
  stubChannels(channel);
  const puts = captureRest("put");
  await assert.rejects(
    () =>
      permissions.handlers.get("discord_set_role_permission")!({
        channel_id: CHANNEL,
        role_id: USER,
        allow: ["ViewChannel"],
      }),
    /does not exist in the server/,
  );
  assert.equal(puts.length, 0);
});

test("set_*_permission rejects a flag in two lists and calls with no flag at all", async () => {
  const { channel } = channelWithRealOverwrites({ guildRoles: [{ id: ROLE, name: "Mods" }] });
  stubChannels(channel);
  const puts = captureRest("put");
  const cases: [string, Record<string, unknown>, RegExp][] = [
    [
      "discord_set_member_permission",
      { user_id: USER, allow: ["SendMessages"], deny: ["SendMessages"] },
      /only one of allow, deny and clear.*SendMessages/,
    ],
    [
      "discord_set_role_permission",
      { role_id: ROLE, deny: ["ViewChannel"], clear: '["ViewChannel"]' },
      /ViewChannel/,
    ],
    ["discord_set_member_permission", { user_id: USER }, /at least one permission flag/],
    ["discord_set_role_permission", { role_id: ROLE, allow: [] }, /at least one permission flag/],
    ["discord_set_member_permission", { user_id: USER, allow: ["toString"] }, /Unknown/],
  ];
  for (const [name, args, message] of cases) {
    await assert.rejects(
      () => permissions.handlers.get(name)!({ channel_id: CHANNEL, ...args }),
      (err: unknown) => {
        assert.ok(err instanceof ZodError, `${name} ${JSON.stringify(args)} must be a ZodError`);
        assert.match(err.issues.map((i) => i.message).join(" "), message);
        return true;
      },
    );
  }
  assert.equal(puts.length, 0, "invalid flag lists must not reach Discord");
});

// ─── delete_permission_overwrite ────────────────────────────────────────────────

test("delete_permission_overwrite removes exactly one overwrite and echoes its flags", async () => {
  const { channel, manager } = channelWithRealOverwrites();
  (manager as unknown as { _add(data: unknown): unknown })._add({
    id: ROLE,
    type: OverwriteType.Role,
    allow: String(Flags.ViewChannel),
    deny: String(Flags.SendMessages),
  });
  stubChannels(channel);
  const deletes = captureRest("delete");
  const handler = permissions.handlers.get("discord_delete_permission_overwrite")!;

  await assert.rejects(
    () => handler({ channel_id: CHANNEL, target_id: ROLE, target_type: "member" }),
    /role overwrite, not a member one/,
  );
  await assert.rejects(
    () => handler({ channel_id: CHANNEL, target_id: USER, target_type: "member" }),
    /no permission overwrite/,
  );
  assert.equal(deletes.length, 0);

  const res = await handler({
    channel_id: CHANNEL,
    target_id: ROLE,
    target_type: "role",
    reason: "cleanup",
  });
  assert.equal(deletes.length, 1);
  assert.match(deletes[0].route, new RegExp(`/channels/${CHANNEL}/permissions/${ROLE}$`));
  assert.equal(deletes[0].reason, "cleanup");
  assert.match(textOf(res), /allowed: ViewChannel; denied: SendMessages/);
});

test("delete_permission_overwrite is advertised as destructive", () => {
  const def = permissions.definitions.find((d) => d.name === "discord_delete_permission_overwrite");
  assert.ok(def);
  assert.equal(def.annotations?.destructiveHint, true);
  assert.equal(def.annotations?.readOnlyHint, false);
  const schema = def.inputSchema as { required: string[] };
  assert.deepEqual(schema.required.toSorted(), ["channel_id", "target_id", "target_type"]);
});

// ─── copy_permissions ───────────────────────────────────────────────────────────

test("copy_permissions refuses to copy between channels of different servers", async () => {
  const sets: unknown[] = [];
  const overwrites = { set: async (...args: unknown[]) => void sets.push(args), cache: new Map() };
  const source = fakeGuildChannel({
    id: CHANNEL,
    name: "src",
    guildId: GUILD,
    permissionOverwrites: { ...overwrites, cache: { map: () => [] } },
  });
  const target = fakeGuildChannel({
    id: OTHER_CHANNEL,
    name: "dst",
    guildId: OTHER_GUILD,
    permissionOverwrites: overwrites,
  });
  stubChannels(source, target);
  await assert.rejects(
    () =>
      permissions.handlers.get("discord_copy_permissions")!({
        source_channel_id: CHANNEL,
        target_channel_id: OTHER_CHANNEL,
      }),
    /different servers/,
  );
  assert.equal(sets.length, 0, "the target must be left untouched");
});

test("copy_permissions still copies within one server", async () => {
  const sets: unknown[][] = [];
  const cached = [{ id: GUILD, type: OverwriteType.Role, allow: 0n, deny: Flags.ViewChannel }];
  const source = fakeGuildChannel({
    id: CHANNEL,
    name: "src",
    guildId: GUILD,
    permissionOverwrites: { cache: { map: (fn: (o: unknown) => unknown) => cached.map(fn) } },
  });
  const target = fakeGuildChannel({
    id: OTHER_CHANNEL,
    name: "dst",
    guildId: GUILD,
    permissionOverwrites: { set: async (...args: unknown[]) => void sets.push(args) },
  });
  stubChannels(source, target);
  await permissions.handlers.get("discord_copy_permissions")!({
    source_channel_id: CHANNEL,
    target_channel_id: OTHER_CHANNEL,
  });
  assert.equal(sets.length, 1);
  assert.deepEqual(sets[0][0], cached);
});
