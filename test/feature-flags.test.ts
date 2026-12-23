// Unit tests for the workoutcontext_feature_flags guard/apply logic.
// Run with: npm test (node --test, type stripping)
import test from "node:test";
import assert from "node:assert/strict";
import {
  FEATURE_FLAGS,
  applyFeatureFlagUpdates,
} from "../src/sync-registry.ts";
import type { ProviderName, UserSettings } from "../src/storage.ts";

const ALL: ReadonlySet<ProviderName> = new Set([
  "intervals",
  "hevy",
  "withings",
]);

test("every settings flag is exposed with a description", () => {
  const keys = FEATURE_FLAGS.map((f) => f.key);
  assert.deepEqual(keys, [
    "withingsToIntervals",
    "withingsToHevy",
    "hevyToIntervals",
    "autoLabelIntervals",
    "cadenceStrengthSync",
    "strengthLoadFromRpe",
    "autoTagGear",
  ]);
  for (const flag of FEATURE_FLAGS) {
    assert.ok(flag.label.length > 0, flag.key);
    assert.ok(flag.description.length > 40, flag.key);
    assert.ok(flag.requires.length > 0, flag.key);
  }
});

test("enabling a sync writes the registry key", () => {
  const { settings, changed } = applyFeatureFlagUpdates(
    {},
    { autoLabelIntervals: true },
    ALL,
    null,
  );
  assert.equal(settings.syncs?.["intervals.intervals"], true);
  assert.deepEqual(changed, ["autoLabelIntervals"]);
});

test("enabling without the dest connected refuses and writes nothing", () => {
  const before: UserSettings = { syncs: { "withings.intervals": false } };
  assert.throws(
    () =>
      applyFeatureFlagUpdates(
        before,
        { withingsToIntervals: true, autoTagGear: true },
        new Set<ProviderName>(["withings"]),
        null,
      ),
    /FEATURE_FLAG_REFUSED.*withingsToIntervals: connect Intervals\.icu/s,
  );
  assert.equal(before.syncs?.["withings.intervals"], false);
  assert.equal(before.autoTagGear, undefined);
});

test("disabling always works, even disconnected", () => {
  const { settings, changed } = applyFeatureFlagUpdates(
    { syncs: { "hevy.intervals": true }, autoTagGear: true },
    { hevyToIntervals: false, autoTagGear: false },
    new Set<ProviderName>(),
    null,
  );
  assert.equal(settings.syncs?.["hevy.intervals"], false);
  assert.equal(settings.autoTagGear, false);
  assert.deepEqual(changed, ["hevyToIntervals", "autoTagGear"]);
});

test("cadence stamp enable is fail-closed on the field check", () => {
  assert.throws(
    () => applyFeatureFlagUpdates({}, { cadenceStrengthSync: true }, ALL, false),
    /no CadenceStrength field/,
  );
  assert.throws(
    () => applyFeatureFlagUpdates({}, { cadenceStrengthSync: true }, ALL, null),
    /couldn't check/,
  );
  const { settings } = applyFeatureFlagUpdates(
    {},
    { cadenceStrengthSync: true },
    ALL,
    true,
  );
  assert.equal(settings.cadenceStrengthSync, true);
});

test("no-op flip reports no change but still validates", () => {
  const { changed } = applyFeatureFlagUpdates(
    { autoTagGear: true },
    { autoTagGear: true },
    ALL,
    null,
  );
  assert.deepEqual(changed, []);
});

test("unknown keys are ignored (Zod strips them before this layer)", () => {
  const { settings, changed } = applyFeatureFlagUpdates(
    {},
    { notAFlag: true },
    ALL,
    null,
  );
  assert.deepEqual(changed, []);
  assert.deepEqual(settings.syncs, {});
});
