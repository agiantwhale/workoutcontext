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
