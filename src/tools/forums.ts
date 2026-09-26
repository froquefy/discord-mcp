import {
  ChannelType,
  ThreadChannel,
  type ForumChannel,
  type GuildForumTagData,
  type GuildForumTagEmoji,
  type MediaChannel,
  type Message,
  type ThreadEditOptions,
} from "discord.js";
import { z } from "zod";
import { discord, fetchChannelChecked } from "../client.js";
import { embedSummary, summarizeEmbed } from "../embeds.js";
import { defineTool, defineModule, snowflake, guildId, intIn, structured } from "./define.js";

/** Discord's forum tag caps: 20 tags per channel, 20-character names, 5 tags on one post. */
const MAX_AVAILABLE_TAGS = 20;
const MAX_TAG_NAME_LENGTH = 20;
const MAX_APPLIED_TAGS = 5;

const threadId = snowflake.describe("ID (snowflake) of the forum post (thread).");

const appliedTagIds = z
  .array(snowflake)
  .max(MAX_APPLIED_TAGS, `Discord allows at most ${MAX_APPLIED_TAGS} tags on a post.`);

/** Shape of a forum post (thread) summary, shared by the post getter and thread lister. */
const threadSummary = z.object({
  id: z.string(),
  name: z.string(),
  archived: z.boolean().nullable(),
  locked: z.boolean().nullable(),
  messageCount: z.number().nullable(),
  appliedTags: z.array(z.string()),
  createdAt: z.string().nullable(),
});

/** A message inside a forum post, as returned by discord_get_forum_post. */
const postMessage = z.object({
  id: z.string(),
  author: z.string(),
  content: z.string(),
  embeds: z.array(embedSummary),
  attachments: z.number(),
  timestamp: z.string(),
});

function summarizeMessage(m: Message): z.infer<typeof postMessage> {
  return {
    id: m.id,
    author: m.author.tag,
    content: m.content,
    embeds: m.embeds.map((e) => summarizeEmbed(e.data)),
    attachments: m.attachments.size,
    timestamp: m.createdAt.toISOString(),
  };
}

/** Forum and media channels both hold posts (threads) with tags (discord.js ThreadOnlyChannel). */
type PostChannel = ForumChannel | MediaChannel;

function isThreadOnlyType(type: ChannelType): boolean {
  return type === ChannelType.GuildForum || type === ChannelType.GuildMedia;
}

/**
 * Fetches a channel by ID and guarantees it is a forum or media channel.
 */
async function getForumChannel(channelId: string): Promise<PostChannel> {
  const channel = await fetchChannelChecked(channelId);
  if (!channel || !isThreadOnlyType(channel.type))
    throw new Error(`Channel ${channelId} is not a forum or media channel or doesn't exist.`);
  return channel as PostChannel;
}

/**
 * Fetches a channel by ID and guarantees it is a thread channel.
 */
async function getThreadChannel(id: string): Promise<ThreadChannel> {
  const channel = await fetchChannelChecked(id, { force: true });
  if (!channel || !channel.isThread())
    throw new Error(`Channel ${id} is not a thread or doesn't exist.`);
  return channel as ThreadChannel;
}

/** One entry of the discord_set_forum_tags input. */
const tagInput = z
  .strictObject({
    id: snowflake
      .optional()
      .describe(
        "ID (snowflake) of an existing tag to keep, from discord_get_forum_tags. Keeping the id keeps the tag on every post that already carries it. Omit it to create a new tag, unless the name exactly matches an existing tag, which then keeps that tag's id.",
      ),
    name: z
      .string()
      .min(1)
      .max(MAX_TAG_NAME_LENGTH)
      .describe(`Tag label (1–${MAX_TAG_NAME_LENGTH} characters).`),
    emoji_id: snowflake
      .nullable()
      .optional()
      .describe(
        "ID (snowflake) of a custom server emoji shown on the tag. null removes the emoji. Omit to keep a kept tag's current emoji.",
      ),
    emoji_name: z
      .string()
      .min(1)
      .nullable()
      .optional()
      .describe(
        "Unicode emoji shown on the tag, e.g. '🐛'. null removes the emoji. Omit to keep a kept tag's current emoji.",
      ),
    moderated: z
      .boolean()
      .optional()
      .describe(
        "If true, only members with Manage Threads can apply this tag. Omit to keep a kept tag's current setting (false for a new tag).",
      ),
  })
  .refine(
    (t) => !(typeof t.emoji_id === "string" && typeof t.emoji_name === "string"),
    "Set at most one of emoji_id (custom emoji) and emoji_name (unicode emoji).",
  );

type TagInput = z.infer<typeof tagInput>;

/** The emoji a tag entry asks for, or `undefined` when it names none and should inherit. */
function requestedEmoji(tag: TagInput): GuildForumTagEmoji | null | undefined {
  if (tag.emoji_id === undefined && tag.emoji_name === undefined) return undefined;
  if (tag.emoji_id) return { id: tag.emoji_id, name: null };
  if (tag.emoji_name) return { id: null, name: tag.emoji_name };
  return null;
}

/**
 * Resolves each requested tag to the existing tag it keeps (by explicit id, else by an
 * exact name match against a tag no other entry claimed) and builds the payload.
 * Without the id, Discord recreates every tag under a new id and existing posts lose it.
 */
function planTags(forum: PostChannel, tags: TagInput[]) {
  const existing = new Map(forum.availableTags.map((t) => [t.id, t]));
  const claimed = new Set<string>();
  for (const tag of tags) {
    if (tag.id === undefined) continue;
    if (!existing.has(tag.id))
      throw new Error(
        `Tag id ${tag.id} is not a tag of #${forum.name}. Omit id to create a new tag, or get current ids from discord_get_forum_tags.`,
      );
    if (claimed.has(tag.id)) throw new Error(`Tag id ${tag.id} is listed more than once.`);
    claimed.add(tag.id);
  }
  const payload: GuildForumTagData[] = tags.map((tag) => {
    let id = tag.id;
    if (id === undefined) {
      const byName = forum.availableTags.find((t) => t.name === tag.name && !claimed.has(t.id));
      if (byName) {
        id = byName.id;
        claimed.add(id);
      }
    }
    const current = id === undefined ? undefined : existing.get(id);
    const emoji = requestedEmoji(tag);
    return {
      ...(id === undefined ? {} : { id }),
      name: tag.name,
      moderated: tag.moderated ?? current?.moderated ?? false,
      emoji: emoji === undefined ? (current?.emoji ?? null) : emoji,
    };
  });
  const removed = forum.availableTags.filter((t) => !claimed.has(t.id)).map((t) => t.name);
  return { payload, kept: claimed.size, created: tags.length - claimed.size, removed };
}

/** Tool definitions for managing forum and media channels, posts, tags, and threads. */
const tools = [
  defineTool({
    name: "discord_get_forum_channels",
    description:
      "List the forum and media channels in a server (id, name, type, topic, parent category). Both hold posts (threads) with tags, and every forum tool accepts either. Read-only. Use discord_get_forum_tags to see a channel's available tags, or discord_list_forum_threads for its posts.",
    annotations: { title: "List forum channels", readOnlyHint: true, openWorldHint: true },
    schema: z.object({
      guild_id: guildId,
    }),
    outputSchema: z.object({
      channels: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          type: z.enum(["forum", "media"]),
          topic: z.string().nullable(),
          parentId: z.string().nullable(),
        }),
      ),
    }),
    handle: async ({ guild_id }) => {
      const guild = await discord.guilds.fetch(guild_id);
      const channels = await guild.channels.fetch();
      const forums = [...channels.values()]
        .filter((c): c is PostChannel => c !== null && isThreadOnlyType(c.type))
        .map((c) => ({
          id: c.id,
          name: c.name,
          type: c.type === ChannelType.GuildMedia ? ("media" as const) : ("forum" as const),
          topic: c.topic,
          parentId: c.parentId,
        }));
      return structured({ channels: forums });
    },
  }),
  defineTool({
    name: "discord_create_forum_channel",
    description:
      "Create a new forum channel in a server. A forum holds posts (threads) rather than a linear message feed. Requires the Manage Channels permission. Use discord_create_channel for text/voice channels instead. Returns the new channel's name and ID.",
    annotations: {
      title: "Create forum channel",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    schema: z.object({
      guild_id: guildId,
      name: z.string().describe("Name of the new forum channel (max 100 characters)."),
      topic: z.string().optional().describe("Guidelines/topic text shown at the top of the forum."),
      category_id: snowflake
        .optional()
        .describe("Optional category (snowflake) to nest the forum under."),
    }),
    handle: async ({ guild_id, name, topic, category_id }) => {
      const guild = await discord.guilds.fetch(guild_id);
      const created = await guild.channels.create({
        name,
        type: ChannelType.GuildForum,
        topic,
        parent: category_id,
      });
      return {
        content: [
          { type: "text", text: `✅ Forum channel #${created.name} created (id: ${created.id}).` },
        ],
      };
    },
  }),
  defineTool({
    name: "discord_create_forum_post",
    description:
      "Create a new post (a thread with a starter message) in a forum or media channel. Requires the Send Messages permission, which forum settings label 'Create Posts'. Use discord_reply_to_forum to add follow-up messages. Returns the new post's name and thread ID.",
    annotations: {
      title: "Create forum post",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    schema: z.object({
      forum_channel_id: snowflake.describe(
        "ID (snowflake) of the forum or media channel to post in.",
      ),
      title: z
        .string()
        .describe("Title of the post, used as the thread name (max 100 characters)."),
      content: z.string().describe("Body of the post's starter message (max 2000 characters)."),
      applied_tags: appliedTagIds
        .optional()
        .describe(
          `Optional tag IDs to apply (at most ${MAX_APPLIED_TAGS}); required when the channel is set to require a tag. Get valid IDs from discord_get_forum_tags.`,
        ),
    }),
    handle: async ({ forum_channel_id, title, content, applied_tags }) => {
      const forum = await getForumChannel(forum_channel_id);
      const thread = await forum.threads.create({
        name: title,
        message: { content },
        appliedTags: applied_tags ?? [],
      });
      return {
        content: [
          {
            type: "text",
            text: `✅ Forum post "${thread.name}" created (id: ${thread.id}) in #${forum.name}.`,
          },
        ],
      };
    },
  }),
  defineTool({
    name: "discord_get_forum_post",
    description:
      "Get a forum post's details (title, archived/locked state, applied tags, message count), its starter message (the post body, whose id equals the thread id; null if it was deleted) and its most recent messages, oldest-to-newest. Each message carries its text, embeds and attachment count. Read-only. Pass the post's thread_id. Returns a JSON object.",
    annotations: { title: "Get forum post", readOnlyHint: true, openWorldHint: true },
    schema: z.object({
      thread_id: threadId,
      limit: intIn(1, 100)
        .default(20)
        .describe(
          "How many recent messages to include (1–100). Default 20. The starter message is returned separately, however many replies the post has.",
        ),
    }),
    outputSchema: threadSummary.extend({
      starterMessage: postMessage.nullable(),
      messages: z.array(postMessage),
    }),
    handle: async ({ thread_id, limit }) => {
      const thread = await getThreadChannel(thread_id);
      const [messages, starter] = await Promise.all([
        thread.messages.fetch({ limit, cache: false }),
        // Rejects when the starter message was deleted; the post itself still exists.
        thread.fetchStarterMessage({ cache: false }).catch(() => null),
      ]);
      const result = {
        id: thread.id,
        name: thread.name,
        archived: thread.archived,
        locked: thread.locked,
        messageCount: thread.messageCount,
        appliedTags: thread.appliedTags,
        createdAt: thread.createdAt?.toISOString() ?? null,
        starterMessage: starter ? summarizeMessage(starter) : null,
        messages: [...messages.values()]
          .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
          .map(summarizeMessage),
      };
      return structured(result);
    },
  }),
  defineTool({
    name: "discord_list_forum_threads",
    description:
      "List posts in a forum or media channel. Returns { threads: [...], hasMore, nextBefore }. The first call (no `before`) includes all active posts plus the first page of archived posts; archived posts are paginated, so if hasMore is true pass nextBefore back as `before` to fetch older archived posts. Read-only. Use discord_get_forum_post to read one post's messages, or discord_list_threads for threads of text and announcement channels.",
    annotations: { title: "List forum threads", readOnlyHint: true, openWorldHint: true },
    schema: z.object({
      forum_channel_id: snowflake.describe(
        "ID (snowflake) of the forum or media channel to list posts from.",
      ),
      limit: intIn(1, 100)
        .default(100)
        .describe("Max archived posts per page (1–100). Default 100."),
      before: z.iso
        .datetime({ offset: true })
        .optional()
        .describe(
          "Pagination cursor: an ISO timestamp. Pass the previous response's nextBefore to fetch older archived posts. When set, active posts are omitted.",
        ),
    }),
    outputSchema: z.object({
      threads: z.array(threadSummary),
      hasMore: z.boolean(),
      nextBefore: z.string().nullable(),
    }),
    handle: async ({ forum_channel_id, limit, before }) => {
      const forum = await getForumChannel(forum_channel_id);
      const beforeDate = before !== undefined ? new Date(before) : undefined;
      const collected: ThreadChannel[] = [];
      if (beforeDate === undefined) {
        const active = await forum.threads.fetchActive();
        collected.push(...active.threads.values());
      }
      const archived = await forum.threads.fetchArchived({ limit, before: beforeDate });
      collected.push(...archived.threads.values());
      const threads = collected.map((t) => ({
        id: t.id,
        name: t.name,
        archived: t.archived,
        locked: t.locked,
        messageCount: t.messageCount,
        appliedTags: t.appliedTags,
        createdAt: t.createdAt?.toISOString() ?? null,
      }));
      const lastArchived = archived.threads.last();
      const nextBefore = archived.hasMore
        ? (lastArchived?.archivedAt?.toISOString() ?? null)
        : null;
      return structured({ threads, hasMore: archived.hasMore, nextBefore });
    },
  }),
  defineTool({
    name: "discord_reply_to_forum",
    description:
      "Post a follow-up message inside an existing forum post (thread). Requires the Send Messages in Threads permission (shown as 'Send Messages in Posts' for forums). Use discord_create_forum_post to start a new post instead. Returns the new message ID.",
    annotations: {
      title: "Reply to forum post",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    schema: z.object({
      thread_id: snowflake.describe("ID (snowflake) of the forum post (thread) to reply in."),
      content: z.string().describe("Plain-text body of the reply (max 2000 characters)."),
    }),
    handle: async ({ thread_id, content }) => {
      const thread = await getThreadChannel(thread_id);
      const sent = await thread.send(content);
      return {
        content: [
          { type: "text", text: `✅ Reply sent (id: ${sent.id}) in thread "${thread.name}".` },
        ],
      };
    },
  }),
  defineTool({
    name: "discord_delete_forum_post",
    description:
      "Permanently delete a forum post (thread) and all its messages. IRREVERSIBLE. SAFE BY DEFAULT: dry_run is true unless explicitly set to false, so call it first to preview, then re-call with dry_run:false to actually delete. To merely close a post without deleting it, use discord_update_forum_post with archived:true. Requires the Manage Threads permission.",
    annotations: {
      title: "Delete forum post",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    schema: z.object({
      thread_id: snowflake.describe("ID (snowflake) of the forum post (thread) to delete."),
      dry_run: z
        .boolean()
        .default(true)
        .describe(
          "If true (default), only reports which post would be deleted without deleting it. Set false to actually delete.",
        ),
    }),
    handle: async ({ thread_id, dry_run }) => {
      const thread = await getThreadChannel(thread_id);
      const threadName = thread.name;
      if (dry_run) {
        const count =
          thread.messageCount === null ? "" : ` and its ${thread.messageCount} messages`;
        return {
          content: [
            {
              type: "text",
              text: `🔍 Dry run: forum post "${threadName}" (id: ${thread.id})${count} would be deleted. Re-call with dry_run:false to delete.`,
            },
          ],
        };
      }
      await thread.delete();
      return { content: [{ type: "text", text: `✅ Forum post "${threadName}" deleted.` }] };
    },
  }),
  defineTool({
    name: "discord_get_forum_tags",
    description:
      "List the tags available on a forum or media channel: id, name, emoji_id (custom emoji) or emoji_name (unicode emoji), and the moderated flag. Read-only. Use these IDs with discord_create_forum_post or discord_update_forum_post; pass the list back, edited, to discord_set_forum_tags to change the tag set.",
    annotations: { title: "Get forum tags", readOnlyHint: true, openWorldHint: true },
    schema: z.object({
      forum_channel_id: snowflake.describe(
        "ID (snowflake) of the forum or media channel to read tags from.",
      ),
    }),
    outputSchema: z.object({
      tags: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          emoji_id: z.string().nullable(),
          emoji_name: z.string().nullable(),
          moderated: z.boolean(),
        }),
      ),
    }),
    handle: async ({ forum_channel_id }) => {
      const forum = await getForumChannel(forum_channel_id);
      const tags = forum.availableTags.map((t) => ({
        id: t.id,
        name: t.name,
        emoji_id: t.emoji?.id ?? null,
        emoji_name: t.emoji?.name ?? null,
        moderated: t.moderated,
      }));
      return structured({ tags });
    },
  }),
  defineTool({
    name: "discord_set_forum_tags",
    description:
      "Replace the set of available tags on a forum or media channel. The list is the complete new set: an entry with the id of an existing tag (or, without an id, the exact name of one) keeps that tag, so posts that carry it keep it; an entry matching no existing tag creates one; an existing tag left out is deleted and removed from every post. For a kept tag, omitted emoji and moderated fields keep their current values. Get the current list from discord_get_forum_tags. At most 20 tags. Requires the Manage Channels permission. Returns how many tags were kept, created and removed.",
    annotations: {
      title: "Set forum tags",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    schema: z.object({
      forum_channel_id: snowflake.describe(
        "ID (snowflake) of the forum or media channel to set tags on.",
      ),
      tags: z
        .array(tagInput)
        .max(MAX_AVAILABLE_TAGS, `Discord allows at most ${MAX_AVAILABLE_TAGS} tags per channel.`)
        .describe(
          `Complete list of tags to set (at most ${MAX_AVAILABLE_TAGS}); existing tags left out are deleted.`,
        ),
    }),
    handle: async ({ forum_channel_id, tags }) => {
      const forum = await getForumChannel(forum_channel_id);
      const { payload, kept, created, removed } = planTags(forum, tags);
      await forum.setAvailableTags(payload);
      const removedText =
        removed.length > 0 ? `, ${removed.length} removed: ${removed.join(", ")}` : ", 0 removed";
      return {
        content: [
          {
            type: "text",
            text: `✅ Forum tags updated on #${forum.name}: ${payload.length} tags (${kept} kept, ${created} created${removedText}).`,
          },
        ],
      };
    },
  }),
  defineTool({
    name: "discord_update_forum_post",
    description:
      "Update a forum post's title, archived/locked state, or applied tags. Only provided fields change, and at least one is required; passing applied_tags replaces the post's tags. Set archived:true to close a post without deleting it. Editing an archived post reopens it for the edit and archives it again afterwards, unless archived:false is passed. Requires the Manage Threads permission.",
    annotations: {
      title: "Update forum post",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    schema: z.object({
      thread_id: snowflake.describe("ID (snowflake) of the forum post (thread) to update."),
      title: z.string().optional().describe("New title/thread name (max 100 characters)."),
      archived: z
        .boolean()
        .optional()
        .describe("true to archive (close) the post, false to reopen it."),
      locked: z
        .boolean()
        .optional()
        .describe("true to lock the post so only moderators can reply."),
      applied_tags: appliedTagIds
        .optional()
        .describe(
          `Tag IDs to apply (at most ${MAX_APPLIED_TAGS}); replaces the post's current tags. Get valid IDs from discord_get_forum_tags.`,
        ),
    }),
    handle: async ({ thread_id, title, archived, locked, applied_tags }) => {
      const changes: ThreadEditOptions = {};
      if (title !== undefined) changes.name = title;
      if (locked !== undefined) changes.locked = locked;
      if (applied_tags !== undefined) changes.appliedTags = applied_tags;
      const hasChanges = Object.keys(changes).length > 0;
      if (!hasChanges && archived === undefined)
        throw new Error(
          "Nothing to update: pass at least one of title, archived, locked or applied_tags.",
        );
      const thread = await getThreadChannel(thread_id);
      if (!hasChanges && archived === thread.archived)
        return {
          content: [
            {
              type: "text",
              text: `✅ Forum post "${thread.name}" is already ${archived ? "archived" : "open"}; nothing changed.`,
            },
          ],
        };
      if (!thread.archived || !hasChanges) {
        await thread.edit(archived === undefined ? changes : { ...changes, archived });
        return { content: [{ type: "text", text: `✅ Forum post "${thread.name}" updated.` }] };
      }
      // Discord rejects edits to an archived thread (50083) unless the same request
      // unarchives it, so reopen with the changes, then archive again unless told not to.
      await thread.edit({ ...changes, archived: false });
      if (archived === false)
        return {
          content: [{ type: "text", text: `✅ Forum post "${thread.name}" reopened and updated.` }],
        };
      try {
        await thread.edit({ archived: true });
      } catch (err) {
        throw new Error(
          `Forum post "${thread.name}" was updated but could not be archived again, so it is now open: ${(err as Error).message}. Re-call with archived:true to close it.`,
          { cause: err },
        );
      }
      return {
        content: [
          {
            type: "text",
            text: `✅ Forum post "${thread.name}" updated (it was archived: reopened for the edit and archived again).`,
          },
        ],
      };
    },
  }),
];

export default defineModule(tools);
