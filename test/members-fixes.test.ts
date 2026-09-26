import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Collection, DiscordAPIError, PermissionsBitField } from "discord.js";
import { discord } from "../src/client.js";
import members from "../src/tools/members.js";

const GUILD = "111111111111111111";
const USER = "222222222222222222";
const OTHER = "333333333333333333";
const OWNER = "444444444444444444";
const BOT = "555555555555555555";
const ROLE = "666666666666666666";

const Flags = PermissionsBitField.Flags;
const MOD_PERMS = Flags.KickMembers | Flags.BanMembers | Flags.ModerateMembers;

afterEach(() => mock.restoreAll());

function textOf(res: { content: { text?: string }[] }): string {
  return res.content[0]?.text ?? "";
}

function discordError(code: number, message: string, status = 404) {
  return new DiscordAPIError(
    { code, message },
    code,
    status,
    "GET",
    "https://discord.com/api/v10/x",
    {},
  );
}

/** Runs `fn` with discord.user set to the bot, as it is once connected. */
async function asBot<T>(fn: () => Promise<T>): Promise<T> {
  const client = discord as unknown as { user: unknown };
  const previous = client.user;
  client.user = { id: BOT };
  try {
    return await fn();
  } finally {
    client.user = previous;
  }
}

interface GuildOptions {
  memberPosition?: number;
  botPosition?: number;
  botPerms?: bigint;
  memberPerms?: bigint;
  ownerId?: string;
  memberMissing?: boolean;
}

/** A guild whose single member (USER) and bot member have the given rank and permissions. */
function moderationGuild(opts: GuildOptions = {}) {
  const calls = {
    fetches: [] as unknown[],
    kicks: [] as unknown[],
    bans: [] as unknown[][],
    timeouts: [] as { until: Date | null; reason: unknown }[],
    bulkBans: [] as unknown[][],
  };
  const member = {
    id: USER,
    user: { tag: "target#0" },
    roles: { highest: { name: "Target role", position: opts.memberPosition ?? 1 } },
    permissions: new PermissionsBitField(opts.memberPerms ?? 0n),
    kick: async (reason: unknown) => void calls.kicks.push(reason),
    disableCommunicationUntil: async (until: Date | null, reason: unknown) =>
      void calls.timeouts.push({ until, reason }),
  };
  const me = {
    id: BOT,
    roles: { highest: { name: "Bot role", position: opts.botPosition ?? 5 } },
    permissions: new PermissionsBitField(opts.botPerms ?? MOD_PERMS),
  };
  const guild = {
    id: GUILD,
    ownerId: opts.ownerId ?? OWNER,
    members: {
      me,
      fetch: async (options: unknown) => {
        calls.fetches.push(options);
        if (opts.memberMissing) throw discordError(10007, "Unknown Member");
        return member;
      },
      ban: async (...args: unknown[]) => void calls.bans.push(args),
      bulkBan: async (...args: unknown[]) => {
        calls.bulkBans.push(args);
        return { bannedUsers: args[0] as string[], failedUsers: [] };
      },
      list: async () => {
        throw discordError(50001, "Missing Access", 403);
      },
    },
  };
  mock.method(discord.guilds, "fetch", async () => guild as never);
  return { calls, member, guild };
}

const run = (name: string, args: Record<string, unknown>) =>
  members.handlers.get(name)!({ guild_id: GUILD, ...args });

// ─── hierarchy / permission pre-checks ──────────────────────────────────────────

test("kick names the hierarchy problem instead of an opaque 50013", async () => {
  const { calls } = moderationGuild({ memberPosition: 7, botPosition: 5 });
  await assert.rejects(
    () => run("discord_kick_member", { user_id: USER }),
    /Cannot kick target#0.*"Target role" is not below the bot's highest role "Bot role"/,
  );
  assert.equal(calls.kicks.length, 0);
  assert.deepEqual(calls.fetches[0], { user: USER, force: true }, "fresh member, not cache");
});

test("kick refuses the server owner and reports a missing Kick Members permission", async () => {
  const owner = moderationGuild({ ownerId: USER });
  await assert.rejects(() => run("discord_kick_member", { user_id: USER }), /server owner/);
  assert.equal(owner.calls.kicks.length, 0);
  mock.restoreAll();

  const noPerm = moderationGuild({ botPerms: Flags.BanMembers });
  await assert.rejects(
    () => run("discord_kick_member", { user_id: USER }),
    /lacks the Kick Members permission/,
  );
  assert.equal(noPerm.calls.kicks.length, 0);
});

test("kick proceeds when the bot outranks the member", async () => {
  const { calls } = moderationGuild();
  await run("discord_kick_member", { user_id: USER, reason: "spam" });
  assert.deepEqual(calls.kicks, ["spam"]);
});

test("timeout refuses administrators, but clearing a timeout is not blocked by it", async () => {
  const { calls } = moderationGuild({ memberPerms: Flags.Administrator });
  await assert.rejects(
    () => run("discord_timeout_member", { user_id: USER, duration_minutes: 10 }),
    /administrators cannot be timed out/,
  );
  assert.equal(calls.timeouts.length, 0);
  await run("discord_timeout_member", { user_id: USER, duration_minutes: 0 });
  assert.equal(calls.timeouts.length, 1);
  assert.equal(calls.timeouts[0].until, null);
});

test("timeout at the 28-day maximum stays safely under Discord's cap", async () => {
  const { calls } = moderationGuild();
  const before = Date.now();
  await run("discord_timeout_member", { user_id: USER, duration_minutes: 40320 });
  const until = calls.timeouts[0].until!.getTime();
  const cap = 28 * 24 * 60 * 60 * 1000;
  assert.ok(until <= Date.now() + cap - 59_000, "must leave a clock-skew margin");
  assert.ok(until >= before + cap - 61_000, "must not shave off more than a minute");

  await run("discord_timeout_member", { user_id: USER, duration_minutes: 60 });
  const hour = calls.timeouts[1].until!.getTime() - before;
  assert.ok(hour >= 3_600_000 && hour < 3_605_000, "shorter timeouts are exact");
});

test("ban by ID still works for a user who is not a member", async () => {
  const { calls } = moderationGuild({ memberMissing: true });
  await run("discord_ban_member", { user_id: USER, reason: "raid" });
  assert.equal(calls.bans.length, 1);
  assert.equal(calls.bans[0][0], USER);
});

test("ban pre-checks a member who is present", async () => {
  const { calls } = moderationGuild({ memberPosition: 5, botPosition: 5 });
  await assert.rejects(() => run("discord_ban_member", { user_id: USER }), /Cannot ban/);
  assert.equal(calls.bans.length, 0);
});

test("the bot cannot moderate itself", async () => {
  const { calls, member } = moderationGuild();
  member.id = BOT;
  await asBot(() =>
    assert.rejects(() => run("discord_kick_member", { user_id: BOT }), /the bot itself/),
  );
  assert.equal(calls.kicks.length, 0);
});

// ─── Unknown Member / Missing Access guidance ───────────────────────────────────

test("member-targeting tools report 10007 as 'not a member of this server'", async () => {
  moderationGuild({ memberMissing: true });
  for (const [name, extra] of [
    ["discord_kick_member", {}],
    ["discord_timeout_member", { duration_minutes: 5 }],
    ["discord_set_nickname", { nickname: "x" }],
    ["discord_get_member_info", {}],
  ] as const) {
    await assert.rejects(
      () => run(name, { user_id: USER, ...extra }),
      (err: unknown) => {
        assert.match((err as Error).message, /is not a member of this server/, name);
        assert.ok((err as Error).cause instanceof DiscordAPIError, "keeps the original error");
        return true;
      },
    );
  }
});

test("list_members explains that 50001 means the Server Members intent is off", async () => {
  moderationGuild();
  await assert.rejects(
    () => run("discord_list_members", {}),
    /Server Members privileged intent.*discord_search_members/,
  );
});

// ─── get_member_info ────────────────────────────────────────────────────────────

function infoMember(permissions: bigint, timeoutUntil: Date | null) {
  return {
    id: USER,
    user: { tag: "target#0", createdAt: new Date("2020-01-01T00:00:00Z"), bot: false },
    nickname: null,
    roles: {
      cache: new Collection([
        [ROLE, { id: ROLE, name: "Mods" }],
        [GUILD, { id: GUILD, name: "@everyone" }],
      ]),
    },
    permissions: new PermissionsBitField(permissions),
    joinedAt: new Date("2021-01-01T00:00:00Z"),
    communicationDisabledUntil: timeoutUntil,
    isCommunicationDisabled() {
      return (this.communicationDisabledUntil?.getTime() ?? 0) > Date.now();
    },
  };
}

function stubInfoGuild(member: ReturnType<typeof infoMember>) {
  const fetches: unknown[] = [];
  mock.method(
    discord.guilds,
    "fetch",
    async () =>
      ({
        id: GUILD,
        members: {
          fetch: async (options: unknown) => {
            fetches.push(options);
            return member;
          },
        },
      }) as never,
  );
  return fetches;
}

test("get_member_info fetches fresh data and hides an expired timeout", async () => {
  const fetches = stubInfoGuild(infoMember(Flags.SendMessages, new Date(Date.now() - 60_000)));
  const res = await run("discord_get_member_info", { user_id: USER });
  const data = res.structuredContent as Record<string, unknown>;
  assert.deepEqual(fetches[0], { user: USER, force: true });
  assert.equal(data.timedOutUntil, null, "an expired timeout is not a timeout");
  assert.deepEqual(data.permissions, ["SendMessages"]);
  assert.equal(data.administrator, false);
  assert.deepEqual(data.roles, [{ id: ROLE, name: "Mods" }]);
});

test("get_member_info reports an active timeout and flags administrators", async () => {
  const until = new Date(Date.now() + 3_600_000);
  stubInfoGuild(infoMember(Flags.Administrator, until));
  const res = await run("discord_get_member_info", { user_id: USER });
  const data = res.structuredContent as { timedOutUntil: string; permissions: string[] } & Record<
    string,
    unknown
  >;
  assert.equal(data.timedOutUntil, until.toISOString());
  assert.equal(data.administrator, true);
  assert.ok(data.permissions.includes("BanMembers"), "effective permissions expand Administrator");
  assert.ok(!data.permissions.includes("ManageEmojisAndStickers"), "no deprecated alias");
});

// ─── bulk_ban ───────────────────────────────────────────────────────────────────

test("bulk_ban dedupes, skips the owner and the bot, and previews the exact list", async () => {
  const { calls } = moderationGuild();
  const res = await asBot(() =>
    run("discord_bulk_ban", { user_ids: [USER, OTHER, USER, OWNER, BOT, OTHER] }),
  );
  const data = res.structuredContent as {
    dryRun: boolean;
    toBan: string[];
    skipped: { id: string; reason: string }[];
    summary: string;
  };
  assert.equal(data.dryRun, true);
  assert.deepEqual(data.toBan, [USER, OTHER]);
  assert.deepEqual(
    data.skipped.map((s) => s.id),
    [OWNER, BOT],
  );
  assert.match(
    data.summary,
    /Dry run: 2 users would be banned \(2 duplicate ID\(s\) removed, 2 skipped\)/,
  );
  assert.equal(calls.bulkBans.length, 0);
});

test("bulk_ban returns the banned and failed ID arrays from Discord", async () => {
  const { guild, calls } = moderationGuild();
  guild.members.bulkBan = async (...args: unknown[]) => {
    calls.bulkBans.push(args);
    return { bannedUsers: [USER], failedUsers: [OTHER] };
  };
  const res = await run("discord_bulk_ban", {
    user_ids: [USER, OTHER, OTHER],
    dry_run: false,
    reason: "raid",
  });
  assert.deepEqual(calls.bulkBans[0][0], [USER, OTHER], "duplicates are not sent");
  const data = res.structuredContent as Record<string, unknown>;
  assert.deepEqual(data.bannedUsers, [USER]);
  assert.deepEqual(data.failedUsers, [OTHER]);
  assert.match(textOf(res), /1 banned, 1 failed/);
});

test("bulk_ban with only unbannable IDs never calls Discord", async () => {
  const { calls } = moderationGuild();
  const res = await run("discord_bulk_ban", { user_ids: [OWNER], dry_run: false });
  assert.equal(calls.bulkBans.length, 0);
  const data = res.structuredContent as Record<string, unknown>;
  assert.deepEqual(data.bannedUsers, []);
  assert.match(String(data.summary), /Nothing to ban/);
});

test("prune_members documents both required permissions", () => {
  const def = members.definitions.find((d) => d.name === "discord_prune_members");
  assert.match(def?.description ?? "", /Kick Members and Manage Server/);
});
