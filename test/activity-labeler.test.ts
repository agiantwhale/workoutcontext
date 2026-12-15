// Unit tests for the activity-interval auto-labeler (issue #163).
// The labeler builds intervals directly from the plan (no detected
// intervals needed). Run with: npm test (node --test, type stripping)
import test from "node:test";
import assert from "node:assert/strict";
import {
  deriveLabelSpec,
  deriveLapLabelSpec,
  extractStreams,
  isAlreadyLabeled,
  sanitizeLaps,
  specOverlaps,
  verifySpec,
  type DetectedInterval,
  type LabelSpecEntry,
  type StreamSet,
} from "../src/activity-labeler.ts";
import {
  expandSteps,
  type StoredWorkoutJson,
} from "../src/workout-render.ts";

// --- Fixture builders -------------------------------------------------------

// Streams sampled every `step` seconds: time[i] = i*step, distance[i] =
// 3*i*step meters (3 m/s), watts from a per-second function. Length is
// floor(totalSeconds / step) + 1.
function makeStreams(
  totalSeconds: number,
  wattsAt: (t: number) => number,
  step = 1,
): StreamSet {
  const time: Array<number | null> = [];
  const distance: Array<number | null> = [];
  const watts: Array<number | null> = [];
  const n = Math.floor(totalSeconds / step) + 1;
  for (let i = 0; i < n; i++) {
    time.push(i * step);
    distance.push(3 * i * step);
    watts.push(wattsAt(i * step));
  }
  return { time, distance, watts };
}

function iv(
  start: number,
  end: number,
  avgW: number,
  type = "WORK",
): DetectedInterval {
  return {
    id: start,
    start_index: start,
    end_index: end,
    moving_time: end - start,
    average_watts: avgW,
    type,
    label: null,
  };
}

// Warmup 4mi Z1 + 6x (0.1km Z5 / 0.2km Z1) + Cooldown 0.3km Z1.
// At 3 m/s the plan windows end at 2146, 2180, 2246, 2280, 2346, 2380,
// 2446, 2480, 2546, 2580, 2646, 2680, 2746, 2846 seconds.
const stridesPlan: StoredWorkoutJson = {
  version: 1,
  sport: "Run",
  target_metric: "power",
  sections: [
    { name: "Warmup", steps: [{ distance: { mi: 4 }, target: { zone: 1 } }] },
    {
      name: "Strides",
      repeat: 6,
      steps: [
        { distance: { km: 0.1 }, target: { zone: 5 }, label: "Stride {n}" },
        { distance: { km: 0.2 }, target: { zone: 1 } },
      ],
    },
    {
      name: "Cooldown",
      steps: [{ distance: { km: 0.3 }, target: { zone: 1 } }],
    },
  ],
};

const STRIDE_WORK: Array<[number, number]> = [
  [2146, 2180],
  [2246, 2280],
  [2346, 2380],
  [2446, 2480],
  [2546, 2580],
  [2646, 2680],
];

function stridesWattsAt(t: number): number {
  for (const [a, b] of STRIDE_WORK) {
    if (t >= a && t < b) return 350;
  }
  if (t >= 2746) return 190; // cooldown
  return 200; // warmup + recoveries
}

// Flat threshold plan (a repeat would add a trailing rest — see the
// Nov 8 note in MEMORY.md). Flat steps carry explicit types: the
// normalizer would default every step in a non-repeat section to work.
const thresholdPlan: StoredWorkoutJson = {
  version: 1,
  sport: "Run",
  target_metric: "power",
  sections: [
    {
      name: "Warmup",
      steps: [{ duration: { minutes: 10 }, target: { zone: 1 } }],
    },
    {
      name: "Threshold",
      steps: [
        {
          duration: { minutes: 20 },
          target: { zone: 4 },
          type: "work",
          label: "Rep 1",
        },
        {
          duration: { minutes: 5 },
          target: { zone: 1 },
          type: "recovery",
          label: "Rest 1",
        },
        {
          duration: { minutes: 20 },
          target: { zone: 4 },
          type: "work",
          label: "Rep 2",
        },
      ],
    },
    {
      name: "Cooldown",
      steps: [{ duration: { minutes: 10 }, target: { zone: 1 } }],
    },
  ],
};

const easyPlan: StoredWorkoutJson = {
  version: 1,
  sport: "Run",
  target_metric: "power",
  sections: [
    {
      name: "Easy",
      steps: [{ distance: { mi: 5 }, target: { zone: 1 }, type: "recovery" }],
    },
  ],
};

// Multi-section easy plan: every step is recovery, so the entries merge
// into one interval (same-type merge — the server would merge them on
// write). The merged label is the last step's label.
const easySectionsPlan: StoredWorkoutJson = {
  version: 1,
  sport: "Run",
  target_metric: "power",
  sections: [
    { name: "Warmup", steps: [{ distance: { mi: 1 }, target: { zone: 1 }, type: "recovery" }] },
    { name: "Easy", steps: [{ distance: { mi: 3 }, target: { zone: 1 }, type: "recovery" }] },
    {
      name: "Cooldown",
      steps: [{ distance: { km: 0.5 }, target: { zone: 1 }, type: "recovery" }],
    },
  ],
};

function labelsOf(spec: LabelSpecEntry[]): Array<[string, string]> {
  return spec.map((e) => [e.type, e.label]);
}

function derive(
  plan: StoredWorkoutJson,
  opts: {
    streams: StreamSet;
    movingTime: number;
  },
) {
  return deriveLabelSpec({
    steps: expandSteps(plan),
    streams: opts.streams,
    movingTime: opts.movingTime,
  });
}

// Lap-respecting derivation: same inputs, plus the watch's detected
// intervals (laps) as the structure.
function deriveLap(
  plan: StoredWorkoutJson,
  detected: DetectedInterval[],
  opts: {
    streams: StreamSet;
    movingTime: number;
  },
) {
  return deriveLapLabelSpec({
    steps: expandSteps(plan),
    streams: opts.streams,
    movingTime: opts.movingTime,
    detected,
  });
}

// --- Streams ----------------------------------------------------------------

test("extractStreams unwraps the array form and keeps index alignment", () => {
  const s = extractStreams([
    { type: "time", data: [0, 1, 2] },
    { type: "distance", data: [0, 3, 6] },
    { type: "watts", data: [200, null, 210] },
  ]);
  assert.deepEqual(s.time, [0, 1, 2]);
  assert.deepEqual(s.distance, [0, 3, 6]);
  assert.deepEqual(s.watts, [200, null, 210]);
});

test("extractStreams accepts a keyed object defensively", () => {
  const s = extractStreams({ time: [0, 1], distance: [0, 3] });
  assert.deepEqual(s.time, [0, 1]);
  assert.deepEqual(s.distance, [0, 3]);
  assert.deepEqual(s.watts, []);
});

// --- Strides ----------------------------------------------------------------

test("strides run builds the plan intervals (Warmup / Stride N / Easy / Cooldown)", () => {
  const r = derive(stridesPlan, {
    streams: makeStreams(2846, stridesWattsAt),
    movingTime: 2846,
  });
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.equal(r.planSteps, 14);
  assert.equal(r.extraCount, 0);
  // The last recovery and the Cooldown are adjacent RECOVERY steps, so
  // they merge into one interval labeled Cooldown — 13 entries, not 14.
  assert.equal(r.spec.length, 13);
  assert.deepEqual(labelsOf(r.spec), [
    ["RECOVERY", "Warmup"],
    ["WORK", "Stride 1"],
    ["RECOVERY", "Easy"],
    ["WORK", "Stride 2"],
    ["RECOVERY", "Easy"],
    ["WORK", "Stride 3"],
    ["RECOVERY", "Easy"],
    ["WORK", "Stride 4"],
    ["RECOVERY", "Easy"],
    ["WORK", "Stride 5"],
    ["RECOVERY", "Easy"],
    ["WORK", "Stride 6"],
    ["RECOVERY", "Cooldown"],
  ]);
  assert.deepEqual(
    r.spec.map((e) => [e.start_index, e.end_index]),
    [
      [0, 2146],
      [2146, 2180],
      [2180, 2246],
      [2246, 2280],
      [2280, 2346],
      [2346, 2380],
      [2380, 2446],
      [2446, 2480],
      [2480, 2546],
      [2546, 2580],
      [2580, 2646],
      [2646, 2680],
      [2680, 2847],
    ],
  );
  // One merge warning (recovery + cooldown).
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /merged into one interval labeled "Cooldown"/);
});

test("strides run at 3 s sampling builds the same intervals (coverage gate, not density)", () => {
  const streams = makeStreams(2846, stridesWattsAt, 3);
  assert.equal(streams.time.length, 949); // 1136 samples would be the dummy's 3 s run
  const r = derive(stridesPlan, {
    streams,
    movingTime: 2846,
  });
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.equal(r.spec.length, 13);
  assert.deepEqual(labelsOf(r.spec), [
    ["RECOVERY", "Warmup"],
    ["WORK", "Stride 1"],
    ["RECOVERY", "Easy"],
    ["WORK", "Stride 2"],
    ["RECOVERY", "Easy"],
    ["WORK", "Stride 3"],
    ["RECOVERY", "Easy"],
    ["WORK", "Stride 4"],
    ["RECOVERY", "Easy"],
    ["WORK", "Stride 5"],
    ["RECOVERY", "Easy"],
    ["WORK", "Stride 6"],
    ["RECOVERY", "Cooldown"],
  ]);
  assert.equal(r.spec[0].start_index, 0);
  assert.equal(r.spec[r.spec.length - 1].end_index, streams.time.length);
  // Boundaries land within one sample (3 s) of the 1 Hz positions.
  assert.ok(Math.abs(r.spec[1].start_index * 3 - 2146) <= 3);
  assert.ok(Math.abs(r.spec[1].end_index * 3 - 2180) <= 3);
});

// --- Threshold ---------------------------------------------------------------

test("threshold run builds Rep 1 / Rest 1 / Rep 2 with flat steps", () => {
  const r = derive(thresholdPlan, {
    streams: makeStreams(3900, (t) =>
      t >= 600 && t < 1800 ? 290 : t >= 2100 && t < 3300 ? 288 : 200,
    ),
    movingTime: 3900,
  });
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.equal(r.planSteps, 5);
  assert.equal(r.warnings.length, 0);
  assert.deepEqual(labelsOf(r.spec), [
    ["RECOVERY", "Warmup"],
    ["WORK", "Rep 1"],
    ["RECOVERY", "Rest 1"],
    ["WORK", "Rep 2"],
    ["RECOVERY", "Cooldown"],
  ]);
  assert.deepEqual(
    r.spec.map((e) => [e.start_index, e.end_index]),
    [
      [0, 600],
      [600, 1800],
      [1800, 2100],
      [2100, 3300],
      [3300, 3901],
    ],
  );
});

// --- Easy --------------------------------------------------------------------

test("easy run: one interval for the whole activity, session label", () => {
  const streams = makeStreams(2707, () => 200);
  const r = derive(easyPlan, {
    streams,
    movingTime: 2707,
  });
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.deepEqual(r.spec, [
    {
      start_index: 0,
      end_index: 2708,
      type: "RECOVERY",
      label: "Easy",
    },
  ]);
});

test("easy run: all-recovery sections merge into one interval", () => {
  const streams = makeStreams(2400, () => 200);
  const r = derive(easySectionsPlan, {
    streams,
    movingTime: 2400,
  });
  assert.equal(r.status, "ok");
  if (r.status === "ok") {
    assert.equal(r.spec.length, 1);
    // Same-type merge: one interval, labeled with the last step's label.
    assert.equal(r.spec[0].label, "Cooldown");
    assert.equal(r.spec[0].type, "RECOVERY");
  }
});

// Single explicitly-typed Z2 work step (Nov 16 2026 As Is run, 6mi + 0.94mi
// extra): the plan says work, so the zone must not collapse it to one
// recovery interval — the tool follows the plan's exact steps.
const aerobicWorkPlan: StoredWorkoutJson = {
  version: 1,
  sport: "Run",
  target_metric: "power",
  sections: [
    {
      name: "Aerobic",
      steps: [{ distance: { mi: 6 }, target: { zone: 2 }, type: "work" }],
    },
  ],
};

test("explicit Z2 work step is not collapsed to one recovery interval (laps)", () => {
  const r = deriveLap(
    aerobicWorkPlan,
    [iv(0, 3219, 234, "WORK"), iv(3219, 3724, 222, "RECOVERY")],
    {
      streams: makeStreams(3724, () => 234),
      movingTime: 3724,
    },
  );
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.equal(r.extraCount, 1);
  assert.deepEqual(
    r.spec.map((e) => [e.start_index, e.end_index, e.type, e.label]),
    [
      [0, 3219, "WORK", "Aerobic"],
      [3219, 3725, "RECOVERY", "Recovery"],
    ],
  );
});

test("explicit Z2 work step is not collapsed to one recovery interval (plan)", () => {
  const r = derive(aerobicWorkPlan, {
    streams: makeStreams(3724, (t) => (t >= 3219 ? 180 : 234)),
    movingTime: 3724,
  });
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.equal(r.extraCount, 1);
  assert.deepEqual(
    r.spec.map((e) => [e.start_index, e.end_index, e.type, e.label]),
    [
      [0, 3219, "WORK", "Aerobic"],
      [3219, 3725, "RECOVERY", "Recovery"],
    ],
  );
});

test("recovery step in an ordinary section takes the section name, not Easy", () => {
  // The same As Is plan, but with the step typed recovery (the dummy's
  // stored plan). The label must come from the plan's section — a
  // hardcoded "Easy" would reproduce the old all-easy session label.
  const recoveryPlan: StoredWorkoutJson = {
    version: 1,
    sport: "Run",
    target_metric: "power",
    sections: [
      {
        name: "Aerobic",
        steps: [{ distance: { mi: 6 }, target: { zone: 2 }, type: "recovery" }],
      },
    ],
  };
  const r = deriveLap(recoveryPlan, [iv(0, 3219)], {
    streams: makeStreams(3724, () => 234),
    movingTime: 3724,
  });
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.deepEqual(r.spec, [
    { start_index: 0, end_index: 3725, type: "RECOVERY", label: "Aerobic" },
  ]);
});

// --- Extras -------------------------------------------------------------------

test("extra easy time past the plan is absorbed into the Cooldown", () => {
  const r = derive(stridesPlan, {
    streams: makeStreams(3146, (t) => (t >= 2846 ? 180 : stridesWattsAt(t))),
    movingTime: 3146,
  });
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.equal(r.extraCount, 0);
  assert.equal(r.spec.length, 13);
  assert.deepEqual(r.spec[r.spec.length - 1], {
    start_index: 2680,
    end_index: 3147,
    type: "RECOVERY",
    label: "Cooldown",
  });
  assert.ok(
    r.warnings.some((w) =>
      w.includes('merged into the final recovery interval "Cooldown"'),
    ),
  );
});

test("extra hard time past the plan is still recovery", () => {
  // Executed power no longer classifies trailing time: even 300W past the
  // plan merges into the Cooldown — the plan, not the execution, labels.
  const r = derive(stridesPlan, {
    streams: makeStreams(2966, (t) => (t >= 2846 ? 300 : stridesWattsAt(t))),
    movingTime: 2966,
  });
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.equal(r.extraCount, 0);
  assert.equal(r.spec.length, 13);
  assert.deepEqual(r.spec[r.spec.length - 1], {
    start_index: 2680,
    end_index: 2967,
    type: "RECOVERY",
    label: "Cooldown",
  });
});

test("trailing time needs no power data at all", () => {
  const base = makeStreams(3146, (t) => (t >= 2846 ? 180 : stridesWattsAt(t)));
  const r = derive(stridesPlan, {
    streams: { ...base, watts: base.watts.map(() => null) },
    movingTime: 3146,
  });
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.equal(r.spec.length, 13);
  assert.equal(r.spec[r.spec.length - 1].label, "Cooldown");
});

// --- Truncation ---------------------------------------------------------------

test("recorded data ending mid-plan truncates at the open-ended step", () => {
  const r = derive(stridesPlan, {
    streams: makeStreams(2700, stridesWattsAt),
    movingTime: 2700,
  });
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  // The S6 recovery window never resolves (data ends at 2700s); the
  // Cooldown is not reached. 13 entries, last is the open-ended recovery,
  // extended to the full stream (2701 samples, indices 0..2700).
  assert.equal(r.spec.length, 13);
  assert.deepEqual(r.spec[r.spec.length - 1], {
    start_index: 2680,
    end_index: 2701,
    type: "RECOVERY",
    label: "Easy",
  });
  assert.ok(
    r.warnings.some((w) =>
      w.includes('Recorded data ends during "Easy" — 1 later step was not reached.'),
    ),
  );
});

test("recorded data never reaching the first plan step aborts", () => {
  const r = derive(stridesPlan, {
    streams: makeStreams(1000, () => 200),
    movingTime: 1000,
  });
  assert.equal(r.status, "aborted");
  if (r.status === "aborted") {
    assert.equal(r.reason, "alignment_mismatch");
    assert.match(String(r.detail.message), /never reaches the first plan step/);
  }
});

test("a step shorter than the stream sampling is extended by one sample", () => {
  const tinyPlan: StoredWorkoutJson = {
    version: 1,
    sport: "Run",
    target_metric: "power",
    sections: [
      {
        name: "Warmup",
        steps: [{ duration: { seconds: 601 }, target: { zone: 1 } }],
      },
      {
        name: "Threshold",
        steps: [
          {
            duration: { seconds: 1 },
            target: { zone: 4 },
            type: "work",
            label: "Rep 1",
          },
        ],
      },
      {
        name: "Cooldown",
        steps: [{ duration: { seconds: 600 }, target: { zone: 1 } }],
      },
    ],
  };
  const r = derive(tinyPlan, {
    streams: makeStreams(1202, (t) => (t >= 600 && t < 610 ? 350 : 200), 3),
    movingTime: 1202,
  });
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.equal(r.spec.length, 3);
  // The 1 s rep [601–602] lands inside one 3 s sample; it is extended
  // to a single sample instead of collapsing to an empty interval.
  assert.deepEqual(
    r.spec.map((e) => [e.start_index, e.end_index, e.label]),
    [
      [0, 201, "Warmup"],
      [201, 202, "Rep 1"],
      [202, 401, "Cooldown"],
    ],
  );
  assert.ok(r.warnings.some((w) => w.includes("shorter than the stream sampling")));
});

// --- Sparse streams ------------------------------------------------------------

test("empty streams abort (sparse_streams)", () => {
  const r = derive(thresholdPlan, {
    streams: { time: [], distance: [], watts: [] },
    movingTime: 3900,
  });
  assert.equal(r.status, "aborted");
  if (r.status === "aborted") assert.equal(r.reason, "sparse_streams");
});

test("too few time samples for the moving time abort (sparse_streams)", () => {
  // 100 samples spread over 3900 s (39 s spacing): fails the count rule.
  const time: Array<number | null> = [];
  const distance: Array<number | null> = [];
  const watts: Array<number | null> = [];
  for (let i = 0; i < 100; i++) {
    time.push(i * 39);
    distance.push(3 * i * 39);
    watts.push(250);
  }
  const r = derive(thresholdPlan, {
    streams: { time, distance, watts },
    movingTime: 3900,
  });
  assert.equal(r.status, "aborted");
  if (r.status === "aborted") assert.equal(r.reason, "sparse_streams");
});

test("a time stream that stops before the activity ends aborts (sparse_streams)", () => {
  // 1001 samples at 1 Hz, but the activity ran 3900 s: fails coverage.
  const r = derive(thresholdPlan, {
    streams: makeStreams(1000, () => 250),
    movingTime: 3900,
  });
  assert.equal(r.status, "aborted");
  if (r.status === "aborted") assert.equal(r.reason, "sparse_streams");
});

// --- Idempotency / verification -------------------------------------------------

test("verifySpec + isAlreadyLabeled: exact match is a no-op, a differing label is not", () => {
  const spec: LabelSpecEntry[] = [
    { start_index: 0, end_index: 600, type: "RECOVERY", label: "Warmup" },
    { start_index: 600, end_index: 1800, type: "WORK", label: "Rep 1" },
  ];
  const current: DetectedInterval[] = [
    { start_index: 0, end_index: 600, type: "RECOVERY", label: "Warmup" },
    { start_index: 600, end_index: 1800, type: "WORK", label: "Rep 1" },
  ];
  assert.equal(isAlreadyLabeled(current, spec), true);
  const relabeled: DetectedInterval[] = [
    { start_index: 0, end_index: 600, type: "RECOVERY", label: "Easy" },
    { start_index: 600, end_index: 1800, type: "WORK", label: "Rep 1" },
  ];
  assert.equal(isAlreadyLabeled(relabeled, spec), false);
  const v = verifySpec(relabeled, spec);
  assert.equal(v.matched, false);
  assert.equal(v.mismatches.length, 1);
  assert.equal(v.mismatches[0].expected.label, "Warmup");
  assert.equal(v.mismatches[0].actual?.label, "Easy");
});

// --- Parity with the critique script --------------------------------------------

test("threshold spec matches the critique script's quality branch exactly", () => {
  // classify_and_label on the same intervals: >=2 blocks >=60s at >=90% CP
  // (290W, 288W vs CP 278) -> Rep 1 / Rest 1 / Rep 2 with Warmup/Cooldown.
  const r = derive(thresholdPlan, {
    streams: makeStreams(3900, (t) =>
      t >= 600 && t < 1800 ? 290 : t >= 2100 && t < 3300 ? 288 : 200,
    ),
    movingTime: 3900,
  });
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.deepEqual(labelsOf(r.spec), [
    ["RECOVERY", "Warmup"],
    ["WORK", "Rep 1"],
    ["RECOVERY", "Rest 1"],
    ["WORK", "Rep 2"],
    ["RECOVERY", "Cooldown"],
  ]);
});

test("strides spec matches the critique script except the warmup label", () => {
  // classify_and_label on strides: first block "Easy", strides "Stride N",
  // middles "Easy", last "Cooldown". The labeler labels the first block
  // "Warmup" instead — the plan knows it is the Warmup section, which is
  // the intended plan-driven improvement over the script's approximation.
  // The trailing recovery + Cooldown merge into one "Cooldown" interval.
  const r = derive(stridesPlan, {
    streams: makeStreams(2846, stridesWattsAt),
    movingTime: 2846,
  });
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  const types = r.spec.map((e) => e.type);
  assert.deepEqual(types, [
    "RECOVERY",
    "WORK",
    "RECOVERY",
    "WORK",
    "RECOVERY",
    "WORK",
    "RECOVERY",
    "WORK",
    "RECOVERY",
    "WORK",
    "RECOVERY",
    "WORK",
    "RECOVERY",
  ]);
  assert.equal(r.spec[0].label, "Warmup"); // script would say "Easy"
  assert.deepEqual(
    r.spec.slice(1).map((e) => e.label),
    [
      "Stride 1",
      "Easy",
      "Stride 2",
      "Easy",
      "Stride 3",
      "Easy",
      "Stride 4",
      "Easy",
      "Stride 5",
      "Easy",
      "Stride 6",
      "Cooldown",
    ],
  );
});

// --- Lap-respecting derivation ----------------------------------------------

// Threshold plan windows (1 Hz): Warmup [0-600], Rep 1 [600-1800],
// Rest 1 [1800-2100], Rep 2 [2100-3300], Cooldown [3300-3900].
function thresholdWattsAt(t: number): number {
  if ((t >= 600 && t < 1800) || (t >= 2100 && t < 3300)) return 250;
  return 200;
}

test("lap derivation: laps aligned with the plan keep the plan's type and label", () => {
  const r = deriveLap(
    thresholdPlan,
    [iv(0, 600, 200, "RECOVERY"), iv(600, 1800, 250), iv(1800, 2100, 200, "RECOVERY"), iv(2100, 3300, 250), iv(3300, 3900, 200, "RECOVERY")],
    { streams: makeStreams(3900, thresholdWattsAt), movingTime: 3900 },
  );
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.deepEqual(labelsOf(r.spec), [
    ["RECOVERY", "Warmup"],
    ["WORK", "Rep 1"],
    ["RECOVERY", "Rest 1"],
    ["WORK", "Rep 2"],
    ["RECOVERY", "Cooldown"],
  ]);
  assert.deepEqual(
    r.spec.map((e) => [e.start_index, e.end_index]),
    [[0, 600], [600, 1800], [1800, 2100], [2100, 3300], [3300, 3901]],
  );
});

test("lap derivation: a lap press ending Rep 1 early is honored (ordinal match)", () => {
  // Rep 1 ends at 1200 instead of 1800; the rest lap 1200-1800 must be
  // Rest 1, not Rep 1 — the plan's fixed windows would say Rep 1.
  const r = deriveLap(
    thresholdPlan,
    [iv(0, 600, 200, "RECOVERY"), iv(600, 1200, 250), iv(1200, 1800, 200, "RECOVERY"), iv(1800, 3000, 250), iv(3000, 3600, 200, "RECOVERY")],
    {
      streams: makeStreams(3600, (t) => ((t >= 600 && t < 1200) || (t >= 1800 && t < 3000) ? 250 : 200)),
      movingTime: 3600,
    },
  );
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.deepEqual(labelsOf(r.spec), [
    ["RECOVERY", "Warmup"],
    ["WORK", "Rep 1"],
    ["RECOVERY", "Rest 1"],
    ["WORK", "Rep 2"],
    ["RECOVERY", "Cooldown"],
  ]);
  assert.deepEqual(
    r.spec.map((e) => [e.start_index, e.end_index]),
    [[0, 600], [600, 1200], [1200, 1800], [1800, 3000], [3000, 3601]],
  );
});

test("lap derivation: trailing laps merge into a final recovery interval", () => {
  // Coros trailing seconds: a 20 s lap past the plan, after Cooldown.
  const r = deriveLap(
    thresholdPlan,
    [iv(0, 600, 200, "RECOVERY"), iv(600, 1800, 250), iv(1800, 2100, 200, "RECOVERY"), iv(2100, 3300, 250), iv(3300, 3900, 200, "RECOVERY"), iv(3900, 3920, 150, "RECOVERY")],
    { streams: makeStreams(3920, thresholdWattsAt), movingTime: 3920 },
  );
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.equal(r.extraCount, 0);
  assert.deepEqual(
    r.spec.map((e) => [e.start_index, e.end_index, e.type, e.label]),
    [
      [0, 600, "RECOVERY", "Warmup"],
      [600, 1800, "WORK", "Rep 1"],
      [1800, 2100, "RECOVERY", "Rest 1"],
      [2100, 3300, "WORK", "Rep 2"],
      [3300, 3921, "RECOVERY", "Cooldown"],
    ],
  );
  assert.ok(r.warnings.some((w) => w.includes("merged into the final recovery interval")));
});

test("lap derivation: trailing laps after a work step become a new recovery interval", () => {
  const workEndPlan: StoredWorkoutJson = {
    version: 1,
    sport: "Run",
    target_metric: "power",
    sections: [
      { name: "Warmup", steps: [{ duration: { minutes: 10 }, target: { zone: 1 } }] },
      {
        name: "Threshold",
        steps: [{ duration: { minutes: 20 }, target: { zone: 4 }, type: "work", label: "Rep 1" }],
      },
    ],
  };
  const r = deriveLap(
    workEndPlan,
    [iv(0, 600, 200, "RECOVERY"), iv(600, 1800, 250), iv(1800, 1830, 150, "RECOVERY")],
    {
      streams: makeStreams(1830, (t) => (t >= 600 && t < 1800 ? 250 : 200)),
      movingTime: 1830,
    },
  );
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.equal(r.extraCount, 1);
  assert.deepEqual(
    r.spec.map((e) => [e.start_index, e.end_index, e.type, e.label]),
    [
      [0, 600, "RECOVERY", "Warmup"],
      [600, 1800, "WORK", "Rep 1"],
      [1800, 1831, "RECOVERY", "Recovery"],
    ],
  );
  assert.ok(r.warnings.some((w) => w.includes("labeled as a recovery interval")));
});

test("lap derivation: one fewer lap than plan steps warns and labels only the laps present", () => {
  // 4 laps vs 5 steps is inside the ±1 count gate; 3 vs 5 aborts
  // (count_mismatch, covered below).
  const r = deriveLap(
    thresholdPlan,
    [
      iv(0, 600, 200, "RECOVERY"),
      iv(600, 1800, 250),
      iv(1800, 2100, 200, "RECOVERY"),
      iv(2100, 3300, 250),
    ],
    { streams: makeStreams(3900, thresholdWattsAt), movingTime: 3900 },
  );
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.deepEqual(labelsOf(r.spec), [
    ["RECOVERY", "Warmup"],
    ["WORK", "Rep 1"],
    ["RECOVERY", "Rest 1"],
    ["WORK", "Rep 2"],
  ]);
  assert.ok(r.warnings.some((w) => w.includes("not reached")));
});

test("lap derivation: no usable detected intervals aborts", () => {
  const r = deriveLap(thresholdPlan, [], {
    streams: makeStreams(3900, thresholdWattsAt),
    movingTime: 3900,
  });
  assert.equal(r.status, "aborted");
  if (r.status !== "aborted") return;
  assert.equal(r.reason, "alignment_mismatch");
});

test("lap derivation: the [0-0] artifact is dropped, not matched", () => {
  const r = deriveLap(
    thresholdPlan,
    [iv(0, 0, 0, "RECOVERY"), iv(0, 600, 200, "RECOVERY"), iv(600, 1800, 250), iv(1800, 2100, 200, "RECOVERY"), iv(2100, 3300, 250), iv(3300, 3900, 200, "RECOVERY")],
    { streams: makeStreams(3900, thresholdWattsAt), movingTime: 3900 },
  );
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.equal(r.spec.length, 5);
  assert.equal(r.spec[0].start_index, 0);
  assert.equal(r.spec[0].end_index, 600);
});

// --- Overlap sanitization (Dec 14, 2026 prod 422) ---------------------------

test("sanitizeLaps: contained lap dropped (prod shape (0,149)+(137,143))", () => {
  const warnings: string[] = [];
  const kept = sanitizeLaps(
    [
      { start: 0, end: 149 },
      { start: 137, end: 143 },
      { start: 149, end: 300 },
    ],
    warnings,
  );
  assert.deepEqual(kept, [
    { start: 0, end: 149 },
    { start: 149, end: 300 },
  ]);
  assert.ok(warnings.some((w) => w.includes("contained")));
});

test("sanitizeLaps: partial overlap clipped to previous end", () => {
  const warnings: string[] = [];
  const kept = sanitizeLaps(
    [
      { start: 0, end: 100 },
      { start: 90, end: 180 },
    ],
    warnings,
  );
  assert.deepEqual(kept, [
    { start: 0, end: 100 },
    { start: 100, end: 180 },
  ]);
  assert.ok(warnings.some((w) => w.includes("clipped")));
});

test("sanitizeLaps: clip-to-degenerate lap dropped", () => {
  const warnings: string[] = [];
  const kept = sanitizeLaps(
    [
      { start: 0, end: 100 },
      { start: 50, end: 100 },
    ],
    warnings,
  );
  assert.deepEqual(kept, [{ start: 0, end: 100 }]);
});

test("sanitizeLaps: normal non-overlapping sequence unchanged, no warnings", () => {
  const warnings: string[] = [];
  const input = [
    { start: 0, end: 600 },
    { start: 600, end: 1800 },
    { start: 1800, end: 2100 },
  ];
  assert.deepEqual(sanitizeLaps(input, warnings), input);
  assert.deepEqual(warnings, []);
});

test("lap derivation: unsorted overlapping laps sanitize before matching", () => {
  const r = deriveLap(
    thresholdPlan,
    [
      iv(600, 1800, 250),
      iv(0, 600, 200, "RECOVERY"),
      iv(500, 550, 200, "RECOVERY"),
      iv(1800, 2100, 200, "RECOVERY"),
      iv(2100, 3300, 250),
      iv(3300, 3900, 200, "RECOVERY"),
    ],
    { streams: makeStreams(3900, thresholdWattsAt), movingTime: 3900 },
  );
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.equal(specOverlaps(r.spec), false);
  assert.deepEqual(
    r.spec.map((e) => [e.start_index, e.end_index]),
    [
      [0, 600],
      [600, 1800],
      [1800, 2100],
      [2100, 3300],
      [3300, 3901],
    ],
  );
  assert.ok(r.warnings.some((w) => w.includes("contained")));
});

test("specOverlaps: detects overlap, accepts abutting", () => {
  const entry = (s: number, e: number): LabelSpecEntry => ({
    start_index: s,
    end_index: e,
    type: "WORK",
    label: "x",
  });
  assert.equal(specOverlaps([entry(0, 149), entry(137, 143)]), true);
  assert.equal(specOverlaps([entry(0, 149), entry(149, 300)]), false);
  assert.equal(specOverlaps([]), false);
});

// --- Count gate (±1, Dec 15, 2026) ------------------------------------------
// thresholdPlan has 5 steps. Laps are 600s blocks; streams cover 4200s.

function lapBlocks(n: number): DetectedInterval[] {
  return Array.from({ length: n }, (_, i) =>
    iv(i * 600, (i + 1) * 600, 200, i % 2 ? "WORK" : "RECOVERY"),
  );
}

test("count gate: exact match, +1 and -1 proceed", () => {
  for (const n of [5, 6, 4]) {
    const r = deriveLap(thresholdPlan, lapBlocks(n), {
      streams: makeStreams(4200, thresholdWattsAt),
      movingTime: 4200,
    });
    assert.equal(r.status, "ok", `${n} laps vs 5 steps`);
  }
});

test("count gate: +2 and -2 abort with count_mismatch and both counts", () => {
  for (const n of [7, 3]) {
    const r = deriveLap(thresholdPlan, lapBlocks(n), {
      streams: makeStreams(4200, thresholdWattsAt),
      movingTime: 4200,
    });
    assert.equal(r.status, "aborted", `${n} laps vs 5 steps`);
    if (r.status !== "aborted") return;
    assert.equal(r.reason, "count_mismatch");
    assert.equal(r.detail.plan_steps, 5);
    assert.equal(r.detail.detected_intervals, n);
    assert.equal(r.detail.tolerance, 1);
  }
});

test("count gate: compared post-sanitize (prod shape (0,149)+(137,143) counts as 1)", () => {
  // easyPlan has 1 step; raw detected = 2 (would be +1, still inside
  // tolerance), sanitized = 1 (exact). Use a 1-step plan with the prod
  // shape plus two more contained laps: raw 4 vs 1 step would abort,
  // sanitized 1 vs 1 proceeds — proving the post-sanitize comparison.
  const r = deriveLap(
    easyPlan,
    [iv(0, 149, 200, "RECOVERY"), iv(137, 143, 200), iv(10, 20, 200), iv(30, 40, 200)],
    { streams: makeStreams(200, () => 200), movingTime: 200 },
  );
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.ok(r.warnings.some((w) => w.includes("contained")));
});

test("trailing ≤2s artifact interval dropped before count gate (Dec 15 prod shape)", () => {
  // easyPlan = 1 step. Detected: the step lap, a 49s overshoot lap, and
  // the server's stray 1s RECOVERY artifact (no distance). Raw 3 vs 1
  // would abort; artifact dropped → 2 vs 1 proceeds.
  const artifact = { ...iv(4545, 4546, 0, "RECOVERY"), distance: null };
  const r = deriveLap(
    easyPlan,
    [iv(0, 4496, 236), iv(4496, 4545, 244), artifact],
    { streams: makeStreams(4546, () => 236), movingTime: 4545 },
  );
  assert.equal(r.status, "ok");
  if (r.status !== "ok") return;
  assert.ok(r.warnings.some((w) => w.includes("artifact")));
});

test("trailing short interval WITH distance is kept (real lap)", () => {
  const short = { ...iv(4545, 4547, 244), distance: 8 };
  const r = deriveLap(
    easyPlan,
    [iv(0, 4496, 236), iv(4496, 4545, 244), short],
    { streams: makeStreams(4547, () => 236), movingTime: 4547 },
  );
  assert.equal(r.status, "aborted");
  if (r.status !== "aborted") return;
  assert.equal(r.reason, "count_mismatch");
});

test("count gate: window-based path has no detected laps and is ungated", () => {
  const r = derive(thresholdPlan, {
    streams: makeStreams(3900, thresholdWattsAt),
    movingTime: 3900,
  });
  assert.equal(r.status, "ok");
});
