// Hevy → Cadence strength format rendering.
//
// Cadence (wavio.co/cadence/strength-format, spec v1, Nov 18 2026) keeps
// strength workouts in intervals.icu with no server of its own:
//   - a PLANNED workout is a WeightTraining event (or library workout)
//     whose description carries the plan as JSON inside an HTML comment:
//     `<!-- cadence-strength: {...} -->`
//   - a FINISHED workout's sets live on the activity in the `CadenceStrength`
//     custom field, as a JSON string in the "done" shape.
// Cadence reads the LAST cadence-strength comment on an event and the
// CadenceStrength field on an activity. An id it doesn't know is shown by
// its `name`, without a how-to or alternatives — so an unmapped exercise
// degrades to name-only rendering, never a failure.
//
// This module is pure (imports only zod) so it unit-tests under node --test.
// It renders both shapes from Hevy data using a Hevy → Cadence map passed
// in by the caller (see the Map section), and validates what it emits
// against zod schemas mirroring the published JSON Schema
// (#/$defs/plan and #/$defs/done).
//
// Conventions (verified live Dec 3–4, 2026 on Jae's lifts):
//   - Hevy stores the COMBINED weight (both hands / the whole bar);
//     Cadence kg is PER IMPLEMENT. Renderer divides by `implements`
//     (Bench Press (Dumbbell) 31.75 kg total → 15.88 kg/hand, impl 2).
//     `implements` comes from the Cadence library entry for the mapped
//     exercise — Marvin checked the ambiguous ones against Hevy's
//     template pictures (kettlebell thruster/curl are two-bell, impl 2;
//     dumbbell kickback is the one-arm version, impl 1).
//   - `measure` comes from the Cadence library entry, never from a name
//     heuristic. When the Hevy sets carry weight but the matched entry is
//     bodyweight `reps`, the map already points at the weighted variant
//     (e.g. Bulgarian Split Squat → dumbbell variant).
//   - Timing keys are OPTIONAL in both shapes; Hevy has no per-set timing,
//     so none are emitted. RPE is dropped — Cadence sets carry none.
//   - `bodyweight` (done only) is included when a bodyweight set counted,
//     i.e. a set with no weight on a reps/time exercise.
//   - The map is keyed by Hevy exercise-template id (stable across
//     renames). Unknown ids (new Hevy templates, user customs) fall back
//     to a slug id + the Hevy title, with the measure inferred from the
//     sets — Cadence shows them by name.
//
// Map provenance: the first map was built Dec 4, 2026 by matching Hevy's
// 451 built-in templates against Cadence's library (426 mapped). On Dec 9,
// 2026 Marvin adopted it as the canonical mapping, published at
// wavio.co/exercises/mappings/hevy.json alongside exercises.json
// (CC BY-SA 4.0) and kept in step with the library — 438 mapped at
// format 1 / revision 1. WorkoutContext reads it from there at runtime
// (src/cadence-map.ts: KV cache + bundled snapshot fallback) instead of
// shipping its own copy.

import { z } from "zod";

// === Cadence JSON shapes (mirror #/$defs/plan and #/$defs/done) ============

export const CadenceMeasureSchema = z.enum([
  "weight_reps",
  "assisted_reps",
  "weighted_reps",
  "reps",
  "time",
  "weight_time",
  "distance_time",
  "weight_distance",
]);
export type CadenceMeasure = z.infer<typeof CadenceMeasureSchema>;

const CadenceExerciseRefSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
});

const CadenceSetSchema = z.object({
  type: z.enum(["warmup", "drop", "failure"]).optional(),
  reps: z.number().int().nonnegative().optional(),
  seconds: z.number().int().nonnegative().optional(),
  meters: z.number().nonnegative().optional(),
  kg: z.number().nonnegative().optional(),
});

const CadenceExerciseSchema = z.object({
  exercise: CadenceExerciseRefSchema,
  measure: CadenceMeasureSchema,
  per_side: z.boolean().optional(),
  implements: z.number().int().positive().optional(),
  rest: z.number().int().nonnegative().optional(),
  sets: z.array(CadenceSetSchema).min(1),
});

export const CadencePlanSchema = z.object({
  cadence: z.literal("strength"),
  v: z.literal(1),
  exercises: z.array(CadenceExerciseSchema).min(1),
});

export const CadenceDoneSchema = z.object({
  cadence: z.literal("strength"),
  v: z.literal(1),
  bodyweight: z.number().positive().optional(),
  exercises: z.array(CadenceExerciseSchema).min(1),
});

export type CadencePlan = z.infer<typeof CadencePlanSchema>;
export type CadenceDone = z.infer<typeof CadenceDoneSchema>;

// === Map ===================================================================
//
// The Hevy → Cadence map is canonical upstream now: Marvin Nazari (Cadence)
// publishes it at https://wavio.co/exercises/mappings/hevy.json (Hevy
// template id → Cadence exercise id), with name/measure/per_side/implements
// in https://wavio.co/exercises/exercises.json. This module stays pure:
// buildCadenceMap extracts the compact entry shape below from those two
// published files, and the renderers take the resulting map as a
// parameter. Loading (runtime fetch + KV cache + bundled snapshot
// fallback) lives in src/cadence-map.ts.
//
// One entry per Hevy built-in template id:
//   c — Cadence exercise id
//   m — measure (from the Cadence library entry)
//   t — Cadence library name (readability + miss-logging; the rendered
//       name is always the Hevy title from the routine/workout)
//   p — per_side (only when true)
//   i — implements (only when != 1)
// No entry = the template has no Cadence counterpart; the renderer falls
// back to name-only rendering (slug id + Hevy title, measure from sets).

export interface CadenceMapEntry {
  c: string;
  m: CadenceMeasure;
  t: string;
  p?: true;
  i?: number;
}

export type CadenceMap = Record<string, CadenceMapEntry>;

const MEASURE_SET = new Set<string>(CadenceMeasureSchema.options);

// Sanity floor: a well-formed map covers most of Hevy's 451 built-ins
// (438 at format 1 / revision 1). Anything far below that is a truncated
// or wrong file, and the caller should fall back rather than render with
// a mostly-empty map.
const MIN_MAP_ENTRIES = 100;

interface PublishedMapping {
  format?: unknown;
  exercises?: Record<string, { id?: unknown } | undefined>;
}

interface PublishedExercises {
  format?: unknown;
  revision?: unknown;
  exercises?: Array<{
    id?: unknown;
    name?: unknown;
    measure?: unknown;
    per_side?: unknown;
    implements?: unknown;
  }>;
}

// Extract the compact map from the two published files. Throws on a
// format mismatch or a malformed payload — the loader treats a throw as
// "fetch unusable" and falls back to cache/snapshot. Rows whose Cadence
// id is missing from exercises.json, or whose measure is not a Cadence
// measure, are skipped (the template renders name-only).
export function buildCadenceMap(
  mapping: unknown,
  exercises: unknown,
): { map: CadenceMap; exercisesRevision: number | null } {
  const m = mapping as PublishedMapping | null;
  const ex = exercises as PublishedExercises | null;
  if (!m || m.format !== 1 || !m.exercises || typeof m.exercises !== "object") {
    throw new Error("hevy.json: unexpected shape or format");
  }
  if (!ex || ex.format !== 1 || !Array.isArray(ex.exercises)) {
    throw new Error("exercises.json: unexpected shape or format");
  }
  const byId = new Map<string, NonNullable<PublishedExercises["exercises"]>[number]>();
  for (const e of ex.exercises) {
    if (e && typeof e.id === "string") byId.set(e.id, e);
  }
  const map: CadenceMap = {};
  for (const [hevyId, row] of Object.entries(m.exercises)) {
    const cadenceId = row?.id;
    if (typeof cadenceId !== "string" || !cadenceId) continue;
    const lib = byId.get(cadenceId);
    if (!lib) continue;
    if (typeof lib.measure !== "string" || !MEASURE_SET.has(lib.measure)) {
      continue;
    }
    const entry: CadenceMapEntry = {
      c: cadenceId,
      m: lib.measure as CadenceMeasure,
      t: typeof lib.name === "string" && lib.name ? lib.name : cadenceId,
    };
    if (lib.per_side === true) entry.p = true;
    if (
      typeof lib.implements === "number" &&
      Number.isInteger(lib.implements) &&
      lib.implements > 1
    ) {
      entry.i = lib.implements;
    }
    map[hevyId] = entry;
  }
  if (Object.keys(map).length < MIN_MAP_ENTRIES) {
    throw new Error(
      `hevy.json: only ${Object.keys(map).length} usable rows — refusing the map`,
    );
  }
  return {
    map,
    exercisesRevision:
      typeof ex.revision === "number" ? ex.revision : null,
  };
}

export function lookupCadenceEntry(
  map: CadenceMap,
  hevyTemplateId: string | null | undefined,
): CadenceMapEntry | undefined {
  if (!hevyTemplateId) return undefined;
  return map[hevyTemplateId];
}

// === Hevy input shapes (structural — callers pass their own types) =========

export interface CadenceHevySetInput {
  type?: string | null;
  weight_kg?: number | null;
  reps?: number | null;
  duration_seconds?: number | null;
  distance_meters?: number | null;
  rpe?: number | null;
}

export interface CadenceHevyExerciseInput {
  exercise_template_id?: string | null;
  title?: string | null;
  rest_seconds?: number | null;
  sets?: CadenceHevySetInput[] | null;
}

export interface CadenceHevyWorkoutInput {
  exercises?: CadenceHevyExerciseInput[] | null;
}

export interface CadenceRoutineExerciseInput {
  template_id: string;
  title: string;
  rest_seconds?: number | null;
  sets?: CadenceHevySetInput[] | null;
}

export interface CadenceRoutineInput {
  exercises?: CadenceRoutineExerciseInput[] | null;
}

// === Rendering ==============================================================

// Slug an unknown Hevy title into a stable Cadence id for name-only
// rendering. The spec says never to invent ids for the library — this id
// is deliberately NOT a library id, so Cadence shows the exercise by name.
export function slugifyHevyTitle(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "exercise"
  );
}

// Measure inferred from a set's fields, for exercises with no map entry.
// Mirrors the Hevy template types: weight+reps → weight_reps, weight+time
// → weight_time, weight+distance → weight_distance, distance+time →
// distance_time, time only → time, reps only → reps.
export function measureFromSets(
  sets: CadenceHevySetInput[],
): CadenceMeasure {
  let hasWeight = false;
  let hasReps = false;
  let hasSeconds = false;
  let hasMeters = false;
  for (const s of sets) {
    if (s.weight_kg != null && s.weight_kg > 0) hasWeight = true;
    if (s.reps != null) hasReps = true;
    if (s.duration_seconds != null) hasSeconds = true;
    if (s.distance_meters != null) hasMeters = true;
  }
  if (hasWeight && hasMeters) return "weight_distance";
  if (hasWeight && hasSeconds) return "weight_time";
  if (hasMeters && hasSeconds) return "distance_time";
  if (hasWeight && hasReps) return "weight_reps";
  if (hasSeconds) return "time";
  return "reps";
}

function hevySetType(t: string | null | undefined):
  | "warmup"
  | "drop"
  | "failure"
  | undefined {
  switch ((t ?? "normal").toLowerCase()) {
    case "warmup":
      return "warmup";
    case "dropset":
      return "drop";
    case "failure":
      return "failure";
    default:
      return undefined;
  }
}

// One Hevy set → one Cadence set. kg is per implement: the Hevy weight
// (combined total) divided by the entry's implements. Reps/seconds/meters
// pass through; RPE is dropped (Cadence sets carry none).
function renderSet(
  s: CadenceHevySetInput,
  implCount: number | undefined,
): z.infer<typeof CadenceSetSchema> {
  const out: z.infer<typeof CadenceSetSchema> = {};
  const t = hevySetType(s.type);
  if (t) out.type = t;
  if (s.reps != null) out.reps = s.reps;
  if (s.duration_seconds != null) out.seconds = s.duration_seconds;
  if (s.distance_meters != null) out.meters = s.distance_meters;
  if (s.weight_kg != null && s.weight_kg > 0) {
    const per = implCount && implCount > 1 ? s.weight_kg / implCount : s.weight_kg;
    // toFixed(2) (not Math.round): 13.61/2 stores as 6.80499… in binary,
    // so it rounds to 6.8 — the same value the Dec 4 probe rendered and
    // Jae verified in Cadence (6.81 would be the Math.round artifact).
    out.kg = Number(per.toFixed(2));
  }
  return out;
}

interface RenderedExercise {
  exercise: { id: string; name: string };
  measure: CadenceMeasure;
  per_side?: true;
  implements?: number;
  rest?: number;
  sets: z.infer<typeof CadenceSetSchema>[];
}

function renderExercise(
  map: CadenceMap,
  title: string,
  templateId: string | null | undefined,
  sets: CadenceHevySetInput[],
  restSeconds: number | null | undefined,
): RenderedExercise {
  const entry = lookupCadenceEntry(map, templateId);
  const cleanTitle = (title || "Exercise").trim() || "Exercise";
  if (entry) {
    const out: RenderedExercise = {
      exercise: { id: entry.c, name: cleanTitle },
      measure: entry.m,
      sets: sets.map((s) => renderSet(s, entry.i)),
    };
    if (entry.p) out.per_side = true;
    if (entry.i) out.implements = entry.i;
    if (restSeconds != null && restSeconds > 0) out.rest = restSeconds;
    return out;
  }
  // Name-only fallback: slug id + Hevy title, measure from the sets.
  return {
    exercise: { id: slugifyHevyTitle(cleanTitle), name: cleanTitle },
    measure: measureFromSets(sets),
    sets: sets.map((s) => renderSet(s, undefined)),
    ...(restSeconds != null && restSeconds > 0 ? { rest: restSeconds } : {}),
  };
}

// Render a Hevy routine (prescription) as a Cadence PLAN — the shape that
// goes in the `<!-- cadence-strength: -->` comment on a planned event.
// Throws on an empty routine or a schema violation (internal error — the
// map and renderer should never emit an invalid plan).
export function renderCadencePlanFromRoutine(
  routine: CadenceRoutineInput,
  map: CadenceMap,
): CadencePlan {
  const exercises = (routine.exercises ?? [])
    .filter((ex) => (ex.sets ?? []).length > 0)
    .map((ex) =>
      renderExercise(map, ex.title, ex.template_id, ex.sets ?? [], ex.rest_seconds),
    );
  const parsed = CadencePlanSchema.safeParse({
    cadence: "strength",
    v: 1,
    exercises,
  });
  if (!parsed.success) {
    throw new Error(
      `Cadence plan render failed validation: ${parsed.error.issues
        .map((i) => `${i.path.join(".")}: ${i.message}`)
        .join("; ")}`,
    );
  }
  return parsed.data;
}

// Render a Hevy workout (logged sets) as a Cadence DONE object — the shape
// that goes in the activity's `CadenceStrength` custom field.
// `athleteWeightKg` (the athlete's current weight in kg) is included as
// `bodyweight` when a bodyweight set counted. Throws on an empty workout
// or a schema violation.
export function renderCadenceDoneFromWorkout(
  workout: CadenceHevyWorkoutInput,
  map: CadenceMap,
  athleteWeightKg?: number | null,
): CadenceDone {
  const rendered: RenderedExercise[] = [];
  let hasBodyweightSet = false;
  for (const ex of workout.exercises ?? []) {
    const sets = ex.sets ?? [];
    if (sets.length === 0) continue;
    const r = renderExercise(
      map,
      ex.title ?? "Exercise",
      ex.exercise_template_id ?? null,
      sets,
      null,
    );
    rendered.push(r);
    // A bodyweight set counted when a set carries no weight on a
    // bodyweight measure (reps/time) — e.g. Jump Squat, Box Jump.
    if (
      (r.measure === "reps" || r.measure === "time") &&
      sets.some((s) => s.weight_kg == null || s.weight_kg <= 0)
    ) {
      hasBodyweightSet = true;
    }
  }
  const parsed = CadenceDoneSchema.safeParse({
    cadence: "strength",
    v: 1,
    ...(hasBodyweightSet && athleteWeightKg ? { bodyweight: athleteWeightKg } : {}),
    exercises: rendered,
  });
  if (!parsed.success) {
    throw new Error(
      `Cadence done render failed validation: ${parsed.error.issues
        .map((i) => `${i.path.join(".")}: ${i.message}`)
        .join("; ")}`,
    );
  }
  return parsed.data;
}

// === Comment / field serialization ==========================================

// The plan JSON as a one-line HTML comment for an event description.
// `<`/`>` are escaped as \u003c/\u003e (the spec's rule — the JSON lives
// inside a comment) and `--` as `-\u002d`, so names containing it can't
// break the comment. JSON.parse restores the exact strings.
export function cadencePlanComment(plan: CadencePlan): string {
  const json = JSON.stringify(plan)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/--/g, "-\\u002d");
  if (json.includes("--")) {
    throw new Error(
      "Cadence plan JSON cannot be stored in a comment: it contains '--'.",
    );
  }
  return `<!-- cadence-strength: ${json} -->`;
}

// The done JSON as the one-line string for the activity's CadenceStrength
// custom field. No comment escaping needed — it is stored as a plain
// JSON string value.
export function cadenceDoneField(done: CadenceDone): string {
  return JSON.stringify(done);
}

// === Intervals native strength format =======================================
//
// Since Dec 2026 intervals.icu stores strength sets natively on the
// activity's `strength` field (David's backend fields, exercise library
// from Cadence): {exercises: [{id, name, measure, category, muscles,
// secondary, sets, implements?}]}. The server enriches category/muscles/
// secondary from the exercise id on write and computes kg_lifted
// (warm-ups count, implements multiply). Verified live Dec 13, 2026:
// PUT {strength} on an activity stores it enriched; {exercises: []}
// clears it (null is a no-op, per PUT semantics); kg_lifted goes stale
// on clear. Native sets also carry per-set `rpe`, which the Cadence
// custom-field format drops — so the native render merges Hevy RPE back
// in by exercise/set index.

export const NativeStrengthSetSchema = CadenceSetSchema.extend({
  rpe: z.number().min(0).max(10).optional(),
});

export const NativeStrengthExerciseSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  measure: CadenceMeasureSchema,
  category: z.string().optional(),
  muscles: z.array(z.string()).optional(),
  secondary: z.array(z.string()).optional(),
  per_side: z.boolean().optional(),
  implements: z.number().int().positive().optional(),
  rest: z.number().int().nonnegative().optional(),
  sets: z.array(NativeStrengthSetSchema).min(1),
});

export const NativeStrengthSchema = z.object({
  exercises: z.array(NativeStrengthExerciseSchema).min(1),
});

export type NativeStrength = z.infer<typeof NativeStrengthSchema>;

// Flatten a rendered Cadence done object into the native shape, merging
// per-set RPE from the Hevy workout (index-aligned: the done renderer
// keeps exercise/set order, skipping only empty exercises — the same
// filter is applied here).
export function renderNativeStrength(
  done: CadenceDone,
  workout: CadenceHevyWorkoutInput,
): NativeStrength {
  const hevyExercises = (workout.exercises ?? []).filter(
    (ex) => (ex.sets ?? []).length > 0,
  );
  const exercises = done.exercises.map((ex, i) => {
    const hevySets = hevyExercises[i]?.sets ?? [];
    return {
      id: ex.exercise.id,
      name: ex.exercise.name,
      measure: ex.measure,
      ...(ex.per_side ? { per_side: ex.per_side } : {}),
      ...(ex.implements ? { implements: ex.implements } : {}),
      ...(ex.rest != null ? { rest: ex.rest } : {}),
      sets: ex.sets.map((s, j) => {
        const rpe = hevySets[j]?.rpe;
        return {
          ...s,
          ...(typeof rpe === "number" && rpe > 0 ? { rpe } : {}),
        };
      }),
    };
  });
  const parsed = NativeStrengthSchema.safeParse({ exercises });
  if (!parsed.success) {
    throw new Error(
      `Native strength render failed validation: ${parsed.error.issues
        .map((i) => `${i.path.join(".")}: ${i.message}`)
        .join("; ")}`,
    );
  }
  return parsed.data;
}

// Idempotency check for the native write: compare the activity's stored
// strength (server-enriched with category/muscles/secondary) against a
// fresh render, ignoring the enriched fields and key order.
export function nativeStrengthEquals(
  existing: unknown,
  rendered: NativeStrength,
): boolean {
  const parsed = NativeStrengthSchema.safeParse(existing);
  if (!parsed.success) return false;
  const strip = (s: NativeStrength) =>
    s.exercises.map((ex) => ({
      id: ex.id,
      name: ex.name,
      measure: ex.measure,
      per_side: ex.per_side ?? null,
      implements: ex.implements ?? null,
      rest: ex.rest ?? null,
      sets: ex.sets.map((set) => ({
        type: set.type ?? null,
        reps: set.reps ?? null,
        seconds: set.seconds ?? null,
        meters: set.meters ?? null,
        kg: set.kg ?? null,
        rpe: set.rpe ?? null,
      })),
    }));
  return JSON.stringify(strip(parsed.data)) === JSON.stringify(strip(rendered));
}

// Does the athlete's custom-item list carry the CadenceStrength activity
// field? The field is Cadence's own marker that the athlete is a Cadence
// user — Cadence creates it the first time it saves done strength sets.
// Takes the parsed GET /athlete/{id}/custom-item response (an array);
// anything else is "no field", never an error. Both the item type and the
// code must match — a chart or zone set named CadenceStrength is not the
// field.
export function hasCadenceStrengthField(items: unknown): boolean {
  if (!Array.isArray(items)) return false;
  return items.some((item) => {
    if (typeof item !== "object" || item === null) return false;
    const rec = item as Record<string, unknown>;
    if (rec["type"] !== "ACTIVITY_FIELD") return false;
    const content = rec["content"];
    if (typeof content !== "object" || content === null) return false;
    return (content as Record<string, unknown>)["code"] === "CadenceStrength";
  });
}

// Extract the Cadence plan from an event description, if one is present.
// Cadence reads the LAST cadence-strength comment; so do we.
export function extractCadencePlan(
  description: string | null | undefined,
): CadencePlan | null {
  if (!description) return null;
  // Last comment first (Cadence's rule); within it, longest close
  // candidate first so legacy unescaped '-->' inside strings still parses.
  const starts = [...description.matchAll(/<!--\s*cadence-strength:\s*/g)];
  for (const m of starts.reverse()) {
    const jsonStart = (m.index as number) + m[0].length;
    const ends: number[] = [];
    for (
      let i = description.indexOf("-->", jsonStart);
      i !== -1;
      i = description.indexOf("-->", i + 1)
    ) {
      ends.push(i);
    }
    for (const end of ends.reverse()) {
      try {
        const parsed = CadencePlanSchema.safeParse(
          JSON.parse(description.slice(jsonStart, end).trim()),
        );
        if (parsed.success) return parsed.data;
      } catch {
        // Not this candidate — try the next-shorter one.
      }
    }
  }
  return null;
}

// === Exercise search + name-based plan authoring ============================
//
// Callers authoring a Cadence plan without Hevy shouldn't need Cadence
// exercise ids: the map already carries id/name/measure/per_side/
// implements per exercise. These helpers expose it for search and for
// resolving name-only plan exercises server-side (Jan 1, 2027). Map data
// is Wavio's (CC BY-SA 4.0) — see the header.

export interface CadenceExerciseInfo {
  id: string;
  name: string;
  measure: CadenceMeasure;
  per_side?: true;
  implements?: number;
}

// One info record per distinct Cadence exercise id (the map is keyed by
// Hevy template id; several templates can land on one Cadence exercise).
export function cadenceExerciseCatalog(map: CadenceMap): CadenceExerciseInfo[] {
  const byId = new Map<string, CadenceExerciseInfo>();
  for (const entry of Object.values(map)) {
    if (byId.has(entry.c)) continue;
    byId.set(entry.c, {
      id: entry.c,
      name: entry.t,
      measure: entry.m,
      ...(entry.p ? { per_side: true as const } : {}),
      ...(entry.i !== undefined && entry.i !== 1
        ? { implements: entry.i }
        : {}),
    });
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function normalizeExerciseName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

// Ranked search over the catalog: exact name, then prefix, then
// substring (all on normalized names), alphabetical within a rank.
// An empty query returns the catalog head (browse mode).
export function searchCadenceExercises(
  map: CadenceMap,
  query: string,
  limit = 20,
): CadenceExerciseInfo[] {
  const catalog = cadenceExerciseCatalog(map);
  const q = normalizeExerciseName(query);
  if (!q) return catalog.slice(0, limit);
  const rank = (info: CadenceExerciseInfo): number => {
    const n = normalizeExerciseName(info.name);
    if (n === q) return 0;
    if (n.startsWith(q)) return 1;
    if (n.includes(q)) return 2;
    // Token overlap: every query token appears in the name.
    const tokens = q.split(" ");
    if (tokens.every((t) => n.includes(t))) return 3;
    return -1;
  };
  return catalog
    .map((info) => ({ info, r: rank(info) }))
    .filter((x) => x.r >= 0)
    .sort((a, b) => a.r - b.r || a.info.name.localeCompare(b.info.name))
    .slice(0, limit)
    .map((x) => x.info);
}

// Loose plan input for authoring: each exercise may be name-only
// ({name, sets} or {exercise: {name}, sets}); id/measure/per_side/
// implements are filled from the map when omitted. Fully specified
// exercises (id + measure) pass through untouched, so plans copied
// from a previous event keep working even for unmapped/custom ids.
const CadencePlanExerciseInputSchema = z.object({
  exercise: z
    .object({
      id: z.string().min(1).optional(),
      name: z.string().min(1),
    })
    .optional(),
  name: z.string().min(1).optional(),
  measure: CadenceMeasureSchema.optional(),
  per_side: z.boolean().optional(),
  implements: z.number().int().positive().optional(),
  rest: z.number().int().nonnegative().optional(),
  sets: z.array(CadenceSetSchema).min(1),
});

export const CadencePlanInputSchema = z.object({
  cadence: z.literal("strength"),
  v: z.literal(1),
  exercises: z.array(CadencePlanExerciseInputSchema).min(1),
});
export type CadencePlanInput = z.infer<typeof CadencePlanInputSchema>;

export interface CadenceNameResolutionError {
  index: number;
  name: string;
  problem: "unknown" | "ambiguous";
  candidates: CadenceExerciseInfo[];
}

// Resolve a loose plan input into a strict CadencePlan. Returns the
// plan, or per-exercise errors with closest candidates so the caller
// can self-correct. Explicit id/measure/per_side/implements always win
// over map values; the map only fills gaps.
export function resolveCadencePlanInput(
  input: CadencePlanInput,
  map: CadenceMap,
): { plan: CadencePlan } | { errors: CadenceNameResolutionError[] } {
  const catalog = cadenceExerciseCatalog(map);
  const byId = new Map(catalog.map((info) => [info.id, info]));
  const errors: CadenceNameResolutionError[] = [];
  const exercises: CadencePlan["exercises"] = [];

  input.exercises.forEach((ex, index) => {
    const name = ex.exercise?.name ?? ex.name ?? "";
    let info: CadenceExerciseInfo | undefined;
    if (ex.exercise?.id) {
      info = byId.get(ex.exercise.id);
    } else {
      const q = normalizeExerciseName(name);
      const exact = catalog.filter(
        (c) => normalizeExerciseName(c.name) === q,
      );
      if (exact.length === 1) {
        info = exact[0];
      } else {
        errors.push({
          index,
          name,
          problem: exact.length > 1 ? "ambiguous" : "unknown",
          candidates:
            exact.length > 1 ? exact : searchCadenceExercises(map, name, 5),
        });
        return;
      }
    }
    const id = ex.exercise?.id ?? info?.id;
    const measure = ex.measure ?? info?.measure;
    if (!id || !measure) {
      errors.push({
        index,
        name,
        problem: "unknown",
        candidates: searchCadenceExercises(map, name, 5),
      });
      return;
    }
    exercises.push({
      exercise: { id, name: name || info?.name || id },
      measure,
      ...((ex.per_side ?? info?.per_side)
        ? { per_side: true as const }
        : {}),
      ...((ex.implements ?? info?.implements) !== undefined
        ? { implements: ex.implements ?? info?.implements }
        : {}),
      ...(ex.rest !== undefined ? { rest: ex.rest } : {}),
      sets: ex.sets,
    });
  });

  if (errors.length > 0) return { errors };
  const parsed = CadencePlanSchema.safeParse({
    cadence: "strength",
    v: 1,
    exercises,
  });
  if (!parsed.success) {
    return {
      errors: [
        {
          index: -1,
          name: "",
          problem: "unknown",
          candidates: [],
        },
      ],
    };
  }
  return { plan: parsed.data };
}

// Replace (or, with plan=null, remove) the cadence-strength comment in
// an event description, preserving all other prose and comments.
// Every cadence-strength comment is stripped — Cadence reads the last
// one, so leaving a stale earlier comment would be a trap if the new
// one were later removed. Legacy unescaped comments whose JSON
// contains '-->' are stripped by the same longest-parseable-span rule
// extractCadencePlan uses.
export function withCadencePlanComment(
  description: string | null | undefined,
  plan: CadencePlan | null,
): string {
  let text = description ?? "";
  for (;;) {
    const m = /<!--\s*cadence-strength:\s*/.exec(text);
    if (!m) break;
    const jsonStart = m.index + m[0].length;
    const ends: number[] = [];
    for (
      let i = text.indexOf("-->", jsonStart);
      i !== -1;
      i = text.indexOf("-->", i + 1)
    ) {
      ends.push(i);
    }
    if (ends.length === 0) {
      // Unterminated comment: drop from its start to end of text.
      text = text.slice(0, m.index);
      break;
    }
    let spanEnd = ends[0] + 3;
    for (const end of [...ends].reverse()) {
      try {
        const parsed = CadencePlanSchema.safeParse(
          JSON.parse(text.slice(jsonStart, end).trim()),
        );
        if (parsed.success) {
          spanEnd = end + 3;
          break;
        }
      } catch {
        // Not this candidate — try the next-shorter one.
      }
    }
    text = text.slice(0, m.index) + text.slice(spanEnd);
  }
  const base = text.replace(/\n{3,}/g, "\n\n").trim();
  if (!plan) return base;
  const comment = cadencePlanComment(plan);
  return base ? `${base}\n\n${comment}` : comment;
}
