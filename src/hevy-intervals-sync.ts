// Cross-provider sync: Hevy strength workouts → Intervals.icu activity.
// Triggered by Hevy's webhook (single `workoutId` payload) via
// `POST /webhooks/hevy`.
//
// Direct port of ~/Projects/intervals-sync/sync_hevy.py with one explicit
// deviation: when no matching Intervals activity exists for the workout
// (e.g. the user didn't wear an HR monitor during the lift), the Python
// script SKIPS. This worker CREATES a manual `WeightTraining` activity
// in Intervals so the session still shows up. The matching path is
// unchanged — if a wearable upload already paired an activity, we enrich
// it the same way the Python sync does.
//
// The rendered workout structure (exercises, sets, RPE) lives directly
// on the activity's `description` field (i.e. the Notes section in
// Intervals' UI). Earlier versions of this sync also created a paired
// planned-workout event holding the same content; that's gone now so
// each workout appears exactly once on the calendar. Pre-existing
// paired events from older syncs are left alone — users can delete them
// manually if they want a clean slate.
//
// Idempotency comes from `external_id = hevy-<id>` on the activity.
// Re-firing the webhook for the same workoutId is a no-op or update.

import type { Env } from "./index.js";
import { getCred, getUserSettings, setCred } from "./storage.js";
import { INTERVALS_OAUTH } from "./intervals.js";
import { makeAccessTokenGetter } from "./oauth.js";
import { createLogger, type Logger } from "./logging.js";
import { isCadenceSyncEnabled } from "./sync-registry.js";
import {
  cadenceDoneField,
  nativeStrengthEquals,
  renderCadenceDoneFromWorkout,
  renderNativeStrength,
  type NativeStrength,
} from "./cadence-strength.js";
import { loadCadenceMap } from "./cadence-map.js";
import {
  asciiClean,
  renderDescription,
  type HevyWorkout,
} from "./hevy-description.js";

const HEVY_BASE = "https://api.hevyapp.com/v1";
const INTERVALS_BASE = "https://intervals.icu/api/v1";

// Match tolerance in seconds. Mirrors sync_hevy.py:activity_matches_workout.
const TIME_TOL_SEC = 120;

// Text cleaning (asciiClean) and the description renderer live in
// ./hevy-description.js (pure module, unit-tested) — Intervals notes are
// plain text, so the renderer emits no markdown.

// Reverses Intervals.icu's occasional habit of returning stored UTF-8 bytes
// decoded as Latin-1 (e.g. our "💪" stored, returned as "ðŸ'ª"). Matches the
// _repair_mojibake helper in intervals-sync/src/api/fitness_mcp.py.
//
// Guard: if any char is > 0xFF, the string contains a real high-codepoint
// character (the emoji round-tripped correctly) and we return as-is.
// Guard: if the byte sequence isn't valid UTF-8, it wasn't mojibake either —
// return as-is rather than corrupting plain Latin-1 text.
function repairMojibake(s: string | null | undefined): string {
  if (!s) return "";
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 0xff) return s;
  }
  try {
    const bytes = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return s;
  }
}

// Hevy types (HevySet/HevyExercise/HevyWorkout) live in
// ./hevy-description.js and are imported above.

// === Intervals types (just what we touch) ==================================

interface IntervalsActivity {
  id: string;
  name?: string | null;
  type?: string | null;
  start_date?: string | null;
  start_date_local?: string | null;
  elapsed_time?: number | null;
  external_id?: string | null;
  description?: string | null;
  kg_lifted?: number | null;
  // Athlete's current weight in kg, as Intervals reports it. Feeds the
  // Cadence done JSON's `bodyweight` when a bodyweight set counted.
  icu_weight?: number | null;
  // Cadence done-sets JSON (a JSON string). Present only when the athlete
  // has created the custom field and a previous sync (or Cadence itself)
  // wrote it. Read for the stamp idempotency check.
  CadenceStrength?: string | null;
  // Intervals native strength sets (Dec 2026), server-enriched with
  // category/muscles/secondary. Read for the native-write idempotency
  // check.
  strength?: NativeStrength | null;
  // Session-level perceived exertion, integer 1-10. Populated from Hevy's
  // per-set RPE aggregated via calculateSessionRpe. Drives Intervals's
  // derived session_rpe (icu_rpe × moving_time_minutes).
  icu_rpe?: number | null;
  // Intervals's TSS-equivalent fitness/fatigue input. Auto-derived from
  // HR/power streams when available; for HR-less WeightTraining sessions
  // we compute it manually from sRPE — see calculateTrainingLoad.
  icu_training_load?: number | null;
}

// === Workout formatting (mirrors sync_hevy.py) =============================

function normalizeTitle(s: string | null | undefined): string {
  return (s ?? "").toLowerCase().split(/\s+/).filter(Boolean).join(" ");
}

function workoutTitle(workout: HevyWorkout): string {
  return asciiClean((workout.title ?? "Strength Training").trim());
}

function calculateKgLifted(workout: HevyWorkout): number | null {
  let total = 0;
  for (const ex of workout.exercises ?? []) {
    for (const s of ex.sets ?? []) {
      const w = s.weight_kg;
      const r = s.reps;
      if (w == null || r == null) continue;
      total += w * r;
    }
  }
  return total > 0 ? Math.round(total * 1000) / 1000 : null;
}

// Average RPE across non-warmup sets, rounded to int. Returns null when
// no working set has RPE logged — leaves Intervals's icu_rpe empty
// rather than fabricating a 0. Warmups are excluded so a casual "rpe 2"
// tag on an empty bar doesn't drag the session average down.
function calculateSessionRpe(workout: HevyWorkout): number | null {
  let sum = 0;
  let count = 0;
  for (const ex of workout.exercises ?? []) {
    for (const s of ex.sets ?? []) {
      const setType = (s.type ?? "normal").toLowerCase();
      if (setType === "warmup") continue;
      if (s.rpe == null) continue;
      sum += s.rpe;
      count++;
    }
  }
  if (count === 0) return null;
  return Math.round(sum / count);
}

// Foster sRPE → Intervals TSS-equivalent. Formula: icu_rpe (1-10) × duration
// (minutes) / 10. Lands strength sessions on the same fitness/fatigue curve
// as HR/power-based activities — e.g. 60min @ RPE 10 = 60 TL, comparable to
// a TSS-60 ride. Intervals does NOT auto-fill icu_training_load for
// WeightTraining without HR/power streams, so we populate it here from the
// same inputs that drive Intervals's session_rpe derivation. Returns null
// when either input is missing so the field stays empty rather than zero.
function calculateTrainingLoad(
  sessionRpe: number | null,
  durationSec: number,
): number | null {
  if (sessionRpe == null) return null;
  if (durationSec <= 0) return null;
  return Math.round((sessionRpe * (durationSec / 60)) / 10);
}

// Description rendering (formatSet/renderDescription) lives in
// ./hevy-description.js (pure module, unit-tested).

function activityExternalId(workoutId: string): string {
  return `hevy-${workoutId}`;
}

// === Match logic ============================================================

const STRENGTH_TYPES = new Set([
  "weighttraining",
  "weight training",
  "strength",
  "strengthtraining",
  "strength training",
]);

function isStrengthActivity(a: IntervalsActivity): boolean {
  if (a.type == null) return true; // null type is permissive — Python does the same
  return STRENGTH_TYPES.has(normalizeTitle(a.type));
}

function activityMatchesWorkout(
  a: IntervalsActivity,
  startUtcMs: number,
  durationSec: number,
): boolean {
  if (!isStrengthActivity(a)) return false;
  if (!a.start_date) return false;
  const aStartMs = Date.parse(a.start_date);
  if (!Number.isFinite(aStartMs)) return false;
  const aDurationSec = a.elapsed_time ?? 0;
  const timeDiff = Math.abs((aStartMs - startUtcMs) / 1000);
  const durDiff = Math.abs(aDurationSec - durationSec);
  return timeDiff < TIME_TOL_SEC && durDiff < TIME_TOL_SEC;
}

function findMatchingActivity(
  activities: IntervalsActivity[],
  workout: HevyWorkout,
  extId: string,
  startUtcMs: number,
  durationSec: number,
): IntervalsActivity | null {
  // 1. external_id wins outright.
  const byExt = activities.find((a) => a.external_id === extId);
  if (byExt) return byExt;

  // 2. Fall back to time+duration window. If multiple candidates, prefer
  //    one whose name matches the workout title.
  const candidates = activities.filter((a) => activityMatchesWorkout(a, startUtcMs, durationSec));
  if (candidates.length === 0) return null;

  const wantTitle = normalizeTitle(workoutTitle(workout));
  const titled = candidates.find((a) => normalizeTitle(a.name) === wantTitle);
  return titled ?? candidates[0];
}

// === Token getters ==========================================================

async function hevyApiKey(env: Env, userId: string): Promise<string> {
  const cred = await getCred(env.OAUTH_KV, userId, "hevy");
  if (!cred) throw new Error("Hevy disconnected");
  return cred.apiKey;
}

function intervalsAccessTokenGetter(env: Env, userId: string): () => Promise<string> {
  return makeAccessTokenGetter(
    INTERVALS_OAUTH,
    env.INTERVALS_CLIENT_ID,
    env.INTERVALS_CLIENT_SECRET,
    async () => {
      const cred = await getCred(env.OAUTH_KV, userId, "intervals");
      return cred?.tokens ?? null;
    },
    async (tokens) => {
      const cred = await getCred(env.OAUTH_KV, userId, "intervals");
      if (!cred) return;
      await setCred(env.OAUTH_KV, userId, "intervals", { ...cred, tokens });
    },
    { pending: null },
  );
}

// === HTTP wrappers ==========================================================

async function hevyFetch(apiKey: string, path: string): Promise<unknown> {
  const res = await fetch(`${HEVY_BASE}${path}`, {
    headers: { "api-key": apiKey, Accept: "application/json" },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Hevy GET ${path} → ${res.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

async function intervalsFetch(
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<unknown> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  headers.set("Accept", "application/json");
  if (init.body) headers.set("Content-Type", "application/json");
  const res = await fetch(`${INTERVALS_BASE}${path}`, { ...init, headers });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Intervals ${init.method ?? "GET"} ${path} → ${res.status}: ${text}`);
  }
  return text ? JSON.parse(text) : null;
}

// Hevy returns `{ workout: {...} }` for a single get.
async function fetchHevyWorkout(apiKey: string, workoutId: string): Promise<HevyWorkout> {
  const raw = (await hevyFetch(apiKey, `/workouts/${encodeURIComponent(workoutId)}`)) as
    | { workout?: HevyWorkout }
    | HevyWorkout
    | null;
  if (!raw) throw new Error(`Hevy workout ${workoutId} not found`);
  const w = (raw as { workout?: HevyWorkout }).workout ?? (raw as HevyWorkout);
  if (!w?.id) throw new Error(`Hevy workout ${workoutId}: unexpected response shape`);
  return w;
}

async function listIntervalsActivities(
  token: string,
  oldest: string,
  newest: string,
): Promise<IntervalsActivity[]> {
  const data = (await intervalsFetch(
    token,
    `/athlete/0/activities?oldest=${oldest}&newest=${newest}`,
  )) as IntervalsActivity[] | null;
  return data ?? [];
}

async function createIntervalsManualActivity(
  token: string,
  body: Record<string, unknown>,
): Promise<IntervalsActivity> {
  return (await intervalsFetch(token, `/athlete/0/activities/manual`, {
    method: "POST",
    body: JSON.stringify(body),
  })) as IntervalsActivity;
}

async function updateIntervalsActivity(
  token: string,
  activityId: string,
  body: Record<string, unknown>,
): Promise<void> {
  await intervalsFetch(token, `/activity/${encodeURIComponent(activityId)}`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

// === Local-time conversion ==================================================
//
// Intervals expects `start_date_local` in the athlete's TZ, naive (no
// suffix), formatted YYYY-MM-DDTHH:MM:SS. Hevy gives us UTC ISO. We fetch
// the athlete profile once per sync, read its `timezone` field, and convert.

interface IntervalsAthlete {
  timezone?: string | null;
  // Athlete weight in kg. Intervals reports it as `icu_weight` on
  // activities; the athlete profile carries it under the same name when
  // set (falls back to `weight` — the two spellings have both been seen
  // across profile/activity payloads).
  icu_weight?: number | null;
  weight?: number | null;
  // Unit preference (AthleteUpdateDTO): `measurement_preference` is the
  // overall setting ("feet" = imperial, verified live on the dummy and
  // Jae's own profile Dec 5, 2026); `weight_pref_lb` is the
  // weight-specific flag. Either one indicating imperial wins; both
  // absent defaults to metric (the previous always-kg behavior).
  measurement_preference?: string | null;
  weight_pref_lb?: boolean | null;
}

// One profile fetch serves three needs: the TZ for start_date_local, the
// weight for the Cadence done JSON's `bodyweight`, and the imperial/metric
// preference for the description's weights. Failures are soft — the sync
// proceeds with UTC times, no bodyweight, and metric weights rather than
// failing a lift over a profile read.
async function getIntervalsAthleteProfile(
  token: string,
  log: Logger,
): Promise<{ timezone: string | null; weightKg: number | null; imperial: boolean }> {
  try {
    const data = (await intervalsFetch(token, `/athlete/0`)) as IntervalsAthlete | null;
    return {
      timezone: data?.timezone ?? null,
      weightKg: data?.icu_weight ?? data?.weight ?? null,
      imperial:
        data?.weight_pref_lb === true ||
        (typeof data?.measurement_preference === "string" &&
          data.measurement_preference.toLowerCase() === "feet"),
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log.info("hevy/sync", { step: "profile" }, `could not fetch athlete profile: ${msg}`);
    return { timezone: null, weightKg: null, imperial: false };
  }
}

// Returns `YYYY-MM-DDTHH:MM:SS` in the given IANA TZ. Falls back to UTC
// if the TZ is null or unknown to the runtime.
function utcMsToLocalNaive(utcMs: number, tz: string | null): string {
  const d = new Date(utcMs);
  if (!tz) return d.toISOString().slice(0, 19);
  try {
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    const parts = Object.fromEntries(fmt.formatToParts(d).map((p) => [p.type, p.value]));
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
  } catch {
    return d.toISOString().slice(0, 19);
  }
}

// === Main entry point =======================================================

export interface HevySyncResult {
  workoutId: string;
  activityId: string;
  created: boolean; // true if we minted a manual activity rather than enriching an existing one
  // Cadence stamp outcome. `cadenceStamped` is true when the PUT went
  // through; `cadenceSkipped` names the reason it did not (off, already
  // stamped, no field on the athlete, or a stamp failure — the last of
  // which is logged, not thrown, because the activity itself is synced).
  cadenceStamped: boolean;
  cadenceSkipped?: string | null;
  // Native strength write outcome (always attempted, best-effort).
  nativeStrengthWritten: boolean;
  nativeStrengthSkipped?: string | null;
}

export interface HevySyncOptions {
  // Bound structured logger (built from the user id). When omitted the
  // sync builds one from userId, so every line carries the user.
  log?: Logger;
}

export async function syncHevyWorkoutToIntervals(
  env: Env,
  userId: string,
  workoutId: string,
  opts?: HevySyncOptions,
): Promise<HevySyncResult> {
  const log = opts?.log ?? createLogger(userId);
  const apiKey = await hevyApiKey(env, userId);
  const workout = await fetchHevyWorkout(apiKey, workoutId);

  const startUtcMs = Date.parse(workout.start_time);
  const endUtcMs = Date.parse(workout.end_time);
  if (!Number.isFinite(startUtcMs) || !Number.isFinite(endUtcMs)) {
    throw new Error(
      `Hevy workout ${workoutId}: unparseable start/end (${workout.start_time}, ${workout.end_time})`,
    );
  }
  const durationSec = Math.max(Math.floor((endUtcMs - startUtcMs) / 1000), 0);

  const getIntervalsToken = intervalsAccessTokenGetter(env, userId);
  const intervalsToken = await getIntervalsToken();

  // One profile fetch serves the create path (TZ for start_date_local)
  // and the Cadence stamp (weight for `bodyweight`).
  const profile = await getIntervalsAthleteProfile(intervalsToken, log);

  const extId = activityExternalId(workoutId);
  const title = workoutTitle(workout);
  const kgLifted = calculateKgLifted(workout);
  const sessionRpe = calculateSessionRpe(workout);
  const trainingLoad = calculateTrainingLoad(sessionRpe, durationSec);
  const description = renderDescription(workout, profile.imperial);

  // Widen the candidate list to ±1 day around the workout's UTC date:
  // Intervals's oldest/newest params filter by the athlete's LOCAL-calendar
  // date, while toISOString().slice(0,10) gives the UTC date. A workout
  // that straddles local midnight (e.g. 23:30 EDT lift → 03:30 UTC next
  // day) lands on a different row in each calendar, and a tight query
  // would miss the wearable's matching activity. ±1 day covers any
  // worldwide TZ offset (worst case UTC+14 at Kiritimati).
  const oldest = new Date(startUtcMs - 86400_000).toISOString().slice(0, 10);
  const newest = new Date(startUtcMs + 86400_000).toISOString().slice(0, 10);
  const activities = await listIntervalsActivities(intervalsToken, oldest, newest);

  let match = findMatchingActivity(activities, workout, extId, startUtcMs, durationSec);
  let created = false;

  if (!match) {
    const startLocal = utcMsToLocalNaive(startUtcMs, profile.timezone);
    const createBody: Record<string, unknown> = {
      start_date_local: startLocal,
      type: "WeightTraining",
      name: title,
      external_id: extId,
      moving_time: durationSec,
      elapsed_time: durationSec,
    };
    if (kgLifted != null) createBody.kg_lifted = kgLifted;
    if (sessionRpe != null) createBody.icu_rpe = sessionRpe;
    if (trainingLoad != null) createBody.icu_training_load = trainingLoad;
    match = await createIntervalsManualActivity(intervalsToken, createBody);
    created = true;
    log.info(
      "hevy/sync",
      { activityId: match.id, workoutId },
      "created Intervals activity (no prior match)",
    );
  }

  // ---- Activity payload: workout structure goes into description (the Notes
  //      section in Intervals' UI), alongside name + kg_lifted + icu_rpe +
  //      icu_training_load (only on activities we own — see below).

  const activityPayload: Record<string, unknown> = {
    name: title,
    external_id: extId,
    description,
  };
  if (kgLifted != null) activityPayload.kg_lifted = kgLifted;
  if (sessionRpe != null) activityPayload.icu_rpe = sessionRpe;
  // icu_training_load is gated on ownership: we only write it to activities
  // we created (external_id === our hevy-<id>). Wearable-paired matches —
  // a Garmin/Strava activity that happens to overlap the lift window — keep
  // their HR-derived HRSS, which is more accurate than our sRPE proxy.
  // Hevy's v1 API doesn't carry HR, so an activity we own is by definition
  // HR-less and benefits from the manual fill. This branch also handles
  // re-syncs after a Hevy edit: external_id stays stable across edits, so a
  // recomputed trainingLoad propagates to the existing activity.
  const isOurActivity = match.external_id === extId;
  if (trainingLoad != null && isOurActivity) {
    activityPayload.icu_training_load = trainingLoad;
  }
  // repairMojibake on the read side so Intervals's occasional Latin-1
  // round-trip of our emoji doesn't force a spurious re-PUT each sync.
  const currentDescription = repairMojibake(match.description ?? "");
  const needsActivityUpdate =
    match.name !== title
    || currentDescription.trim() !== description.trim()
    || match.external_id !== extId
    || (kgLifted != null && match.kg_lifted !== kgLifted)
    || (sessionRpe != null && match.icu_rpe !== sessionRpe)
    || (trainingLoad != null && isOurActivity && match.icu_training_load !== trainingLoad);
  if (needsActivityUpdate) {
    await updateIntervalsActivity(intervalsToken, match.id, activityPayload);
  }

  // ---- Cadence stamp (isolated, best-effort) ----
  // Renders the done sets from the Hevy workout and writes them to the
  // activity's CadenceStrength custom field, so Cadence renders the logged
  // sets. The stamp is deliberately NOT ownership-gated like
  // icu_training_load: the field is additive metadata (like the
  // description this sync already writes to any match), it overwrites no
  // HR-derived data, and the same time-window false-match risk already
  // applies to the description write. It rides its own PUT so an athlete
  // without the field gets a swallowed 422 instead of a failed sync, and
  // it is idempotent: an identical field value skips the PUT.
  let cadenceStamped = false;
  let cadenceSkipped: string | null = null;
  let nativeStrengthWritten = false;
  let nativeStrengthSkipped: string | null = null;
  const wantCadence = isCadenceSyncEnabled(
    await getUserSettings(env.OAUTH_KV, userId),
  );
  // Render the done sets once; both writes below consume it. The native
  // strength write is NOT gated on the Cadence setting: `strength` is
  // Intervals' own format (website, official connector, Cadence 1.3+),
  // so every Hevy sync writes it. The CadenceStrength custom-field stamp
  // stays gated until Cadence 1.3 is the App Store build and the stamp
  // can be deprecated.
  // bodyweight needs the athlete's weight: prefer the profile, fall
  // back to the matched activity's own icu_weight (the create path has
  // no match to read from, so the profile is the only source there).
  const weightKg = profile.weightKg ?? match.icu_weight ?? null;
  // Canonical Hevy → Cadence map (runtime fetch + KV cache + snapshot
  // fallback; never throws — see src/cadence-map.ts).
  const cadenceMap = await loadCadenceMap(env.OAUTH_KV, log);
  let done: ReturnType<typeof renderCadenceDoneFromWorkout> | null = null;
  try {
    done = renderCadenceDoneFromWorkout(workout, cadenceMap, weightKg);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log.info(
      "hevy/sync",
      { workoutId, activityId: match.id },
      `strength render failed: ${msg}`,
    );
    nativeStrengthSkipped = `render failed: ${msg.slice(0, 200)}`;
    cadenceSkipped = nativeStrengthSkipped;
  }
  if (done) {
    // Native strength (isolated, best-effort, idempotent against the
    // server-enriched stored value).
    try {
      const native = renderNativeStrength(done, workout);
      if (nativeStrengthEquals(match.strength, native)) {
        nativeStrengthSkipped = "already written (identical sets)";
      } else {
        await updateIntervalsActivity(intervalsToken, match.id, {
          strength: native,
        });
        nativeStrengthWritten = true;
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.info(
        "hevy/sync",
        { workoutId, activityId: match.id },
        `native strength write failed: ${msg}`,
      );
      nativeStrengthSkipped = `write failed: ${msg.slice(0, 200)}`;
    }
  }
  if (wantCadence && done) {
    const field = cadenceDoneField(done);
    if (match.CadenceStrength === field) {
      cadenceSkipped = "already stamped (identical JSON)";
    } else {
      try {
        await updateIntervalsActivity(intervalsToken, match.id, {
          CadenceStrength: field,
        });
        cadenceStamped = true;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.includes("Unknown custom field [CadenceStrength]")) {
          cadenceSkipped =
            "athlete has no CadenceStrength field — create it in Intervals (Settings → Custom fields) to enable Cadence rendering";
          log.info(
            "hevy/sync",
            { workoutId },
            "Cadence stamp skipped: athlete lacks the CadenceStrength field",
          );
        } else {
          // The activity itself is already synced; log and continue
          // rather than failing the whole sync over the enrichment.
          log.info(
            "hevy/sync",
            { workoutId, activityId: match.id },
            `Cadence stamp failed: ${msg}`,
          );
          cadenceSkipped = `stamp failed: ${msg.slice(0, 200)}`;
        }
      }
    }
  } else if (!wantCadence) {
    cadenceSkipped = "Cadence sync off in /settings";
  }

  return {
    workoutId,
    activityId: match.id,
    created,
    cadenceStamped,
    cadenceSkipped,
    nativeStrengthWritten,
    nativeStrengthSkipped,
  };
}
