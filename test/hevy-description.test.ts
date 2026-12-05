// Unit tests for the plain-text Hevy → Intervals description renderer.
// Intervals notes are plain text everywhere (web + iOS render no
// markdown), so the renderer emits no `###`, no `[text](url)`, no
// `*emphasis*` — and weights follow the athlete's Intervals unit
// preference (imperial → lb, metric → kg).
// Run with: npm test   (node --test, type stripping — no build step)
import test from "node:test";
import assert from "node:assert/strict";
import {
  asciiClean,
  formatSet,
  formatWeight,
  renderDescription,
  type HevyWorkout,
} from "../src/hevy-description.ts";

// 70 lb / 90 lb / 30 lb / 25 lb in kg, as Hevy stores them
// (lb × 0.453592, full float precision from the API).
const KG_70LB = 31.751504;
const KG_90LB = 40.82336;
const KG_30LB = 13.607787;
const KG_25LB = 11.3398;

const C_LIFT: HevyWorkout = {
  id: "450ddb07-30df-46ac-bea2-d8824ab2f2c6",
  title: "GW Full Body C",
  start_time: "2026-12-04T12:00:00Z",
  end_time: "2026-12-04T13:00:00Z",
  exercises: [
    {
      title: "Jump Squat",
      sets: [
        { type: "normal", reps: 9, rpe: 7 },
        { type: "normal", reps: 9, rpe: 7 },
      ],
    },
    {
      title: "Lat Pulldown - Close Grip (Cable)",
      sets: [
        { type: "warmup", weight_kg: KG_70LB, reps: 10, rpe: 7 },
        { type: "normal", weight_kg: KG_70LB, reps: 10, rpe: 7 },
        { type: "normal", weight_kg: KG_70LB, reps: 10, rpe: 7.5 },
      ],
    },
    {
      title: "Incline Bench Press (Dumbbell)",
      sets: [{ type: "normal", weight_kg: KG_90LB, reps: 8, rpe: 7 }],
    },
    {
      title: "Bulgarian Split Squat (Dumbbell)",
      notes: "8 per side (16 total jumps)",
      sets: [{ type: "normal", weight_kg: KG_30LB, reps: 10, rpe: 8 }],
    },
    {
      title: "Plank",
      sets: [{ type: "normal", duration_seconds: 60 }],
    },
    {
      title: "Walking Lunge (Dumbbell)",
      superset_id: 1,
      sets: [{ type: "normal", weight_kg: KG_25LB, distance_meters: 20 }],
    },
  ],
};

test("imperial: lb-converted kg recovers the entered whole lb", () => {
  assert.equal(formatWeight(KG_70LB, true), "70 lb");
  assert.equal(formatWeight(KG_90LB, true), "90 lb");
  assert.equal(formatWeight(KG_30LB, true), "30 lb");
  assert.equal(formatWeight(KG_25LB, true), "25 lb");
  // Fractional lb keeps one decimal.
  assert.equal(formatWeight(28.349523, true), "62.5 lb");
});

test("metric: kg rounds to 1 decimal, trailing zeros dropped", () => {
  assert.equal(formatWeight(KG_70LB, false), "31.8 kg");
  assert.equal(formatWeight(40, false), "40 kg");
  assert.equal(formatWeight(32.5, false), "32.5 kg");
});

test("formatSet: warmup, reps, timed, weighted-distance, empty", () => {
  assert.equal(
    formatSet({ type: "warmup", weight_kg: KG_70LB, reps: 10, rpe: 7 }, true),
    "  - WARMUP, 70 lb x 10, RPE 7",
  );
  assert.equal(
    formatSet({ type: "normal", reps: 9, rpe: 7 }, true),
    "  - 9 reps, RPE 7",
  );
  assert.equal(
    formatSet({ type: "normal", duration_seconds: 60 }, true),
    "  - 60s",
  );
  assert.equal(
    formatSet({ type: "normal", weight_kg: KG_25LB, distance_meters: 20 }, true),
    "  - 25 lb, 20m",
  );
  assert.equal(formatSet({ type: "normal" }, true), "  - (empty set)");
});

test("renderDescription (imperial): plain text, no markdown anywhere", () => {
  const desc = renderDescription(C_LIFT, true);
  assert.equal(desc.includes("###"), false);
  assert.equal(desc.includes("[Hevy source]("), false);
  assert.equal(desc.includes("**"), false);
  assert.equal(desc.includes("31.751504"), false);
  assert.equal(desc.includes("kg"), false);
  const lines = desc.split("\n");
  assert.equal(lines[0], "Hevy source: https://hevy.com/workout/450ddb07-30df-46ac-bea2-d8824ab2f2c6");
  assert.ok(lines.includes("Jump Squat:"));
  assert.ok(lines.includes("  - 9 reps, RPE 7"));
  assert.ok(lines.includes("Lat Pulldown - Close Grip (Cable):"));
  assert.ok(lines.includes("  - WARMUP, 70 lb x 10, RPE 7"));
  assert.ok(lines.includes("  - 70 lb x 10, RPE 7.5"));
  assert.ok(lines.includes("Incline Bench Press (Dumbbell):"));
  assert.ok(lines.includes("  - 90 lb x 8, RPE 7"));
  // Exercise notes are indented so the monitor never reads them as headers.
  assert.ok(lines.includes("  8 per side (16 total jumps)"));
  assert.ok(lines.includes("Bulgarian Split Squat (Dumbbell):"));
  assert.ok(lines.includes("  - 30 lb x 10, RPE 8"));
  assert.ok(lines.includes("Plank:"));
  assert.ok(lines.includes("  - 60s"));
  assert.ok(lines.includes("Walking Lunge (Dumbbell) (superset 1):"));
  assert.ok(lines.includes("  - 25 lb, 20m"));
  assert.equal(lines[lines.length - 1], "Synced using WorkoutContext.fit 💪");
});

test("renderDescription (metric): kg with 1 decimal", () => {
  const desc = renderDescription(C_LIFT, false);
  assert.ok(desc.includes("  - WARMUP, 31.8 kg x 10, RPE 7"));
  assert.ok(desc.includes("  - 40.8 kg x 8, RPE 7"));
  assert.equal(desc.includes(" lb"), false);
});

test("asciiClean: folds dashes/quotes, strips the rest", () => {
  assert.equal(asciiClean("Lat Pulldown – Close Grip"), "Lat Pulldown - Close Grip");
  assert.equal(asciiClean("Café — 8×10"), "Cafe - 8x10");
});
