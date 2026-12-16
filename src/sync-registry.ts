// Per-user provider-to-provider sync registry.
//
// Each SyncDescriptor describes one *unidirectional* sync the worker can run:
// "when <source> emits a webhook for <contentLabel>, write it into <dest>".
// The registry is the single source of truth used by three call sites:
//
//   1. /settings UI — renderProviderSyncRows iterates the registry to build
//      the click-anywhere toggle rows at the bottom of each provider card.
//   2. POST /settings/sync-toggle — validates that the (source, dest) pair
//      the form is asking about actually exists in the registry, so users
//      can't write arbitrary keys into their UserSettings.syncs dict.
//   3. Webhook handlers — call isSyncEnabled(syncs, source, dest) to gate
//      the write path. The toggle key shape lives in syncKey() so callers
//      never construct the string by hand.
//
// To add a new sync (e.g. Hevy workouts → Intervals.icu):
//   - Append a SyncDescriptor entry below with the right contentLabel.
//   - Implement the source-side webhook handler that calls isSyncEnabled
//     and then performs the actual sync via its own helper.
// The UI, the POST handler, and the storage layer all light up for free.

import type { ProviderName } from "./storage.js";

export interface SyncDescriptor {
  source: ProviderName;
  dest: ProviderName;
  // Human-readable subject of the sync, rendered in the UI as
  // "<contentLabel> → <Destination label>" (same-provider rows render
  // just "<contentLabel>"). Keep concise — it's the button text the
  // user clicks.
  contentLabel: string;
  // Destination-side custom field names the sync writes into. Surfaced
  // in the toggle UI so users know which fields they need to create on
  // the destination (writes silently drop if the field doesn't exist).
  // Only list NON-standard fields the user has to provision — built-in
  // destination fields (e.g. Intervals's `weight`, `bodyFat`) are
  // assumed-present and don't belong here.
  customFields?: readonly string[];
  // Free-form informational lines rendered under the toggle row in
  // muted style. Use for things like "writes these built-in fields" or
  // "values are computed as X" that don't fit the customFields semantic
  // (which is strictly "fields the user has to provision").
  notes?: readonly string[];
}

export const SYNCS: readonly SyncDescriptor[] = [
  {
    source: "withings",
    dest: "intervals",
    contentLabel: "Body composition",
    // Intervals.icu doesn't ship muscle/bone/hydration as built-in
    // wellness fields. Writes to these silently no-op until the user
    // creates them under their Intervals settings.
    customFields: ["MuscleMassLB", "BoneMassLB", "BodyWater"],
  },
  {
    source: "withings",
    dest: "hevy",
    // Hevy's body_measurements API has weight_kg / fat_percent /
    // lean_mass_kg as first-class fields, so no customFields disclosure.
    // Hydration and bone mass have no Hevy equivalent and are dropped.
    contentLabel: "Body composition",
  },
  {
    source: "hevy",
    dest: "intervals",
    // Webhook-driven: Hevy POSTs { workoutId } to /webhooks/hevy whenever
    // a workout is saved. The worker fetches the full record and creates
    // or enriches an Intervals.icu activity + paired event with the
    // workout structure. Live sync requires the user to paste the
    // /settings webhook URL + Authorization header into Hevy.
    contentLabel: "Strength workouts",
    // The Cadence stamp is a sub-option of this sync (see the /settings
    // toggle under the Hevy card): same (source, dest), so it can't be
    // its own registry entry, and it writes a custom field — the field
    // must exist or the stamp is skipped (never a failed sync).
    customFields: ["CadenceStrength"],
    notes: [
      "Intervals.icu now has its own native Hevy integration (Settings → Connections). If you enable that, turn this sync off — running both duplicates your strength workouts.",
      "Activity fields written: kg_lifted (total weight × reps), icu_rpe (average of working-set RPE, warmups excluded, rounded), icu_training_load (Foster sRPE × minutes ÷ 10, lands strength on the same fitness/fatigue curve as cycling/running TSS).",
      "icu_training_load is only stamped on activities created by this sync — if a wearable (Garmin / Strava / etc.) already uploaded an HR-bearing activity in the same window, Intervals's HR-derived HRSS is left alone.",
    ],
  },
  {
    source: "intervals",
    dest: "intervals",
    // Webhook-driven: Intervals.icu POSTs activity events to
    // /webhooks/intervals on upload (ACTIVITY_UPLOADED) and on any activity
    // edit including pairing (ACTIVITY_UPDATED). A re-analysis
    // (ACTIVITY_ANALYZED) is deliberately ignored — re-analyzing means
    // the user is designing the intervals themselves. The worker labels
    // the intervals already on a paired activity from its linked plan
    // workout, once, and tags it `intervals-labeled` so it never
    // re-labels. Same-provider pair: the row renders under the
    // Intervals.icu card, and disconnecting Intervals revokes it like
    // any other sync targeting Intervals.
    contentLabel: "Auto-label activity intervals",
    notes: [
      "Labels the intervals already on a paired activity (upload or watch laps) from its linked plan workout.",
      "Only runs when the activity's interval count matches the planned workout's steps (±1); otherwise it skips rather than mislabel.",
      "For best results, turn off auto-lap on your watch, and in Intervals.icu Settings check \"Use Laps for Intervals\" and \"Keep All Laps\" for each sport you label (Run, Ride) — that turns off interval auto-detection so laps match the workout steps.",
    ],
  },
] as const;

// "<source>.<dest>" — the key shape used inside UserSettings.syncs.
// Keep callers out of the business of building this string.
export function syncKey(source: ProviderName, dest: ProviderName): string {
  return `${source}.${dest}`;
}

// All syncs enabled — used as the initial UserSettings.syncs for new signups
// so every sync is on by default. Derived from the registry so new entries
// light up automatically.
export const DEFAULT_SYNCS: Record<string, boolean> = Object.fromEntries(
  SYNCS.map((s) => [syncKey(s.source, s.dest), true]),
);

// A missing key, a missing dict, or an explicit false all resolve to false.
// New signups get DEFAULT_SYNCS (all on); legacy users without a syncs
// dict remain off until they opt in.
export function isSyncEnabled(
  syncs: Record<string, boolean> | undefined,
  source: ProviderName,
  dest: ProviderName,
): boolean {
  return syncs?.[syncKey(source, dest)] === true;
}

// Cadence strength stamp: a sub-option of the hevy→intervals sync, not a
// separate registry entry (the registry keys by (source, dest) and that
// pair is already taken). Stored as its own UserSettings boolean so it
// can be toggled independently on /settings. Default off.
export function isCadenceSyncEnabled(settings:
  | { cadenceStrengthSync?: boolean }
  | undefined,
): boolean {
  return settings?.cadenceStrengthSync === true;
}

// Auto-label depends on Intervals using watch laps as intervals
// ("Use Laps for Intervals" + "Keep All Laps" per sport in Intervals
// Settings; API fields use_laps_for_power_intervals /
// keep_all_laps_for_power_intervals). Given the athlete's sport-settings
// list, return display names of the run/ride sport groups where either
// is off — the settings page warns (bold red) only when auto-label is
// on. Swim is excluded: the checkboxes aren't exposed for swim in the
// Intervals UI, so warning would ask for something the user can't do.
// WeightTraining/Other don't label either. Unknown/malformed input returns []
// (fail open: no warning on a blip).
const LAP_CHECK_TYPES = new Set([
  "Run", "VirtualRun", "TrailRun",
  "Ride", "VirtualRide", "MountainBikeRide", "GravelRide", "TrackRide",
  "Cyclocross", "EBikeRide", "EMountainBikeRide", "Handcycle",
]);

export function lapSettingsOffSports(sportSettings: unknown): string[] {
  if (!Array.isArray(sportSettings)) return [];
  const off: string[] = [];
  for (const entry of sportSettings) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const types = Array.isArray(e.types)
      ? e.types.filter((t): t is string => typeof t === "string")
      : [];
    const relevant = types.filter((t) => LAP_CHECK_TYPES.has(t));
    if (relevant.length === 0) continue;
    if (
      e.use_laps_for_power_intervals !== true ||
      e.keep_all_laps_for_power_intervals !== true
    ) {
      off.push(relevant[0]);
    }
  }
  return off;
}

// Strength load from RPE: webhook automation inside Intervals, like
// auto-label, but intervals→intervals is already taken in the registry
// so it is its own UserSettings boolean. Default off.
export function isStrengthLoadFromRpeEnabled(settings:
  | { strengthLoadFromRpe?: boolean }
  | undefined,
): boolean {
  return settings?.strengthLoadFromRpe === true;
}

// Gear auto-tag: webhook automation inside Intervals, independent of
// auto-label — own UserSettings boolean for the same registry reason.
// Default off.
export function isAutoTagGearEnabled(settings:
  | { autoTagGear?: boolean }
  | undefined,
): boolean {
  return settings?.autoTagGear === true;
}

// Lookup is by (source, dest) since the pair is unique within the registry.
// Returns undefined when the pair isn't registered — POST handler treats
// that as "reject the request" (don't persist arbitrary keys).
export function lookupSync(
  source: ProviderName,
  dest: ProviderName,
): SyncDescriptor | undefined {
  return SYNCS.find((s) => s.source === source && s.dest === dest);
}

// All syncs that originate from a given source provider. Used by the
// settings page to render the rows under each provider card.
export function syncsForSource(source: ProviderName): SyncDescriptor[] {
  return SYNCS.filter((s) => s.source === source);
}

// All syncs that write into a given destination provider. Used on
// disconnect to revoke implicit consent for any sync that targeted the
// provider being disconnected — preserving "off after disconnect, must
// re-opt-in after reconnect" semantics.
export function syncsForDest(dest: ProviderName): SyncDescriptor[] {
  return SYNCS.filter((s) => s.dest === dest);
}
