import { realpath, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { getTextChannel } from "../client.js";
import { defineModule, defineTool, snowflake } from "./define.js";

/** Discord's upload cap for a bot in a guild without boosts: 10 MiB per file. */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
/** The largest image handed back to the client: MCP clients reject bigger image blocks. */
export const MAX_VIEW_BYTES = 5 * 1024 * 1024;
/** Image types an MCP client can show. */
export const VIEWABLE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
/** Hosts Discord serves attachments from; any other url is refused. */
const CDN_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

/**
 * The folders files may be uploaded from: `DISCORD_UPLOAD_DIRS`, absolute paths
 * separated by the platform's path delimiter (`:` on macOS and Linux, `;` on Windows).
 * Unset or empty means uploads are off, so a server started without the variable can
 * never send a file from this machine.
 */
export async function uploadRoots(): Promise<string[]> {
  const raw = process.env.DISCORD_UPLOAD_DIRS?.trim();
  if (!raw) return [];
  const roots: string[] = [];
  for (const entry of raw
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean)) {
    if (!path.isAbsolute(entry))
      throw new Error(`DISCORD_UPLOAD_DIRS entry is not absolute: ${entry}`);
    roots.push(await realpath(entry));
  }
  return roots;
}

/**
 * Resolves `file` (symlinks included) and checks it is a regular file inside one of
 * the upload roots. Resolving first means a link inside a root that points outside
 * it is refused, as is any `..` path.
 * @throws {Error} When uploads are off, the file is outside every root, not a regular
 * file, or larger than {@link MAX_UPLOAD_BYTES}.
 */
export async function resolveUpload(file: string, roots: string[]): Promise<string> {
  if (roots.length === 0)
    throw new Error("File uploads are off: DISCORD_UPLOAD_DIRS is not set for this server.");
  if (!path.isAbsolute(file)) throw new Error(`Give an absolute path: ${file}`);
  const real = await realpath(file);
  const inside = roots.some((root) => real === root || real.startsWith(root + path.sep));
  if (!inside)
    throw new Error(
      `${file} is outside the upload folders (DISCORD_UPLOAD_DIRS); copy it there first.`,
    );
  const info = await stat(real);
  if (!info.isFile()) throw new Error(`${file} is not a regular file.`);
  if (info.size > MAX_UPLOAD_BYTES)
    throw new Error(`${file} is ${info.size} bytes; Discord takes at most ${MAX_UPLOAD_BYTES}.`);
  return real;
}

const tools = [
  defineTool({
    name: "discord_send_file",
    description:
      "Send 1 to 10 files (images, logs, renders) to a channel or thread, with an optional text and an optional reply reference. Only files inside the folders named by the server's DISCORD_UPLOAD_DIRS can be sent; with it unset the tool refuses. Give absolute paths. Each file at most 10 MiB. Requires the Send Messages and Attach Files permissions. Returns the new message ID.",
    annotations: {
      title: "Send files",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    schema: z.object({
      channel_id: snowflake.describe("ID (snowflake) of the target channel or thread."),
      paths: z
        .array(z.string().min(1))
        .min(1)
        .max(10)
        .describe("Absolute paths of the files to send, inside DISCORD_UPLOAD_DIRS."),
      content: z
        .string()
        .max(2000)
        .optional()
        .describe("Text sent with the files (max 2000 characters)."),
      reply_to: snowflake.optional().describe("ID of a message in the same channel to reply to."),
    }),
    handle: async ({ channel_id, paths, content, reply_to }) => {
      const roots = await uploadRoots();
      const files = [];
      for (const p of paths) {
        const real = await resolveUpload(p, roots);
        files.push({ attachment: await readFile(real), name: path.basename(real) });
      }
      const channel = await getTextChannel(channel_id);
      const options = { content, files };
      const sent = reply_to
        ? await (await channel.messages.fetch({ message: reply_to, cache: false })).reply(options)
        : await channel.send(options);
      return {
        content: [
          {
            type: "text",
            text: `✅ Sent ${files.length} file(s) (message id: ${sent.id}) in #${channel.name}: ${files.map((f) => f.name).join(", ")}.`,
          },
        ],
      };
    },
  }),
  defineTool({
    name: "discord_view_attachment",
    description:
      "Show an image attached to a message, returned as an image block the model can look at; nothing is written to disk. Takes the first image of the message, or the attachment named by attachment_id. PNG, JPEG, GIF and WebP up to 5 MiB. Use discord_get_message_attachments to list a message's files. Requires View Channel and Read Message History. Read-only.",
    annotations: { title: "View image attachment", readOnlyHint: true, openWorldHint: true },
    schema: z.object({
      channel_id: snowflake.describe(
        "ID (snowflake) of the channel or thread containing the message.",
      ),
      message_id: snowflake.describe("ID of the message with the image."),
      attachment_id: snowflake
        .optional()
        .describe("ID of the attachment; default the message's first image."),
    }),
    handle: async ({ channel_id, message_id, attachment_id }) => {
      const channel = await getTextChannel(channel_id);
      const msg = await channel.messages.fetch({ message: message_id, cache: false });
      const all = [...msg.attachments.values()];
      const att = attachment_id
        ? all.find((a) => a.id === attachment_id)
        : all.find((a) => VIEWABLE_TYPES.includes((a.contentType ?? "").split(";")[0] as never));
      if (!att)
        throw new Error(
          attachment_id
            ? `No attachment ${attachment_id} on that message.`
            : "That message has no image attachment.",
        );
      const type = (att.contentType ?? "").split(";")[0].trim();
      if (!VIEWABLE_TYPES.includes(type as never))
        throw new Error(
          `${att.name} is ${type || "of unknown type"}, not a PNG, JPEG, GIF or WebP image.`,
        );
      if (att.size > MAX_VIEW_BYTES)
        throw new Error(
          `${att.name} is ${att.size} bytes; the limit for viewing is ${MAX_VIEW_BYTES}.`,
        );
      const url = new URL(att.url);
      if (url.protocol !== "https:" || !CDN_HOSTS.has(url.hostname))
        throw new Error(
          `Refusing to fetch an attachment url outside Discord's CDN: ${url.hostname}`,
        );
      const res = await fetch(url, { redirect: "error" });
      if (!res.ok) throw new Error(`Discord's CDN answered ${res.status} for ${att.name}.`);
      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length > MAX_VIEW_BYTES)
        throw new Error(`${att.name} came back larger than ${MAX_VIEW_BYTES} bytes.`);
      return {
        content: [
          { type: "image", data: bytes.toString("base64"), mimeType: type },
          {
            type: "text",
            text: `${att.name} (${att.width ?? "?"}x${att.height ?? "?"}, ${bytes.length} bytes) from message ${message_id}.`,
          },
        ],
      };
    },
  }),
];

export default defineModule(tools);
