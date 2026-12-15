// RPE-derived training load for strength activities.
//
// Intervals.icu does not auto-fill icu_training_load for WeightTraining
// without HR/power streams — including activities from its own native
// Hevy integration (verified Dec 15, 2026: source HEVY, load null) and
// Cadence-logged lifts. This module holds the shared math (Foster sRPE)
// used both by the Hevy → Intervals sync at create time and by the
// webhook automation that backfills load on activities other sources
// created. One copy, so the two paths can never diverge.
//
// Pure module (no imports) so it unit-tests under node --test.

// Structural set shape shared by Hevy workouts (exercises[].sets[] with
// weight_kg/reps/rpe/type) and Intervals native strength
// (strength.exercises[].sets[] with kg/reps/rpe/type). Only type + rpe
// are read here.
export interface RpeSetInput {
  type?: string | null;
  rpe?: number | null;
}

export interface RpeExerciseInput {
  sets?: RpeSetInput[] | null;
}

// Average RPE across non-warmup sets, rounded to int. Returns null when
// no working set has RPE logged — leaves Intervals's icu_rpe empty
// rather than fabricating a 0. Warmups are excluded so a casual "rpe 2"
// tag on an empty bar doesn't drag the session average down. Sets
// without RPE are excluded from the mean, never counted as 0.
export function calculateSessionRpe(
  exercises: RpeExerciseInput[] | null | undefined,
): number | null {
  let sum = 0;
  let count = 0;
  for (const ex of exercises ?? []) {
    for (const s of ex.sets ?? []) {
      const setType = (s.type ?? "normal").toLowerCase();
      if (setType === "warmup") continue;
      if (typeof s.rpe !== "number" || !(s.rpe > 0)) continue;
      sum += s.rpe;
      count++;
    }
  }
  if (count === 0) return null;
  return Math.round(sum / count);
}

// Foster sRPE → Intervals TSS-equivalent. Formula: icu_rpe (1-10) ×
// duration (minutes) / 10. Lands strength sessions on the same
// fitness/fatigue curve as HR/power-based activities — e.g. 60min @
// RPE 10 = 60 TL, comparable to a TSS-60 ride. Returns null when either
// input is missing so the field stays empty rather than zero.
export function calculateTrainingLoad(
  sessionRpe: number | null,
  durationSec: number,
): number | null {
  if (sessionRpe == null) return null;
  if (!(durationSec > 0)) return null;
  return Math.round((sessionRpe * (durationSec / 60)) / 10);
}

// Extract exercises from an activity's native `strength` field
// ({exercises: [{sets: [{type?, rpe?, ...}]}]}). Deliberately lenient:
// the server enriches this field and its exact shape is Intervals'
// business — anything that isn't an exercises array of set arrays
// yields null. Note the CadenceStrength custom field is NOT a source:
// the Cadence format drops per-set RPE (see cadence-strength.ts), so a
// Cadence-logged lift only gets a load when native strength with RPE
// is also present on the activity.
export function nativeStrengthExercises(
  strength: unknown,
): RpeExerciseInput[] | null {
  if (typeof strength !== "object" || strength === null) return null;
  const exercises = (strength as Record<string, unknown>).exercises;
  if (!Array.isArray(exercises)) return null;
  const out: RpeExerciseInput[] = [];
  for (const ex of exercises) {
    if (typeof ex !== "object" || ex === null) continue;
    const sets = (ex as Record<string, unknown>).sets;
    if (!Array.isArray(sets)) continue;
    out.push({
      sets: sets
        .filter((s): s is Record<string, unknown> =>
          typeof s === "object" && s !== null)
        .map((s) => ({
          type: typeof s.type === "string" ? s.type : null,
          rpe: typeof s.rpe === "number" ? s.rpe : null,
        })),
    });
  }
  return out.length > 0 ? out : null;
}

export interface StrengthLoadInputs {
  durationSec: number;
  meanRpe: number;
  setsCounted: number;
  setsExcluded: number;
}

export type StrengthLoadDecision =
  | {
      status: "set";
      sessionRpe: number;
      trainingLoad: number;
      inputs: StrengthLoadInputs;
      previousLoad: number | null;
    }
  | {
      status: "skip";
      reason:
        | "not_weight_training"
        | "load_already_set"
        | "no_strength_data"
        | "no_rpe"
        | "no_duration";
    };

// Guard + compute for the webhook backfill. Only WeightTraining, only
// when icu_training_load is null (never overwrite a load Intervals, the
// user, or our own Hevy sync set — that null check is also the
// idempotency marker: once set, re-fired UPDATED events skip), only
// when native strength carries ≥1 non-warmup RPE set, duration > 0.
// Duration is moving_time, falling back to elapsed_time.
export function decideStrengthLoad(
  activity: Record<string, unknown>,
  // Manual tool only: explicit overwrite of an existing load. The
  // webhook automation never passes this.
  opts?: { force?: boolean },
): StrengthLoadDecision {
  if (activity.type !== "WeightTraining") {
    return { status: "skip", reason: "not_weight_training" };
  }
  const previousLoad =
    typeof activity.icu_training_load === "number"
      ? activity.icu_training_load
      : null;
  if (activity.icu_training_load != null && !opts?.force) {
    return { status: "skip", reason: "load_already_set" };
  }
  const exercises = nativeStrengthExercises(activity.strength);
  if (!exercises) return { status: "skip", reason: "no_strength_data" };
  const sessionRpe = calculateSessionRpe(exercises);
  if (sessionRpe == null) return { status: "skip", reason: "no_rpe" };
  const durationSec =
    typeof activity.moving_time === "number" && activity.moving_time > 0
      ? activity.moving_time
      : typeof activity.elapsed_time === "number"
        ? activity.elapsed_time
        : 0;
  const trainingLoad = calculateTrainingLoad(sessionRpe, durationSec);
  if (trainingLoad == null) return { status: "skip", reason: "no_duration" };
  let setsCounted = 0;
  let setsExcluded = 0;
  let rpeSum = 0;
  for (const ex of exercises) {
    for (const set of ex.sets ?? []) {
      const counted =
        (set.type ?? "normal").toLowerCase() !== "warmup" &&
        typeof set.rpe === "number" &&
        set.rpe > 0;
      if (counted) {
        setsCounted++;
        rpeSum += set.rpe as number;
      } else {
        setsExcluded++;
      }
    }
  }
  return {
    status: "set",
    sessionRpe,
    trainingLoad,
    previousLoad,
    inputs: {
      durationSec,
      meanRpe: Math.round((rpeSum / setsCounted) * 100) / 100,
      setsCounted,
      setsExcluded,
    },
  };
}
