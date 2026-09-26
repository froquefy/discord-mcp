import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Collection, DiscordAPIError, PermissionsBitField } from "discord.js";
import { discord } from "../src/client.js";
import roles from "../src/tools/roles.js";

const GUILD = "111111111111111111";
const USER = "222222222222222222";
const OWNER = "444444444444444444";
const BOT = "555555555555555555";
const LOW = "600000000000000001";
const INTEGRATION = "600000000000000002";
const ADMIN = "600000000000000003";
const HIGH = "600000000000000004";
const BOT_ROLE = "600000000000000005";

const Flags = PermissionsBitField.Flags;

afterEach(() => mock.restoreAll());

function textOf(res: { content: { text?: string }[] }): string {
  return res.content[0]?.text ?? "";
}

function fakeRole(
  id: string,
  name: string,
  position: number,
  { managed = false, permissions = 0n } = {},
) {
  const role = {
    id,
    name,
    position,
    managed,
    hexColor: "#000000",
    hoist: false,
    mentionable: false,
    permissions: new PermissionsBitField(permissions),
    moves: [] as number[],
    setPosition: async (p: number) => {
      role.moves.push(p);
      return role;
    },
    // Like discord.js: resolves to an updated copy and leaves this object untouched.
    edit: async (data: { name?: string }) => ({ ...role, name: data.name ?? role.name }),
  };
  return role;
}

/**
 * A guild with contiguous positions like Discord's: @everyone, a plain role, another
 * bot's managed role, an admin role, this bot's own (managed) top role at 4, and one above it.
 */
function rolesGuild({ botPerms = Flags.ManageRoles } = {}) {
  const botRole = fakeRole(BOT_ROLE, "Bot role", 4, { managed: true });
  const list = [
    fakeRole(GUILD, "@everyone", 0),
    fakeRole(LOW, "Low", 1),
    fakeRole(INTEGRATION, "Some Bot", 2, { managed: true }),
    fakeRole(ADMIN, "Admins", 3, { permissions: Flags.Administrator | Flags.SendMessages }),
    botRole,
    fakeRole(HIGH, "High", 5),
  ];
  const cache = new Collection(list.map((r) => [r.id, r]));
  const calls = { adds: [] as unknown[][], removes: [] as unknown[][] };
  const member = {
    id: USER,
    user: { tag: "target#0" },
    roles: {
      add: async (...args: unknown[]) => void calls.adds.push(args),
      remove: async (...args: unknown[]) => void calls.removes.push(args),
    },
  };
  const guild = {
    id: GUILD,
    ownerId: OWNER,
    roles: {
      cache,
      fetch: async (id?: string) => (id ? (cache.get(id) ?? null) : cache),
      fetchMemberCounts: async () => new Collection([[LOW, 3]]),
    },
    members: {
      me: {
        id: BOT,
        roles: { highest: botRole },
        permissions: new PermissionsBitField(botPerms),
      },
      fetch: async () => member,
      list: async () => {
        throw new DiscordAPIError(
          { code: 50001, message: "Missing Access" },
          50001,
          403,
          "GET",
          "https://discord.com/api/v10/x",
          {},
        );
      },
    },
  };
  mock.method(discord.guilds, "fetch", async () => guild as never);
  return { calls, cache };
}

const run = (name: string, args: Record<string, unknown>) =>
  roles.handlers.get(name)!({ guild_id: GUILD, ...args });

test("list_roles exposes managed/editable/position and lists Administrator literally", async () => {
  rolesGuild();
  const res = await run("discord_list_roles", {});
  const listed = (res.structuredContent as { roles: Record<string, unknown>[] }).roles;
  assert.deepEqual(
    listed.map((r) => [r.name, r.position, r.managed, r.editable]),
    [
      ["High", 5, false, false],
      ["Bot role", 4, true, false],
      ["Admins", 3, false, true],
      ["Some Bot", 2, true, false],
      ["Low", 1, false, true],
    ],
    "highest first, @everyone excluded",
  );
  const admins = listed.find((r) => r.id === ADMIN)!;
  assert.deepEqual(
    (admins.permissions as string[]).toSorted(),
    ["Administrator", "SendMessages"],
    "an Administrator role must not read back as every flag",
  );
});

test("list_roles marks nothing editable when the bot lacks Manage Roles", async () => {
  rolesGuild({ botPerms: Flags.KickMembers });
  const res = await run("discord_list_roles", {});
  const listed = (res.structuredContent as { roles: { editable: boolean }[] }).roles;
  assert.ok(listed.every((r) => r.editable === false));
});

test("edit_role reports the new name, not the stale one", async () => {
  rolesGuild();
  const res = await run("discord_edit_role", { role_id: LOW, name: "Renamed" });
  assert.match(textOf(res), /Role "Renamed" updated \(renamed from "Low"\)/);
});

test("edit_role documents that color clears gradient colors", () => {
  const def = roles.definitions.find((d) => d.name === "discord_edit_role");
  assert.match(def?.description ?? "", /clears any gradient/);
});

test("add_role / remove_role refuse managed, @everyone and out-of-reach roles with the reason", async () => {
  const { calls } = rolesGuild();
  const cases: [string, string, RegExp][] = [
    ["discord_add_role", INTEGRATION, /managed by an integration/],
    ["discord_add_role", HIGH, /not below the bot's highest role "Bot role"/],
    ["discord_add_role", GUILD, /@everyone/],
    ["discord_remove_role", INTEGRATION, /Cannot remove role "Some Bot".*managed/],
  ];
  for (const [name, roleId, message] of cases)
    await assert.rejects(() => run(name, { user_id: USER, role_id: roleId }), message, roleId);
  assert.equal(calls.adds.length + calls.removes.length, 0);

  await run("discord_add_role", { user_id: USER, role_id: LOW, reason: "promo" });
  await run("discord_remove_role", { user_id: USER, role_id: LOW });
  assert.deepEqual(calls.adds, [[LOW, "promo"]]);
  assert.deepEqual(calls.removes, [[LOW, undefined]]);
});

test("add_role reports a missing Manage Roles permission", async () => {
  rolesGuild({ botPerms: 0n });
  await assert.rejects(
    () => run("discord_add_role", { user_id: USER, role_id: LOW }),
    /lacks the Manage Roles permission/,
  );
});

test("get_role_members explains that 50001 means the Server Members intent is off", async () => {
  rolesGuild();
  await assert.rejects(
    () => run("discord_get_role_members", { role_id: LOW }),
    /Server Members privileged intent/,
  );
});

test("set_role_position checks the hierarchy before reordering", async () => {
  const { cache } = rolesGuild();
  await assert.rejects(
    () => run("discord_set_role_position", { role_id: HIGH, position: 2 }),
    /"High" \(position 5\): it is not below the bot's highest role "Bot role"/,
  );
  await assert.rejects(
    () => run("discord_set_role_position", { role_id: BOT_ROLE, position: 2 }),
    /not below the bot's highest role/,
    "the bot cannot move its own top role",
  );
  await assert.rejects(
    () => run("discord_set_role_position", { role_id: LOW, position: 4 }),
    /at or above the bot's highest role.*highest position the bot can give it is 3/,
  );
  await assert.rejects(
    () => run("discord_set_role_position", { role_id: GUILD, position: 1 }),
    /@everyone/,
  );
  for (const role of cache.values()) assert.deepEqual(role.moves, [], `${role.name} not moved`);

  await run("discord_set_role_position", { role_id: LOW, position: 3 });
  assert.deepEqual(cache.get(LOW)!.moves, [3]);
});
