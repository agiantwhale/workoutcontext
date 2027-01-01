// Renderer unit tests for the structured-workout JSON path (issue #164).
// Run with: npm test   (node --test, type stripping — no build step)
import test from "node:test";
import assert from "node:assert/strict";
import {
  applyWorkoutPatch,
  assertStructuredWorkoutAllowedForCategory,
  canonicalJsonStringify,
  coerceWorkoutParam,
  expandSteps,
  expectedTotals,
  extractWorkoutFromDescription,
  isMissingDataVerifyError,
  liftCaptionFromWorkout,
  normalizeWorkout,
  parseWorkoutJson,
  renderWorkoutDescription,
  stableExternalId,
  toIntervalsError,
  verifyWorkoutEvent,
  verifyWorkoutEventWithRetry,
  VERIFY_REFETCH_DELAY_MS,
  type StoredWorkoutJson,
} from "../src/workout-render.ts";

const CAPTION = "Threshold session — 3x1mi at threshold with half-mile recoveries.";

const THRESHOLD: Record<string, unknown> = {
  version: 1,
  sport: "Run",
  target_metric: "power",
  sections: [
    {
      name: "Warmup",
      steps: [{ distance: { mi: 2 }, target: { zone: 1 }, type: "recovery" }],
    },
    {
      name: "Main",
      repeat: 3,
      steps: [
        { distance: { mi: 1 }, target: { zone: 4 }, type: "work", label: "Rep {n}" },
        { distance: { mi: 0.5 }, target: { zone: 1 }, type: "recovery", label: "Rest {n}" },
      ],
    },
    {
      name: "Cooldown",
      steps: [{ distance: { mi: 1 }, target: { zone: 1 }, type: "recovery" }],
    },
  ],
  meta: { planned_load: 42, source: "base-week-2" },
};

function step(
  length: Record<string, number>,
  target: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const key = "mi" in length || "km" in length || "m" in length ? "distance" : "duration";
  return { [key]: length, target, ...extra };
}

function workout(
  steps: Record<string, unknown>[],
  metric: "power" | "hr" | "pace" = "power",
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    version: 1,
    sport: metric === "pace" ? "Run" : metric === "hr" ? "Run" : "Ride",
    target_metric: metric,
    sections: [{ name: "Main", steps }],
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Golden render
// ---------------------------------------------------------------------------

test("golden: threshold workout renders exactly like the issue example", () => {
  const { description, stored } = renderWorkoutDescription(
    parseWorkoutJson(THRESHOLD),
    CAPTION,
  );
  const expectedDsl =
    `${CAPTION}\n\n` +
    "Warmup\n- 2mi Z1 Power\n\n" +
    "Main 3x\n- 1mi Z4 Power\n- 0.5mi Z1 Power\n\n" +
    "Cooldown\n- 1mi Z1 Power";
  assert.ok(description.startsWith(expectedDsl), "DSL part mismatch");
  assert.ok(
    description.startsWith(`${expectedDsl}\n\n<!-- workoutcontext: `),
    "comment must follow the DSL after a blank line",
  );
  assert.ok(description.endsWith(" -->"), "comment must close");
  // Round-trip: the comment parses back to the stored JSON.
  const extracted = extractWorkoutFromDescription(description);
  assert.deepEqual(extracted, stored);
  assert.equal(stored.caption, CAPTION);
  assert.equal(stored.meta?.planned_load, 42);
});

test("'--' in caption/label/meta is escaped in the comment, round-trips exact", () => {
  const caption = "| Blocks | Power |\n|---|---|\n| 1--2 | 270--275W |";
  const w = parseWorkoutJson({
    ...THRESHOLD,
    meta: { planned_load: 42, source: "base--week" },
  });
  const { description, stored } = renderWorkoutDescription(w, caption);
  // Visible caption is untouched.
  assert.ok(description.startsWith(caption));
  // The stored JSON slice carries no '--' (prefix/suffix excluded).
  const jsonStart = description.indexOf("<!-- workoutcontext: ") + "<!-- workoutcontext: ".length;
  const json = description.slice(jsonStart, description.lastIndexOf(" -->"));
  assert.ok(!json.includes("--"), "stored JSON must not contain '--'");
  assert.ok(json.includes("-\\u002d"), "escape must be present");
  // Extraction restores the exact caption and meta.
  const extracted = extractWorkoutFromDescription(description);
  assert.deepEqual(extracted, stored);
  assert.equal(extracted?.caption, caption);
});

test("legacy unescaped comment JSON still extracts (incl. '-->' in caption)", () => {
  const caption = "| A | B |\n|---|---|\narrow --> here, range 270--275W";
  const { stored } = renderWorkoutDescription(parseWorkoutJson(THRESHOLD), caption);
  // Rebuild the description the old way: raw JSON.stringify, no escaping.
  const legacy =
    `${caption}\n\nWarmup\n- 2mi Z1 Power\n\n` +
    `<!-- workoutcontext: ${JSON.stringify(stored)} -->`;
  const extracted = extractWorkoutFromDescription(legacy);
  assert.deepEqual(extracted, stored);
  assert.equal(extracted?.caption, caption);
});

test("golden: no caption renders no first paragraph", () => {
  const { description } = renderWorkoutDescription(parseWorkoutJson(THRESHOLD));
  assert.ok(description.startsWith("Warmup\n- 2mi Z1 Power"));
  assert.equal(extractWorkoutFromDescription(description)?.caption, undefined);
});

// ---------------------------------------------------------------------------
// Target forms (issue #164 table)
// ---------------------------------------------------------------------------

const TARGET_CASES: {
  name: string;
  metric: "power" | "hr" | "pace";
  target: Record<string, unknown>;
  dsl: string;
}[] = [
  { name: "zone", metric: "power", target: { zone: 4 }, dsl: "Z4 Power" },
  { name: "zone hr", metric: "hr", target: { zone: 2 }, dsl: "Z2 HR" },
  { name: "zone pace", metric: "pace", target: { zone: 2 }, dsl: "Z2 Pace" },
  { name: "zone range", metric: "power", target: { zone: [3, 4] }, dsl: "Z3-Z4 Power" },
  { name: "sweet spot", metric: "power", target: { zone: "SS" }, dsl: "SS" },
  { name: "pct power", metric: "power", target: { pct: 90 }, dsl: "90%" },
  { name: "pct range power", metric: "power", target: { pct: [78, 82] }, dsl: "78-82%" },
  { name: "pct lthr", metric: "hr", target: { pct: 90 }, dsl: "90% LTHR" },
  { name: "pct lthr range", metric: "hr", target: { pct: [90, 95] }, dsl: "90-95% LTHR" },
  { name: "pct max hr", metric: "hr", target: { pct: 90, pct_of: "max" }, dsl: "90% HR" },
  { name: "pct pace", metric: "pace", target: { pct: 90 }, dsl: "90% Pace" },
  { name: "pct range pace", metric: "pace", target: { pct: [78, 82] }, dsl: "78-82% Pace" },
  { name: "watts", metric: "power", target: { watts: 250 }, dsl: "250w" },
  { name: "watts range", metric: "power", target: { watts: [200, 240] }, dsl: "200-240w" },
  { name: "pace", metric: "pace", target: { pace: "6:40/mi" }, dsl: "6:40/mi Pace" },
  { name: "pace km", metric: "pace", target: { pace: "4:07/km" }, dsl: "4:07/km Pace" },
  { name: "pace range", metric: "pace", target: { pace: ["7:15/mi", "7:00/mi"] }, dsl: "7:15/mi-7:00/mi Pace" },
  {
    name: "ramp pct",
    metric: "power",
    target: { ramp: { from: { pct: 60 }, to: { pct: 80 } } },
    dsl: "ramp 60-80%",
  },
  {
    name: "ramp watts",
    metric: "power",
    target: { ramp: { from: { watts: 180 }, to: { watts: 260 } } },
    dsl: "ramp 180-260w",
  },
  {
    name: "ramp pct lthr",
    metric: "hr",
    target: { ramp: { from: { pct: 60 }, to: { pct: 80 } } },
    dsl: "ramp 60-80% LTHR",
  },
];

for (const c of TARGET_CASES) {
  test(`target form: ${c.name} -> ${c.dsl}`, () => {
    const { description } = renderWorkoutDescription(
      parseWorkoutJson(workout([step({ minutes: 10 }, c.target)], c.metric)),
    );
    assert.ok(
      description.includes(`- 10m ${c.dsl}\n`),
      `expected "- 10m ${c.dsl}" in:\n${description}`,
    );
  });
}

test("target form: cadence is secondary and appends after the target", () => {
  const { description } = renderWorkoutDescription(
    parseWorkoutJson(
      workout(
        [step({ minutes: 10 }, { pct: 85 }, { cadence: 90 })],
        "power",
      ),
    ),
  );
  assert.ok(description.includes("- 10m 85% 90rpm"));
  const { description: ranged } = renderWorkoutDescription(
    parseWorkoutJson(
      workout(
        [step({ minutes: 10 }, { pct: 85 }, { cadence: [90, 100] })],
        "power",
      ),
    ),
  );
  assert.ok(ranged.includes("- 10m 85% 90-100rpm"));
});

test("target form: secondary pace target renders after the primary", () => {
  const { description } = renderWorkoutDescription(
    parseWorkoutJson(
      workout(
        [step({ mi: 12 }, { pct: [65, 80] }, { secondary_target: { pace_pct: 75 } })],
        "power",
        { sport: "Run" },
      ),
    ),
  );
  assert.ok(description.includes("- 12mi 65-80% 75% Pace"));
  const { description: zoned } = renderWorkoutDescription(
    parseWorkoutJson(
      workout(
        [step({ mi: 12 }, { zone: [1, 2] }, { secondary_target: { pace_zone: 1 } })],
        "power",
        { sport: "Run" },
      ),
    ),
  );
  assert.ok(zoned.includes("- 12mi Z1-Z2 Power Z1 Pace"));
  // HR primary: pct renders % LTHR, pace secondary after it.
  const { description: hr } = renderWorkoutDescription(
    parseWorkoutJson(
      workout(
        [step({ mi: 12 }, { pct: [65, 80] }, { secondary_target: { pace_pct: 75 } })],
        "hr",
      ),
    ),
  );
  assert.ok(hr.includes("- 12mi 65-80% LTHR 75% Pace"));
  // Ranges + cadence order: primary, pace secondary, cadence.
  const { description: ranged } = renderWorkoutDescription(
    parseWorkoutJson(
      workout(
        [
          step(
            { mi: 12 },
            { pct: [65, 80] },
            { secondary_target: { pace_pct: [70, 80] }, cadence: 90 },
          ),
        ],
        "power",
        { sport: "Run" },
      ),
    ),
  );
  assert.ok(ranged.includes("- 12mi 65-80% 70-80% Pace 90rpm"));
  // Round-trip: the comment parses back with the secondary intact.
  const extracted = extractWorkoutFromDescription(description);
  const extractedStep = (extracted?.sections[0]?.steps[0] ?? {}) as unknown as Record<
    string,
    unknown
  >;
  assert.deepEqual(extractedStep.secondary_target, { pace_pct: 75 });
});

test("secondary_target: rejected with a pace primary, a ramp primary, metric pace, or two pace forms", () => {
  const bad = [
    // Pace primary + secondary.
    workout(
      [step({ mi: 12 }, { pace: "8:37/mi" }, { secondary_target: { pace_pct: 75 } })],
      "pace",
    ),
    // Ramp primary + secondary.
    workout(
      [
        step(
          { minutes: 10 },
          { ramp: { from: { pct: 50 }, to: { pct: 75 } } },
          { secondary_target: { pace_pct: 75 } },
        ),
      ],
      "power",
    ),
    // Metric pace + secondary (pct already is the pace target there).
    workout(
      [step({ mi: 12 }, { pct: 75 }, { secondary_target: { pace_pct: 75 } })],
      "pace",
    ),
    // Two pace forms in one secondary.
    workout(
      [
        step(
          { mi: 12 },
          { pct: [65, 80] },
          { secondary_target: { pace_pct: 75, pace_zone: 1 } },
        ),
      ],
      "power",
      { sport: "Run" },
    ),
    // Empty secondary.
    workout(
      [step({ mi: 12 }, { pct: [65, 80] }, { secondary_target: {} })],
      "power",
      { sport: "Run" },
    ),
  ];
  for (const w of bad) {
    assert.throws(
      () => parseWorkoutJson(w),
      (e: unknown) =>
        e instanceof Error && e.message.startsWith("[WORKOUT_VALIDATION]"),
      `expected WORKOUT_VALIDATION for ${JSON.stringify(w)}`,
    );
  }
});

test("length forms: km, m (renders mtr), seconds, hours", () => {
  const { description } = renderWorkoutDescription(
    parseWorkoutJson(
      workout([
        step({ km: 1 }, { zone: 2 }),
        step({ m: 400 }, { zone: 4 }),
        step({ seconds: 30 }, { zone: 7 }),
        step({ hours: 1 }, { zone: 1 }),
      ]),
    ),
  );
  assert.ok(description.includes("- 1km Z2 Power"));
  assert.ok(description.includes("- 400mtr Z4 Power"));
  assert.ok(description.includes("- 30s Z7 Power"));
  assert.ok(description.includes("- 1h Z1 Power"));
});

test("durations: fractional durations round to the nearest whole second; whole values keep their unit", () => {
  const { description } = renderWorkoutDescription(
    parseWorkoutJson(
      workout([
        step({ minutes: 2.5 }, { zone: 1 }),
        step({ hours: 1.5 }, { zone: 1 }),
        step({ seconds: 90.5 }, { zone: 1 }),
        step({ minutes: 2.33 }, { zone: 1 }),
        step({ minutes: 10 }, { zone: 1 }),
        step({ seconds: 90 }, { zone: 1 }),
      ]),
    ),
  );
  assert.ok(description.includes("- 150s Z1 Power"));
  assert.ok(description.includes("- 5400s Z1 Power"));
  assert.ok(description.includes("- 91s Z1 Power"));
  assert.ok(description.includes("- 140s Z1 Power"));
  assert.ok(description.includes("- 10m Z1 Power"));
  assert.ok(description.includes("- 90s Z1 Power"));
  // Fractional distances are unaffected (Intervals parses them fine).
  const { description: distDesc } = renderWorkoutDescription(
    parseWorkoutJson(workout([step({ mi: 3.1 }, { zone: 5 })])),
  );
  assert.ok(distDesc.includes("- 3.1mi Z5 Power"));
  // expectedTotals matches the rounded rendering.
  const totals = expectedTotals(
    parseWorkoutJson(
      workout([step({ seconds: 90.5 }, { zone: 1 }), step({ minutes: 2.33 }, { zone: 1 })]),
    ),
  );
  assert.equal(totals.durationSeconds, 91 + 140);
});

// ---------------------------------------------------------------------------
// Type defaults + labels
// ---------------------------------------------------------------------------

test("type defaults: warmup/cooldown -> recovery, repeat first -> work, rest -> recovery, else work", () => {
  const w = parseWorkoutJson({
    version: 1,
    sport: "Run",
    target_metric: "power",
    sections: [
      { name: "Warmup", steps: [{ duration: { minutes: 10 }, target: { zone: 1 } }] },
      {
        name: "Main",
        repeat: 2,
        steps: [
          { duration: { minutes: 5 }, target: { zone: 4 } },
          { duration: { minutes: 2 }, target: { zone: 1 } },
        ],
      },
      { name: "Tempo", steps: [{ duration: { minutes: 20 }, target: { zone: 3 } }] },
      { name: "Cooldown", steps: [{ duration: { minutes: 5 }, target: { zone: 1 } }] },
    ],
  });
  const n = normalizeWorkout(w);
  assert.equal(n.sections[0].steps[0].type, "recovery");
  assert.equal(n.sections[1].steps[0].type, "work");
  assert.equal(n.sections[1].steps[1].type, "recovery");
  assert.equal(n.sections[2].steps[0].type, "work");
  assert.equal(n.sections[3].steps[0].type, "recovery");
  // Explicit type wins over the default.
  const w2 = parseWorkoutJson({
    version: 1,
    sport: "Run",
    target_metric: "power",
    sections: [
      { name: "Warmup", steps: [{ duration: { minutes: 10 }, target: { zone: 1 }, type: "work" }] },
    ],
  });
  assert.equal(normalizeWorkout(w2).sections[0].steps[0].type, "work");
});

test("label without {n} renders inline; label with {n} is comment-only", () => {
  const { description } = renderWorkoutDescription(
    parseWorkoutJson({
      version: 1,
      sport: "Run",
      target_metric: "power",
      sections: [
        {
          name: "Main",
          repeat: 2,
          steps: [
            { duration: { minutes: 5 }, target: { zone: 4 }, label: "Rep {n}" },
            { duration: { minutes: 5 }, target: { zone: 1 }, label: "Rest {n}" },
          ],
        },
        {
          name: "Tempo",
          steps: [{ duration: { minutes: 5 }, target: { zone: 4 }, label: "Float" }],
        },
      ],
    }),
  );
  assert.ok(description.includes("- Float 5m Z4 Power"));
  // No STEP LINE carries the {n} label (it lives only in the comment).
  assert.ok(!description.includes("- Rep {n}"), "a {n} label must not render into a DSL step line");
  assert.ok(!description.includes("- Rest {n}"), "a {n} label must not render into a DSL step line");
  assert.ok(description.includes("- 5m Z4 Power"));
  // The {n} labels survive in the stored comment for the labeler.
  assert.ok(description.includes('"label":"Rep {n}"'));
});

test("label validation: DSL tokens, {n} outside repeats, newlines, unknown placeholders", () => {
  const bad = (label: string, section: Record<string, unknown> = { name: "Main" }) =>
    assert.throws(
      () =>
        parseWorkoutJson({
          version: 1,
          sport: "Run",
          target_metric: "power",
          sections: [{ ...section, steps: [{ duration: { minutes: 5 }, target: { zone: 4 }, label }] }],
        }),
      /WORKOUT_VALIDATION/,
      `label ${JSON.stringify(label)} should be rejected`,
    );
  bad("400m repeats");
  bad("5 min easy");
  bad("Z4 effort");
  bad("90% effort");
  bad("90% FTP"); // prod label, Nov 21, 2026 — bare % is a DSL token too
  bad("6:40 pace");
  bad("Rep {n}"); // no repeat on the section
  bad("Line one\nLine two");
  bad("Rep {x}");
  // Bare numbers are fine.
  parseWorkoutJson({
    version: 1,
    sport: "Run",
    target_metric: "power",
    sections: [{ name: "Main", steps: [{ duration: { minutes: 5 }, target: { zone: 4 }, label: "Rep 1" }] }],
  });
});

// ---------------------------------------------------------------------------
// Validation errors
// ---------------------------------------------------------------------------

test("validation: version, shape, and metric mismatches fail with paths", () => {
  const cases: { input: unknown; pathSnippet: string }[] = [
    { input: { ...THRESHOLD, version: 2 }, pathSnippet: "version" },
    {
      input: workout([step({ mi: 1 }, { watts: 250 })], "pace"),
      pathSnippet: "target",
    },
    {
      input: workout([step({ mi: 1 }, { pace: "6:40/mi" })], "power"),
      pathSnippet: "target",
    },
    {
      input: workout([step({ mi: 1 }, { pct: 90, pct_of: "max" })], "power"),
      pathSnippet: "target",
    },
    {
      input: workout([step({ mi: 1 }, { zone: "SS" })], "pace"),
      pathSnippet: "target",
    },
    {
      input: workout([
        step({ mi: 1 }, { ramp: { from: { pct: 60 }, to: { watts: 200 } } }),
      ]),
      pathSnippet: "target",
    },
    {
      input: workout([step({ mi: 1, minutes: 5 }, { zone: 2 })]),
      pathSnippet: "",
    },
    {
      input: workout([
        { target: { zone: 2 } },
      ]),
      pathSnippet: "",
    },
    {
      input: { ...THRESHOLD, target_metric: "power", sections: [{ name: "Main", steps: [{ distance: { mi: 1 }, target: { bpm: 150 } }] }] },
      pathSnippet: "target",
    },
  ];
  for (const { input, pathSnippet } of cases) {
    assert.throws(
      () => parseWorkoutJson(input),
      (e: unknown) => {
        assert.ok(e instanceof Error && e.message.startsWith("[WORKOUT_VALIDATION]"), `expected WORKOUT_VALIDATION, got: ${e}`);
        if (pathSnippet) assert.ok(e.message.includes(pathSnippet), `expected path ${pathSnippet} in: ${e.message}`);
        return true;
      },
    );
  }
});

test("ramp ends: bare numbers fail with the custom message; valid ramps parse", () => {
  // Nov 21, 2026: two prod users passed {from: 50, to: 75} — the error must
  // name the object shape, not zod's generic "expected object".
  for (const ramp of [
    { from: 50, to: 75 },
    { from: { pct: 50 }, to: 75 },
    { from: 50, to: { pct: 75 } },
  ]) {
    assert.throws(
      () => parseWorkoutJson(workout([step({ minutes: 10 }, { ramp })])),
      (e: unknown) => {
        assert.ok(
          e instanceof Error && e.message.startsWith("[WORKOUT_VALIDATION]"),
          `expected WORKOUT_VALIDATION, got: ${e}`,
        );
        assert.ok(
          e.message.includes("ramp from/to must be an object {pct: n} or {watts: n}, not a bare number"),
          `expected custom ramp message in: ${e.message}`,
        );
        return true;
      },
    );
  }
  // Mismatched kinds still fail with the same-kind message.
  assert.throws(
    () =>
      parseWorkoutJson(
        workout([step({ minutes: 10 }, { ramp: { from: { pct: 60 }, to: { watts: 200 } } })]),
      ),
    /ramp from\/to must be the same kind/,
  );
  // Valid ramps parse — pct and watts.
  parseWorkoutJson(workout([step({ minutes: 10 }, { ramp: { from: { pct: 50 }, to: { pct: 75 } } })]));
  parseWorkoutJson(workout([step({ minutes: 10 }, { ramp: { from: { watts: 120 }, to: { watts: 200 } } })]));
});

test("coerceWorkoutParam: JSON string parses, bad string fails clearly", () => {
  const parsed = coerceWorkoutParam(JSON.stringify(THRESHOLD), "workout");
  assert.equal((parsed as Record<string, unknown>).version, 1);
  assert.throws(
    () => coerceWorkoutParam("{not json", "workout"),
    /\[WORKOUT_VALIDATION\]/,
  );
});

test("liftCaptionFromWorkout: stored JSON round-trips (caption lifted, rest intact)", () => {
  const stored = { ...THRESHOLD, caption: CAPTION };
  const { workout, caption } = liftCaptionFromWorkout(stored);
  assert.equal(caption, CAPTION);
  assert.equal((workout as Record<string, unknown>).caption, undefined);
  // The lifted workout still validates against the strict input schema.
  assert.equal(parseWorkoutJson(workout).version, 1);
});

test("liftCaptionFromWorkout: no caption, non-object, and non-string caption pass through", () => {
  assert.deepEqual(liftCaptionFromWorkout(THRESHOLD), { workout: THRESHOLD });
  assert.deepEqual(liftCaptionFromWorkout("not an object"), {
    workout: "not an object",
  });
  assert.deepEqual(liftCaptionFromWorkout(null), { workout: null });
  // A non-string caption is left in place so validation still rejects it.
  const bad = { ...THRESHOLD, caption: 123 };
  assert.deepEqual(liftCaptionFromWorkout(bad), { workout: bad });
});

// ---------------------------------------------------------------------------
// Comment extraction
// ---------------------------------------------------------------------------

test("extractWorkoutFromDescription: null for missing/invalid comments, never throws", () => {
  assert.equal(extractWorkoutFromDescription("plain description"), null);
  assert.equal(extractWorkoutFromDescription(undefined), null);
  assert.equal(extractWorkoutFromDescription("<!-- workoutcontext: {bad json -->"), null);
  assert.equal(extractWorkoutFromDescription("<!-- workoutcontext: {\"version\": 2} -->"), null);
  assert.equal(extractWorkoutFromDescription(null), null);
});

// ---------------------------------------------------------------------------
// Patch merge
// ---------------------------------------------------------------------------

test("patch merge: zone change, meta change, section delete, step delete, append", () => {
  const stored = renderWorkoutDescription(parseWorkoutJson(THRESHOLD)).stored;
  const merged = applyWorkoutPatch(stored, {
    sections: [{}, { steps: [{ target: { zone: 5 } }] }],
    meta: { planned_load: 45 },
  }) as StoredWorkoutJson;
  assert.equal(merged.sections[1].steps[0].target.zone, 5);
  assert.equal(merged.meta?.planned_load, 45);
  assert.equal(merged.meta?.source, "base-week-2");
  assert.equal(merged.sections[0].steps[0].target.zone, 1);

  const deleted = applyWorkoutPatch(stored, { sections: [{}, {}, null] }) as StoredWorkoutJson;
  assert.equal(deleted.sections.length, 2);
  assert.equal(deleted.sections[1].name, "Main");

  const stepDeleted = applyWorkoutPatch(stored, {
    sections: [{}, { steps: [null] }],
  }) as StoredWorkoutJson;
  assert.equal(stepDeleted.sections[1].steps.length, 1);
  assert.equal(stepDeleted.sections[1].steps[0].target.zone, 1);

  const appended = applyWorkoutPatch(stored, {
    sections: [{}, { steps: [{}, {}, { distance: { mi: 1 }, target: { zone: 2 } }] }],
  }) as StoredWorkoutJson;
  assert.equal(appended.sections[1].steps.length, 3);
  assert.equal(appended.sections[1].steps[2].target.zone, 2);

  const keyDeleted = applyWorkoutPatch(stored, { meta: { source: null } }) as StoredWorkoutJson;
  assert.equal(keyDeleted.meta?.source, undefined);
  assert.equal(keyDeleted.meta?.planned_load, 42);
});

test("patch merge: out-of-range delete and shape mismatches are WORKOUT_PATCH", () => {
  const stored = renderWorkoutDescription(parseWorkoutJson(THRESHOLD)).stored;
  assert.throws(
    () => applyWorkoutPatch(stored, { sections: [{}, { steps: [{}, {}, null] }] }),
    /\[WORKOUT_PATCH\]/,
  );
  assert.throws(
    () => applyWorkoutPatch(stored, { sections: "nope" }),
    /\[WORKOUT_PATCH\]/,
  );
  assert.throws(() => applyWorkoutPatch(stored, [1, 2]), /\[WORKOUT_PATCH\]/);
});

// ---------------------------------------------------------------------------
// Expansion + totals
// ---------------------------------------------------------------------------

test("expandSteps: repeats expand in order with {n} substituted and types resolved", () => {
  const expanded = expandSteps(parseWorkoutJson(THRESHOLD) as StoredWorkoutJson);
  assert.equal(expanded.length, 8); // 1 + 3*2 + 1
  assert.deepEqual(
    expanded.map((s) => `${s.section}/${s.iteration}/${s.step.label ?? "-"}/${s.step.type}`),
    [
      "Warmup/1/-/recovery",
      "Main/1/Rep 1/work",
      "Main/1/Rest 1/recovery",
      "Main/2/Rep 2/work",
      "Main/2/Rest 2/recovery",
      "Main/3/Rep 3/work",
      "Main/3/Rest 3/recovery",
      "Cooldown/1/-/recovery",
    ],
  );
});

test("expectedTotals: steps/duration/distance with mixed flags", () => {
  const t = expectedTotals(parseWorkoutJson(THRESHOLD) as StoredWorkoutJson);
  assert.equal(t.steps, 8);
  assert.equal(t.durationSeconds, 0);
  assert.equal(t.distanceMeters, 7.5 * 1609.34);
  assert.equal(t.hasDistanceSteps, true);
  assert.equal(t.hasTimeSteps, false);

  const mixed = expectedTotals(
    parseWorkoutJson(
      workout([
        step({ minutes: 10 }, { zone: 2 }),
        step({ mi: 1 }, { zone: 4 }),
      ]),
    ) as StoredWorkoutJson,
  );
  assert.equal(mixed.steps, 2);
  assert.equal(mixed.durationSeconds, 600);
  assert.equal(mixed.distanceMeters, 1609.34);
  assert.equal(mixed.hasDistanceSteps, true);
  assert.equal(mixed.hasTimeSteps, true);
});

test("stableExternalId is deterministic for the same workout + date", () => {
  const stored = renderWorkoutDescription(parseWorkoutJson(THRESHOLD)).stored;
  assert.equal(
    stableExternalId(stored, "2027-06-01T00:00:00"),
    stableExternalId(stored, "2027-06-01T00:00:00"),
  );
  assert.notEqual(
    stableExternalId(stored, "2027-06-01T00:00:00"),
    stableExternalId(stored, "2027-06-02T00:00:00"),
  );
  assert.ok(stableExternalId(stored, "2027-06-01T00:00:00").startsWith("wc-"));
});

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

function serverEvent(
  workout: StoredWorkoutJson,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const totals = expectedTotals(workout);
  // Server workout_doc: repeat blocks stay nested ({reps, steps}).
  const steps: unknown[] = [];
  for (const s of workout.sections) {
    const inner = s.steps.map(() => ({
      duration: 0,
      distance: 0,
      power: { value: 1, units: "power_zone" },
    }));
    if (s.repeat !== undefined) steps.push({ reps: s.repeat, steps: inner });
    else steps.push(...inner);
  }
  return {
    id: 123,
    moving_time: totals.durationSeconds,
    description: renderWorkoutDescription(workout).description,
    workout_doc: {
      duration: totals.durationSeconds,
      distance: totals.distanceMeters,
      steps,
    },
    ...overrides,
  };
}

test("verifyWorkoutEvent: pure distance workout verifies exactly", () => {
  const stored = renderWorkoutDescription(parseWorkoutJson(THRESHOLD)).stored;
  const event = serverEvent(stored, {
    moving_time: 3594,
    workout_doc: {
      duration: 3594,
      distance: 12070.05,
      steps: [
        { duration: 958, distance: 3218.68, power: { value: 1, units: "power_zone" } },
        {
          reps: 3,
          steps: [
            { duration: 479, distance: 1609.34, power: { value: 4, units: "power_zone" } },
            { duration: 240, distance: 804.67, power: { value: 1, units: "power_zone" } },
          ],
        },
        { duration: 479, distance: 1609.34, power: { value: 1, units: "power_zone" } },
      ],
    },
  });
  const verified = verifyWorkoutEvent(event, stored, {
    eventId: 123,
    description: event.description as string,
  });
  assert.equal(verified.steps.expected, 8);
  assert.equal(verified.steps.actual, 8);
  assert.equal(verified.distance_meters.check, "exact");
  assert.equal(verified.comment_round_trip, true);
});

// Swim pace-range regression (Nov 24, 2026): the renderer used to strip the
// unit on pace ranges (`22:00-21:00 Pace`), which Intervals reads as /100m
// for Swim — a 400m range derived 5157s instead of ~516s. The verify cap
// (900s/mi) also failed correctly derived swims, so it is sport-aware now.
const SWIM_400_RANGE: Record<string, unknown> = {
  version: 1,
  sport: "Swim",
  target_metric: "pace",
  sections: [
    {
      name: "Test",
      steps: [
        {
          distance: { m: 400 },
          target: { pace: ["22:00/km", "21:00/km"] },
          type: "work",
        },
      ],
    },
  ],
};

test("verifyWorkoutEvent: swim pace range verifies at the correctly derived duration", () => {
  const stored = renderWorkoutDescription(parseWorkoutJson(SWIM_400_RANGE)).stored;
  assert.match(
    renderWorkoutDescription(stored).description,
    /22:00\/km-21:00\/km Pace/,
  );
  const event = serverEvent(stored, {
    moving_time: 516,
    workout_doc: {
      duration: 516,
      distance: 400,
      steps: [
        {
          duration: 516,
          distance: 400,
          pace: { start: 1320, end: 1260, units: "secs/km" },
        },
      ],
    },
  });
  const verified = verifyWorkoutEvent(event, stored, {
    eventId: 123,
    description: event.description as string,
  });
  assert.equal(verified.steps.expected, 1);
  assert.equal(verified.steps.actual, 1);
  assert.equal(verified.distance_meters.check, "exact");
});

test("verifyWorkoutEvent: swim duration 10x too long still fails the cap", () => {
  const stored = renderWorkoutDescription(parseWorkoutJson(SWIM_400_RANGE)).stored;
  const event = serverEvent(stored, {
    moving_time: 5157,
    workout_doc: {
      duration: 5157,
      distance: 400,
      steps: [
        {
          duration: 5157,
          distance: 400,
          pace: { start: 1320, end: 1260, units: "secs/km" },
        },
      ],
    },
  });
  assert.throws(
    () =>
      verifyWorkoutEvent(event, stored, {
        eventId: 123,
        description: event.description as string,
      }),
    /exceeds the sanity cap 1118/,
  );
});

test("verifyWorkoutEvent: beginner swim at ~31 min/km verifies under the cap", () => {
  // Prod case (Dec 29, 2026, athlete i874132): 1500m easy swim derived
  // 2820s (31.3 min/km) and tripped the old 2700s/mi cap. Beginner
  // freestyle at easy zones legitimately derives this slow.
  const workout = {
    version: 1,
    sport: "Swim",
    target_metric: "pace",
    sections: [
      {
        name: "Continuous",
        steps: [
          { distance: { m: 1400 }, target: { zone: 1 }, type: "work" },
          { distance: { m: 100 }, target: { zone: 1 }, type: "recovery" },
        ],
      },
    ],
  };
  const stored = renderWorkoutDescription(parseWorkoutJson(workout)).stored;
  const event = serverEvent(stored, {
    moving_time: 2820,
    workout_doc: {
      duration: 2820,
      distance: 1500,
      steps: [
        { duration: 2632, distance: 1400 },
        { duration: 188, distance: 100 },
      ],
    },
  });
  const verified = verifyWorkoutEvent(event, stored, {
    eventId: 175210457,
    description: event.description as string,
  });
  assert.equal(verified.steps.expected, 2);
  assert.equal(verified.steps.actual, 2);
});

test("canonicalJsonStringify: key order does not matter, array order does", () => {
  assert.equal(
    canonicalJsonStringify({ b: 1, a: { d: 4, c: 3 } }),
    canonicalJsonStringify({ a: { c: 3, d: 4 }, b: 1 }),
  );
  assert.notEqual(
    canonicalJsonStringify([1, 2]),
    canonicalJsonStringify([2, 1]),
  );
  assert.equal(canonicalJsonStringify("x"), '"x"');
  assert.equal(canonicalJsonStringify(null), "null");
  assert.equal(canonicalJsonStringify(11), "11");
});

test("verifyWorkoutEvent: steps without type still round-trip (key-order regression, Nov 19 2026)", () => {
  // Prod case (user 880b7343): steps omit `type`, relying on the normalize
  // default. The default appends `type` last, but a zod re-parse puts it in
  // schema position — the old raw-JSON.stringify comparison failed even
  // though the content was identical.
  const stored = renderWorkoutDescription(
    parseWorkoutJson({
      version: 1,
      sport: "Run",
      target_metric: "hr",
      sections: [
        {
          name: "Long run",
          steps: [
            {
              distance: { km: 11 },
              label: "Easy, conversational",
              target: { zone: [1, 2] },
            },
          ],
        },
      ],
    }),
    "Slow and steady, no time pressure.",
  ).stored;
  const event = serverEvent(stored, {
    moving_time: 3960,
    workout_doc: {
      duration: 3960,
      distance: 11000,
      steps: [{ duration: 3960, distance: 11000 }],
    },
  });
  const verified = verifyWorkoutEvent(event, stored, {
    eventId: 123,
    description: event.description as string,
  });
  assert.equal(verified.comment_round_trip, true);
  assert.equal(verified.steps.expected, 1);
});

test("verifyWorkoutEvent: mismatches throw with expected vs actual", () => {
  const stored = renderWorkoutDescription(parseWorkoutJson(THRESHOLD)).stored;
  const base = serverEvent(stored, {
    moving_time: 3594,
    workout_doc: {
      duration: 3594,
      distance: 12070.05,
      steps: [{ duration: 958, distance: 3218.68 }],
    },
  });
  assert.throws(
    () => verifyWorkoutEvent(base, stored, { eventId: 123, description: base.description as string }),
    (e: unknown) => {
      assert.ok(e instanceof Error && e.message.startsWith("[WORKOUT_VERIFY_MISMATCH]"));
      assert.ok(e.message.includes("expected 8, got 1"));
      assert.ok(e.message.includes("left in place"));
      return true;
    },
  );
  // Comment round-trip failure.
  const tampered = {
    ...serverEvent(stored),
    description: "Warmup\n- 2mi Z1 Power",
    workout_doc: {
      duration: 0,
      distance: 12070.05,
      steps: [
        { duration: 958, distance: 3218.68 },
        { reps: 3, steps: [{ duration: 1, distance: 1 }, { duration: 1, distance: 1 }] },
        { duration: 479, distance: 1609.34 },
      ],
    },
  };
  assert.throws(
    () => verifyWorkoutEvent(tampered, stored, { eventId: 123, description: tampered.description as string }),
    /comment round-trip failed/,
  );
});

// ---------------------------------------------------------------------------
// Verify refetch (Nov 24, 2026): re-fetch once when the first verify fails
// on missing data only (Intervals had not parsed the workout yet)
// ---------------------------------------------------------------------------

// The user's Nov 24, 2026 failing shape: one 3.1mi Z2 step, re-fetched
// before Intervals parsed it — steps/duration/distance all null.
function unparsedEvent(stored: StoredWorkoutJson): Record<string, unknown> {
  return serverEvent(stored, { moving_time: undefined, workout_doc: undefined });
}

const SINGLE_3_1_MI: Record<string, unknown> = {
  version: 1,
  sport: "Run",
  target_metric: "power",
  sections: [
    {
      name: "Test",
      steps: [{ distance: { mi: 3.1 }, target: { zone: 2 }, type: "work" }],
    },
  ],
};

test("verifyWorkoutEvent: all-missing data throws missing_data_only=true", () => {
  const stored = renderWorkoutDescription(parseWorkoutJson(SINGLE_3_1_MI)).stored;
  const unparsed = unparsedEvent(stored);
  assert.throws(
    () => verifyWorkoutEvent(unparsed, stored, { eventId: 123, description: unparsed.description as string }),
    (e: unknown) => {
      assert.ok(e instanceof Error && e.message.startsWith("[WORKOUT_VERIFY_MISMATCH]"));
      assert.ok(e.message.includes("workout_doc.steps is missing"));
      assert.equal((e as { detail?: { missing_data_only?: unknown } }).detail?.missing_data_only, true);
      assert.equal(isMissingDataVerifyError(e), true);
      return true;
    },
  );
});

test("verifyWorkoutEvent: wrong-value failures are not missing-data-only", () => {
  const stored = renderWorkoutDescription(parseWorkoutJson(THRESHOLD)).stored;
  // Steps present but the wrong count.
  const wrongSteps = serverEvent(stored, {
    moving_time: 3594,
    workout_doc: {
      duration: 3594,
      distance: 12070.05,
      steps: [{ duration: 958, distance: 3218.68 }],
    },
  });
  assert.throws(
    () => verifyWorkoutEvent(wrongSteps, stored, { eventId: 123, description: wrongSteps.description as string }),
    (e: unknown) => {
      assert.equal((e as { detail?: { missing_data_only?: unknown } }).detail?.missing_data_only, false);
      assert.equal(isMissingDataVerifyError(e), false);
      return true;
    },
  );
  // Duration present but over the sanity cap (the swim 10x case).
  const swimStored = renderWorkoutDescription(parseWorkoutJson(SWIM_400_RANGE)).stored;
  const overCap = serverEvent(swimStored, {
    moving_time: 5157,
    workout_doc: {
      duration: 5157,
      distance: 400,
      steps: [{ duration: 5157, distance: 400, pace: { start: 1320, end: 1260, units: "secs/km" } }],
    },
  });
  assert.throws(
    () => verifyWorkoutEvent(overCap, swimStored, { eventId: 123, description: overCap.description as string }),
    (e: unknown) => {
      assert.equal((e as { detail?: { missing_data_only?: unknown } }).detail?.missing_data_only, false);
      assert.equal(isMissingDataVerifyError(e), false);
      return true;
    },
  );
  // Comment round-trip failure with all data present.
  const tampered = {
    ...serverEvent(stored),
    description: "Warmup\n- 2mi Z1 Power",
    workout_doc: {
      duration: 0,
      distance: 12070.05,
      steps: [
        { duration: 958, distance: 3218.68 },
        { reps: 3, steps: [{ duration: 1, distance: 1 }, { duration: 1, distance: 1 }] },
        { duration: 479, distance: 1609.34 },
      ],
    },
  };
  assert.throws(
    () => verifyWorkoutEvent(tampered, stored, { eventId: 123, description: tampered.description as string }),
    (e: unknown) => {
      assert.equal((e as { detail?: { missing_data_only?: unknown } }).detail?.missing_data_only, false);
      assert.equal(isMissingDataVerifyError(e), false);
      return true;
    },
  );
});

test("isMissingDataVerifyError: false for non-verify errors", () => {
  assert.equal(isMissingDataVerifyError(new Error("boom")), false);
  assert.equal(isMissingDataVerifyError(new Error("[WORKOUT_VALIDATION] bad input")), false);
  assert.equal(isMissingDataVerifyError(new Error("[WORKOUT_VERIFY_MISMATCH] no detail attached")), false);
  assert.equal(isMissingDataVerifyError(null), false);
  assert.equal(isMissingDataVerifyError("WORKOUT_VERIFY_MISMATCH"), false);
});

test("verifyWorkoutEventWithRetry: refetches once on missing data, then verifies", async () => {
  assert.equal(VERIFY_REFETCH_DELAY_MS, 2000);
  const stored = renderWorkoutDescription(parseWorkoutJson(SINGLE_3_1_MI)).stored;
  const missing = unparsedEvent(stored);
  const parsed = serverEvent(stored, {
    moving_time: 1320,
    workout_doc: {
      duration: 1320,
      distance: 4988.95,
      steps: [{ duration: 1320, distance: 4988.95 }],
    },
  });
  const sleeps: number[] = [];
  let refetches = 0;
  const logged: unknown[] = [];
  const verified = await verifyWorkoutEventWithRetry({
    fetched: missing,
    refetch: async () => {
      refetches++;
      return parsed;
    },
    workout: stored,
    eventId: 123,
    description: missing.description as string,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    onRefetch: ({ error }) => {
      logged.push(error);
    },
  });
  assert.equal(verified.steps.expected, 1);
  assert.equal(verified.steps.actual, 1);
  assert.deepEqual(sleeps, [2000]);
  assert.equal(refetches, 1);
  assert.equal(logged.length, 1);
  assert.equal(isMissingDataVerifyError(logged[0]), true);
});

test("verifyWorkoutEventWithRetry: wrong-value failure throws immediately, no refetch", async () => {
  const stored = renderWorkoutDescription(parseWorkoutJson(THRESHOLD)).stored;
  const wrongSteps = serverEvent(stored, {
    moving_time: 3594,
    workout_doc: {
      duration: 3594,
      distance: 12070.05,
      steps: [{ duration: 958, distance: 3218.68 }],
    },
  });
  let slept = 0;
  let refetched = 0;
  let logged = 0;
  await assert.rejects(
    () =>
      verifyWorkoutEventWithRetry({
        fetched: wrongSteps,
        refetch: async () => {
          refetched++;
          return wrongSteps;
        },
        workout: stored,
        eventId: 123,
        description: wrongSteps.description as string,
        sleep: async () => {
          slept++;
        },
        onRefetch: () => {
          logged++;
        },
      }),
    /\[WORKOUT_VERIFY_MISMATCH\]/,
  );
  assert.equal(slept, 0);
  assert.equal(refetched, 0);
  assert.equal(logged, 0);
});

test("verifyWorkoutEventWithRetry: still missing after refetch throws the fresh error", async () => {
  const stored = renderWorkoutDescription(parseWorkoutJson(SINGLE_3_1_MI)).stored;
  const missing = unparsedEvent(stored);
  const sleeps: number[] = [];
  let refetches = 0;
  let logged = 0;
  await assert.rejects(
    () =>
      verifyWorkoutEventWithRetry({
        fetched: missing,
        refetch: async () => {
          refetches++;
          return unparsedEvent(stored);
        },
        workout: stored,
        eventId: 123,
        description: missing.description as string,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        onRefetch: () => {
          logged++;
        },
      }),
    (e: unknown) => {
      assert.ok(e instanceof Error && e.message.includes("workout_doc.steps is missing"));
      assert.equal(isMissingDataVerifyError(e), true);
      return true;
    },
  );
  assert.deepEqual(sleeps, [2000]);
  assert.equal(refetches, 1);
  assert.equal(logged, 1);
});

// ---------------------------------------------------------------------------
// Intervals error wrapping
// ---------------------------------------------------------------------------

test("toIntervalsError: HTTP errors carry status, step, retryability", () => {
  const err = toIntervalsError(
    {
      status: 429,
      method: "POST",
      path: "/athlete/0/events",
      body: "rate limited",
      message: "Intervals POST /athlete/0/events → 429: rate limited",
    },
    "create",
    123,
  );
  assert.ok(err.message.startsWith("[INTERVALS_HTTP_ERROR]"));
  assert.ok(err.message.includes('"retryable":true'));
  assert.ok(err.message.includes('"event_id":123'));

  const clientErr = toIntervalsError(
    {
      status: 400,
      method: "POST",
      path: "/athlete/0/events",
      body: "bad payload",
      message: "Intervals POST /athlete/0/events → 400: bad payload",
    },
    "create",
  );
  assert.ok(clientErr.message.includes('"retryable":false'));

  const netErr = toIntervalsError(new TypeError("fetch failed"), "verify re-fetch");
  assert.ok(netErr.message.includes('"retryable":true'));
  assert.ok(netErr.message.includes("no HTTP response"));

  // Workout errors pass through untouched.
  const w = new Error("[WORKOUT_VALIDATION] nope");
  assert.equal(toIntervalsError(w, "create"), w);
});

// ---------------------------------------------------------------------------
// Race-category guard (Nov 25, 2026): Intervals never parses structured
// workouts on race events (workout_doc stays null), so the server rejects
// them up front instead of creating an event that can never verify.
// ---------------------------------------------------------------------------

test("race guard: RACE_A, RACE_B, RACE_C reject structured workouts", () => {
  for (const category of ["RACE_A", "RACE_B", "RACE_C"]) {
    assert.throws(
      () => assertStructuredWorkoutAllowedForCategory(category),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(err.message.startsWith("[WORKOUT_VALIDATION]"));
        assert.ok(err.message.includes(category));
        assert.ok(err.message.includes("does not parse structured workouts"));
        assert.ok(err.message.includes(`"category":"${category}"`));
        assert.ok(err.message.includes("raw DSL `description`"));
        return true;
      },
    );
  }
});

test("race guard: WORKOUT, NOTE, PLAN, and undefined allow structured workouts", () => {
  for (const category of ["WORKOUT", "NOTE", "PLAN", undefined]) {
    assert.doesNotThrow(() =>
      assertStructuredWorkoutAllowedForCategory(category),
    );
  }
});

test("missing target: plain-English error naming section and step", () => {
  const input = {
    version: 1,
    sport: "Run",
    target_metric: "power",
    sections: [
      {
        name: "Main",
        steps: [
          { duration: { minutes: 10 }, target: { pct: 90 }, type: "work" },
          { duration: { minutes: 2 }, type: "recovery" },
          { duration: { minutes: 10 }, type: "work", label: "Second rep" },
        ],
      },
    ],
  };
  assert.throws(
    () => parseWorkoutJson(input),
    (e: unknown) => {
      const msg = e instanceof Error ? e.message : String(e);
      assert.match(msg, /Step 2 in section "Main" has no target/);
      assert.match(msg, /1 more step/);
      assert.match(msg, /including recovery steps/);
      assert.match(msg, /\{zone: 1\}/);
      return true;
    },
  );
});

test("missing target: malformed shapes fall through to schema validation", () => {
  assert.throws(() => parseWorkoutJson(null), /failed validation/);
  assert.throws(
    () => parseWorkoutJson({ version: 1, sections: "nope" }),
    /failed validation/,
  );
});


test("surface + incline: stored round-trip, (inc:N) step text", () => {
  const workout = parseWorkoutJson({
    version: 1,
    sport: "Run",
    target_metric: "power",
    meta: { surface: "treadmill" },
    sections: [
      { name: "Warmup", steps: [{ duration: { minutes: 15 }, target: { zone: 1 }, incline: 1 }] },
      {
        name: "Hill",
        repeat: 4,
        steps: [
          { duration: { minutes: 5 }, target: { pct: [100, 115] }, incline: 8 },
          { duration: { seconds: 90 }, target: { zone: 1 }, incline: 1 },
        ],
      },
    ],
  });
  const { description, stored } = renderWorkoutDescription(workout, "Hill session.");
  assert.match(description, /Surface: treadmill\./);
  // Incline renders as (inc:N) step text (ecosystem convention,
  // Intervals preserves it; a literal % would parse as a target).
  assert.match(description, /- \(inc:1\) 15m Z1 Power/);
  assert.match(description, /- \(inc:8\) 5m 100-115%/);
  assert.match(description, /- \(inc:1\) 90s Z1 Power/);
  assert.ok(!description.includes("% incline"));
  const extracted = extractWorkoutFromDescription(description);
  assert.equal(extracted?.meta?.surface, "treadmill");
  assert.equal(extracted?.sections[1].steps[0].incline, 8);
  assert.deepEqual(extracted, stored);
  // Invalid surface / incline rejected.
  assert.throws(() =>
    parseWorkoutJson({ ...workout, meta: { surface: "moon" } }),
  );
  const bad = JSON.parse(JSON.stringify(workout));
  bad.sections[0].steps[0].incline = 99;
  assert.throws(() => parseWorkoutJson(bad));
});
