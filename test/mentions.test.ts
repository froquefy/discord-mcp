import { test } from "node:test";
import assert from "node:assert/strict";
import { discord, allowedMentions } from "../src/client.js";

test("mass mentions are inert by default on the bot client", () => {
  assert.deepEqual(allowedMentions.parse, ["users", "roles"]);
  assert.equal(discord.options.allowedMentions, allowedMentions);
});
