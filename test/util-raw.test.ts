// Unit tests for okRaw (Dec 14, 2026 — intervals_list_folders
// include_children raw passthrough; parse+stringify of the 32 MB folder
// tree reset the DO isolate Dec 13, 2026).
// Run with: npm test   (node --test, type stripping — no build step)
import test from "node:test";
import assert from "node:assert/strict";
import { ok, okRaw } from "../src/util.ts";

test("okRaw embeds the upstream body verbatim", () => {
  const body = '[{"id":1,"children":[{"id":2,"workouts":null}]}]';
  const out = okRaw(body);
  assert.equal(out.content.length, 1);
  assert.equal(out.content[0].type, "text");
  // Verbatim: nulls inside arrays survive (ok() would strip them).
  assert.equal(out.content[0].text, body);
});

test("okRaw maps an empty body to valid JSON null", () => {
  assert.equal(okRaw("").content[0].text, "null");
});

test("okRaw matches ok() output shape for the same payload", () => {
  const data = [{ id: 1, name: "Workouts" }];
  assert.deepEqual(okRaw(JSON.stringify(data)), ok(data));
});
