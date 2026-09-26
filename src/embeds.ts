import { EmbedBuilder, ColorResolvable, APIEmbed } from "discord.js";
import { z } from "zod";
import { httpUrl } from "./tools/define.js";

/**
 * Discord's embed limits. Enforcing them at parse time names the offending field,
 * where the builder or the API would only answer with an opaque validation error.
 */
export const EMBED_LIMITS = {
  title: 256,
  description: 4096,
  fields: 25,
  fieldName: 256,
  fieldValue: 1024,
  footer: 2048,
  authorName: 256,
  /** Sum of title, description, field names and values, footer, and author name over one message's embeds. */
  total: 6000,
} as const;

/**
 * Zod fields of a rich embed: spread into a tool's `z.object({...})` schema.
 * The single source of truth for embed input across the message, DM, and webhook tools.
 * Pair it with {@link refineEmbedTotal} so the 6000-character message total is checked too.
 */
export const embedFieldsShape = {
  title: z
    .string()
    .max(EMBED_LIMITS.title)
    .optional()
    .describe("Embed title shown in bold at the top (max 256 characters)."),
  url: httpUrl.optional().describe("URL that makes the title clickable."),
  description: z
    .string()
    .max(EMBED_LIMITS.description)
    .optional()
    .describe("Main body text of the embed (supports Markdown, max 4096 characters)."),
  color: z
    .string()
    .regex(/^#[0-9A-Fa-f]{6}$/, "Hex color like '#5865F2'.")
    .optional()
    .describe("Side-bar color as a hex string, e.g. '#5865F2'."),
  fields: z
    .array(
      z.strictObject({
        name: z
          .string()
          .min(1)
          .max(EMBED_LIMITS.fieldName)
          .describe("Field heading (1-256 characters)."),
        value: z
          .string()
          .min(1)
          .max(EMBED_LIMITS.fieldValue)
          .describe("Field body text (1-1024 characters)."),
        inline: z
          .boolean()
          .optional()
          .describe("If true, render this field side-by-side with adjacent inline fields."),
      }),
    )
    .max(EMBED_LIMITS.fields, "Discord allows a maximum of 25 fields per embed.")
    .optional()
    .describe(
      "Up to 25 name/value field blocks. Set inline:true on a field to render it side-by-side with adjacent inline fields (up to 3 per row).",
    ),
  author: z
    .strictObject({
      name: z
        .string()
        .min(1)
        .max(EMBED_LIMITS.authorName)
        .describe("Author display name (1-256 characters)."),
      icon_url: httpUrl.optional().describe("Small icon shown next to the author name."),
      url: httpUrl.optional().describe("URL the author name links to."),
    })
    .optional()
    .describe("Author block shown at the top of the embed."),
  thumbnail_url: httpUrl.optional().describe("Small image shown in the top-right corner."),
  footer: z
    .string()
    .max(EMBED_LIMITS.footer)
    .optional()
    .describe("Footer text shown at the bottom of the embed (max 2048 characters)."),
  image_url: httpUrl.optional().describe("Large image shown below the embed body."),
  timestamp: z.boolean().optional().describe("If true, stamp the embed with the current time."),
} as const;

/** Schema for a single embed object (e.g. an item of `discord_send_multiple_embeds`). */
export const embedObjectSchema = z.strictObject(embedFieldsShape);

/** Validated embed input: the typed shape `buildEmbed` consumes. */
export type EmbedInput = z.infer<typeof embedObjectSchema>;

/**
 * Characters an embed input counts toward Discord's 6000-character message total.
 * Mirrors discord.js `embedLength`, which measures a built embed the same way.
 */
export function embedInputLength(embed: Partial<EmbedInput>): number {
  return (
    (embed.title?.length ?? 0) +
    (embed.description?.length ?? 0) +
    (embed.fields ?? []).reduce((sum, f) => sum + f.name.length + f.value.length, 0) +
    (embed.footer?.length ?? 0) +
    (embed.author?.name.length ?? 0)
  );
}

/**
 * Rejects embed input whose combined text exceeds Discord's 6000-character total per
 * message. Single-embed tools apply it as `.superRefine((a, ctx) => refineEmbedTotal([a], ctx))`;
 * {@link embedArraySchema} applies it to its items.
 */
export function refineEmbedTotal(
  embeds: Partial<EmbedInput>[],
  ctx: z.core.$RefinementCtx<unknown>,
): void {
  const total = embeds.reduce((sum, e) => sum + embedInputLength(e), 0);
  if (total > EMBED_LIMITS.total)
    ctx.addIssue({
      code: "custom",
      message: `Embed text totals ${total} characters; Discord allows at most ${EMBED_LIMITS.total} across a message's embeds (title, description, field names and values, footer, author name).`,
    });
}

/**
 * Up to 10 embeds: Discord's per-message cap, enforced at parse time and advertised as
 * maxItems, together with the 6000-character total across them.
 */
export const embedArraySchema = z
  .array(embedObjectSchema)
  .max(10, "Discord allows a maximum of 10 embeds per message.")
  .superRefine((embeds, ctx) => refineEmbedTotal(embeds, ctx));

/**
 * Builds an EmbedBuilder from validated embed input.
 * Shared by the message, DM, and webhook embed tools.
 */
export function buildEmbed(args: EmbedInput): EmbedBuilder {
  const embed = new EmbedBuilder();
  if (args.title) embed.setTitle(args.title);
  if (args.url) embed.setURL(args.url);
  if (args.description) embed.setDescription(args.description);
  if (args.color) embed.setColor(args.color as ColorResolvable);
  if (args.footer) embed.setFooter({ text: args.footer });
  if (args.image_url) embed.setImage(args.image_url);
  if (args.thumbnail_url) embed.setThumbnail(args.thumbnail_url);
  if (args.timestamp) embed.setTimestamp();
  if (args.author) {
    embed.setAuthor({
      name: args.author.name,
      iconURL: args.author.icon_url,
      url: args.author.url,
    });
  }
  if (args.fields) {
    embed.addFields(
      args.fields.map((f) => ({ name: f.name, value: f.value, inline: f.inline ?? false })),
    );
  }
  return embed;
}

/**
 * Read-side shape of an embed, returned by the message read tools. Mirrors the input
 * fields above (author and footer flattened to their text, images to their URL), and
 * omits absent parts so channels full of bot embeds stay compact.
 */
export const embedSummary = z.object({
  title: z.string().optional(),
  url: z.string().optional(),
  description: z.string().optional(),
  color: z.string().optional(),
  author: z.string().optional(),
  fields: z
    .array(z.object({ name: z.string(), value: z.string(), inline: z.boolean() }))
    .optional(),
  footer: z.string().optional(),
  image_url: z.string().optional(),
  thumbnail_url: z.string().optional(),
  timestamp: z.string().optional(),
});

export type EmbedSummary = z.infer<typeof embedSummary>;

/**
 * Flattens a raw API embed into an `embedSummary`. Takes the REST payload shape, so it
 * serves both discord.js messages (`Embed#data`) and raw search results.
 */
export function summarizeEmbed(e: Readonly<APIEmbed>): EmbedSummary {
  const summary: EmbedSummary = {
    title: e.title,
    url: e.url,
    description: e.description,
    color: e.color === undefined ? undefined : `#${e.color.toString(16).padStart(6, "0")}`,
    author: e.author?.name,
    fields: e.fields?.length
      ? e.fields.map((f) => ({ name: f.name, value: f.value, inline: f.inline ?? false }))
      : undefined,
    footer: e.footer?.text,
    image_url: e.image?.url,
    thumbnail_url: e.thumbnail?.url,
    timestamp: e.timestamp,
  };
  return Object.fromEntries(
    Object.entries(summary).filter(([, value]) => value !== undefined),
  ) as EmbedSummary;
}

/** The human-readable text of an embed, for keyword matching against bot messages. */
export function embedText(e: Readonly<APIEmbed>): string {
  return [
    e.title,
    e.description,
    e.author?.name,
    ...(e.fields ?? []).flatMap((f) => [f.name, f.value]),
    e.footer?.text,
  ]
    .filter((part) => part !== undefined)
    .join("\n");
}
