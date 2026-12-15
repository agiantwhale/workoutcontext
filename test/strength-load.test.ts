// Unit tests for RPE-derived strength load (src/strength-load.ts):
// shared Foster sRPE math + webhook backfill guards.
// Run with: npm test (node --test, type stripping)
import test from "node:test";
import assert from "node:assert/strict";
import {
  calculateSessionRpe,
  calculateTrainingLoad,
  decideStrengthLoad,
  nativeStrengthExercises,
} from "../src/strength-load.ts";
import { isStrengthLoadFromRpeEnabled } from "../src/sync-registry.ts";

test("session RPE: mean of working sets, warmups excluded", () => {
  const exercises = [
    { sets: [{ type: "warmup", rpe: 2 }, { rpe: 7 }, { rpe: 7 }, { rpe: 7 }] },
    { sets: [{ rpe: 8.5 }, { rpe: 8.5 }, { rpe: 8.5 }] },
  ];
  // (7*3 + 8.5*3) / 6 = 7.75 -> 8
  assert.equal(calculateSessionRpe(exercises), 8);
});

test("session RPE: sets without RPE excluded, not counted as 0", () => {
  const exercises = [
    { sets: [{ rpe: 8 }, { rpe: null }, {}] },
    { sets: [{}, {}, {}] }, // e.g. Walking Lunge logged without RPE
  ];
  assert.equal(calculateSessionRpe(exercises), 8);
});

test("session RPE: null when no working set has RPE", () => {
  assert.equal(calculateSessionRpe([{ sets: [{}, { rpe: null }] }]), null);
  assert.equal(calculateSessionRpe([{ sets: [{ type: "warmup", rpe: 5 }] }]), null);
  assert.equal(calculateSessionRpe([]), null);
  assert.equal(calculateSessionRpe(null), null);
  assert.equal(calculateSessionRpe(undefined), null);
});

test("session RPE: rounding matches existing sync (Math.round)", () => {
  assert.equal(calculateSessionRpe([{ sets: [{ rpe: 7.4 }] }]), 7);
  assert.equal(calculateSessionRpe([{ sets: [{ rpe: 7.5 }] }]), 8);
});

test("training load: duration x RPE / 10, rounded", () => {
  // Jae's Dec 15 native-Hevy lift: 48:31, mean RPE ~7.6 -> session 8
  assert.equal(calculateTrainingLoad(8, 2911), 39);
  assert.equal(calculateTrainingLoad(10, 3600), 60);
  assert.equal(calculateTrainingLoad(null, 3600), null);
  assert.equal(calculateTrainingLoad(8, 0), null);
});

test("nativeStrengthExercises: extracts type/rpe, lenient on junk", () => {
  const strength = {
    exercises: [
      { name: "Chest Press", sets: [{ reps: 10, kg: 20, rpe: 6, type: "warmup" }, { reps: 10, kg: 40, rpe: 7 }] },
      { name: "Walking Lunge", sets: [{ kg: 6 }] },
      { name: "Broken" },
      "junk",
    ],
  };
  const exercises = nativeStrengthExercises(strength);
  assert.equal(exercises?.length, 2);
  assert.equal(calculateSessionRpe(exercises), 7);
  assert.equal(nativeStrengthExercises(null), null);
  assert.equal(nativeStrengthExercises({}), null);
  assert.equal(nativeStrengthExercises({ exercises: [] }), null);
  assert.equal(nativeStrengthExercises("CadenceStrength-json"), null);
});

const nativeHevyActivity = {
  type: "WeightTraining",
  source: "HEVY",
  icu_training_load: null,
  moving_time: 2911,
  elapsed_time: 2911,
  strength: {
    exercises: [
      { name: "Chest Press (Machine)", sets: [{ rpe: 6, type: "warmup" }, { rpe: 7 }, { rpe: 7 }, { rpe: 7 }] },
      { name: "Seated Row (Machine)", sets: [{ rpe: 8.5 }, { rpe: 8.5 }, { rpe: 8.5 }] },
      { name: "Walking Lunge (Dumbbell)", sets: [{}, {}, {}] },
    ],
  },
};

test("decide: native Hevy activity with null load gets load + session RPE", () => {
  assert.deepEqual(decideStrengthLoad(nativeHevyActivity), {
    status: "set",
    sessionRpe: 8,
    trainingLoad: 39,
    previousLoad: null,
    inputs: { durationSec: 2911, meanRpe: 7.75, setsCounted: 6, setsExcluded: 4 },
  });
});

test("decide: never overwrites an existing load (idempotency)", () => {
  assert.deepEqual(
    decideStrengthLoad({ ...nativeHevyActivity, icu_training_load: 30 }),
    { status: "skip", reason: "load_already_set" },
  );
  assert.deepEqual(
    decideStrengthLoad({ ...nativeHevyActivity, icu_training_load: 0 }),
    { status: "skip", reason: "load_already_set" },
  );
});

test("decide: guards — type, strength data, RPE, duration", () => {
  assert.deepEqual(
    decideStrengthLoad({ ...nativeHevyActivity, type: "Run" }),
    { status: "skip", reason: "not_weight_training" },
  );
  assert.deepEqual(
    decideStrengthLoad({ ...nativeHevyActivity, strength: null }),
    { status: "skip", reason: "no_strength_data" },
  );
  // Cadence-only lift: CadenceStrength field carries no RPE and there
  // is no native strength — nothing to compute from.
  assert.deepEqual(
    decideStrengthLoad({
      ...nativeHevyActivity,
      strength: undefined,
      CadenceStrength: '{"cadence":"strength","v":1,"exercises":[]}',
    }),
    { status: "skip", reason: "no_strength_data" },
  );
  assert.deepEqual(
    decideStrengthLoad({
      ...nativeHevyActivity,
      strength: { exercises: [{ sets: [{ reps: 10 }, { reps: 10 }] }] },
    }),
    { status: "skip", reason: "no_rpe" },
  );
  assert.deepEqual(
    decideStrengthLoad({ ...nativeHevyActivity, moving_time: 0, elapsed_time: 0 }),
    { status: "skip", reason: "no_duration" },
  );
});

test("decide: elapsed_time fallback when moving_time missing", () => {
  const decision = decideStrengthLoad({
    ...nativeHevyActivity,
    moving_time: undefined,
  });
  assert.equal(decision.status, "set");
});

test("toggle: default off, explicit true only", () => {
  assert.equal(isStrengthLoadFromRpeEnabled(undefined), false);
  assert.equal(isStrengthLoadFromRpeEnabled({}), false);
  assert.equal(isStrengthLoadFromRpeEnabled({ strengthLoadFromRpe: false }), false);
  assert.equal(isStrengthLoadFromRpeEnabled({ strengthLoadFromRpe: true }), true);
});

test("decide: force overwrites existing load, reports previous", () => {
  const decision = decideStrengthLoad(
    { ...nativeHevyActivity, icu_training_load: 30 },
    { force: true },
  );
  assert.equal(decision.status, "set");
  if (decision.status === "set") {
    assert.equal(decision.previousLoad, 30);
    assert.equal(decision.trainingLoad, 39);
  }
  // Force does not bypass the other guards.
  assert.deepEqual(
    decideStrengthLoad({ ...nativeHevyActivity, type: "Run" }, { force: true }),
    { status: "skip", reason: "not_weight_training" },
  );
});
