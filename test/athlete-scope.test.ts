import test from "node:test";
import assert from "node:assert/strict";
import {
  coachAccessDeniedMessage,
  hevyRoutineNotForCoachMessage,
  isCoachTarget,
  resolveAthleteId,
} from "../src/athlete-scope.ts";
import { athleteIdField } from "../src/activity-body-schema.ts";

test("resolveAthleteId: omitted, empty or blank → session athlete", () => {
  assert.equal(resolveAthleteId(undefined, "i596923"), "i596923");
  assert.equal(resolveAthleteId("", "i596923"), "i596923");
  assert.equal(resolveAthleteId("   ", "i596923"), "i596923");
  // The "0" current-athlete placeholder is preserved, not replaced.
  assert.equal(resolveAthleteId(undefined, "0"), "0");
});

test("resolveAthleteId: explicit id wins, trimmed", () => {
  assert.equal(resolveAthleteId("i290753", "i596923"), "i290753");
  assert.equal(resolveAthleteId("  i290753  ", "i596923"), "i290753");
  // An explicit id wins even when the session id is the "0" placeholder.
  assert.equal(resolveAthleteId("i290753", "0"), "i290753");
});

test("isCoachTarget: only a different non-empty id counts", () => {
  assert.equal(isCoachTarget(undefined, "i596923"), false);
  assert.equal(isCoachTarget("", "i596923"), false);
  assert.equal(isCoachTarget("i596923", "i596923"), false);
  assert.equal(isCoachTarget("i290753", "i596923"), true);
  assert.equal(isCoachTarget("i290753", "0"), true);
});

test("coachAccessDeniedMessage: names the athlete and the Settings → Apps fix", () => {
  const msg = coachAccessDeniedMessage("i290753");
  assert.match(msg, /i290753/);
  assert.match(msg, /403/);
  assert.match(msg, /Settings → Apps/);
  assert.match(msg, /Your coaches/);
  assert.match(msg, /Nothing was read or written/);
});

test("hevyRoutineNotForCoachMessage: own-schedule-only, names the alternative", () => {
  const msg = hevyRoutineNotForCoachMessage();
  assert.match(msg, /only supported for your own schedule/);
  assert.match(msg, /coached athlete/);
  assert.match(msg, /structured workout/);
});

test("athleteIdField: accepts an id, rejects an empty string, optional", () => {
  assert.equal(athleteIdField.parse("i290753"), "i290753");
  assert.equal(athleteIdField.parse(undefined), undefined);
  assert.throws(() => athleteIdField.parse(""));
});
