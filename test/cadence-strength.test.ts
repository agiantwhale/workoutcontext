// Unit tests for src/cadence-strength.ts (pure, zod-only).
// Fixtures are Jae's Dec 4, 2026 GW Full Body C Hevy workout
// (450ddb07-30df-46ac-bea2-d8824ab2f2c6) and its routine prescription —
// values verified live against the Cadence test event 164353817 and the
// test activity i218399762 (both deleted after the check).

import test from "node:test";
import assert from "node:assert/strict";
import {
  buildCadenceMap,
  lookupCadenceEntry,
  measureFromSets,
  slugifyHevyTitle,
  renderCadencePlanFromRoutine,
  renderCadenceDoneFromWorkout,
  cadencePlanComment,
  cadenceDoneField,
  extractCadencePlan,
  hasCadenceStrengthField,
  CadencePlanSchema,
  CadenceDoneSchema,
  searchCadenceExercises,
  resolveCadencePlanInput,
  CadencePlanInputSchema,
  withCadencePlanComment,
  renderNativeStrength,
  nativeStrengthEquals,
  NativeStrengthSchema,
} from "../src/cadence-strength.ts";
import { CADENCE_MAP_SNAPSHOT } from "../src/cadence-map-snapshot.ts";

// The bundled snapshot stands in for the runtime-loaded canonical map.
const MAP = CADENCE_MAP_SNAPSHOT;

// Hevy template ids for the Dec 4 C routine (hevy_list_routines).
const IDS = {
  jumpSquat: "70D4EBBF", // Jump Squat
  boxJump: "56092DD1", // Box Jump
  jumpingLunge: "5CC07A1F", // Jumping Lunge
  latPulldown: "4E5257DE", // Lat Pulldown - Close Grip (Cable)
  inclineBench: "07B38369", // Incline Bench Press (Dumbbell)
  bulgarian: "B5D3A742", // Bulgarian Split Squat (Dumbbell)
  calfRaise: "062AB91A", // Seated Calf Raise
};

test("snapshot coverage: 438 of 451 Hevy built-ins mapped, all measures valid", () => {
  assert.equal(Object.keys(MAP).length, 438);
  for (const e of Object.values(MAP)) {
    assert.ok(
      ["weight_reps", "assisted_reps", "weighted_reps", "reps", "time", "weight_time", "distance_time", "weight_distance"].includes(e.m),
      e.t,
    );
    assert.ok(e.c.length > 0 && e.t.length > 0);
  }
});

test("map: Jae's C-routine templates resolve to the Dec 4 verified entries", () => {
  assert.equal(lookupCadenceEntry(MAP, "4E5257DE")?.c, "close-grip-lat-pull-down");
  assert.equal(lookupCadenceEntry(MAP, "B5D3A742")?.c, "bulgarian-squat-with-dumbbells");
  assert.equal(lookupCadenceEntry(MAP, "B5D3A742")?.i, 2);
  assert.equal(lookupCadenceEntry(MAP, "B5D3A742")?.p, true);
  assert.equal(lookupCadenceEntry(MAP, "062AB91A")?.c, "sitting-calf-raises");
  assert.equal(lookupCadenceEntry(MAP, "not-a-template-id"), undefined);
  assert.equal(lookupCadenceEntry(MAP, null), undefined);
});

// C routine prescription, as built by buildHevyRoutinePrescription
// (template ids resolved from the map; set values from Hevy Dec 4).
function cRoutine() {
  const ex = (
    templateId: string,
    title: string,
    sets: { type: string; weight_kg: number | null; reps: number | null }[],
    rest: number | null = null,
  ) => ({
    template_id: templateId,
    title,
    rest_seconds: rest,
    sets: sets.map((s) => ({ ...s, distance_meters: null, duration_seconds: null, rpe: null })),
  });
  return {
    exercises: [
      ex(IDS.jumpSquat, "Jump Squat", [
        { type: "normal", weight_kg: null, reps: 9 },
        { type: "normal", weight_kg: null, reps: 9 },
      ]),
      ex(IDS.boxJump, "Box Jump", [
        { type: "normal", weight_kg: null, reps: 11 },
        { type: "normal", weight_kg: null, reps: 11 },
      ]),
      ex(IDS.jumpingLunge, "Jumping Lunge", [
        { type: "normal", weight_kg: null, reps: 14 },
        { type: "normal", weight_kg: null, reps: 14 },
      ]),
      ex(IDS.latPulldown, "Close Grip Lat Pulldown (Cable)", [
        { type: "warmup", weight_kg: 31.75, reps: 12 },
        { type: "normal", weight_kg: 31.75, reps: 10 },
        { type: "normal", weight_kg: 31.75, reps: 10 },
        { type: "normal", weight_kg: 31.75, reps: 10 },
      ]),
      ex(IDS.inclineBench, "Incline Bench Press (Dumbbell)", [
        { type: "normal", weight_kg: 40.82, reps: 8 },
        { type: "normal", weight_kg: 40.82, reps: 8 },
        { type: "normal", weight_kg: 40.82, reps: 8 },
      ]),
      ex(IDS.bulgarian, "Bulgarian Split Squat (Dumbbell)", [
        { type: "normal", weight_kg: 13.61, reps: 10 },
        { type: "normal", weight_kg: 13.61, reps: 10 },
        { type: "normal", weight_kg: 13.61, reps: 10 },
      ]),
    ],
  };
}

test("plan render: Dec 4 C routine — per-hand kg, per-side, warmup", () => {
  const plan = renderCadencePlanFromRoutine(cRoutine(), MAP);
  assert.equal(plan.cadence, "strength");
  assert.equal(plan.v, 1);
  assert.equal(plan.exercises.length, 6);
  const [js, bj, jl, pd, bench, bulg] = plan.exercises;
  assert.equal(js.measure, "reps");
  assert.deepEqual(js.sets, [{ reps: 9 }, { reps: 9 }]);
  assert.equal(bj.exercise.id, "box-jumps");
  assert.equal(jl.per_side, true);
  assert.equal(pd.sets[0].type, "warmup");
  assert.equal(pd.sets[0].kg, 31.75);
  // Bench: Hevy 40.82 kg combined → 20.41 kg/hand (implements 2).
  assert.equal(bench.exercise.id, "incline-bench-press-dumbbell");
  assert.equal(bench.implements, 2);
  assert.equal(bench.sets[0].kg, 20.41);
  // Bulgarian: Hevy 13.61 kg combined → 6.8 kg/hand, per-side.
  assert.equal(bulg.per_side, true);
  assert.equal(bulg.sets[0].kg, 6.8);
  // Validates against the published plan schema shape.
  assert.ok(CadencePlanSchema.safeParse(plan).success);
});

test("done render: Dec 4 C workout — bodyweight included, RPE dropped", () => {
  const workout = {
    exercises: cRoutine().exercises.map((ex) => ({
      exercise_template_id: ex.template_id,
      title: ex.title,
      sets: ex.sets.map((s) => ({ type: s.type, weight_kg: s.weight_kg, reps: s.reps, rpe: 8 })),
    })),
  };
  const done = renderCadenceDoneFromWorkout(workout, MAP, 62.63);
  assert.equal(done.bodyweight, 62.63);
  assert.equal(done.exercises.length, 6);
  // No RPE anywhere in the emitted JSON.
  assert.ok(!JSON.stringify(done).includes("rpe"));
  assert.ok(CadenceDoneSchema.safeParse(done).success);
});

test("done render: no bodyweight sets → bodyweight omitted", () => {
  const done = renderCadenceDoneFromWorkout(
    {
      exercises: [
        {
          exercise_template_id: "4E5257DE",
          title: "Close Grip Lat Pulldown (Cable)",
          sets: [{ type: "normal", weight_kg: 31.75, reps: 10 }],
        },
      ],
    },
    MAP,
    62.63,
  );
  assert.equal(done.bodyweight, undefined);
});

test("fallback: unknown template id renders by name, measure from sets", () => {
  const plan = renderCadencePlanFromRoutine({
    exercises: [
      {
        template_id: "00000000-0000-0000-0000-000000000000",
        title: "Pogo Hop",
        rest_seconds: null,
        sets: [{ type: "normal", weight_kg: null, reps: 10, distance_meters: null, duration_seconds: null, rpe: null }],
      },
    ],
  }, MAP);
  assert.equal(plan.exercises[0].exercise.id, "pogo-hop");
  assert.equal(plan.exercises[0].exercise.name, "Pogo Hop");
  assert.equal(plan.exercises[0].measure, "reps");
});

test("measureFromSets covers the Hevy type matrix", () => {
  assert.equal(measureFromSets([{ weight_kg: 20, reps: 8 }]), "weight_reps");
  assert.equal(measureFromSets([{ reps: 10 }]), "reps");
  assert.equal(measureFromSets([{ duration_seconds: 60 }]), "time");
  assert.equal(measureFromSets([{ weight_kg: 10, duration_seconds: 30 }]), "weight_time");
  assert.equal(measureFromSets([{ duration_seconds: 60, distance_meters: 100 }]), "distance_time");
  assert.equal(measureFromSets([{ weight_kg: 20, distance_meters: 10 }]), "weight_distance");
});

test("slugifyHevyTitle", () => {
  assert.equal(slugifyHevyTitle("Pogo Hop"), "pogo-hop");
  assert.equal(slugifyHevyTitle("Squat (Smith Machine)"), "squat-smith-machine");
  assert.equal(slugifyHevyTitle(""), "exercise");
});

test("comment: one line, escaped, round-trips via extract", () => {
  const plan = renderCadencePlanFromRoutine(cRoutine(), MAP);
  const comment = cadencePlanComment(plan);
  assert.ok(comment.startsWith("<!-- cadence-strength: {"));
  assert.ok(comment.endsWith(" -->"));
  assert.ok(!comment.includes("\n"));
  const desc = `Notes here.\n\n${comment}`;
  const back = extractCadencePlan(desc);
  assert.deepEqual(back, plan);
  assert.equal(extractCadencePlan("no comment here"), null);
  assert.equal(extractCadencePlan(null), null);
});

test("comment: '--' in JSON is escaped and round-trips exact", () => {
  const plan = renderCadencePlanFromRoutine(cRoutine(), MAP);
  plan.exercises[0].exercise.name = "A--B";
  const comment = cadencePlanComment(plan);
  const json = comment.slice("<!-- cadence-strength: ".length, -" -->".length);
  assert.ok(!json.includes("--"), "stored JSON must not contain '--'");
  assert.deepEqual(extractCadencePlan(comment), plan);
});

test("comment: legacy unescaped JSON still extracts", () => {
  const plan = renderCadencePlanFromRoutine(cRoutine(), MAP);
  plan.exercises[0].exercise.name = "A --> B -- C";
  const legacy = `<!-- cadence-strength: ${JSON.stringify(plan)} -->`;
  assert.deepEqual(extractCadencePlan(legacy), plan);
});

test("done field: compact JSON string, parses back", () => {
  const done = renderCadenceDoneFromWorkout(
    {
      exercises: [
        {
          exercise_template_id: "4E5257DE",
          title: "Close Grip Lat Pulldown (Cable)",
          sets: [{ type: "warmup", weight_kg: 31.75, reps: 12 }],
        },
      ],
    },
    MAP,
    null,
  );
  const field = cadenceDoneField(done);
  assert.ok(!field.includes("\n"));
  assert.deepEqual(JSON.parse(field), JSON.parse(JSON.stringify(done)));
});

test("empty routine / workout throws", () => {
  assert.throws(() => renderCadencePlanFromRoutine({ exercises: [] }, MAP), /exercises/);
  assert.throws(() => renderCadenceDoneFromWorkout({ exercises: [] }, MAP), /exercises/);
});

test("hasCadenceStrengthField: matches only the ACTIVITY_FIELD with the code", () => {
  const field = {
    id: 1353666,
    type: "ACTIVITY_FIELD",
    name: "Strength",
    content: { code: "CadenceStrength", type: "text", aggregate: "AVERAGE" },
  };
  assert.equal(hasCadenceStrengthField([field]), true);
  // Same code, wrong type (a chart, not the field) — not the field.
  assert.equal(
    hasCadenceStrengthField([{ ...field, type: "FITNESS_CHART" }]),
    false,
  );
  // Right type, wrong code.
  assert.equal(
    hasCadenceStrengthField([
      { ...field, content: { code: "Rpe", type: "numeric" } },
    ]),
    false,
  );
  // Missing / malformed content, empty list, non-array — all "no field".
  assert.equal(hasCadenceStrengthField([{ ...field, content: null }]), false);
  assert.equal(hasCadenceStrengthField([{ ...field, content: "x" }]), false);
  assert.equal(hasCadenceStrengthField([]), false);
  assert.equal(hasCadenceStrengthField(null), false);
  assert.equal(hasCadenceStrengthField({ items: [field] }), false);
});

test("buildCadenceMap: extracts compact entries from the published shapes", () => {
  // 150 synthetic rows to clear the sanity floor, plus edge rows.
  const mapping: { format: number; exercises: Record<string, { id: string }> } = {
    format: 1,
    exercises: {},
  };
  const exercises: {
    format: number;
    revision: number;
    exercises: Record<string, unknown>[];
  } = { format: 1, revision: 7, exercises: [] };
  for (let n = 0; n < 150; n++) {
    mapping.exercises[`HEVY${n}`] = { id: `ex-${n}` };
    exercises.exercises.push({
      id: `ex-${n}`,
      name: `Exercise ${n}`,
      measure: "weight_reps",
    });
  }
  mapping.exercises["WAITERCURL"] = { id: "dumbbell-waiter-curl" };
  exercises.exercises.push({
    id: "dumbbell-waiter-curl",
    name: "Waiter Curl (Dumbbell)",
    measure: "weight_reps",
    implements: 1,
  });
  mapping.exercises["BULGARIAN"] = { id: "bulgarian-squat-with-dumbbells" };
  exercises.exercises.push({
    id: "bulgarian-squat-with-dumbbells",
    name: "Bulgarian Split Squat (Dumbbell)",
    measure: "weight_reps",
    per_side: true,
    implements: 2,
  });
  // Rows that must be skipped: unknown Cadence id, unknown measure.
  mapping.exercises["GHOST"] = { id: "not-in-library" };
  mapping.exercises["BADMEASURE"] = { id: "bad-measure" };
  exercises.exercises.push({ id: "bad-measure", name: "Bad", measure: "furlongs" });

  const { map, exercisesRevision } = buildCadenceMap(mapping, exercises);
  assert.equal(exercisesRevision, 7);
  assert.equal(Object.keys(map).length, 152);
  // implements 1 is omitted; per_side only when true.
  assert.deepEqual(map["WAITERCURL"], {
    c: "dumbbell-waiter-curl",
    m: "weight_reps",
    t: "Waiter Curl (Dumbbell)",
  });
  assert.deepEqual(map["BULGARIAN"], {
    c: "bulgarian-squat-with-dumbbells",
    m: "weight_reps",
    t: "Bulgarian Split Squat (Dumbbell)",
    p: true,
    i: 2,
  });
  assert.equal(map["GHOST"], undefined);
  assert.equal(map["BADMEASURE"], undefined);
});

test("buildCadenceMap: rejects wrong format and truncated maps", () => {
  const exercises = { format: 1, revision: 1, exercises: [] };
  assert.throws(
    () => buildCadenceMap({ format: 2, exercises: {} }, exercises),
    /hevy\.json/,
  );
  assert.throws(
    () => buildCadenceMap({ format: 1, exercises: {} }, { format: 9, exercises: [] }),
    /exercises\.json/,
  );
  assert.throws(() => buildCadenceMap(null, exercises), /hevy\.json/);
  // Well-formed but nearly empty → sanity floor refuses it.
  assert.throws(
    () =>
      buildCadenceMap(
        { format: 1, exercises: { A: { id: "ex-a" } } },
        {
          format: 1,
          revision: 1,
          exercises: [{ id: "ex-a", name: "A", measure: "reps" }],
        },
      ),
    /refusing/,
  );
});

test("native strength: flattens done, merges RPE, equals ignores enrichment", () => {
  const workout = {
    exercises: [
      {
        exercise_template_id: IDS.inclineBench,
        title: "Incline Bench Press (Dumbbell)",
        sets: [
          { type: "warmup", weight_kg: 31.75, reps: 10 },
          { type: "normal", weight_kg: 63.5, reps: 8, rpe: 8.5 },
        ],
      },
      { exercise_template_id: null, title: "Empty", sets: [] },
    ],
  };
  const done = renderCadenceDoneFromWorkout(workout, MAP, 62.63);
  const native = renderNativeStrength(done, workout);
  assert.ok(NativeStrengthSchema.safeParse(native).success);
  assert.equal(native.exercises.length, 1);
  const ex = native.exercises[0];
  assert.equal(ex.name, "Incline Bench Press (Dumbbell)");
  assert.equal(ex.implements, 2);
  assert.equal(ex.sets[0].type, "warmup");
  assert.equal(ex.sets[0].rpe, undefined);
  assert.equal(ex.sets[1].kg, 31.75);
  assert.equal(ex.sets[1].rpe, 8.5);
  // Server-enriched stored value compares equal; a changed set does not.
  const enriched = JSON.parse(JSON.stringify(native));
  enriched.exercises[0].category = "chest";
  enriched.exercises[0].muscles = ["pectorals"];
  enriched.exercises[0].secondary = ["triceps"];
  assert.ok(nativeStrengthEquals(enriched, native));
  enriched.exercises[0].sets[1].reps = 9;
  assert.ok(!nativeStrengthEquals(enriched, native));
  assert.ok(!nativeStrengthEquals(null, native));
  assert.ok(!nativeStrengthEquals({ exercises: [] }, native));
});


test("search: exact, prefix, substring ranking with attribution fields", () => {
  const exact = searchCadenceExercises(MAP, "Squat (Barbell)");
  assert.equal(exact[0].id, "squats");
  assert.equal(exact[0].measure, "weight_reps");
  const squats = searchCadenceExercises(MAP, "squat", 50);
  assert.ok(squats.length > 5);
  assert.ok(squats.every((e) => e.name.toLowerCase().includes("squat")));
  const none = searchCadenceExercises(MAP, "zzz-no-such-exercise");
  assert.deepEqual(none, []);
});

test("resolve: name-only exercises fill id/measure/per_side/implements", () => {
  const input = CadencePlanInputSchema.parse({
    cadence: "strength",
    v: 1,
    exercises: [
      { name: "Squat (Barbell)", sets: [{ reps: 5, kg: 80 }] },
      {
        exercise: { name: "Bulgarian Split Squat (Dumbbell)" },
        sets: [{ reps: 8, kg: 20 }],
      },
    ],
  });
  const resolved = resolveCadencePlanInput(input, MAP);
  assert.ok("plan" in resolved);
  if (!("plan" in resolved)) return;
  assert.equal(resolved.plan.exercises[0].exercise.id, "squats");
  assert.equal(resolved.plan.exercises[0].measure, "weight_reps");
  const bulgarian = resolved.plan.exercises[1];
  assert.equal(bulgarian.per_side, true);
  assert.equal(bulgarian.implements, 2);
  assert.ok(CadencePlanSchema.safeParse(resolved.plan).success);
});

test("resolve: fully specified custom exercise passes through", () => {
  const input = CadencePlanInputSchema.parse({
    cadence: "strength",
    v: 1,
    exercises: [
      {
        exercise: { id: "my-custom-move", name: "My Custom Move" },
        measure: "reps",
        sets: [{ reps: 10 }],
      },
    ],
  });
  const resolved = resolveCadencePlanInput(input, MAP);
  assert.ok("plan" in resolved);
  if (!("plan" in resolved)) return;
  assert.equal(resolved.plan.exercises[0].exercise.id, "my-custom-move");
});

test("resolve: unknown name errors with closest candidates", () => {
  const input = CadencePlanInputSchema.parse({
    cadence: "strength",
    v: 1,
    exercises: [{ name: "Squat", sets: [{ reps: 5, kg: 80 }] }],
  });
  const resolved = resolveCadencePlanInput(input, MAP);
  assert.ok("errors" in resolved);
  if (!("errors" in resolved)) return;
  assert.equal(resolved.errors[0].problem, "unknown");
  assert.ok(
    resolved.errors[0].candidates.some((c) => c.name === "Squat (Barbell)"),
  );
});


test("withCadencePlanComment: replace preserves prose, null removes", () => {
  const planA = {
    cadence: "strength" as const,
    v: 1 as const,
    exercises: [
      {
        exercise: { id: "squats", name: "Squat (Barbell)" },
        measure: "weight_reps" as const,
        sets: [{ reps: 5, kg: 80 }],
      },
    ],
  };
  const planB = JSON.parse(JSON.stringify(planA));
  planB.exercises[0].sets[0].kg = 85;
  const desc = `GW A\n\n| Squat | 5x80 |\n\n${cadencePlanComment(planA)}`;
  const replaced = withCadencePlanComment(desc, planB);
  assert.ok(replaced.startsWith("GW A\n\n| Squat | 5x80 |"));
  assert.equal(extractCadencePlan(replaced)?.exercises[0].sets[0].kg, 85);
  assert.equal(replaced.match(/cadence-strength:/g)?.length, 1);
  const removed = withCadencePlanComment(replaced, null);
  assert.equal(removed, "GW A\n\n| Squat | 5x80 |");
  assert.equal(extractCadencePlan(removed), null);
  // No prior comment: appends; empty description: comment only.
  assert.ok(withCadencePlanComment("notes", planA).startsWith("notes\n\n<!--"));
  assert.ok(withCadencePlanComment(undefined, planA).startsWith("<!--"));
  assert.equal(withCadencePlanComment(undefined, null), "");
});
