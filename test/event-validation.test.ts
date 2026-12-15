import { test } from "node:test";
import assert from "node:assert/strict";
import { eventCategoryTypeError } from "../src/event-validation.ts";

test("race categories without type are rejected with a helpful error", () => {
  for (const category of ["RACE_A", "RACE_B", "RACE_C"]) {
    const err = eventCategoryTypeError(category, undefined);
    assert.ok(err, category);
    assert.match(err, new RegExp(category));
    assert.match(err, /requires a `type`/);
  }
});

test("TARGET without type is rejected", () => {
  assert.ok(eventCategoryTypeError("TARGET", undefined));
});

test("race/TARGET with type pass", () => {
  assert.equal(eventCategoryTypeError("RACE_C", "Run"), null);
  assert.equal(eventCategoryTypeError("TARGET", "Ride"), null);
});

test("type defaulting paths pass (hevy routine / workout.sport)", () => {
  assert.equal(eventCategoryTypeError("TARGET", undefined, true), null);
});

test("other categories never require type", () => {
  for (const category of ["WORKOUT", "NOTE", "PLAN", "HOLIDAY", undefined]) {
    assert.equal(eventCategoryTypeError(category, undefined), null);
  }
});
