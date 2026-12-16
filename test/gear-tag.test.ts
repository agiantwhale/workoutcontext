import test from "node:test";
import assert from "node:assert/strict";
import { decideGearTag, planGearId } from "../src/gear-tag.ts";
import { workoutJsonSchema } from "../src/workout-render.ts";

const workout = (meta: unknown) => ({ meta });

test("decideGearTag: plan gear wins over watch-assigned gear", () => {
  assert.deepEqual(
    decideGearTag({ gear: { id: "60829" } }, workout({ gear_id: "76171" })),
    { status: "set", gearId: "76171", previousGearId: "60829" },
  );
  assert.deepEqual(decideGearTag({}, workout({ gear_id: "76171" })), {
    status: "set",
    gearId: "76171",
    previousGearId: null,
  });
});

test("decideGearTag: already on plan gear skips (idempotency)", () => {
  assert.deepEqual(
    decideGearTag({ gear: { id: "76171" } }, workout({ gear_id: "76171" })),
    { status: "skip", reason: "already_set", gearId: "76171" },
  );
});

test("decideGearTag: no gear in plan skips", () => {
  for (const w of [workout({}), workout({ planned_load: 45 }), {}, null, "x"]) {
    assert.deepEqual(decideGearTag({ gear: { id: "1" } }, w), {
      status: "skip",
      reason: "no_gear_in_plan",
      gearId: null,
    });
  }
});

test("planGearId: non-numeric ids are not plan gear", () => {
  assert.equal(planGearId(workout({ gear_id: "g35061301" })), null);
  assert.equal(planGearId(workout({ gear_id: 76171 })), null);
  assert.equal(planGearId(workout({ gear_id: "76171" })), "76171");
});

const baseWorkout = {
  version: 1,
  sport: "Run",
  target_metric: "power",
  sections: [
    {
      name: "Aerobic",
      steps: [{ distance: { mi: 6 }, target: { zone: 2 } }],
    },
  ],
};

test("workout schema: meta.gear_id numeric string accepted, Strava id rejected", () => {
  assert.equal(
    workoutJsonSchema.safeParse({ ...baseWorkout, meta: { gear_id: "76171" } })
      .success,
    true,
  );
  assert.equal(
    workoutJsonSchema.safeParse({
      ...baseWorkout,
      meta: { gear_id: "g35061301" },
    }).success,
    false,
  );
});

import {
  injectGearId,
  parseGearMetaComment,
  withGearMetaComment,
} from "../src/gear-tag.ts";

test("gear meta comment round-trips and replaces", () => {
  const d = withGearMetaComment("Race notes.", "76171");
  assert.equal(parseGearMetaComment(d), "76171");
  const d2 = withGearMetaComment(d, "99999");
  assert.equal(parseGearMetaComment(d2), "99999");
  assert.ok(d2.startsWith("Race notes."));
  assert.equal((d2.match(/workoutcontext-meta/g) ?? []).length, 1);
  assert.equal(parseGearMetaComment("no comment"), null);
  assert.equal(parseGearMetaComment(undefined), null);
});

test("injectGearId merges meta and detects conflict", () => {
  assert.deepEqual(injectGearId({ meta: { planned_load: 45 } }, "76171"), {
    meta: { planned_load: 45, gear_id: "76171" },
  });
  assert.equal(injectGearId({ meta: { gear_id: "1" } }, "2"), null);
  assert.deepEqual(injectGearId({}, "76171"), { meta: { gear_id: "76171" } });
});
