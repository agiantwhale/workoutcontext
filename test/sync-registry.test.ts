// Unit tests for the per-user sync registry (issue #163 Phase 2:
// the auto-label toggle is a registry sync). Run with: npm test
// (node --test, type stripping)
import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SYNCS,
  isCadenceSyncEnabled,
  isSyncEnabled,
  lookupSync,
  syncsForDest,
  syncsForSource,
} from "../src/sync-registry.ts";

test("auto-label is a registered intervals → intervals sync", () => {
  const descriptor = lookupSync("intervals", "intervals");
  assert.ok(descriptor);
  assert.equal(descriptor.contentLabel, "Auto-label activity intervals");
});

test("auto-label renders under the Intervals card", () => {
  const sources = syncsForSource("intervals");
  assert.equal(sources.length, 1);
  assert.equal(sources[0].contentLabel, "Auto-label activity intervals");
});

test("disconnecting Intervals revokes auto-label", () => {
  const dests = syncsForDest("intervals");
  assert.ok(
    dests.some((s) => s.source === "intervals" && s.dest === "intervals"),
  );
});

test("new signups get auto-label on", () => {
  assert.equal(DEFAULT_SYNCS["intervals.intervals"], true);
});

test("isSyncEnabled: missing dict or key reads as off", () => {
  assert.equal(isSyncEnabled(undefined, "intervals", "intervals"), false);
  assert.equal(isSyncEnabled({}, "intervals", "intervals"), false);
  assert.equal(
    isSyncEnabled({ "intervals.intervals": false }, "intervals", "intervals"),
    false,
  );
  assert.equal(
    isSyncEnabled({ "intervals.intervals": true }, "intervals", "intervals"),
    true,
  );
});

test("unknown pairs are not registered", () => {
  assert.equal(lookupSync("strava", "intervals"), undefined);
  assert.equal(lookupSync("intervals", "hevy"), undefined);
});

// Cadence stamp (task 4): a sub-option of the hevy→intervals sync, not a
// registry entry — the registry keys by (source, dest) and that pair is
// already taken — so the toggle lives on UserSettings and reads off by
// default. The hevy→intervals entry discloses the CadenceStrength field
// the stamp writes.
test("cadence sync is off by default and is not a registry entry", () => {
  assert.equal(isCadenceSyncEnabled(undefined), false);
  assert.equal(isCadenceSyncEnabled({}), false);
  assert.equal(isCadenceSyncEnabled({ cadenceStrengthSync: true }), true);
  assert.equal(lookupSync("hevy", "intervals")?.customFields?.includes("CadenceStrength"), true);
});

import { lapSettingsOffSports } from "../src/sync-registry.ts";

test("lapSettingsOffSports: run/ride groups (swim excluded: no UI checkboxes) with either setting off are named", () => {
  const settings = [
    { types: ["Ride", "VirtualRide"], use_laps_for_power_intervals: true, keep_all_laps_for_power_intervals: true },
    { types: ["Run", "TrailRun"], use_laps_for_power_intervals: false, keep_all_laps_for_power_intervals: true },
    { types: ["Swim"], use_laps_for_power_intervals: false, keep_all_laps_for_power_intervals: false },
    { types: ["WeightTraining"], use_laps_for_power_intervals: false, keep_all_laps_for_power_intervals: false },
  ];
  assert.deepEqual(lapSettingsOffSports(settings), ["Run"]);
});

test("lapSettingsOffSports: all on / malformed input → no warning", () => {
  assert.deepEqual(
    lapSettingsOffSports([
      { types: ["Run"], use_laps_for_power_intervals: true, keep_all_laps_for_power_intervals: true },
    ]),
    [],
  );
  assert.deepEqual(lapSettingsOffSports(null), []);
  assert.deepEqual(lapSettingsOffSports("nope"), []);
  assert.deepEqual(lapSettingsOffSports([null, 42, {}]), []);
});
