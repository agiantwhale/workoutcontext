import test from "node:test";
import assert from "node:assert/strict";
import {
  addActivitiesFormatted,
  addAthleteFormatted,
  addWellnessFormatted,
  formatDistance,
  formatDuration,
  formatPace,
  formatSpeed,
  formatSwimPace,
  formatWeightKg,
  unitsFromAthleteProfile,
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
    pace: 2.9008,
  };
  const ride = { type: "Ride", distance: 40000, average_speed: 8 };
  const out = addActivitiesFormatted([run, ride]) as Array<
    Record<string, unknown>
  >;
  assert.equal(out[0].distance, 15760.17);
  assert.equal(out[0].distance_text, "9.79 mi (15.76 km)");
  assert.equal(out[0].moving_time_text, "1:30:33");
  assert.equal(out[0].elapsed_time_text, "1:42:03");
  assert.equal(out[0].average_pace_text, "9:15 /mi (5:45 /km)");
  assert.equal(out[0].average_speed_text, "6.47 mph (10.41 km/h)");
  assert.equal(out[1].distance_text, "24.85 mi (40.00 km)");
  assert.equal(out[1].average_pace_text, undefined);
  assert.equal(out[1].average_speed_text, undefined);
});

test("average pace uses pace, else average_speed", () => {
  // 10 km in 50:00 is 3.3333 m/s (5:00 /km), whatever average_speed says.
  const run = {
    type: "Run",
    distance: 10000,
    moving_time: 3000,
    average_speed: 3.4,
    pace: 3.3333333,
  };
  const text = (row: Record<string, unknown>) =>
    (addActivitiesFormatted(row) as Record<string, unknown>).average_pace_text;
  assert.equal(text({ ...run }), "8:03 /mi (5:00 /km)");
  const fallback = "7:53 /mi (4:54 /km)";
  assert.equal(text({ ...run, pace: undefined }), fallback);
  assert.equal(text({ ...run, pace: null }), fallback);
  assert.equal(text({ ...run, pace: 0 }), fallback);
  assert.equal(text({ ...run, pace: 0, average_speed: 0 }), undefined);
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

const IMPERIAL = unitsFromAthleteProfile({
  measurement_preference: "feet",
  weight_pref_lb: true,
  sportSettings: [
    { types: ["Run"], pace_units: "MINS_MILE" },
    { types: ["Swim"], pace_units: "SECS_100M" },
  ],
});
const METRIC = unitsFromAthleteProfile({
  measurement_preference: "metres",
  weight_pref_lb: false,
  sportSettings: [
    { types: ["Run"], pace_units: "MINS_KM" },
    { types: ["Swim"], pace_units: "SECS_100M" },
  ],
});

test("unitsFromAthleteProfile reads imperial and metric preferences", () => {
  assert.deepEqual(IMPERIAL, {
    distance: "mi",
    weight: "lb",
    pace: "mi",
    swimPace: "100m",
  });
  assert.deepEqual(METRIC, {
    distance: "km",
    weight: "kg",
    pace: "km",
    swimPace: "100m",
  });
  assert.equal(unitsFromAthleteProfile(null), null);
  assert.equal(unitsFromAthleteProfile({}), null);
  assert.equal(unitsFromAthleteProfile({ measurement_preference: "?" }), null);
});

test("companions render single-unit in the athlete's chosen units", () => {
  assert.equal(formatDistance(15760.17, IMPERIAL), "9.79 mi");
  assert.equal(formatDistance(15760.17, METRIC), "15.76 km");
  assert.equal(formatPace(2.891, IMPERIAL), "9:17 /mi");
  assert.equal(formatPace(2.891, METRIC), "5:46 /km");
  assert.equal(formatSpeed(2.891, IMPERIAL), "6.47 mph");
  assert.equal(formatSpeed(2.891, METRIC), "10.41 km/h");
  assert.equal(formatSpeed(0), null);
  assert.equal(formatWeightKg(61.2, IMPERIAL), "134.9 lb");
  assert.equal(formatWeightKg(61.2, METRIC), "61.2 kg");
  assert.equal(formatSwimPace(0.8333333, IMPERIAL), "2:00 /100m");
  assert.equal(
    formatSwimPace(0.8333333, { ...IMPERIAL!, swimPace: "100y" }),
    "1:50 /100y",
  );
});

test("unknown units fall back to dual-unit companions", () => {
  assert.equal(formatDistance(15760.17, null), "9.79 mi (15.76 km)");
  assert.equal(formatPace(2.891, null), "9:17 /mi (5:46 /km)");
  assert.equal(formatWeightKg(61.2, null), "61.2 kg (134.9 lb)");
  const partial = unitsFromAthleteProfile({ weight_pref_lb: true });
  assert.equal(formatWeightKg(61.2, partial), "134.9 lb");
  assert.equal(formatDistance(15760.17, partial), "9.79 mi (15.76 km)");
});

test("activity/wellness/athlete companions honor units end to end", () => {
  const run = {
    type: "Run",
    distance: 15760.17,
    moving_time: 5433,
    average_speed: 2.891,
    pace: 2.9008,
  };
  const out = addActivitiesFormatted([run], METRIC) as Array<
    Record<string, unknown>
  >;
  assert.equal(out[0].distance_text, "15.76 km");
  assert.equal(out[0].average_pace_text, "5:45 /km");
  assert.equal(out[0].average_speed_text, "10.41 km/h");
  assert.equal(out[0].moving_time_text, "1:30:33");
  const rows = addWellnessFormatted(
    [{ id: "2026-12-01", weight: 61.2, sleepSecs: 27120 }],
    IMPERIAL,
  ) as Array<Record<string, unknown>>;
  assert.equal(rows[0].weight_text, "134.9 lb");
  const athlete = addAthleteFormatted({
    measurement_preference: "feet",
    weight_pref_lb: true,
    weight: 61.2,
    sportSettings: [
      { types: ["Run"], pace_units: "MINS_MILE", threshold_pace: 4.1478 },
      { types: ["Swim"], pace_units: "SECS_100Y", threshold_pace: 0.8333333 },
    ],
  }) as { weight_text?: string; sportSettings: Array<Record<string, unknown>> };
  assert.equal(athlete.weight_text, "134.9 lb");
  assert.equal(athlete.sportSettings[0].threshold_pace_text, "6:28 /mi");
  assert.equal(athlete.sportSettings[1].threshold_pace_text, "1:50 /100y");
});
