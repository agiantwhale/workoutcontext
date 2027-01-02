// Mapping tests: fixtures are Jae's Jan 1, 2027 prototypes (Jan 6
// threshold 3x10 track; treadmill hill 4x5 at 8%), verified rendering
// in the Stryd app before this module existed.
import test from "node:test";
import assert from "node:assert/strict";
import {
  mapWorkoutToStryd,
  StrydMappingError,
  StrydCreatePayloadSchema,
  type StrydSourceWorkout,
} from "../src/stryd-workout.ts";

const THRESHOLD: StrydSourceWorkout = {
  sport: "Run",
  target_metric: "power",
  sections: [
    { name: "Warmup", steps: [{ duration: { seconds: 900 }, target: { zone: 1 }, type: "recovery" }] },
    {
      name: "Threshold",
      repeat: 3,
      steps: [
        { duration: { seconds: 600 }, target: { zone: 4 }, type: "work", label: "Rep {n}" },
        { duration: { seconds: 180 }, target: { zone: 1 }, type: "recovery" },
      ],
    },
    { name: "Cooldown", steps: [{ duration: { seconds: 600 }, target: { zone: 1 }, type: "recovery" }] },
  ],
  meta: { surface: "track" },
};

test("threshold prototype maps to the verified payload", () => {
  const out = mapWorkoutToStryd({
    workout: THRESHOLD,
    title: "Threshold Block Wk2 Threshold 3x10min",
    date: "2027-01-06",
    eventId: 169522026,
  });
  assert.ok(StrydCreatePayloadSchema.safeParse(out).success);
  assert.equal(out.workout.type, "threshold");
  assert.equal(out.workout.surface, "track");
  assert.equal(out.workout.blocks[1].repeat, 3);
  const rep = out.workout.blocks[1].segments[0];
  assert.deepEqual(rep.intensity_percent, { min: 100, value: 100, max: 115 });
  assert.deepEqual(rep.duration_time, { hour: 0, minute: 10, second: 0 });
  assert.equal(rep.intensity_class, "work");
  assert.equal(rep.incline, null);
  const warm = out.workout.blocks[0].segments[0];
  assert.deepEqual(warm.intensity_percent, { min: 65, value: 72, max: 80 });
  assert.equal(warm.intensity_class, "warmup");
  assert.match(out.request_id, /^wc-intervals-169522026-[0-9a-f]{16}$/);
  // Deterministic: same input, same request_id.
  const again = mapWorkoutToStryd({
    workout: THRESHOLD,
    title: "Threshold Block Wk2 Threshold 3x10min",
    date: "2027-01-06",
    eventId: 169522026,
  });
  assert.equal(again.request_id, out.request_id);
});

test("treadmill hill: incline per step, 1% default, hill repeat type", () => {
  const hill: StrydSourceWorkout = {
    sport: "Run",
    target_metric: "power",
    meta: { surface: "treadmill" },
    sections: [
      { name: "Warmup", steps: [{ duration: { minutes: 15 }, target: { zone: 1 } }] },
      {
        name: "Hill",
        repeat: 4,
        steps: [
          { duration: { minutes: 5 }, target: { pct: [100, 115] }, incline: 8, type: "work" },
          { duration: { seconds: 90 }, target: { zone: 1 }, type: "recovery" },
        ],
      },
      { name: "Cooldown", steps: [{ duration: { minutes: 10 }, target: { zone: 1 } }] },
    ],
  };
  const out = mapWorkoutToStryd({
    workout: hill,
    title: "Treadmill Hill 4x5min",
    date: "2027-01-02",
    eventId: "x1",
  });
  assert.equal(out.workout.type, "hill repeat");
  assert.equal(out.workout.surface, "treadmill");
  assert.equal(out.workout.blocks[0].segments[0].incline, 1);
  assert.equal(out.workout.blocks[1].segments[0].incline, 8);
  assert.equal(out.workout.blocks[1].segments[1].incline, 1);
  assert.deepEqual(out.workout.blocks[1].segments[1].duration_time, {
    hour: 0,
    minute: 1,
    second: 30,
  });
});

test("distance steps, pace targets, watts with CP", () => {
  const w: StrydSourceWorkout = {
    sport: "Run",
    target_metric: "pace",
    sections: [
      {
        name: "Main",
        steps: [
          { distance: { mi: 1 }, target: { pace: "6:28/mi" }, type: "work" },
        ],
      },
    ],
  };
  const out = mapWorkoutToStryd({
    workout: w,
    title: "Mile reps",
    date: "2027-01-06",
    eventId: 1,
  });
  const seg = out.workout.blocks[0].segments[0];
  assert.equal(seg.duration_type, "distance");
  assert.equal(seg.distance_unit_selected, "mile");
  assert.deepEqual(seg.pace_target, {
    min: 388,
    value: 388,
    max: 388,
    unit: "seconds_per_mile",
  });

  const watts: StrydSourceWorkout = {
    sport: "Run",
    target_metric: "power",
    sections: [
      { name: "Main", steps: [{ duration: { minutes: 10 }, target: { watts: [270, 275] } }] },
    ],
  };
  assert.throws(
    () =>
      mapWorkoutToStryd({ workout: watts, title: "T", date: "2027-01-06", eventId: 2 }),
    StrydMappingError,
  );
  const converted = mapWorkoutToStryd({
    workout: watts,
    title: "T",
    date: "2027-01-06",
    eventId: 2,
    options: { criticalPowerW: 278 },
  });
  assert.deepEqual(converted.workout.blocks[0].segments[0].intensity_percent, {
    min: 97,
    value: 98,
    max: 99,
  });
});

test("HR targets are explicitly unmappable, all steps listed", () => {
  const hr: StrydSourceWorkout = {
    sport: "Run",
    target_metric: "hr",
    sections: [
      { name: "Warmup", steps: [{ duration: { minutes: 10 }, target: { zone: 1 } }] },
      { name: "Main", steps: [{ duration: { minutes: 20 }, target: { pct: 85, pct_of: "lthr" } }] },
    ],
  };
  try {
    mapWorkoutToStryd({ workout: hr, title: "HR run", date: "2027-01-06", eventId: 3 });
    assert.fail("should throw");
  } catch (e) {
    assert.ok(e instanceof StrydMappingError);
    assert.equal((e as StrydMappingError).unmappable.length, 2);
  }
});

test("SS zone and zone ranges", () => {
  const w: StrydSourceWorkout = {
    sport: "Run",
    target_metric: "power",
    sections: [
      {
        name: "Main",
        steps: [
          { duration: { minutes: 20 }, target: { zone: "SS" } },
          { duration: { minutes: 20 }, target: { zone: [2, 3] } },
        ],
      },
    ],
  };
  const out = mapWorkoutToStryd({
    workout: w,
    title: "Sweet spot",
    date: "2027-01-06",
    eventId: 4,
  });
  assert.deepEqual(out.workout.blocks[0].segments[0].intensity_percent, {
    min: 88,
    value: 91,
    max: 94,
  });
  assert.deepEqual(out.workout.blocks[0].segments[1].intensity_percent, {
    min: 80,
    value: 90,
    max: 100,
  });
});

test("indoor flag forces treadmill surface without meta", () => {
  const out = mapWorkoutToStryd({
    workout: { ...THRESHOLD, meta: undefined },
    title: "Indoor threshold",
    date: "2027-01-06",
    eventId: 1,
    indoor: true,
  });
  assert.equal(out.workout.surface, "treadmill");
  assert.equal(out.workout.blocks[0].segments[0].incline, 1);
});
