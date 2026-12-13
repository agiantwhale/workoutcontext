import test from "node:test";
import assert from "node:assert/strict";
import {
  addActivitiesFormatted,
  addAthleteFormatted,
  addWellnessFormatted,
  formatDistance,
  formatDuration,
  formatPace,
  formatWeightKg,
} from "../src/formatted-fields.ts";

test("formatDuration renders h:mm:ss and m:ss", () => {
  assert.equal(formatDuration(5433), "1:30:33");
  assert.equal(formatDuration(6123), "1:42:03");
  assert.equal(formatDuration(2712), "45:12");
  assert.equal(formatDuration(0), "0:00");
  assert.equal(formatDuration(null), null);
  assert.equal(formatDuration(-5), null);
  assert.equal(formatDuration("60"), null);
});

test("formatDistance gives mi and km", () => {
  assert.equal(formatDistance(15760.17), "9.79 mi (15.76 km)");
  assert.equal(formatDistance(0), "0.00 mi (0.00 km)");
  assert.equal(formatDistance(undefined), null);
});

test("formatPace converts m/s, never reads it as minutes", () => {
  // 4.1478 m/s is a 6:28/mi threshold pace.
  assert.equal(formatPace(4.1478), "6:28 /mi (4:01 /km)");
  assert.equal(formatPace(2.891), "9:17 /mi (5:46 /km)");
  assert.equal(formatPace(0), null);
  assert.equal(formatPace(null), null);
});

test("formatWeightKg gives kg and lb", () => {
  assert.equal(formatWeightKg(61.2), "61.2 kg (134.9 lb)");
  assert.equal(formatWeightKg(null), null);
});

test("activity companions are additive and pace is run-only", () => {
  const run = {
    type: "Run",
    distance: 15760.17,
    moving_time: 5433,
    elapsed_time: 6123,
    average_speed: 2.891,
  };
  const ride = { type: "Ride", distance: 40000, average_speed: 8 };
  const out = addActivitiesFormatted([run, ride]) as Array<
    Record<string, unknown>
  >;
  assert.equal(out[0].distance, 15760.17);
  assert.equal(out[0].distance_text, "9.79 mi (15.76 km)");
  assert.equal(out[0].moving_time_text, "1:30:33");
  assert.equal(out[0].elapsed_time_text, "1:42:03");
  assert.equal(out[0].average_pace_text, "9:17 /mi (5:46 /km)");
  assert.equal(out[1].distance_text, "24.85 mi (40.00 km)");
  assert.equal(out[1].average_pace_text, undefined);
});

test("wellness companions skip missing values", () => {
  const rows = addWellnessFormatted([
    { id: "2026-12-01", weight: 61.2, sleepSecs: 27120 },
    { id: "2026-12-02" },
  ]) as Array<Record<string, unknown>>;
  assert.equal(rows[0].weight_text, "61.2 kg (134.9 lb)");
  assert.equal(rows[0].sleep_text, "7:32:00");
  assert.equal(rows[1].weight_text, undefined);
});

test("athlete threshold pace text, swim per 100m", () => {
  const athlete = addAthleteFormatted({
    weight: 61.2,
    sportSettings: [
      { types: ["Run", "TrailRun"], threshold_pace: 4.1478 },
      { types: ["Swim"], threshold_pace: 0.8333333 },
      { types: ["Ride"], threshold_pace: null },
    ],
  }) as { weight_text?: string; sportSettings: Array<Record<string, unknown>> };
  assert.equal(athlete.weight_text, "61.2 kg (134.9 lb)");
  assert.equal(athlete.sportSettings[0].threshold_pace_text, "6:28 /mi (4:01 /km)");
  assert.equal(athlete.sportSettings[1].threshold_pace_text, "2:00 /100m");
  assert.equal(athlete.sportSettings[2].threshold_pace_text, undefined);
});
