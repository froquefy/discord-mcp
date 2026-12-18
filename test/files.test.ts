import { test, mock, afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, symlink, mkdir, rm, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { discord } from "../src/client.js";
import files, { resolveUpload, uploadRoots } from "../src/tools/files.js";

const GUILD = "111111111111111111";
const CHANNEL = "333333333333333333";
const MESSAGE = "555555555555555555";

let base: string;
let root: string;
let outside: string;
const savedEnv = process.env.DISCORD_UPLOAD_DIRS;

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), "dmcp-files-")));
  root = path.join(base, "out");
  outside = path.join(base, "secret");
  await mkdir(root);
  await mkdir(outside);
  await writeFile(path.join(root, "map.png"), Buffer.from([1, 2, 3]));
  await writeFile(path.join(outside, "config.yml"), "token: x");
  await symlink(path.join(outside, "config.yml"), path.join(root, "link.yml"));
});

afterEach(async () => {
  mock.restoreAll();
  if (savedEnv === undefined) delete process.env.DISCORD_UPLOAD_DIRS;
  else process.env.DISCORD_UPLOAD_DIRS = savedEnv;
  await rm(base, { recursive: true, force: true });
});

/** Stubs the channel lookup; `sent` collects what the tool sends, `attachments` is what the message holds. */
function stubChannel(attachments: Map<string, unknown> = new Map()) {
  const sent: Record<string, unknown>[] = [];
  const channel = {
    name: "chan",
    guildId: GUILD,
    isDMBased: () => false,
    isTextBased: () => true,
    send: async (options: Record<string, unknown>) => {
      sent.push(options);
      return { id: "999999999999999999" };
    },
    messages: {
      fetch: async () => ({ id: MESSAGE, attachments }),
    },
  };
  mock.method(discord.channels, "fetch", async () => channel as never);
  return sent;
}

const send = () => files.handlers.get("discord_send_file")!;
const view = () => files.handlers.get("discord_view_attachment")!;

test("uploads are off when DISCORD_UPLOAD_DIRS is unset", async () => {
  delete process.env.DISCORD_UPLOAD_DIRS;
  assert.deepEqual(await uploadRoots(), []);
  await assert.rejects(resolveUpload(path.join(root, "map.png"), []), /uploads are off/);
});

test("a file inside the root resolves; outside, .. and symlink escapes are refused", async () => {
  process.env.DISCORD_UPLOAD_DIRS = root;
  const roots = await uploadRoots();
  assert.equal(await resolveUpload(path.join(root, "map.png"), roots), path.join(root, "map.png"));
  await assert.rejects(
    resolveUpload(path.join(outside, "config.yml"), roots),
    /outside the upload folders/,
  );
  await assert.rejects(
    resolveUpload(path.join(root, "..", "secret", "config.yml"), roots),
    /outside/,
  );
  await assert.rejects(resolveUpload(path.join(root, "link.yml"), roots), /outside/);
  await assert.rejects(resolveUpload("map.png", roots), /absolute path/);
  await assert.rejects(resolveUpload(root, roots), /not a regular file/);
});

test("send_file sends the bytes under the file's name and never touches a refused file", async () => {
  process.env.DISCORD_UPLOAD_DIRS = root;
  const sent = stubChannel();
  const result = await send()({
    channel_id: CHANNEL,
    paths: [path.join(root, "map.png")],
    content: "mapa",
  });
  assert.equal(sent.length, 1);
  const filesSent = sent[0].files as { attachment: Buffer; name: string }[];
  assert.equal(filesSent[0].name, "map.png");
  assert.deepEqual([...filesSent[0].attachment], [1, 2, 3]);
  assert.equal(sent[0].content, "mapa");
  assert.match((result.content[0] as { text: string }).text, /Sent 1 file/);

  await assert.rejects(
    send()({ channel_id: CHANNEL, paths: [path.join(root, "link.yml")] }),
    /outside/,
  );
  assert.equal(sent.length, 1, "nothing is sent when one path is refused");
});

test("view_attachment returns an image block for a CDN image", async () => {
  stubChannel(
    new Map([
      [
        "777777777777777777",
        {
          id: "777777777777777777",
          name: "shot.png",
          contentType: "image/png",
          size: 3,
          url: "https://cdn.discordapp.com/attachments/1/2/shot.png?ex=1",
          width: 10,
          height: 20,
        },
      ],
    ]),
  );
  mock.method(globalThis, "fetch", async () => new Response(new Uint8Array([7, 8, 9])));
  const result = await view()({ channel_id: CHANNEL, message_id: MESSAGE });
  const image = result.content[0] as { type: string; data: string; mimeType: string };
  assert.equal(image.type, "image");
  assert.equal(image.mimeType, "image/png");
  assert.deepEqual([...Buffer.from(image.data, "base64")], [7, 8, 9]);
});

test("view_attachment refuses non-images, oversized files and urls off Discord's CDN", async () => {
  const one = (over: Record<string, unknown>) =>
    new Map([
      [
        "777777777777777777",
        {
          id: "777777777777777777",
          name: "f",
          contentType: "image/png",
          size: 3,
          url: "https://cdn.discordapp.com/a/f.png",
          ...over,
        },
      ],
    ]);
  const neverFetch = mock.method(globalThis, "fetch", async () => {
    throw new Error("must not fetch");
  });

  stubChannel(one({ contentType: "application/pdf" }));
  await assert.rejects(view()({ channel_id: CHANNEL, message_id: MESSAGE }), /no image attachment/);
  await assert.rejects(
    view()({ channel_id: CHANNEL, message_id: MESSAGE, attachment_id: "777777777777777777" }),
    /not a PNG/,
  );

  stubChannel(one({ size: 6 * 1024 * 1024 }));
  await assert.rejects(view()({ channel_id: CHANNEL, message_id: MESSAGE }), /limit for viewing/);

  stubChannel(one({ url: "https://evil.example/f.png" }));
  await assert.rejects(
    view()({ channel_id: CHANNEL, message_id: MESSAGE }),
    /outside Discord's CDN/,
  );

  assert.equal(neverFetch.mock.callCount(), 0, "a refused attachment is never fetched");
});
