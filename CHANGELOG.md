# Changelog

## [Unreleased]

### Added

- `discord_send_file` sends 1 to 10 files (at most 10 MiB each) to a channel or thread, with optional text and a reply reference. Only files inside the folders named by the new `DISCORD_UPLOAD_DIRS` can be sent, checked after resolving symlinks; unset, the tool refuses. New toolset `files`
- `discord_view_attachment` returns a message's image attachment as an MCP image block, so the model can look at a screenshot without the file touching disk. Only Discord's CDN hosts are fetched, PNG, JPEG, GIF and WebP up to 5 MiB
- `discord_read_messages`, `discord_search_messages`, `discord_search_guild_messages`, `discord_fetch_pinned_messages`, `discord_read_dms` and `discord_fetch_webhook_message` return each message's embeds (title, url, description, color, author, fields, footer, image and thumbnail urls, timestamp). Bots such as suggestion, ticket and log bots usually leave `content` empty and put all their text in embeds, which these tools previously dropped, so bot messages read as blank
- `discord_search_messages` matches its keyword against embed text as well as message content
- `DISCORD_MCP_READ_ONLY=true` exposes only read-only tools, and `DISCORD_MCP_DISABLED_TOOLS` hides named tools while keeping the rest of their toolset. Every toolset mixes reads and writes, so `DISCORD_MCP_TOOLSETS` alone could not give a read-only server. Unknown tool names abort startup
- `discord_get_server_stats` reports the online member count and announcement, stage, forum and media channel counts, and splits humans from bots exactly on request (`include_bot_count`)
- `server.json` declares the optional env vars, so registry installers offer them
- `discord_list_threads` lists active threads server-wide or per channel, and a channel's archived threads (public, and private where permitted) with `before` paging. Threads no longer leak into `discord_list_channels`, so this is the way to find them
- Every forum tool accepts media channels, and `discord_get_forum_channels` lists them with a `type`
- `discord_delete_forum_post` takes `dry_run`, true by default, like `discord_delete_channel`
- `discord_get_forum_post` returns message embeds and attachment counts, plus the post body as `starterMessage` even when the post has more replies than `limit`
- `discord_delete_permission_overwrite` removes one role's or member's overwrite from a channel, and `discord_set_role_permission` / `discord_set_member_permission` take a `clear` list that resets flags to inherit. Before, the only undo was `discord_reset_channel_permissions`, which wipes every overwrite
- `discord_get_audit_log` returns each entry's `executorId`, `targetId`, `changes` and `extra`, and takes `user_id` and `before` filters with a `nextCursor`
- `discord_list_roles` shows `managed` and `editable`; `discord_get_member_info` shows `administrator`
- Message summaries show `reply_to` on replies and `forwarded` (the original's content, embeds, attachment count, timestamp and ids) on forwards, whose own content is empty; the channel keyword search matches forwarded content too
- `discord_search_guild_messages` takes `offset` paging, `has` content-type filters (with `-` negation), `min_id` / `max_id`, `sort_order` and `include_nsfw`, and returns `total_results`; `query` is optional so filter-only searches work
- `discord_read_dms` pages with `before` / `after` / `around` / `since` like `discord_read_messages`, and `discord_get_reactions` takes an `after` cursor past 100 users
- Webhook message tools take `thread_id`, and sending takes `thread_name` and `applied_tags` to open a post through a forum or media channel webhook
- `discord_edit_embed` takes `embed_index` to replace or append one embed while keeping the others; it used to delete every other embed on the message

### Changed

- Messages sent by the bot or a webhook no longer ping `@everyone` / `@here` unless `DISCORD_ALLOW_MASS_MENTIONS=true`, so text relayed from other users, or a prompt injection, cannot ping a whole server. User and role mentions are unaffected
- Rate limits longer than 5 seconds, and route sublimits such as channel renames (2 per 10 minutes), fail the call with the route and the wait instead of blocking it for minutes and firing after the client gave up
- `discord_get_server_stats`: `totalMembers` is Discord's fresh approximate count, and `humans` / `bots` are exact counts or `null`; the old `botsInCache` came from a member cache the sweeper empties every 15 minutes and is gone
- `discord_list_channels` returns `{ categories: [{ id, name, position, channels }], uncategorized }` in Discord client order, with modern type names (`GuildAnnouncement`, not `GuildNews`) and each channel's position within its text-like or voice-like group. It was keyed by category name, so categories sharing a name (decorative separators) merged
- `discord_get_forum_tags` returns `emoji_id` and `emoji_name` instead of `emoji`; `discord_set_forum_tags` accepts a tag `id` and `emoji_id`, and keeps the ids of tags it matches by name
- `discord_find_channel_by_name` returns `parent_id`; `discord_list_guilds` returns `available` and nullable fields for guilds in an outage
- `discord_get_invite` returns `null` for the counters its endpoint never includes, instead of `0` (which means unlimited / never expires)
- Kick, ban, timeout, role add/remove and `discord_set_role_position` check the bot's permission and the role hierarchy first and name the reason (server owner, higher role, managed role, administrators cannot be timed out) instead of failing with an opaque 50013
- `discord_bulk_ban` drops duplicate IDs, skips the server owner and the bot, and returns structured `bannedUsers` / `failedUsers`, so the dry run matches what the real call does
- Role and overwrite permission lists show the flags actually set: an Administrator role reads `["Administrator", ...]` rather than every flag, and the deprecated `ManageEmojisAndStickers` alias is no longer listed
- `discord_create_thread` creates standalone threads in announcement channels too
- `discord_fetch_pinned_messages` returns every pin, following Discord's 50-per-page pin pagination, instead of only the first page
- Embed inputs enforce Discord's limits at parse time (title 256, description 4096, 25 fields, field name 256 and value 1024, footer 2048, author 256, 6000 characters per message), so an oversized embed fails naming the field instead of with an opaque builder error

### Fixed

- A failed or timed-out login left discord.js's cache sweepers stopped for the rest of the process, so every cache grew without bound after one bad attempt; the client is now reset and its sweepers re-armed
- A fatal gateway close during login (4004 bad token, 4014 disallowed intents) fails at once with the reason instead of after the 30s READY timeout
- A gateway that closed for good was trusted forever (the recovery hook listened for an event discord.js 14 never emits); the next tool call now logs in again
- The server exits when the MCP client closes stdin, instead of leaving an orphaned bot session behind (Windows does not kill children with their parent)
- A `.env` next to the package is read as well as the working directory's, since MCP clients spawn the server from their own directory
- `discord_get_scheduled_event` returned a null or stale interested-user count from the cache
- `discord_get_server_stats` counted cached threads as channels and reported a member total frozen at login when the Server Members intent was off
- `discord_clone_channel` without `new_name` always failed with a 400
- `discord_set_forum_tags` recreated every tag with a new id, stripping the tags from every existing post
- `discord_edit_channel` silently dropped topic and slowmode on anything but text channels and reported success on an empty edit
- `discord_update_forum_post` failed on archived posts (50083); they are unarchived for the edit and re-archived
- `discord_set_channel_position` reported success for a position past the end of the channel's group, which does nothing
- Cached threads appeared in `discord_list_channels` (grouped under their parent as if it were a category), `discord_find_channel_by_name` and the `discord_get_guild_info` channel count, and changed from call to call as the cache was swept
- `discord_list_guilds` failed entirely while any guild was unavailable
- `discord_get_guild_info` reported a member count frozen at login when the Server Members intent was off
- Permission notes: `discord_create_forum_post` needs Send Messages, `discord_lock_channel_permissions` also needs Manage Channels
- `discord_set_member_permission` failed with "not a User nor a Role" for any user not in the cache, which is nearly all of them once the sweeper runs
- `discord_get_member_info` returned stale cached roles and timeouts, and showed timeouts that had already expired
- `discord_edit_role` printed the old name after a rename; its description now says `color` clears gradient colours
- A 40320-minute timeout could land past Discord's 28-day cap because of clock skew
- Listing members with the Server Members intent off, and acting on a user who is not in the server, now explain the actual cause
- Prune needs Manage Server as well as Kick Members; its description said only the latter
- `discord_remove_reactions` with `user_id` but no `emoji` removed every reaction on the message; `user_id` now requires `emoji`
- `discord_bulk_delete_messages` counted system messages Discord refuses to delete (thread starters, renames), so the real call could fail after a clean preview; both paths now use the same filtered set and the preview lists it
- Guild search hits in threads and forum posts showed `unknown` as the channel name
- `discord_create_webhook` accepted a thread ID and failed at the API; it now says to create the webhook on the parent and post with `thread_id`

### Security

- `discord_create_event_invite` minted invites for a caller-chosen channel in any guild, bypassing `DISCORD_ALLOWED_GUILDS`; the channel must now belong to the event's guild
- Reading a role with Administrator listed every permission, so a model that removed `Administrator` and wrote the rest back through `discord_edit_role` (a full replace) granted all of them explicitly
- `discord_copy_permissions` copied overwrites across servers, where role IDs (including @everyone) do not exist, which could make a private target channel public; it now requires both channels to be in one server
- Permission flag names are checked as own keys, so `__proto__` or `toString` no longer pass as flags, and a flag in both allow and deny, or an empty overwrite, is rejected instead of silently resolved
- DM tools ignored `DISCORD_ALLOWED_GUILDS`, so they could message and read the DMs of users who share only a non-allowed guild with the bot; while the allow-list is set they only reach members of an allowed guild
- `discord_list_webhooks` is annotated read-only yet returned every webhook token, which lets anyone post as the webhook; tokens are withheld unless `include_tokens` is set

## [2.2.0] - 2026-09-03

### Added

- `discord_read_messages` accepts the `before`, `after` and `around` cursors Discord's messages endpoint supports, plus a `since` convenience, so a channel can be read past the 100-message per-call cap. Page backwards by re-calling with `before` set to the id of the oldest message received; `since` takes an ISO 8601 date or a date-time with an explicit offset and is converted to the equivalent `after` snowflake. At most one cursor per call, matching Discord's endpoint, and instants before the Discord epoch or in the future clamp to those bounds rather than sending an invalid id. Contributed by [@nobel6018](https://github.com/nobel6018) in [#110](https://github.com/PaSympa/discord-mcp/pull/110)
- `discord_get_message_attachments` lists a message's file attachments: filename, original title (Discord strips non-ASCII characters from the filename), download url, content type, size, image dimensions, alt-text description, voice-message duration and waveform, spoiler flag. Discord signs attachment CDN urls with a 24-hour expiry and does not re-sign on every fetch; re-call the tool if a stored url has expired. Contributed by [@nobel6018](https://github.com/nobel6018) in [#117](https://github.com/PaSympa/discord-mcp/pull/117)
- `discord_search_guild_messages` searches every channel of a guild through Discord's search index and returns the matches with their channel; `discord_search_messages` stays the channel-scoped scan. Contributed by [@tavurth](https://github.com/tavurth) in [#100](https://github.com/PaSympa/discord-mcp/pull/100), with the allow-list check and cached channel names from [#103](https://github.com/PaSympa/discord-mcp/pull/103)

### Changed

- `discord_set_role_permission` warns in its description that denying View Channel to @everyone also locks the bot out unless it holds an allow overwrite of its own
- `discord_get_server_stats` describes `botsInCache` as a lower bound and `humans` as an upper bound, since both come from a member cache that is swept
- Error messages no longer contain an em dash: validation failures read `Invalid arguments. field: reason` (the separator was an em dash) and Discord API hints follow the code and status after a period. The eleven tool descriptions that carried one are reworded the same way

### Security

- npm audit is clean again: fast-uri 3.1.7 (four high advisories) and qs 6.16.0 (two moderate), both transitive through the MCP SDK, resolve within semver

## [2.1.1] - 2026-08-04

### Security

- npm audit is clean for the first time: the two @hono/node-server moderates accepted since June are resolved by MCP SDK 1.30.0 widening its dependency range, and six freshly published transitive advisories (undici, ip-address, fast-uri, hono, @hono/node-server, brace-expansion) are fixed within semver

### Fixed

- Long-running servers no longer grow without bound. The `GuildMessages` intent is no longer requested (nothing subscribes to `MessageCreate`, yet it cached every message together with its author `User` and `GuildMember`), sweepers are configured for the caches tool calls fill (`users`, `guildMembers`, `messages`, `invites`, plus a tightened `threads`), and a login timeout can no longer start a second login that respawns the shard and replays every guild into the caches. Reported by [@Quentin-M](https://github.com/Quentin-M) in [#89](https://github.com/PaSympa/discord-mcp/pull/89), whose production data (~52 GB/day per container) made the diagnosis possible
- `discord_list_roles` reports real member counts from the API instead of counting whatever happened to be cached, which was frequently zero (closes [#82](https://github.com/PaSympa/discord-mcp/issues/82))
- `discord_audit_permissions` resolves member names from its own fetch results, so a cache sweep can no longer blank them mid-report
- `discord_get_role_members` accumulates each page as it is fetched instead of re-reading a cache that a sweep can empty between pages
- `discord_get_forum_post` reports a current message count instead of a stale one
- Message fetches no longer populate the per-channel message cache, so `discord_get_reactions` and `discord_remove_reactions` read a fresh reaction snapshot instead of one frozen at first fetch. Contributed by [@Quentin-M](https://github.com/Quentin-M) in [#89](https://github.com/PaSympa/discord-mcp/pull/89)

## [2.1.0] - 2026-07-13

### Changed

- Tool inputs reject unknown argument keys instead of silently stripping them, and every `inputSchema` advertises `additionalProperties: false`. Callers passing extra keys now get `Invalid arguments — Unrecognized key: "…"`
- The Docker image runs on Node 26 (was Node 24)

### Added

- The Docker image is declared in the MCP Registry manifest (`server.json` OCI package) and carries the `io.modelcontextprotocol.server.name` label the registry requires; the registry publish job now waits for the Docker push
- The npm tarball ships `SECURITY.md` and the `Dockerfile`, so tarball-based security scanners see the security policy and the container option

## [2.0.0] - 2026-06-21

### Breaking

- Every tool input is validated by a zod schema that also derives the advertised `inputSchema` (single source of truth). Numeric inputs are strictly bounded: out-of-range, non-integer, or string numbers are rejected with a clear error instead of being coerced/clamped
- Embed and role colors are hex-only (`#RRGGBB`); named colors ("Red") and raw integers are rejected
- All URL inputs must be `http(s)` (`javascript:`, `ftp:`, … rejected); the constraint is advertised as a `pattern` in the schema
- Scheduled-event datetimes must be ISO 8601 with an explicit offset or `Z`; offset-less strings are rejected, and event `entity_type`/`status` enums are case-sensitive uppercase (`status` no longer accepts `SCHEDULED` — no transition back to it exists)
- `discord_delete_channel` and `discord_bulk_delete_messages` are safe-by-default: `dry_run` defaults to `true` (advertised in the schema), so existing callers preview instead of deleting until they pass `dry_run:false`. The bulk-delete dry run reports the real deletable count (14-day rule applied)
- Unknown tool names and unexpected `tools/list` cursors are JSON-RPC protocol errors (`-32602`) instead of `isError` results, and validation failures surface as `Invalid arguments — field: message`
- Read tools (32) now advertise `outputSchema` and return `structuredContent`; conforming outputs are normalised (unknown keys dropped) and non-conforming output is converted to an error instead of being shipped. `discord_fetch_webhook_message` `timestamp` is an ISO string (was mistyped as a number)
- `discord_set_nickname` now requires the `nickname` field (string or null) — omitting it used to silently clear the nickname; `discord_bulk_ban` caps `user_ids` at 200 (Discord API limit) and `discord_set_role_position` requires `position >= 1` (and rejects positions above the server's highest role instead of silently doing nothing)
- `discord_set_role_icon` requires at least one of `icon`/`unicode_emoji` (both omitted used to report success without doing anything); `discord_create_event_invite` rejects `channel_id` on non-EXTERNAL events (it was silently ignored); embed arrays advertise and enforce `maxItems: 10`; invalid permission flag names are rejected with the culprit named instead of crashing with an opaque internal error
- The `events` toolset is renamed `scheduled_events`
- Node 20 support dropped (`engines: ">=22.0.0"`) — Node 20 reached end-of-life on 2026-04-30 and no longer receives security fixes

### Added

- `DISCORD_MCP_TOOLSETS`: expose only selected toolsets (comma-separated, case-insensitive, `all` keyword). Unknown names abort startup instead of silently exposing all 97 tools
- `DISCORD_ALLOWED_GUILDS`: guild allow-list enforced at the schema for `guild_id` inputs AND centrally on every channel/thread/webhook/invite fetch, so channel-addressed calls cannot bypass it (token-webhook flows verify the webhook's guild when the list is active)
- `DISCORD_MESSAGE_CONTENT` / `DISCORD_GUILD_MEMBERS`: opt out of the privileged gateway intents at connect time (avoids the 4014 startup failure when the portal toggles are off; REST data access is governed by the portal toggles alone)
- O(1) tool dispatch with duplicate-name detection at load (cross-module and within-module)

### Fixed

- Message tools (read, delete, pin, search…) now work in announcement channels, which the channel guard previously rejected
- A Discord READY arriving after the 30s login timeout no longer wedges the server permanently

## [1.7.3] - 2026-06-11

### Fixed

- Security: refreshed the dependency lockfile (8 npm audit findings → 0, including `ws` — the websocket library on the gateway hot path). npm consumers always resolved fresh in-range dependencies and were unaffected; the Docker image embeds the lockfile, so this release rebuilds it with the patched versions
- Release pipeline: the Docker publish job now requires the npm job (lint, tests, tag↔version guard) instead of publishing unconditionally on any tag

## [1.7.2] - 2026-06-10

### Fixed

- MCP Registry namespace case: GitHub OIDC grants publish rights on `io.github.PaSympa/*` (exact GitHub account casing), but `mcpName` / `server.json` used lowercase `io.github.pasympa`, so the registry publish of 1.7.1 was rejected with a 403. Both now use `io.github.PaSympa/discord-mcp`

## [1.7.1] - 2026-06-10

### Added

- Published to the official MCP Registry (registry.modelcontextprotocol.io), surfaced on the GitHub MCP Registry (github.com/mcp): `mcpName` ownership marker in `package.json` and a `server.json` registry manifest
- Release workflow now publishes to the MCP Registry automatically (GitHub OIDC, no extra secrets) after the npm publish, and guards that the pushed tag matches `package.json`
- `npm version` now syncs `server.json` automatically, so a single `npm version patch|minor|major` keeps every version location aligned

## [1.7.0] - 2026-05-29

### Fixed

- `discord_get_role_members` no longer silently truncates at 1000 members. Discord has no "members of a role" endpoint, so it now paginates the full roster (1000/page, capped at 20 pages) before filtering, and returns a `truncated` flag when the cap is hit on very large servers
- `discord_list_bans` is now paginated. A single fetch only ever returned the first page (≤1000) while the description claimed it fetched all; it now returns `{ bans, nextCursor }` and accepts an `after` cursor
- `discord_fetch_pinned_messages` migrated from the deprecated `MessageManager#fetchPinned()` (removed in discord.js v15) to `fetchPins()`, and now also returns `pinnedAt`
- `discord_timeout_member` and `discord_prune_members` validate their numeric inputs (`duration_minutes`, `days`) instead of casting blindly, rejecting NaN / out-of-range values with a clear error

### Changed

- Renamed the `ready` gateway listener to `clientReady` — forward-compatible with discord.js v15 (where `ready` no longer fires) and silences the v14 deprecation warning
- Connection robustness: login now races a 30s READY timeout (no more indefinite hangs), resets its in-flight state on failure so the next call retries, and registers `error` / `shardError` / `invalidated` listeners (an unhandled client error could previously crash the process). REST retries/timeout configured; process-level `unhandledRejection` / `uncaughtException` handlers added
- Tool errors now surface the underlying `DiscordAPIError` code + HTTP status with a plain-language hint (e.g. 50013 → missing permission, 10008 → unknown message) instead of a bare message
- Cursor pagination on large lists: `discord_list_members`, `discord_get_event_subscribers`, and `discord_list_forum_threads` now return a cursor (`nextCursor` / `nextBefore` + `hasMore`) and accept `after` / `before` to page, instead of silently returning only the first page. These tools now return an object (`{ items, nextCursor }`) rather than a bare array
- Uniform snowflake validation: `getTextChannel` / `getGuildChannel` validate `channel_id` internally, and `user_id` / `role_id` are validated in the member and role tools (and `discord_delete_channel`), so malformed IDs give a clear error instead of an opaque API failure
- Numeric inputs (`limit`, `count`, `delete_message_days`, audit-log/forum/DM limits, …) are coerced and clamped via shared `clampInt` / `validateInt` helpers, preventing NaN from reaching the Discord API
- Read-only message fetches (`discord_read_messages`, `discord_search_messages`) pass `{ cache: false }` to avoid unbounded message-cache growth
- `discord_bulk_ban` is now safe-by-default with a `dry_run` flag (previews the resolved user IDs; set `dry_run:false` to actually ban), mirroring `discord_prune_members`, and validates each user ID

## [1.6.2] - 2026-05-29

### Fixed

- `discord_get_reactions` / `discord_remove_reactions` now resolve custom emoji passed as `name:id`. The reaction cache is keyed by the emoji id (custom) or the unicode char (standard) — not the `name:id` form the tool schema accepts — so custom-emoji lookups previously failed with "No reaction found" even when the reaction existed. A new `findReaction()` helper normalizes the emoji to the cache key (handles `name:id`, `<:name:id>`, `<a:name:id>`, raw id, and unicode) (#25)
- The role tools (`discord_edit_role`, `discord_delete_role`, `discord_get_role_members`, `discord_set_role_position`, `discord_set_role_icon`) now return a clear "Role not found" error for an unknown `role_id` instead of crashing on a null dereference — removed the misleading `as Role` cast that hid the `| null` return of `guild.roles.fetch()` (#25)

### Changed

- Dropped the unused `GuildModeration` and `GuildInvites` gateway intents. All ban/invite operations are REST-only and no code subscribes to their gateway events, so requesting them only widened the gateway footprint. `MessageContent`, `GuildMembers`, and `GuildScheduledEvents` are kept (actually consumed) (#25)
- Extracted a shared `buildEmbed()` + `EMBED_FIELD_PROPS` into `src/embeds.ts`, removing three drifting copies across the message, DM, and webhook tools (#25)
- Added a `deserializePermissions()` helper (inverse of `serializePermissions`), reused by `discord_create_role` and `discord_edit_role` instead of an inline `PermissionsBitField` expression duplicated twice (#25)

## [1.6.1] - 2026-05-29

### Fixed

- `discord_pin_message` description no longer claims "Requires the Manage Messages permission". Discord introduced a dedicated **Pin Messages** permission in early 2026 (separate from Manage Messages), and discord.js dropped the Manage Messages check from `Message#pinnable`. The tool now points at the correct permission so the model expects the right one (#21)

## [1.6.0] - 2026-05-28

### Added

- MCP tool `annotations` on all 97 tools (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`, `title`) so clients can apply safety policies and parallelize read-only calls
- `ToolAnnotations` type and optional `annotations` field on `ToolDefinition`

### Changed

- Enriched every tool description with usage guidance, required Discord permissions, side effects / destructive behavior, and return value — improving agent reliability and directory tool-definition-quality scores
- Documented every input-schema parameter (100% coverage), including nested embed/field properties, with formats and constraints
- Extracted shared embed schema fragments (`EMBED_FIELD_PROPS`, `WEBHOOK_EMBED_PROPS`) to keep repeated definitions in sync
- CONTRIBUTING: documented the tool-definition quality bar (description, annotations, parameter docs)

## [1.5.1] - 2026-05-27

### Fixed

- `getTextChannel` now accepts `ThreadChannel` (forum / public / private / announcement threads) in addition to `TextChannel`, unblocking all message tools on threads: `discord_edit_message`, `discord_delete_message`, `discord_add_reaction`, `discord_read_messages`, `discord_pin_message`, `discord_fetch_pinned_messages`, `discord_bulk_delete_messages`, `discord_search_messages`, `discord_send_embed`, `discord_edit_embed`, `discord_send_multiple_embeds`, `discord_forward_message` (#17, #18)
- `discord_create_thread` now throws a clear error if the parent `channel_id` is itself a thread (standalone thread creation requires a `TextChannel`; use `message_id` to start a thread from a message instead)

## [1.5.0] - 2026-05-04

### Added

- Full DM toolset (6 new tools, 97 total): `discord_send_dm_embed`, `discord_edit_dm`, `discord_edit_dm_embed`, `discord_delete_dm`, `discord_read_dms`, `discord_reply_dm`
- All DM tools take `user_id` directly and are self-contained in `dm.ts`

## [1.4.1] - 2026-04-06

### Added

- `discord_send_dm` tool for sending direct messages by user ID (auto-creates DM channel)
- Input validation (`validateId`) on DM tool

### Changed

- README: DM tool section, tool count bumped to 91, project structure updated

### Fixed

- Removed `dist/` from git tracking (now in `.gitignore`)

## [1.4.0] - 2025-03-25

### Added

- 20 new tools enhancing existing categories (90 total)
- Messages: crosspost, remove/get reactions, fetch pinned, forward
- Members: search, set nickname, list bans, bulk ban, prune
- Webhooks: edit/delete/fetch webhook messages
- Channels: set position, follow announcement, lock permissions, NSFW flag
- Roles: set position, set icon
- Invites: list channel-specific invites
- Scheduled Events: create event invite

### Fixed

- `discord_list_bans` now handles empty ban lists gracefully

## [1.3.0] - 2025-03-24

### Added

- 10 new tools (70 total)
- Scheduled Events: list, get, create, edit, delete, get subscribers (6 tools)
- Invites: list, get, create, delete (4 tools)
- `GuildScheduledEvents` and `GuildInvites` gateway intents

## [1.2.0] - 2025-03-20

### Added

- Forum tools: 10 tools for forum channels, posts, tags, threads
- Webhook tools: 5 tools for webhook management
- Docker support with multi-stage build
- Glama badge for MCP server listing

## [1.1.0] - 2025-03-18

### Added

- Initial release with 60 tools
- Messages, channels, roles, permissions, moderation, screening, stats
