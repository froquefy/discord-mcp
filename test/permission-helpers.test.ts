import { test } from "node:test";
import assert from "node:assert/strict";
import { PermissionsBitField } from "discord.js";
import { parsePermissionNames, serializePermissions } from "../src/client.js";

const Flags = PermissionsBitField.Flags;

test("serializePermissions lists Administrator literally, not as every flag", () => {
  const admin = new PermissionsBitField(Flags.Administrator | Flags.SendMessages);
  assert.deepEqual(serializePermissions(admin).toSorted(), ["Administrator", "SendMessages"]);
});

test("serializePermissions expands Administrator only when asked (effective permissions)", () => {
  const expanded = serializePermissions(new PermissionsBitField(Flags.Administrator), {
    expandAdministrator: true,
  });
  assert.equal(expanded.length, Object.keys(Flags).length - 1, "every flag except the alias");
  assert.ok(expanded.includes("ManageGuildExpressions"));
  assert.ok(!expanded.includes("ManageEmojisAndStickers"));
});

test("serializePermissions never lists the deprecated ManageEmojisAndStickers alias", () => {
  const bits = new PermissionsBitField(Flags.ManageGuildExpressions);
  assert.deepEqual(serializePermissions(bits), ["ManageGuildExpressions"]);
});

test("parsePermissionNames rejects inherited Object keys", () => {
  for (const name of ["toString", "__proto__", "constructor", "hasOwnProperty"]) {
    assert.throws(() => parsePermissionNames([name]), /Unknown permission flag/, name);
    assert.throws(() => parsePermissionNames(JSON.stringify([name])), /Unknown permission/, name);
  }
});
