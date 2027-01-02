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

import type { ProviderName, UserSettings } from "./storage.js";

export interface SyncDescriptor {
  source: ProviderName;
  dest: ProviderName;
  // Human-readable subject of the sync, rendered in the UI as
  // "<contentLabel> → <Destination label>" (same-provider rows render
  // just "<contentLabel>"). Keep concise — it's the button text the
  // user clicks.
  contentLabel: string;
  // One-paragraph explanation of what enabling this sync does, written
  // for an MCP client deciding whether to flip it. Surfaced verbatim in
  // the workoutcontext_feature_flags tool schema + response; keep it
  // self-contained (prerequisites included).
  description: string;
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
  // Deprecated sync (Dec 29, 2026: hevy→intervals, superseded by
  // Intervals' native Hevy integration). Deprecated syncs are off by
  // default for new signups, cannot be turned on by users who don't
  // already have them on (settings form + feature-flags tool refuse),
  // and users who do have them on get a per-session migration notice
  // (src/user-notices.ts). Turning off is always allowed.
  deprecated?: boolean;
  // Off for new signups even though not deprecated (opt-in syncs that
  // write to a third-party calendar: intervals→stryd).
  defaultOff?: boolean;
}

export const SYNCS: readonly SyncDescriptor[] = [
  {
    source: "withings",
    dest: "intervals",
    contentLabel: "Body composition",
    description:
      "Sync Withings body composition (weight, body fat, and muscle/bone/hydration into the MuscleMassLB/BoneMassLB/BodyWater custom fields) into Intervals.icu wellness. On by default for new signups.",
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
    description:
      "Sync Withings body composition (weight, body fat, lean mass) into Hevy body measurements. On by default for new signups.",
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
    deprecated: true,
    description:
      "DEPRECATED: sync Hevy strength workouts into Intervals.icu. Intervals.icu now syncs Hevy natively (Settings → Connections) — use that instead. This sync will be turned off on January 31, 2027, is off by default for new signups, and can no longer be turned on; if it is on for you, migrate to the native integration and turn this off to avoid duplicate workouts.",
    // The Cadence stamp is a sub-option of this sync (see the /settings
    // toggle under the Hevy card): same (source, dest), so it can't be
    // its own registry entry, and it writes a custom field — the field
    // must exist or the stamp is skipped (never a failed sync).
    customFields: ["CadenceStrength"],
    notes: [
      "Deprecated: Intervals.icu now syncs Hevy natively (Settings → Connections), and this WorkoutContext sync will be turned off on January 31, 2027. Connect Hevy there, then turn this off — running both duplicates your strength workouts.",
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
    description:
      "Auto-label intervals on a paired activity from its linked plan workout, once, when the interval count matches the planned steps (±1); otherwise it skips rather than mislabel. Works best with watch auto-lap off and Intervals \"Use Laps for Intervals\" + \"Keep All Laps\" on per sport. On by default for new signups.",
    notes: [
      "Labels the intervals already on a paired activity (upload or watch laps) from its linked plan workout.",
      "Only runs when the activity's interval count matches the planned workout's steps (±1); otherwise it skips rather than mislabel.",
      "For best results, turn off auto-lap on your watch, and in Intervals.icu Settings check \"Use Laps for Intervals\" and \"Keep All Laps\" for each sport you label (Run, Ride) — that turns off interval auto-detection so laps match the workout steps.",
    ],
  },
  {
    source: "intervals",
    dest: "stryd",
    contentLabel: "Indoor runs",
    defaultOff: true,
    description:
      "Sync planned indoor workouts from Intervals.icu to your Stryd calendar for execution in the Stryd app with incline-adjusted power. Only workouts marked Indoor sync by default (per-step incline carries over; steps without incline default to 1%). Edits, moves, and deletions of synced workouts follow; workouts you created in Stryd yourself are never touched. Only structured-JSON run workouts sync; steps need power zone/pct or explicit pace targets — HR, no-target, absolute-watt, and pace-zone/pct steps skip the whole workout (reported in the sync status, never silent), and pace secondaries are dropped. Requires a Stryd Membership. Default off.",
    notes: [
      "Mark the workout Indoor in Intervals.icu and set per-step incline percent in the structured workout JSON; only indoor workouts sync unless all-runs scope is chosen in Settings.",
      "Power zone/pct targets sync as % of critical power; HR-target workouts cannot sync and are reported in Settings.",
      "Requires an active Stryd Membership — Stryd's server refuses workout writes without one.",
    ],
  },
] as const;

// "<source>.<dest>" — the key shape used inside UserSettings.syncs.
// Keep callers out of the business of building this string.
export function syncKey(source: ProviderName, dest: ProviderName): string {
  return `${source}.${dest}`;
}

// Syncs enabled for new signups — every sync on by default except
// deprecated ones, which new users must not start on. Derived from the
// registry so new entries light up automatically.
export const DEFAULT_SYNCS: Record<string, boolean> = Object.fromEntries(
  SYNCS.map((s) => [
    syncKey(s.source, s.dest),
    s.deprecated !== true && s.defaultOff !== true,
  ]),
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

// === Feature-flag descriptors (MCP get/set tool) ===========================
//
// The workoutcontext_feature_flags tool exposes every /settings toggle.
// Sync flags derive from SYNCS above; the three automation booleans get
// descriptors here so descriptions/requires live in one pure module the
// tool registration (src/feature-flags.ts) and unit tests both import.

const PROVIDER_LABELS: Record<ProviderName, string> = {
  intervals: "Intervals.icu",
  hevy: "Hevy",
  strava: "Strava",
  oura: "Oura",
  withings: "Withings",
  stryd: "Stryd",
};

export interface FeatureFlagDescriptor {
  // Tool-argument name (camelCase; sync storage keys contain a dot).
  key: string;
  label: string;
  description: string;
  // Providers that must be connected to ENABLE the flag.
  requires: ProviderName[];
  read: (settings: UserSettings) => boolean;
  write: (settings: UserSettings, enabled: boolean) => void;
}

// "<source>To<Dest>", except the same-provider auto-label sync, which
// gets its feature name.
const SYNC_ARG_NAMES: Record<string, string> = {
  "intervals.intervals": "autoLabelIntervals",
};

function syncArgName(source: ProviderName, dest: ProviderName): string {
  return (
    SYNC_ARG_NAMES[syncKey(source, dest)] ??
    `${source}To${dest[0].toUpperCase()}${dest.slice(1)}`
  );
}

const BOOLEAN_FLAGS: FeatureFlagDescriptor[] = [
  {
    key: "cadenceStrengthSync",
    label: "Cadence strength stamp",
    description:
      "DEPRECATED with the Hevy \u2192 Intervals.icu strength sync (turns off January 31, 2027): stamp the CadenceStrength custom field onto Hevy-synced Intervals.icu activities so Cadence renders the logged sets. Can no longer be turned on; if it is on for you, it stops with the sync.",
    requires: ["hevy", "intervals"],
    read: (s) => s.cadenceStrengthSync === true,
    write: (s, enabled) => {
      s.cadenceStrengthSync = enabled;
    },
  },
  {
    key: "strengthLoadFromRpe",
    label: "Strength load from RPE",
    description:
      "Set icu_training_load + icu_rpe (Foster sRPE: mean working-set RPE \u00d7 minutes \u00f7 10) on WeightTraining activities that arrive in Intervals.icu without a load \u2014 native Hevy sync, Cadence, any source. Never overwrites an existing load. Default off.",
    requires: ["intervals"],
    read: (s) => s.strengthLoadFromRpe === true,
    write: (s, enabled) => {
      s.strengthLoadFromRpe = enabled;
    },
  },
  {
    key: "strydSyncAllRuns",
    label: "All runs (not just indoor runs)",
    description:
      "Scope of the Indoor runs \u2192 Stryd sync. Off (default): only planned run workouts marked Indoor in Intervals.icu sync to Stryd. On: every planned run workout syncs, indoor or outdoor. Only matters while intervalsToStryd is on.",
    requires: ["intervals", "stryd"],
    read: (s) => s.strydSyncAllRuns === true,
    write: (s, enabled) => {
      s.strydSyncAllRuns = enabled;
    },
  },
  {
    key: "autoTagGear",
    label: "Auto-tag activity gear",
    description:
      "Tag an arriving Intervals.icu activity with meta.gear_id from its paired planned workout, overwriting the watch/sync-assigned gear. Independent of auto-label. Default off.",
    requires: ["intervals"],
    read: (s) => s.autoTagGear === true,
    write: (s, enabled) => {
      s.autoTagGear = enabled;
    },
  },
];

export const FEATURE_FLAGS: FeatureFlagDescriptor[] = [
  ...SYNCS.map((sync) => ({
    key: syncArgName(sync.source, sync.dest),
    label:
      sync.source === sync.dest
        ? sync.contentLabel
        : `${sync.contentLabel} \u2192 ${PROVIDER_LABELS[sync.dest]}`,
    description: sync.description,
    requires: [...new Set([sync.source, sync.dest])],
    read: (s: UserSettings) => isSyncEnabled(s.syncs, sync.source, sync.dest),
    write: (s: UserSettings, enabled: boolean) => {
      s.syncs = { ...(s.syncs ?? {}), [syncKey(sync.source, sync.dest)]: enabled };
    },
  })),
  ...BOOLEAN_FLAGS,
];

export type FeatureFlagUpdates = Partial<Record<string, boolean>>;

// Validate a batch of updates against connection state and apply them to
// a copy of settings. Pure (the Cadence field check result is passed in)
// so the guard logic is unit-testable. Throws listing every refusal; on
// throw the caller writes nothing. Disabling is always allowed, even if
// a required provider was disconnected \u2014 turning something off should
// never be refused (the settings form is stricter only because its rows
// render under connected cards).
export function applyFeatureFlagUpdates(
  settings: UserSettings,
  updates: FeatureFlagUpdates,
  connected: ReadonlySet<ProviderName>,
  cadenceField: boolean | null,
): { settings: UserSettings; changed: string[] } {
  const refusals: string[] = [];
  const next: UserSettings = { ...settings, syncs: { ...(settings.syncs ?? {}) } };
  const changed: string[] = [];

  for (const flag of FEATURE_FLAGS) {
    const enabled = updates[flag.key];
    if (enabled === undefined) continue;
    if (enabled) {
      const missing = flag.requires.filter((p) => !connected.has(p));
      if (missing.length > 0) {
        refusals.push(
          `${flag.key}: connect ${missing.map((p) => PROVIDER_LABELS[p]).join(" and ")} first \u2014 ${flag.label} needs ${missing.length === 1 ? "it" : "them"}.`,
        );
        continue;
      }
      const sync = SYNCS.find((s) => syncArgName(s.source, s.dest) === flag.key);
      if (sync?.deprecated && !flag.read(settings)) {
        refusals.push(
          `${flag.key}: this sync is deprecated and can no longer be turned on. Intervals.icu syncs Hevy natively (Settings \u2192 Connections) \u2014 use that instead.`,
        );
        continue;
      }
      if (flag.key === "cadenceStrengthSync") {
        if (!flag.read(settings)) {
          refusals.push(
            "cadenceStrengthSync: deprecated with the Hevy \u2192 Intervals.icu sync and can no longer be turned on.",
          );
          continue;
        }
        if (cadenceField === false) {
          refusals.push(
            "cadenceStrengthSync: no CadenceStrength field on your Intervals.icu athlete yet \u2014 Cadence creates it the first time you save a strength session in the app.",
          );
          continue;
        }
        if (cadenceField === null) {
          refusals.push(
            "cadenceStrengthSync: couldn't check your Intervals.icu athlete for the CadenceStrength field just now \u2014 try again.",
          );
          continue;
        }
      }
    }
    if (flag.read(settings) !== enabled) changed.push(flag.key);
    flag.write(next, enabled);
  }

  if (refusals.length > 0) {
    throw new Error(
      `[FEATURE_FLAG_REFUSED] No flags were changed.\n${refusals.join("\n")}`,
    );
  }
  return { settings: next, changed };
}
