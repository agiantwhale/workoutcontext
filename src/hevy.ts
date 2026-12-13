import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ok } from "./util.js";
import { parseHevyResponseBody } from "./hevy-response.js";

const HEVY_BASE = "https://api.hevyapp.com/v1";

const PageShape = {
  page: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(10).default(10),
};

const SetSchema = z.object({
  type: z.enum(["normal", "warmup", "dropset", "failure"]).default("normal").describe("Type ramp-up sets 'warmup': sets typed 'normal' count as working volume in Hevy analytics."),
  weight_kg: z.number().nullable().optional(),
  reps: z.number().int().nullable().optional(),
  distance_meters: z.number().nullable().optional(),
  duration_seconds: z.number().int().nullable().optional(),
  // Hevy's RPE is a fixed ladder, not a free number — anything else 400s.
  rpe: z
    .union([
      z.literal(6),
      z.literal(7),
      z.literal(7.5),
      z.literal(8),
      z.literal(8.5),
      z.literal(9),
      z.literal(9.5),
      z.literal(10),
    ])
    .nullable()
    .optional()
    .describe("Logged RPE, Hevy's ladder only: 6, 7, 7.5, 8, 8.5, 9, 9.5, 10."),
});

const WorkoutExerciseSchema = z.object({
  exercise_template_id: z.string().describe("Look up via hevy_list_exercise_templates: IDs are stable. Don't guess."),
  superset_id: z.number().int().nullable().optional(),
  notes: z.string().optional(),
  sets: z.array(SetSchema),
});

// Hevy's routine endpoints reject unknown set keys (400 "Unrecognized
// key(s) in object: 'rpe'", prod Dec 13, 2026) — routines carry no RPE;
// only logged workouts do. Omitting rpe here makes zod strip it from
// routine payloads instead of forwarding it to a 400.
const RoutineSetSchema = SetSchema.omit({ rpe: true }).extend({
  rep_range: z
    .object({
      start: z.number().int().min(1),
      end: z.number().int().min(1),
    })
    .nullable()
    .optional()
    .describe("Target rep range {start, end}. Use instead of reps, not both."),
});

const RoutineExerciseSchema = z.object({
  exercise_template_id: z.string().describe("Look up via hevy_list_exercise_templates: IDs are stable. Don't guess."),
  superset_id: z.number().int().nullable().optional(),
  rest_seconds: z.number().int().nullable().optional(),
  notes: z.string().nullable().optional(),
  sets: z
    .array(RoutineSetSchema)
    .describe("Prescribed sets. Routines carry no RPE (Hevy rejects it); put target RPE in notes instead."),
});

const ExerciseTypeEnum = z.enum([
  "weight_reps",
  "reps_only",
  "bodyweight_reps",
  "bodyweight_assisted_reps",
  "duration",
  "weight_duration",
  "distance_duration",
  "short_distance_weight",
]);

const EquipmentEnum = z.enum([
  "none",
  "barbell",
  "dumbbell",
  "kettlebell",
  "machine",
  "plate",
  "resistance_band",
  "suspension",
  "other",
]);

const MuscleGroupEnum = z.enum([
  "abdominals",
  "shoulders",
  "biceps",
  "triceps",
  "forearms",
  "quadriceps",
  "hamstrings",
  "calves",
  "glutes",
  "abductors",
  "adductors",
  "lats",
  "upper_back",
  "traps",
  "lower_back",
  "chest",
  "cardio",
  "neck",
  "full_body",
  "other",
]);

const BodyMeasurementFields = {
  weight_kg: z.number().nullable().optional(),
  lean_mass_kg: z.number().nullable().optional(),
  fat_percent: z.number().nullable().optional(),
  neck_cm: z.number().nullable().optional(),
  shoulder_cm: z.number().nullable().optional(),
  chest_cm: z.number().nullable().optional(),
  left_bicep_cm: z.number().nullable().optional(),
  right_bicep_cm: z.number().nullable().optional(),
  left_forearm_cm: z.number().nullable().optional(),
  right_forearm_cm: z.number().nullable().optional(),
  abdomen: z.number().nullable().optional(),
  waist: z.number().nullable().optional(),
  hips: z.number().nullable().optional(),
  left_thigh_cm: z.number().nullable().optional(),
  right_thigh_cm: z.number().nullable().optional(),
  left_calf_cm: z.number().nullable().optional(),
  right_calf_cm: z.number().nullable().optional(),
  notes: z.string().nullable().optional(),
};

// Hevy stores a single `weight_kg` per set with no enforced convention for
// dual-implement movements (DB bench, DB row, DB curl, lateral raise, etc.).
// Some users log per-implement (weight of one dumbbell); others log the
// combined total of both. The numerical entry is identical for the user
// either way, but human-readable labels ("X lb per hand" vs "X lb combined")
// are inverses of each other — guessing wrong silently halves or doubles the
// prescribed load in downstream artifacts (calendar events, playbook notes,
// chat). The note below is appended to every tool description that reads or
// writes weights so the assistant is reminded to confirm convention before
// labeling.
const DB_WEIGHT_CONVENTION_NOTE =
  " INTERNAL UNITS: Hevy stores weights in kg internally regardless of the user's display units. Always send kg values via the API (lb × 0.453592 = kg). Match this precision to keep displayed lb values clean." +
  " Dumbbell-weight convention: Hevy's weight_kg field is a single number with no enforced meaning for two-dumbbell exercises — different users log either per-dumbbell (one hand) or combined total (both summed). The raw number is the same either way, but any human-readable label you produce ('X lb per hand', 'X lb in each hand', 'X lb combined', 'X lb total') is convention-specific and will be wrong by 2× if you guess. Before writing such labels into Intervals descriptions, routine notes, playbook tables, or chat, confirm the user's convention (ask, or infer from prior logged sets they've narrated) — do not default to the standard lifting-app per-hand convention.";

export function registerHevyTools(
  server: McpServer,
  getApiKey: () => Promise<string>,
) {
  async function hevyFetch(
    path: string,
    init: RequestInit = {},
  ): Promise<unknown> {
    const headers = new Headers(init.headers);
    headers.set("api-key", await getApiKey());
    headers.set("Accept", "application/json");
    if (init.body) headers.set("Content-Type", "application/json");

    const res = await fetch(`${HEVY_BASE}${path}`, { ...init, headers });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Hevy ${init.method ?? "GET"} ${path} → ${res.status}: ${text}`);
    }
    return parseHevyResponseBody(text);
  }

  // === User ===
  server.tool(
    "hevy_user_info",
    "Get the authenticated Hevy user's profile info.",
    {},
    async () => ok(await hevyFetch("/user/info")),
  );

  // === Workouts ===
  server.tool(
    "hevy_list_workouts",
    "List the authenticated user's Hevy workouts (paginated, newest first). " +
      "Hevy is the canonical record for completed strength sessions; consult this (or hevy_get_exercise_history for per-exercise depth) when you need recent training context for strength.",
    PageShape,
    async ({ page, pageSize }) =>
      ok(await hevyFetch(`/workouts?page=${page}&pageSize=${pageSize}`)),
  );

  server.tool(
    "hevy_workout_count",
    "Total number of workouts logged by the authenticated user.",
    {},
    async () => ok(await hevyFetch("/workouts/count")),
  );

  server.tool(
    "hevy_workout_events",
    "List workout updates and deletes since a given timestamp — for incremental sync. Returns newest first.",
    {
      since: z
        .string()
        .describe("ISO-8601 datetime; only events at or after this time are returned"),
      page: z.number().int().min(1).default(1),
      pageSize: z.number().int().min(1).max(10).default(10),
    },
    async ({ since, page, pageSize }) =>
      ok(
        await hevyFetch(`/workouts/events?since=${encodeURIComponent(since)}&page=${page}&pageSize=${pageSize}`,
        ),
      ),
  );

  server.tool(
    "hevy_get_workout",
    "Fetch a single logged Hevy workout by id, with exercises, sets, weights (kg), reps and per-set RPE where recorded. This is a completed session; the reusable template it may have come from is a routine (hevy_get_routine). Hevy exposes no heart-rate data.",
    { workoutId: z.string().min(1) },
    async ({ workoutId }) =>
      ok(await hevyFetch(`/workouts/${encodeURIComponent(workoutId)}`)),
  );

  const WorkoutInputShape = {
    title: z.string().min(1),
    description: z.string().nullable().optional(),
    start_time: z.string().describe("ISO-8601 datetime"),
    end_time: z.string().describe("ISO-8601 datetime"),
    is_private: z.boolean().default(false),
    exercises: z.array(WorkoutExerciseSchema).min(1),
  };

  server.tool(
    "hevy_create_workout",
    "Log a new completed workout in Hevy. " +
      "RPE: encourage the athlete to log RPE (1-10) on every working set. When Hevy → Intervals.icu sync is enabled, the sync computes icu_training_load from session RPE (Foster sRPE × minutes ÷ 10) so strength lands on the same fitness/fatigue chart as runs and rides. Without RPE, the synced activity has no training load attribution — the workout still appears but doesn't contribute to the load curve." +
      DB_WEIGHT_CONVENTION_NOTE,
    WorkoutInputShape,
    async (input) =>
      ok(
        await hevyFetch("/workouts", {
          method: "POST",
          body: JSON.stringify({ workout: input }),
        }),
      ),
  );

  server.tool(
    "hevy_update_workout",
    "Update an existing logged workout in Hevy. All fields are replaced." +
      DB_WEIGHT_CONVENTION_NOTE,
    { workoutId: z.string().min(1), ...WorkoutInputShape },
    async ({ workoutId, ...workout }) =>
      ok(
        await hevyFetch(`/workouts/${encodeURIComponent(workoutId)}`, {
          method: "PUT",
          body: JSON.stringify({ workout }),
        }),
      ),
  );

  // === Routines ===
  server.tool(
    "hevy_list_routines",
    "List the authenticated user's saved routines (workout templates), paginated. A routine is the prescription — exercises, target sets/reps or rep ranges, rest — not a logged session; logged sessions are workouts (hevy_list_workouts). Fetch one in full with hevy_get_routine.",
    PageShape,
    async ({ page, pageSize }) =>
      ok(await hevyFetch(`/routines?page=${page}&pageSize=${pageSize}`)),
  );

  server.tool(
    "hevy_get_routine",
    "Fetch a single Hevy routine by id.",
    { routineId: z.string().min(1) },
    async ({ routineId }) =>
      ok(await hevyFetch(`/routines/${encodeURIComponent(routineId)}`)),
  );

  server.tool(
    "hevy_create_routine",
    "Create a new Hevy routine. Pass folder_id (or null for default 'My Routines' folder). " +
      "Pair it with an intervals_create_event (not a substitute for the calendar event): Hevy holds the structure, Intervals the schedule + load tracking; set the event's external_id to `hevy-<routineId>` and include the routine link + prescription in its description (format in intervals_create_event's strength guidance). " +
      "Seed weight_kg from hevy_get_exercise_history (one call per template, including swapped variants with their own IDs and history); leave it null only for exercises with no history, flagged as a weight-discovery starting load. " +
      "Remind the athlete to log RPE on working sets: the sync computes training load from session RPE, and without RPE there is no load attribution." +
      DB_WEIGHT_CONVENTION_NOTE,
    {
      title: z.string().min(1),
      folder_id: z.number().int().nullable().optional(),
      notes: z.string().optional(),
      exercises: z.array(RoutineExerciseSchema).min(1),
    },
    async (routine) =>
      ok(
        await hevyFetch("/routines", {
          method: "POST",
          body: JSON.stringify({ routine }),
        }),
      ),
  );

  server.tool(
    "hevy_update_routine",
    "Update an existing Hevy routine. Folder is immutable and there is no delete route: to retire, create the replacement via hevy_create_routine, then rename this one with an [ARCHIVED] prefix. " +
      "FULL REPLACE: the exercises array fully replaces the existing list, so fetch the current routine first via hevy_get_routine and submit ALL exercises. " +
      "Seed weight_kg for added or swapped exercises from hevy_get_exercise_history (one call per new template). Exercise notes are silently dropped if omitted, so always carry them forward. " +
      "Pass dry_run:true to preview {dry_run, current, proposed} without writing." +
      DB_WEIGHT_CONVENTION_NOTE,
    {
      routineId: z.string().min(1),
      title: z.string().min(1),
      notes: z.string().nullable().optional(),
      exercises: z.array(RoutineExerciseSchema).min(1),
      dry_run: z
        .boolean()
        .optional()
        .describe(
          "Preview only: fetch the current routine and return {dry_run, current, proposed} without writing.",
        ),
    },
    async ({ routineId, dry_run, ...routine }) => {
      if (dry_run === true) {
        const current = await hevyFetch(`/routines/${encodeURIComponent(routineId)}`);
        return ok({ dry_run: true, current, proposed: routine });
      }
      return ok(
        await hevyFetch(`/routines/${encodeURIComponent(routineId)}`, {
          method: "PUT",
          body: JSON.stringify({ routine }),
        }),
      );
    },
  );

  // === Routine folders ===
  server.tool(
    "hevy_list_routine_folders",
    "List the authenticated user's routine folders.",
    PageShape,
    async ({ page, pageSize }) =>
      ok(await hevyFetch(`/routine_folders?page=${page}&pageSize=${pageSize}`)),
  );

  server.tool(
    "hevy_get_routine_folder",
    "Fetch a single routine folder by id.",
    { folderId: z.union([z.string(), z.number()]) },
    async ({ folderId }) =>
      ok(await hevyFetch(`/routine_folders/${encodeURIComponent(String(folderId))}`)),
  );

  server.tool(
    "hevy_create_routine_folder",
    "Create a new routine folder. Inserted at index 0; existing folders shift down.",
    { title: z.string().min(1) },
    async ({ title }) =>
      ok(
        await hevyFetch("/routine_folders", {
          method: "POST",
          body: JSON.stringify({ routine_folder: { title } }),
        }),
      ),
  );

  // === Exercise templates ===
  server.tool(
    "hevy_list_exercise_templates",
    "List Hevy exercise templates (the catalog of exercises available). Template IDs are stable — safe to store, prescribe, and link by ID.",
    {
      page: z.number().int().min(1).default(1),
      pageSize: z.number().int().min(1).max(100).default(50),
    },
    async ({ page, pageSize }) =>
      ok(
        await hevyFetch(`/exercise_templates?page=${page}&pageSize=${pageSize}`),
      ),
  );

  server.tool(
    "hevy_get_exercise_template",
    "Fetch a single exercise template by id.",
    { exerciseTemplateId: z.string().min(1) },
    async ({ exerciseTemplateId }) =>
      ok(
        await hevyFetch(`/exercise_templates/${encodeURIComponent(exerciseTemplateId)}`,
        ),
      ),
  );

  server.tool(
    "hevy_create_exercise_template",
    "Create a custom exercise template (Pro feature). Use only when no built-in matches.",
    {
      title: z.string().min(1),
      exercise_type: ExerciseTypeEnum,
      equipment_category: EquipmentEnum,
      muscle_group: MuscleGroupEnum,
      other_muscles: z.array(MuscleGroupEnum).optional(),
    },
    async (exercise) =>
      ok(
        await hevyFetch("/exercise_templates", {
          method: "POST",
          body: JSON.stringify({ exercise }),
        }),
      ),
  );

  server.tool(
    "hevy_get_exercise_history",
    "Get all logged sets for a given exercise template — useful for tracking progression and PRs. " +
      "Call this proactively before prescribing working weights for a strength session: ground the prescription in the user's actual recent sets, don't guess. Multiple exercises in a session → one call per exercise template." +
      DB_WEIGHT_CONVENTION_NOTE,
    {
      exerciseTemplateId: z.string().min(1),
      start_date: z.string().optional().describe("ISO-8601 date or datetime; inclusive"),
      end_date: z.string().optional().describe("ISO-8601 date or datetime; inclusive"),
    },
    async ({ exerciseTemplateId, start_date, end_date }) => {
      const qs = new URLSearchParams();
      if (start_date) qs.set("start_date", start_date);
      if (end_date) qs.set("end_date", end_date);
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      return ok(
        await hevyFetch(`/exercise_history/${encodeURIComponent(exerciseTemplateId)}${suffix}`,
        ),
      );
    },
  );

  // === Body measurements ===
  server.tool(
    "hevy_list_body_measurements",
    "List body measurement entries (newest first, paginated).",
    PageShape,
    async ({ page, pageSize }) =>
      ok(await hevyFetch(`/body_measurements?page=${page}&pageSize=${pageSize}`)),
  );

  server.tool(
    "hevy_get_body_measurement",
    "Fetch the body measurement entry for a specific date (YYYY-MM-DD).",
    { date: z.string().describe("YYYY-MM-DD") },
    async ({ date }) =>
      ok(await hevyFetch(`/body_measurements/${encodeURIComponent(date)}`)),
  );

  server.tool(
    "hevy_create_body_measurement",
    "Create a body measurement entry for a date. Returns 409 if one already exists — use update instead. UNITS: send weight in kg (lb x 0.453592) and lengths in cm (in x 2.54); display units are lb/in.",
    {
      date: z.string().describe("YYYY-MM-DD"),
      ...BodyMeasurementFields,
    },
    async (body) =>
      ok(
        await hevyFetch("/body_measurements", {
          method: "POST",
          body: JSON.stringify(body),
        }),
      ),
  );

  server.tool(
    "hevy_update_body_measurement",
    "Replace the body measurement entry for a date. All omitted fields are set to null. UNITS: send weight in kg (lb x 0.453592) and lengths in cm (in x 2.54); display units are lb/in.",
    {
      date: z.string().describe("YYYY-MM-DD"),
      ...BodyMeasurementFields,
    },
    async ({ date, ...body }) =>
      ok(
        await hevyFetch(`/body_measurements/${encodeURIComponent(date)}`, {
          method: "PUT",
          body: JSON.stringify(body),
        }),
      ),
  );
}
