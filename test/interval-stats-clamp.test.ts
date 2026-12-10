import test from "node:test";
import assert from "node:assert/strict";
import { clampedEndIndexFromError } from "../src/interval-stats-clamp.ts";

test("parses the clamped end_index from the Intervals 422 body", () => {
  const body =
    '{"status":422,"error":"end_index past end of activity: 1680 > 1676"}';
  assert.equal(clampedEndIndexFromError(body), 1676);
});

test("tolerates spacing variations", () => {
  assert.equal(
    clampedEndIndexFromError("end_index past end of activity: 10>9"),
    9,
  );
});

test("returns null for other errors", () => {
  assert.equal(clampedEndIndexFromError('{"status":404,"error":"nope"}'), null);
  assert.equal(clampedEndIndexFromError(""), null);
  assert.equal(
    clampedEndIndexFromError("start_index past end of activity: 1680 > 1676"),
    null,
  );
});
