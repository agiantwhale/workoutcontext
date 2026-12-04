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
// It renders both shapes from Hevy data using the checked template map
// below, and validates what it emits against zod schemas mirroring the
// published JSON Schema (#/$defs/plan and #/$defs/done).
//
// Conventions (verified live Dec 3–4, 2026 on Jae's lifts):
//   - Hevy stores the COMBINED weight (both hands / the whole bar);
//     Cadence kg is PER IMPLEMENT. Renderer divides by `implements`
//     (Bench Press (Dumbbell) 31.75 kg total → 15.88 kg/hand, impl 2).
//     The map's `i` is the library entry's implements unless overridden
//     (barbell/kettlebell templates mapped to a dumbbell entry use i: 1 —
//     one bar, one kettlebell — so the weight is not halved).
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
// Map provenance: built Dec 4, 2026 from Hevy's 451 built-in templates
// vs Cadence's 770-entry library (exercises.json, CC BY-SA 4.0). Matcher:
// normalized-token Dice + alias-first + equipment/type signals; 324
// auto-accepted at score >= 1.15 (audited: no measure-incompatible rows),
// 102 hand-resolved from top-5 candidates, 25 with no Cadence entry
// (cardio/activity templates + genuinely absent exercises: smith
// deadlift, machine lat pulldown, sled pull, sandbag lunge, vertical
// traction, dragonfly, spiderman, halo, plate curl/press, press under,
// around-the-world, jack-knife/crossover/squat-row suspension variants).
// Result: 426 mapped, 25 name-only fallback. Generator + matcher:
// ~/workspace (hevy-cadence-map-final.json, match_hevy_v2.py,
// build_final_map.py). Both libraries change over time; re-run the
// matcher when either ships new entries.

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

// === Map ====================================================================
//
// One entry per Hevy built-in template id:
//   c — Cadence exercise id
//   m — measure (from the Cadence library entry)
//   t — Hevy template title (readability + miss-logging)
//   p — per_side (only when true)
//   i — implements (only when != 1; library default, with barbell /
//       kettlebell overrides noted above)
// No entry = the template has no Cadence counterpart; the renderer falls
// back to name-only rendering (slug id + Hevy title, measure from sets).

// BEGIN GENERATED MAP — regenerate with ~/workspace/build_final_map.py
export const HEVY_CADENCE_MAP: Record<
  string,
  { c: string; m: CadenceMeasure; t: string; p?: true; i?: number }
> = {
  "018ADC12": { c: "pendelay-rows", m: "weight_reps", t: "Pendlay Row (Barbell)" },
  "01A35BF9": { c: "biceps-curls-with-sz-bar", m: "weight_reps", t: "EZ Bar Biceps Curl" },
  "0222DB42": { c: "rowing-machine", m: "distance_time", t: "Rowing Machine" },
  "022DF610": { c: "sit-ups", m: "reps", t: "Sit Up" },
  "023943F1": { c: "weighted-pull-up", m: "weighted_reps", t: "Chin Up (Weighted)" },
  "026FD047": { c: "dumbbell-side-bend", m: "weight_reps", t: "Side Bend (Dumbbell)", p: true },
  "0393F233": { c: "seated-cable-row", m: "weight_reps", t: "Seated Cable Row - V Grip (Cable)" },
  "040BA2E3": { c: "jump-rope-basic-jumps", m: "time", t: "Jump Rope" },
  "046E25A2": { c: "close-grip-lat-pull-down", m: "weight_reps", t: "Reverse Grip Lat Pulldown (Cable)" },
  "0482DA98": { c: "leg-raises-standing", m: "reps", t: "Leg Raise Parallel Bars" },
  "05293BCA": { c: "dumbbell-sumo-squat", m: "weight_reps", t: "Sumo Squat (Dumbbell)" },
  "05487216": { c: "single-arm-kettlebell-row", m: "weight_reps", t: "Gorilla Row (Kettlebell)", p: true },
  "059E835D": { c: "shoulder-press-on-machine", m: "weight_reps", t: "Shoulder Press (Machine Plates)" },
  "062AB91A": { c: "sitting-calf-raises", m: "weight_reps", t: "Seated Calf Raise" },
  "06745E58": { c: "double-leg-calf-raise", m: "reps", t: "Standing Calf Raise" },
  "073032BB": { c: "shoulder-press-barbell", m: "weight_reps", t: "Standing Military Press (Barbell)" },
  "07B38369": { c: "incline-bench-press-dumbbell", m: "weight_reps", t: "Incline Bench Press (Dumbbell)", i: 2 },
  "07EBC4DC": { c: "box-jumps", m: "reps", t: "Lateral Box Jump" },
  "084A67CA": { c: "battle-ropes", m: "time", t: "Battle Ropes" },
  "08590920": { c: "knee-raises", m: "reps", t: "Hanging Knee Raise" },
  "08A2974E": { c: "chest-supported-t-bar-row", m: "weight_reps", t: "T Bar Row" },
  "091737FA": { c: "seated-back-extension-machine", m: "weight_reps", t: "Back Extension (Weighted Hyperextension)" },
  "09C9F635": { c: "leg-raises-lying", m: "reps", t: "Lying Leg Raise" },
  "0B4C1902": { c: "biceps-with-trx", m: "reps", t: "Bicep Curl (Suspension)" },
  "0B841777": { c: "shrugs-barbells", m: "weight_reps", t: "Shrug (Barbell)" },
  "0B9B92BA": { c: "romanian-deadlift", m: "weight_reps", t: "Romanian Deadlift (Smith Machine)" },
  "0E4523F4": { c: "wrist-roller", m: "weight_reps", t: "Wrist Roller" },
  "0E608350": { c: "front-lever", m: "time", t: "Front Lever Hold" },
  "0EB695C9": { c: "leg-press", m: "weight_reps", t: "Leg Press Horizontal (Machine)" },
  "0EFE8162": { c: "pike-push-ups", m: "reps", t: "Pike Pushup" },
  "0F24286A": { c: "barbell-split-squat", m: "weight_reps", t: "Bulgarian Split Squat (Barbell)", p: true },
  "0FBF7195": { c: "smith-machine-bench-press", m: "weight_reps", t: "Bench Press (Smith Machine)" },
  "1006DF48": { c: "barbell-wrist-curl", m: "weight_reps", t: "Seated Palms Up Wrist Curl" },
  "10313AFD": { c: "dumbbell-thruster", m: "weight_reps", t: "Thruster (Kettlebell)", i: 1 },
  "10347BAC": { c: "weighted-dip", m: "weighted_reps", t: "Triceps Dip (Weighted)" },
  "108D7A14": { c: "nordic-curl", m: "reps", t: "Nordic Hamstrings Curls" },
  "10D76E8F": { c: "clap-push-up", m: "reps", t: "Clap Push Ups" },
  "112FC6B7": { c: "reverse-curl", m: "weight_reps", t: "Reverse Curl (Barbell)" },
  "115CC72C": { c: "burpees", m: "reps", t: "Burpee Broad Jumps" },
  "11A123F3": { c: "leg-curls-sitting", m: "weight_reps", t: "Seated Leg Curl (Machine)" },
  "12017185": { c: "fly-with-dumbbells", m: "weight_reps", t: "Chest Fly (Dumbbell)", i: 2 },
  "123EE239": { c: "zottman-curl", m: "weight_reps", t: "Zottman Curl (Dumbbell)", i: 2 },
  "1283BBA6": { c: "squats", m: "weight_reps", t: "Full Squat" },
  "128A2381": { c: "step-ups", m: "reps", t: "Step Up", p: true },
  "150E076B": { c: "high-knees", m: "time", t: "High Knees" },
  "1837BA23": { c: "landmine-press", m: "weight_reps", t: "Single Arm Landmine Press (Barbell)" },
  "18487FA7": { c: "decline-bench-press-dumbbell", m: "weight_reps", t: "Decline Bench Press (Dumbbell)", i: 2 },
  "19372ABC": { c: "weighted-push-ups", m: "weighted_reps", t: "Push Up (Weighted)" },
  "19A38071": { c: "shrugs-on-multipress", m: "weight_reps", t: "Shrug (Machine)" },
  "1ADF8723": { c: "glute-kickback-machine", m: "weight_reps", t: "Rear Kick (Machine)", p: true },
  "1B2B1E7C": { c: "pull-ups", m: "reps", t: "Pull Up" },
  "1B89CA1B": { c: "renegade-row", m: "weight_reps", t: "Renegade Row (Dumbbell)", p: true, i: 2 },
  "1D4B3D6B": { c: "band-hammer-curl", m: "reps", t: "Hammer Curl (Band)" },
  "1DF4A847": { c: "seated-row-machine", m: "weight_reps", t: "Seated Row (Machine)" },
  "1E42FD5F": { c: "hack-squats", m: "weight_reps", t: "Hack Squat (Machine)" },
  "1E9A6B8E": { c: "preacher-curl-machine", m: "weight_reps", t: "Preacher Curl (Machine)" },
  "1FF4097B": { c: "dumbbell-concentration-curl", m: "weight_reps", t: "Reverse Grip Concentration Curl", p: true },
  "207DC636": { c: "broad-jump", m: "reps", t: "Frog Jumps" },
  "20870ED5": { c: "deadlifts", m: "weight_reps", t: "Deadlift (Smith Machine)" },
  "20C1A3CB": { c: "dumbbell-split-squat", m: "weight_reps", t: "Split Squat (Dumbbell)", p: true, i: 2 },
  "21310F5F": { c: "crossover-triceps-extension", m: "weight_reps", t: "Triceps Extension (Cable)", i: 2 },
  "213AB238": { c: "stationary-bike", m: "distance_time", t: "Spinning" },
  "218DA87C": { c: "superman", m: "reps", t: "Superman" },
  "22578A94": { c: "standing-adduction-cable", m: "weight_reps", t: "Hip Adduction (Cable)", p: true },
  "22FEDCA4": { c: "weighted-neck-flexion", m: "weight_reps", t: "Lying Neck Curls" },
  "234897AB": { c: "biceps-curl-with-cable", m: "weight_reps", t: "Rope Cable Curl" },
  "2348AB72": { c: "biceps-curls-with-barbell", m: "weight_reps", t: "Spider Curl (Barbell)" },
  "234BC743": { c: "dumbbell-triceps-extension", m: "weight_reps", t: "Seated Triceps Press" },
  "238BA231": { c: "calf-raises-one-legged", m: "reps", t: "Single Leg Standing Calf Raise", p: true },
  "23A48484": { c: "crunches-with-cable", m: "weight_reps", t: "Cable Crunch" },
  "23E92538": { c: "bent-over-dumbbell-rows-two-arms", m: "weight_reps", t: "Bent Over Row (Dumbbell)", i: 2 },
  "243710DE": { c: "run-treadmill", m: "distance_time", t: "Treadmill" },
  "24706DCD": { c: "chest-press", m: "weight_reps", t: "Iso-Lateral Chest Press (Machine)" },
  "286C1D0B": { c: "cable-upright-row", m: "weight_reps", t: "Upright Row (Cable)" },
  "28927A36": { c: "cross-body-cable-y-raise", m: "weight_reps", t: "Standing Y Raise (Cable)", p: true },
  "28BB4A95": { c: "dips", m: "reps", t: "Triceps Dip" },
  "29083183": { c: "chin-up", m: "reps", t: "Chin Up" },
  "291ABA92": { c: "glute-drive", m: "weight_reps", t: "Hip Thrust (Smith Machine)" },
  "293483AD": { c: "low-pulley-cable-fly", m: "weight_reps", t: "Low Cable Fly Crossovers", i: 2 },
  "29472BE1": { c: "weighted-dip", m: "weighted_reps", t: "Chest Dip (Weighted)" },
  "2982AA23": { c: "russian-twist", m: "weight_reps", t: "Russian Twist (Weighted)", p: true },
  "2A48E443": { c: "stiff-legged-deadlifts", m: "weight_reps", t: "Straight Leg Deadlift" },
  "2AF8B552": { c: "quadruped-hip-abduction", m: "reps", t: "Fire Hydrants", p: true },
  "2B4B7310": { c: "romanian-deadlift", m: "weight_reps", t: "Romanian Deadlift (Barbell)" },
  "2C37EC5E": { c: "pull-ups-on-machine", m: "assisted_reps", t: "Pull Up (Assisted)" },
  "2CFED196": { c: "overhead-squat", m: "weight_reps", t: "Overhead Squat" },
  "2DBCA395": { c: "bayesian-curl", m: "weight_reps", t: "Behind the Back Curl (Cable)", p: true },
  "2EE45F81": { c: "single-arm-lat-pulldown", m: "weight_reps", t: "Single Arm Lat Pulldown", p: true },
  "2F8D3067": { c: "barbell-triceps-extension", m: "weight_reps", t: "Triceps Extension (Barbell)" },
  "2FA77B28": { c: "flutter-kicks", m: "reps", t: "Flutter Kicks", p: true },
  "3092FADD": { c: "triceps-on-machine", m: "weight_reps", t: "Triceps Extension (Machine)" },
  "30E293E3": { c: "pendulum-squat", m: "weight_reps", t: "Pendulum Squat (Machine)" },
  "30F03BF0": { c: "front-lever", m: "time", t: "Front Lever Raise" },
  "31436F5D": { c: "high-plank", m: "time", t: "Plank Pushup" },
  "31B8DA0F": { c: "weighted-neck-flexion", m: "weight_reps", t: "Lying Neck Curls (Weighted)" },
  "32B0B590": { c: "v-up", m: "reps", t: "Jackknife Sit Up" },
  "32C4D4A2": { c: "cross-body-hammer-curl", m: "weight_reps", t: "Cross Body Hammer Curl", p: true, i: 2 },
  "32HKJ34K": { c: "walking-lunge", m: "reps", t: "Walking Lunge", p: true },
  "3303376C": { c: "elliptical", m: "distance_time", t: "Elliptical Trainer" },
  "33EDD7DB": { c: "walking", m: "distance_time", t: "Walking" },
  "35B51B87": { c: "bench-press-narrow-grip", m: "weight_reps", t: "Bench Press - Close Grip (Barbell)" },
  "3601968B": { c: "benchpress-dumbbells", m: "weight_reps", t: "Bench Press (Dumbbell)", i: 2 },
  "36E8F14E": { c: "hammercurls-on-cable", m: "weight_reps", t: "Hammer Curl (Cable)" },
  "3765684D": { c: "dumbbell-triceps-extension", m: "weight_reps", t: "Triceps Extension (Dumbbell)" },
  "37F9EDA7": { c: "dumbbell-side-bend", m: "weight_reps", t: "Side Bend", p: true },
  "37FCC2BB": { c: "biceps-curls-with-dumbbell", m: "weight_reps", t: "Bicep Curl (Dumbbell)", i: 2 },
  "38FC1AB9": { c: "box-squat", m: "weight_reps", t: "Box Squat (Barbell)" },
  "392887AA": { c: "push-up", m: "reps", t: "Push Up" },
  "39C99849": { c: "push-ups-incline", m: "reps", t: "Incline Push Ups" },
  "3A6FA3D1": { c: "incline-bench-press-smith-machine", m: "weight_reps", t: "Incline Bench Press (Smith Machine)" },
  "3BC06AD3": { c: "biceps-curls-with-barbell", m: "weight_reps", t: "21s Bicep Curl" },
  "3D0C7C75": { c: "dumbbell-goblet-squat", m: "weight_reps", t: "Goblet Squat" },
  "3D1CDC75": { c: "belt-squat", m: "weight_reps", t: "Belt Squat (Machine)" },
  "3F5F8D40": { c: "sumo-squats", m: "reps", t: "Sumo Squat" },
  "3FD83744": { c: "single-leg-press", m: "weight_reps", t: "Single Leg Press (Machine)", p: true },
  "3FF6A22E": { c: "pistol-squat", m: "reps", t: "Pistol Squat", p: true },
  "40C6A9FC": { c: "zercher-squat", m: "weight_reps", t: "Zercher Squat" },
  "4180C405": { c: "hip-hinge", m: "weight_reps", t: "Good Morning (Barbell)" },
  "422B08F1": { c: "lateral-raises", m: "weight_reps", t: "Lateral Raise (Dumbbell)", i: 2 },
  "425805F4": { c: "inverted-rows", m: "reps", t: "Inverted Row" },
  "43573BB8": { c: "stationary-bike", m: "distance_time", t: "Air Bike" },
  "4377A52B": { c: "stair-master", m: "distance_time", t: "Stair Machine (Floors)" },
  "4377A52C": { c: "stair-master", m: "distance_time", t: "Stair Machine (Steps)" },
  "473CF5B8": { c: "lat-pull-down-straight-back", m: "weight_reps", t: "Lat Pulldown (Machine)" },
  "47B036EF": { c: "banded-front-raise", m: "reps", t: "Front Raise (Band)" },
  "47B9DF13": { c: "standing-calf-raises", m: "weight_reps", t: "Calf Extension (Machine)" },
  "487B3755": { c: "unilateral-hip-thrust", m: "reps", t: "Single Leg Hip Thrust", p: true },
  "49C922A1": { c: "barbell-glute-bridge", m: "weight_reps", t: "Glute Bridge (Barbell)" },
  "4B4BF8C2": { c: "triceps-dips-assisted", m: "assisted_reps", t: "Triceps Dip (Assisted)" },
  "4C6721B9": { c: "dumbbell-lunges-standing", m: "weight_reps", t: "Overhead Dumbbell Lunge", p: true, i: 2 },
  "4E239ED8": { c: "biceps-curls-with-dumbbell", m: "weight_reps", t: "Kettlebell Curl", i: 1 },
  "4E5257DE": { c: "close-grip-lat-pull-down", m: "weight_reps", t: "Lat Pulldown - Close Grip (Cable)" },
  "4F5866F8": { c: "hyperextensions", m: "reps", t: "Back Extension (Hyperextension)" },
  "4F942934": { c: "biceps-curls-with-barbell", m: "weight_reps", t: "Preacher Curl (Barbell)" },
  "502FCE31": { c: "plank-shoulder-taps", m: "reps", t: "Shoulder Taps", p: true },
  "5046D0A9": { c: "front-squats", m: "weight_reps", t: "Front Squat" },
  "50C613D0": { c: "dumbbell-farmers-carry", m: "weight_distance", t: "Farmers Walk", i: 2 },
  "50DFDFAB": { c: "incline-bench-press-barbell", m: "weight_reps", t: "Incline Bench Press (Barbell)" },
  "5122E7D9": { c: "triceps-on-machine", m: "weight_reps", t: "Seated Dip Machine" },
  "51A0EDAA": { c: "ring-dips", m: "reps", t: "Ring Dips" },
  "542F3CD5": { c: "push-press", m: "weight_reps", t: "Push Press" },
  "54E60954": { c: "front-raises-with-plates", m: "weight_reps", t: "Overhead Plate Raise" },
  "552AB030": { c: "single-arm-cable-pushdown", m: "weight_reps", t: "Single Arm Triceps Pushdown (Cable)", p: true },
  "55E6546F": { c: "bent-over-rowing", m: "weight_reps", t: "Bent Over Row (Barbell)" },
  "56092DD1": { c: "box-jumps", m: "reps", t: "Box Jump" },
  "567FB505": { c: "heel-touches", m: "reps", t: "Heel Taps", p: true },
  "56808FD2": { c: "assisted-pull-up", m: "assisted_reps", t: "Pull Up (Band)" },
  "582ADA23": { c: "overhand-cable-curl", m: "weight_reps", t: "Overhead Curl (Cable)", i: 2 },
  "594450D2": { c: "bicycle-crunches", m: "reps", t: "Bicycle Crunch Raised Legs", p: true },
  "5BFF35BA": { c: "pistol-squat", m: "reps", t: "Assisted Pistol Squats", p: true },
  "5CC07A1F": { c: "jumping-lunge", m: "reps", t: "Jumping Lunge", p: true },
  "5D99A2FA": { c: "ski-machine", m: "distance_time", t: "Ski Erg" },
  "5DA40761": { c: "dumbbell-single-leg-calf-raise", m: "weight_reps", t: "Single Leg Standing Calf Raise (Dumbbell)", p: true },
  "5E10D0E6": { c: "kettlebell-goblet-squat", m: "weight_reps", t: "Sumo Squat (Kettlebell)" },
  "5E1A7777": { c: "lunges", m: "reps", t: "Lunge", p: true },
  "5F09F0FC": { c: "pull-ups", m: "reps", t: "Ring Pull Up" },
  "5F4E6DD3": { c: "dumbbell-deadlift", m: "weight_reps", t: "Deadlift (Dumbbell)", i: 2 },
  "5F8903BF": { c: "turkish-get-up", m: "weight_reps", t: "Kettlebell Turkish Get Up", p: true },
  "6120CAAB": { c: "leg-curls-standing", m: "weight_reps", t: "Standing Leg Curls", p: true },
  "6127A3AD": { c: "tricep-dumbbell-kickback", m: "weight_reps", t: "Triceps Kickback (Dumbbell)", i: 2 },
  "6182EE83": { c: "trx-tricep-extension", m: "reps", t: "Triceps Extension (Suspension)" },
  "629AE73D": { c: "single-leg-extension", m: "weight_reps", t: "Single Leg Extensions", p: true },
  "6433CD93": { c: "single-arm-dumbbell-shoulder-press", m: "weight_reps", t: "Kettlebell Shoulder Press", p: true },
  "651F844C": { c: "fly-with-cable", m: "weight_reps", t: "Cable Fly Crossovers", i: 2 },
  "652FEA39": { c: "clean-pull", m: "weight_reps", t: "Clean Pull" },
  "6575F52D": { c: "diamond-push-ups", m: "reps", t: "Diamond Push Up" },
  "6622E5A0": { c: "barbell-sumo-squat", m: "weight_reps", t: "Sumo Squat (Barbell)" },
  "67280085": { c: "pullover", m: "weight_reps", t: "Pullover (Dumbbell)" },
  "68B83EE0": { c: "glute-ham-raise", m: "reps", t: "Glute Ham Raise" },
  "68CE0B9B": { c: "glute-drive", m: "weight_reps", t: "Hip Thrust (Machine)" },
  "68F8A292": { c: "skullcrusher-dumbbells", m: "weight_reps", t: "Skullcrusher (Dumbbell)", i: 2 },
  "6A6C31A5": { c: "lat-pull-down-straight-back", m: "weight_reps", t: "Lat Pulldown (Cable)" },
  "6A8D3193": { c: "chest-supported-t-bar-row", m: "weight_reps", t: "Chest Supported T Bar Row" },
  "6AC96645": { c: "shoulder-press-dumbbells", m: "weight_reps", t: "Overhead Press (Dumbbell)", i: 2 },
  "6B4C797E": { c: "seated-cable-chest-fly", m: "weight_reps", t: "Seated Chest Flys (Cable)", i: 2 },
  "6BE68B62": { c: "v-up", m: "reps", t: "V Up" },
  "6D54A050": { c: "l-sit", m: "time", t: "L-Sit Hold" },
  "6DA40660": { c: "dumbbell-calf-raise", m: "weight_reps", t: "Standing Calf Raise (Dumbbell)", i: 2 },
  "6E6EE645": { c: "barbell-lunges-standing", m: "weight_reps", t: "Lunge (Barbell)", p: true },
  "6FCD7755": { c: "dips", m: "reps", t: "Chest Dip" },
  "70D4EBBF": { c: "squat-jumps", m: "reps", t: "Jump Squat" },
  "720B0D70": { c: "suspended-crossess", m: "reps", t: "Chest Fly (Suspension)" },
  "72297E8C": { c: "biceps-curls-with-dumbbell", m: "weight_reps", t: "Waiter Curl (Dumbbell)", i: 2 },
  "724CDE60": { c: "dumbbell-concentration-curl", m: "weight_reps", t: "Concentration Curl", p: true },
  "72880C57": { c: "lat-pull-down-straight-back", m: "weight_reps", t: "Vertical Traction (Machine)" },
  "729237D1": { c: "weighted-pull-up", m: "weighted_reps", t: "Pull Up (Weighted)" },
  "72CFFAD5": { c: "dumbbell-romanian-deadlift", m: "weight_reps", t: "Romanian Deadlift (Dumbbell)", i: 2 },
  "74103F24": { c: "jm-press", m: "weight_reps", t: "JM Press (Barbell)" },
  "742E5BD5": { c: "shrugs-on-multipress", m: "weight_reps", t: "Shrug (Smith Machine)" },
  "756EE329": { c: "dumbbell-floor-press", m: "weight_reps", t: "Floor Press (Dumbbell)", i: 2 },
  "7593855D": { c: "suitcase-carry", m: "weight_distance", t: "Suitcase Carry (Dumbbell)", p: true },
  "75A4F6C4": { c: "leg-extension", m: "weight_reps", t: "Leg Extension (Machine)" },
  "75BAC5C3": { c: "toe-touch", m: "reps", t: "Toe Touch" },
  "78683336": { c: "butterfly", m: "weight_reps", t: "Chest Fly (Machine)" },
  "7952B5CD": { c: "reverse-crunch", m: "reps", t: "Reverse Crunch" },
  "796E8E2C": { c: "trx-rings-y-raise", m: "reps", t: "Front Raise (Suspension)" },
  "797F0782": { c: "upright-row-w-dumbbells", m: "weight_reps", t: "Upright Row (Dumbbell)", i: 2 },
  "79D0BB3A": { c: "bench-press", m: "weight_reps", t: "Bench Press (Barbell)" },
  "7AB9A362": { c: "barbell-upright-row", m: "weight_reps", t: "Upright Row (Barbell)" },
  "7B8D84E8": { c: "shoulder-press-barbell", m: "weight_reps", t: "Overhead Press (Barbell)" },
  "7C0028C3": { c: "machine-reverse-hyperextension", m: "weight_reps", t: "Reverse Hyperextension" },
  "7C50F118": { c: "pull-ups-wide-grip", m: "reps", t: "Wide Pull Up" },
  "7D1BD41D": { c: "sled-push", m: "weight_distance", t: "Sled Pull" },
  "7E3BC8B6": { c: "hammer-curls", m: "weight_reps", t: "Hammer Curl (Dumbbell)", i: 2 },
  "7E93E23F": { c: "incline-chest-supported-dumbbell-row", m: "weight_reps", t: "Seal Row (Dumbbell)", i: 2 },
  "7EB3F7C3": { c: "chest-press", m: "weight_reps", t: "Chest Press (Machine)" },
  "7FD2EC3E": { c: "recumbent-bike", m: "distance_time", t: "Recumbent Bike" },
  "818BA121": { c: "barbell-step-back-lunge", m: "weight_reps", t: "Reverse Lunge (Barbell)", p: true },
  "8293E554": { c: "front-raises", m: "weight_reps", t: "Front Raise (Dumbbell)", i: 2 },
  "8347DFD1": { c: "single-arm-overhead-dumbbell-triceps-extension", m: "weight_reps", t: "Single Arm Tricep Extension (Dumbbell)", p: true },
  "867AC3B6": { c: "bench-press", m: "weight_reps", t: "Feet Up Bench Press (Barbell)" },
  "86B00DDE": { c: "burpees", m: "reps", t: "Burpee Over the Bar" },
  "875F585F": { c: "barbell-skull-crusher", m: "weight_reps", t: "Skullcrusher (Barbell)" },
  "878CD1D0": { c: "shoulder-press-dumbbells", m: "weight_reps", t: "Shoulder Press (Dumbbell)", i: 2 },
  "89304423": { c: "single-arm-kettlebell-snatch", m: "weight_reps", t: "Kettlebell Snatch", p: true },
  "8A2E6481": { c: "trx-rows", m: "reps", t: "Low Row (Suspension)" },
  "8B5BED30": { c: "reverse-grip-triceps-pushdown", m: "weight_reps", t: "Reverse Grip Triceps Pushdown" },
  "8BAB2735": { c: "dumbbell-incline-curl", m: "weight_reps", t: "Seated Incline Curl (Dumbbell)", i: 2 },
  "8BEBFED6": { c: "seated-hip-adduction", m: "weight_reps", t: "Hip Adduction (Machine)" },
  "8C331CD8": { c: "cable-pull-through", m: "weight_reps", t: "Cable Pull Through" },
  "90427D4A": { c: "spider-curl", m: "weight_reps", t: "Spider Curl (Dumbbell)", i: 2 },
  "90B04F96": { c: "handstand-pushup", m: "reps", t: "Handstand Push Up" },
  "90E506D5": { c: "thruster", m: "weight_reps", t: "Thruster (Barbell)" },
  "91237BDD": { c: "calf-press-using-leg-press-machine", m: "weight_reps", t: "Calf Press (Machine)" },
  "914F3A96": { c: "incline-chest-supported-dumbbell-row", m: "weight_reps", t: "Chest Supported Incline Row (Dumbbell)", i: 2 },
  "91AF29E0": { c: "seated-barbell-overhead-press", m: "weight_reps", t: "Seated Overhead Press (Barbell)" },
  "91FAFBA3": { c: "seated-row-machine", m: "weight_reps", t: "Iso-Lateral Low Row" },
  "9202CC23": { c: "barbell-reverse-wrist-curl", m: "weight_reps", t: "Seated Wrist Extension (Barbell)" },
  "9237BA12": { c: "sit-ups", m: "reps", t: "Sit Up (Weighted)" },
  "9237BAD1": { c: "shoulder-press-on-machine", m: "weight_reps", t: "Seated Shoulder Press (Machine)" },
  "923874CA": { c: "landmine-rotation", m: "weight_reps", t: "Landmine 180", p: true },
  "9264ADA1": { c: "cable-rear-delt-fly-single-arm", m: "weight_reps", t: "Reverse Fly Single Arm (Cable)", p: true },
  "9273BA17": { c: "straight-arm-pull-down-rope-attachment", m: "weight_reps", t: "Rope Straight Arm Pulldown" },
  "9283BABA": { c: "run", m: "distance_time", t: "Sprints" },
  "92B8C7E1": { c: "bodyweight-hip-thrust", m: "reps", t: "Hip Thrust" },
  "92D858EA": { c: "trunk-rotation-with-cable", m: "weight_reps", t: "Cable Twist (Down to up)", p: true },
  "93472AC1": { c: "romanian-deadlift", m: "weight_reps", t: "Single Leg Romanian Deadlift (Barbell)" },
  "937292AB": { c: "single-leg-deadlift-with-dumbbell", m: "weight_reps", t: "Single Leg Romanian Deadlift (Dumbbell)", p: true },
  "9372FFAA": { c: "lateral-raises", m: "weight_reps", t: "Seated Lateral Raise (Dumbbell)", i: 2 },
  "9373FSD1": { c: "dumbbell-hex-press", m: "weight_reps", t: "Plate Squeeze (Svend Press)", i: 2 },
  "93A552C6": { c: "triceps-pushdown", m: "weight_reps", t: "Triceps Pushdown" },
  "942BAD12": { c: "biceps-curls-with-dumbbell", m: "weight_reps", t: "Pinwheel Curl (Dumbbell)", i: 2 },
  "947DAC23": { c: "close-grip-press-ups", m: "reps", t: "Push Up - Close Grip" },
  "94B7239B": { c: "tricep-rope-pushdowns", m: "weight_reps", t: "Triceps Rope Pushdown" },
  "95F2E076": { c: "barbell-wrist-curl", m: "weight_reps", t: "Seated Wrist Curl (Barbell)" },
  "9694DA61": { c: "bodyweight-squat", m: "reps", t: "Squat (Bodyweight)" },
  "970ADF87": { c: "hollow-hold", m: "time", t: "Hollow Rock" },
  "98237BA2": { c: "captains-chair-knee-raise", m: "reps", t: "Knee Raise Parallel Bars" },
  "983274DD": { c: "landmine-squat-to-press", m: "weight_reps", t: "Landmine Squat and Press" },
  "987234AB": { c: "kneeling-kickbacks", m: "reps", t: "Glute Kickback on Floor", p: true },
  "991833C2": { c: "jumping-jacks", m: "reps", t: "Jumping Jack" },
  "9930DF71": { c: "shoulder-press-dumbbells", m: "weight_reps", t: "Seated Overhead Press (Dumbbell)", i: 2 },
  "99507114": { c: "band-deadlift", m: "reps", t: "Deadlift (Band)" },
  "99B49684": { c: "reverse-plank", m: "time", t: "Reverse Plank" },
  "99C1F2AD": { c: "cable-chest-press", m: "weight_reps", t: "Bench Press (Cable)", i: 2 },
  "99D5F10E": { c: "ab-wheel", m: "reps", t: "Ab Wheel" },
  "9B13BA4B": { c: "kettlebell-sumo-high-pull", m: "weight_reps", t: "Kettlebell High Pull" },
  "9DCE2D64": { c: "butterfly", m: "weight_reps", t: "Butterfly (Pec Deck)" },
  "9E09CEC3": { c: "clean-and-jerk", m: "weight_reps", t: "Clean and Jerk" },
  "9F48F858": { c: "reverse-ez-bar-cable-curls", m: "weight_reps", t: "Reverse Curl (Cable)" },
  "9F9C164B": { c: "muscle-up", m: "reps", t: "Muscle Up" },
  "A01BE509": { c: "splinter-sit-ups", m: "reps", t: "Elbow to Knee", p: true },
  "A05C064D": { c: "seated-back-extension-machine", m: "weight_reps", t: "Back Extension (Machine)" },
  "A0D8FA1B": { c: "boxing", m: "time", t: "Boxing" },
  "A127DA73": { c: "dumbbell-goblet-squat", m: "weight_reps", t: "Kettlebell Goblet Squat" },
  "A1F47ACC": { c: "wall-balls", m: "weight_reps", t: "Wall Ball" },
  "A2D838BD": { c: "trunk-rotation-with-cable", m: "weight_reps", t: "Cable Twist (Up to down)", p: true },
  "A351AED7": { c: "fly-with-dumbbells-decline-bench", m: "weight_reps", t: "Decline Chest Fly (Dumbbell)", i: 2 },
  "A41C7261": { c: "bicycle-crunches", m: "reps", t: "Bicycle Crunch", p: true },
  "A57D38D5": { c: "floor-dips", m: "reps", t: "Floor Triceps Dip" },
  "A5AC6449": { c: "biceps-curls-with-barbell", m: "weight_reps", t: "Bicep Curl (Barbell)" },
  "A69FF221": { c: "arnold-shoulder-press", m: "weight_reps", t: "Arnold Press (Dumbbell)", i: 2 },
  "A733CC5B": { c: "dumbbell-lunges-walking", m: "weight_reps", t: "Walking Lunge (Dumbbell)", p: true, i: 2 },
  "A91838C0": { c: "pull-ups", m: "reps", t: "Kipping Pull Up" },
  "AA1EB7D8": { c: "seated-row-machine", m: "weight_reps", t: "Iso-Lateral Row (Machine)" },
  "AA52E8D2": { c: "smith-machine-calf-raise", m: "weight_reps", t: "Standing Calf Raise (Smith)" },
  "ABB00838": { c: "clean", m: "weight_reps", t: "Clean" },
  "ABEC557F": { c: "shrugs-dumbbells", m: "weight_reps", t: "Shrug (Dumbbell)", i: 2 },
  "AC0A1BF3": { c: "sled-push", m: "weight_distance", t: "Sled Push" },
  "AC1BB830": { c: "run", m: "distance_time", t: "Running" },
  "AC5A4C58": { c: "barbell-hack-squats", m: "weight_reps", t: "Hack Squat" },
  "ACB2751D": { c: "cable-glute-extension", m: "weight_reps", t: "Standing Cable Glute Kickbacks", p: true },
  "ADA8623C": { c: "biceps-curl-with-cable", m: "weight_reps", t: "Bicep Curl (Cable)" },
  "AEA56BDC": { c: "push-up", m: "reps", t: "Ring Push Up" },
  "AF328E3D": { c: "biceps-curl-machine", m: "weight_reps", t: "Bicep Curl (Machine)" },
  "AFC29472": { c: "dragon-flag", m: "reps", t: "Dragon Flag" },
  "B05C2C29": { c: "standing-calf-raises", m: "weight_reps", t: "Single Leg Standing Calf Raise (Machine)" },
  "B09A1304": { c: "incline-bench-press-smith-machine", m: "weight_reps", t: "Overhead Press (Smith Machine)" },
  "B123DD01": { c: "pullover-machine", m: "weight_reps", t: "Pullover (Machine)" },
  "B140095E": { c: "one-armed-push-ups", m: "reps", t: "One Arm Push Up", p: true },
  "B2398CD1": { c: "dumbbell-crunches", m: "weight_reps", t: "Decline Crunch (Weighted)" },
  "B31EB524": { c: "benchpress-dumbbells", m: "weight_reps", t: "Wide-Elbow Triceps Press (Dumbbell)", i: 2 },
  "B33B526E": { c: "single-arm-cable-curl", m: "weight_reps", t: "Single Arm Curl (Cable)", p: true },
  "B3B1D947": { c: "bear-crawl", m: "time", t: "Bear Crawl" },
  "B4F2FF72": { c: "scissors", m: "reps", t: "Ab Scissors", p: true },
  "B537D09F": { c: "dumbbell-lunges-standing", m: "weight_reps", t: "Lunge (Dumbbell)", p: true, i: 2 },
  "B567DD46": { c: "dumbbell-reverse-wrist-curl", m: "weight_reps", t: "Reverse Curl (Dumbbell)", i: 2 },
  "B582299E": { c: "incline-bench-reverse-fly", m: "weight_reps", t: "Chest Supported Reverse Fly (Dumbbell)", i: 2 },
  "B5D3A742": { c: "bulgarian-squat-with-dumbbells", m: "weight_reps", t: "Bulgarian Split Squat (Dumbbell)", p: true, i: 2 },
  "B5EFBF9C": { c: "overhead-cable-tricep-extension", m: "weight_reps", t: "Overhead Triceps Extension (Cable)" },
  "B60A678F": { c: "easy-continuous-swim-freestyle", m: "distance_time", t: "Swimming" },
  "B74A95BB": { c: "knee-push-ups", m: "reps", t: "Kneeling Push Up" },
  "B8127AD1": { c: "leg-curls-laying", m: "weight_reps", t: "Lying Leg Curl (Machine)" },
  "B923B230": { c: "trap-bar-deadlift", m: "weight_reps", t: "Deadlift (Trap bar)" },
  "B9380898": { c: "active-hang", m: "time", t: "Dead Hang" },
  "B94E35E1": { c: "toes-to-bar", m: "reps", t: "Toes to Bar" },
  "BA3DE542": { c: "shrugs-barbells", m: "weight_reps", t: "Jump Shrug" },
  "BB792A36": { c: "burpees", m: "reps", t: "Burpee" },
  "BB83BDDE": { c: "core-rotation", m: "reps", t: "Russian Twist (Bodyweight)", p: true },
  "BC10A922": { c: "incline-crunches", m: "reps", t: "Decline Crunch" },
  "BC3492DA": { c: "machine-high-row", m: "weight_reps", t: "Iso-Lateral High Row (Machine)" },
  "BD0AD077": { c: "bird-dog", m: "reps", t: "Bird Dog", p: true },
  "BD4E7E53": { c: "hang-clean", m: "weight_reps", t: "Hang Clean" },
  "BD5935CF": { c: "reverse-crunch", m: "reps", t: "Lying Knee Raise" },
  "BD86EFD5": { c: "cable-front-raise-with-a-small-bar", m: "weight_reps", t: "Front Raise (Barbell)" },
  "BE289E45": { c: "cable-lateral-raises-single-arm", m: "weight_reps", t: "Lateral Raise (Cable)", p: true },
  "BE3615CF": { c: "handstand", m: "time", t: "Handstand Hold" },
  "BE640BA0": { c: "facepull", m: "weight_reps", t: "Face Pull" },
  "BE89C631": { c: "dumbbell-hex-press", m: "weight_reps", t: "Hex Press (Dumbbell)", i: 2 },
  "BF6ECE89": { c: "weighted-step-ups", m: "weight_reps", t: "Dumbbell Step Up", p: true, i: 2 },
  "C01F58D1": { c: "dumbbell-incline-curl", m: "weight_reps", t: "Seated Incline Hammer Curl (Dumbbell)", i: 2 },
  "C284D923": { c: "reverse-lunges", m: "reps", t: "Reverse Lunge", p: true },
  "C315DC2A": { c: "cable-rear-delt-fly", m: "weight_reps", t: "Rear Delt Reverse Fly (Cable)", i: 2 },
  "C3BCABB3": { c: "seated-cable-row", m: "weight_reps", t: "Seated Cable Row - Bar Wide Grip" },
  "C43825EA": { c: "push-ups-decline", m: "reps", t: "Decline Push Up" },
  "C469EA70": { c: "machine-hip-abduction", m: "weight_reps", t: "Hip Abduction (Cable)" },
  "C6272009": { c: "deadlifts", m: "weight_reps", t: "Deadlift (Barbell)" },
  "C628D768": { c: "power-clean", m: "weight_reps", t: "Power Clean" },
  "C6C9B8A0": { c: "plank", m: "time", t: "Plank" },
  "C732C341": { c: "bent-over-rowing", m: "weight_reps", t: "Meadows Rows (Barbell)" },
  "C7973E0E": { c: "leg-press", m: "weight_reps", t: "Leg Press (Machine)" },
  "C7AE420A": { c: "scapula-pulls", m: "reps", t: "Scapular Pull Ups" },
  "C8706C80": { c: "wall-sit", m: "time", t: "Wall Sit" },
  "C9CCB878": { c: "high-knees", m: "time", t: "High Knee Skips" },
  "CBA02382": { c: "glute-kickback-machine", m: "weight_reps", t: "Glute Kickback (Machine)", p: true },
  "CBC0D834": { c: "single-leg-glute-bridge", m: "reps", t: "Single Leg Glute Bridge", p: true },
  "CC016611": { c: "banded-clamshell", m: "reps", t: "Clamshell", p: true },
  "CC35A01F": { c: "hack-squats", m: "weight_reps", t: "Squat (Machine)" },
  "CC55119B": { c: "pallof-press", m: "weight_reps", t: "Cable Core Pallof Press", p: true },
  "CD6DC8E5": { c: "chair-dips", m: "reps", t: "Bench Dip" },
  "CDA23948": { c: "glute-bridge", m: "reps", t: "Glute Bridge" },
  "CDC472B1": { c: "triceps-pushdown", m: "weight_reps", t: "Triceps Pressdown" },
  "CE1054CE": { c: "paused-squats", m: "weight_reps", t: "Pause Squat (Barbell)" },
  "D04AC939": { c: "squats", m: "weight_reps", t: "Squat (Barbell)" },
  "D0C4A899": { c: "unilateral-cable-row", m: "weight_reps", t: "Single Arm Cable Row", p: true },
  "D1CD146F": { c: "dumbbell-single-leg-hip-thrust", m: "weight_reps", t: "Single Leg Hip Thrust (Dumbbell)", p: true },
  "D20D7BBE": { c: "sumo-deadlift", m: "weight_reps", t: "Sumo Deadlift" },
  "D2387AB1": { c: "straight-arm-pulldown-cable", m: "weight_reps", t: "Straight Arm Lat Pulldown (Cable)" },
  "D23C609B": { c: "assisted-chin-ups", m: "assisted_reps", t: "Chin Up (Assisted)" },
  "D2FE7B2E": { c: "lat-pull-down-straight-back", m: "weight_reps", t: "Lat Pulldown (Band)" },
  "D3095577": { c: "clean-and-press", m: "weight_reps", t: "Clean and Press" },
  "D39EC9EB": { c: "dumbbell-lunges-standing", m: "weight_reps", t: "Curtsy Lunge (Dumbbell)", p: true, i: 2 },
  "D3E2AB55": { c: "incline-dumbbell-fly", m: "weight_reps", t: "Incline Chest Fly (Dumbbell)", i: 2 },
  "D53F2886": { c: "barbell-floor-press", m: "weight_reps", t: "Floor Press (Barbell)" },
  "D57C2EC7": { c: "hip-thrust", m: "weight_reps", t: "Hip Thrust (Barbell)" },
  "D5D0354D": { c: "machine-lateral-raise", m: "weight_reps", t: "Lateral Raise (Machine)" },
  "D6A73CF2": { c: "weighted-neck-flexion", m: "weight_reps", t: "Lying Neck Extension (Weighted)" },
  "D731CCA8": { c: "side-split-squat", m: "reps", t: "Lateral Squat", p: true },
  "D7D7FCCE": { c: "meadows-row", m: "weight_reps", t: "Landmine Row", p: true },
  "D8281C62": { c: "pec-deck-rear-delt-fly", m: "weight_reps", t: "Rear Delt Reverse Fly (Machine)" },
  "D82EA543": { c: "plate-loaded-lat-pulldown", m: "weight_reps", t: "Kneeling Pulldown (band)" },
  "D8460FA6": { c: "dumbbell-reverse-wrist-curl", m: "weight_reps", t: "Reverse Wrist Curl (Dumbbell)", i: 2 },
  "D8911FC4": { c: "deadbug", m: "reps", t: "Dead Bug", p: true },
  "D8F7F851": { c: "cycling", m: "distance_time", t: "Cycling" },
  "D928C232": { c: "dumbbell-crunches", m: "weight_reps", t: "Crunch (Weighted)" },
  "D950429E": { c: "dumbbell-drag-curls", m: "weight_reps", t: "Drag Curl", i: 1 },
  "DA0F0470": { c: "decline-bench-press-barbell", m: "weight_reps", t: "Decline Bench Press (Barbell)" },
  "DA5430FC": { c: "dumbbell-hip-thrust", m: "weight_reps", t: "Hip Thrust (Dumbbell)" },
  "DBB91A3C": { c: "cable-front-raise-with-a-small-bar", m: "weight_reps", t: "Front Raise (Cable)" },
  "DBE341AA": { c: "side-crunch", m: "reps", t: "Oblique Crunch", p: true },
  "DBF9273A": { c: "front-raises-with-plates", m: "weight_reps", t: "Plate Front Raise" },
  "DC59D143": { c: "side-lying-hip-abduction", m: "reps", t: "Lateral Leg Raises", p: true },
  "DCF3B31B": { c: "crunches", m: "reps", t: "Crunch" },
  "DCFF3E9F": { c: "dumbbell-squat", m: "weight_reps", t: "Squat (Dumbbell)", i: 2 },
  "DDB29047": { c: "barbell-wrist-curl", m: "weight_reps", t: "Behind the Back Wrist Curl (Barbell)" },
  "DDB7C19F": { c: "butterfly", m: "weight_reps", t: "Chest Fly (Band)" },
  "DDCC3821": { c: "smith-machine-squat", m: "weight_reps", t: "Squat (Smith Machine)" },
  "DE68C825": { c: "cable-lateral-raises-single-arm", m: "weight_reps", t: "Single Arm Lateral Raise (Cable)", p: true },
  "DF200976": { c: "band-lateral-raise", m: "reps", t: "Lateral Raise (Band)" },
  "DF3BDB9C": { c: "bent-over-rowing", m: "weight_reps", t: "Seal Row (Barbell)" },
  "E05C2C38": { c: "standing-calf-raises", m: "weight_reps", t: "Standing Calf Raise (Machine)" },
  "E22F9358": { c: "power-snatch", m: "weight_reps", t: "Power Snatch" },
  "E3EDA509": { c: "side-plank", m: "time", t: "Side Plank", p: true },
  "E51CCBE5": { c: "barbell-standing-calf-raise", m: "weight_reps", t: "Single Leg Standing Calf Raise (Barbell)" },
  "E53CCBE5": { c: "barbell-standing-calf-raise", m: "weight_reps", t: "Standing Calf Raise (Barbell)" },
  "E5988A0A": { c: "rear-delt-raises", m: "weight_reps", t: "Rear Delt Reverse Fly (Dumbbell)", i: 2 },
  "E644F828": { c: "bench-press-narrow-grip", m: "weight_reps", t: "Bench Press - Wide Grip (Barbell)" },
  "E764B907": { c: "split-jerk", m: "weight_reps", t: "Split Jerk" },
  "E8D86EE8": { c: "band-pull-aparts", m: "reps", t: "Band Pullaparts" },
  "E9E4089F": { c: "triceps-dips-assisted", m: "assisted_reps", t: "Chest Dip (Assisted)" },
  "EA820646": { c: "bent-over-rowing", m: "weight_reps", t: "Bent Over Row (Band)" },
  "EAC7D9C5": { c: "chest-press", m: "weight_reps", t: "Chest Press (Band)" },
  "EB43ADD4": { c: "crunches-on-machine", m: "weight_reps", t: "Crunch (Machine)" },
  "EB813C91": { c: "seated-row-machine", m: "weight_reps", t: "Bent Over Row (Smith Machine)" },
  "EC02979E": { c: "hip-out-and-hip-in-lateral-steps", m: "reps", t: "Lateral Band Walks", p: true },
  "EC3B69A3": { c: "cable-tricep-kickback", m: "weight_reps", t: "Triceps Kickback (Cable)", p: true },
  "EE2938D1": { c: "pull-ups", m: "reps", t: "Sternum Pull up (Gironda)" },
  "F1258206": { c: "squats", m: "weight_reps", t: "Squat (Band)" },
  "F1D60854": { c: "seated-cable-row", m: "weight_reps", t: "Seated Cable Row - Bar Grip" },
  "F1E57334": { c: "bent-over-dumbbell-rows-single-arm", m: "weight_reps", t: "Dumbbell Row", p: true },
  "F21D5693": { c: "incline-db-y-raise", m: "weight_reps", t: "Chest Supported Y Raise (Dumbbell)", i: 2 },
  "F2A37357": { c: "lunges", m: "reps", t: "Lateral Lunge", p: true },
  "F30A4F01": { c: "walking-lunge", m: "reps", t: "Walking Lunge (Sandbag)", p: true },
  "F3717B0E": { c: "dumbbell-snatch", m: "weight_reps", t: "Dumbbell Snatch", p: true },
  "F49E31D6": { c: "mountain-climbers", m: "reps", t: "Mountain Climber", p: true },
  "F4B4C6EE": { c: "machine-hip-abduction", m: "weight_reps", t: "Hip Abduction (Machine)" },
  "F4E77594": { c: "hang-snatch", m: "weight_reps", t: "Hang Snatch" },
  "F51D9080": { c: "ball-slams", m: "weight_reps", t: "Ball Slams" },
  "F5DEF1EB": { c: "squats", m: "weight_reps", t: "Sissy Squat (Weighted)" },
  "F60BDDF8": { c: "slow-eccentric-pull-up-negative", m: "reps", t: "Negative Pull Up" },
  "F6948F17": { c: "dumbbell-frog-press", m: "weight_reps", t: "Frog Pumps (Dumbbell)" },
  "F72FA239": { c: "dumbbell-hex-press", m: "weight_reps", t: "Dumbbell Squeeze Press", i: 2 },
  "F8356514": { c: "hanging-leg-raises", m: "reps", t: "Hanging Leg Raise" },
  "F8A0FCCA": { c: "kettlebell-swing", m: "weight_reps", t: "Kettlebell Swing" },
  "F99C211D": { c: "single-arm-kettlebell-clean", m: "weight_reps", t: "Kettlebell Clean", p: true },
  "FA5D0DE1": { c: "high-pull", m: "weight_reps", t: "Deadlift High Pull" },
  "FAB6EB2F": { c: "biceps-curls-with-dumbbell", m: "weight_reps", t: "Preacher Curl (Dumbbell)", i: 2 },
  "FAF31231": { c: "hammerstrength-decline-chest-press", m: "weight_reps", t: "Decline Bench Press (Machine)" },
  "FB09C938": { c: "snatch", m: "weight_reps", t: "Snatch" },
  "FBB62888": { c: "rotary-torso-machine", m: "weight_reps", t: "Torso Rotation", p: true },
  "FBEE8279": { c: "barbell-glute-bridge", m: "weight_reps", t: "Partial Glute Bridge (Barbell)" },
  "FBF92739": { c: "legend-incline-bench-press", m: "weight_reps", t: "Incline Chest Press (Machine)" },
  "FE389074": { c: "rack-deadlift", m: "weight_reps", t: "Rack Pull" },
  "FFABC123": { c: "cable-shrug-in", m: "weight_reps", t: "Shrug (Cable)", i: 2 },
  "FFC106CB": { c: "smith-machine-bench-press", m: "weight_reps", t: "Decline Bench Press (Smith Machine)" },
  "FFDA283B": { c: "dumbbell-rear-lunge", m: "weight_reps", t: "Reverse Lunge (Dumbbell)", p: true, i: 2 },
};
// END GENERATED MAP

export function lookupCadenceEntry(hevyTemplateId: string | null | undefined):
  | { c: string; m: CadenceMeasure; t: string; p?: true; i?: number }
  | undefined {
  if (!hevyTemplateId) return undefined;
  return HEVY_CADENCE_MAP[hevyTemplateId];
}

// === Hevy input shapes (structural — callers pass their own types) =========

export interface CadenceHevySetInput {
  type?: string | null;
  weight_kg?: number | null;
  reps?: number | null;
  duration_seconds?: number | null;
  distance_meters?: number | null;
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
  title: string,
  templateId: string | null | undefined,
  sets: CadenceHevySetInput[],
  restSeconds: number | null | undefined,
): RenderedExercise {
  const entry = lookupCadenceEntry(templateId);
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
): CadencePlan {
  const exercises = (routine.exercises ?? [])
    .filter((ex) => (ex.sets ?? []).length > 0)
    .map((ex) =>
      renderExercise(ex.title, ex.template_id, ex.sets ?? [], ex.rest_seconds),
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
  athleteWeightKg?: number | null,
): CadenceDone {
  const rendered: RenderedExercise[] = [];
  let hasBodyweightSet = false;
  for (const ex of workout.exercises ?? []) {
    const sets = ex.sets ?? [];
    if (sets.length === 0) continue;
    const r = renderExercise(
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
// inside a comment) and `--` is rejected outright: it would break the
// comment and the stored JSON.
export function cadencePlanComment(plan: CadencePlan): string {
  const json = JSON.stringify(plan)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");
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
  const matches = [...description.matchAll(/<!--\s*cadence-strength:\s*(\{.*?\})\s*-->/gs)];
  if (matches.length === 0) return null;
  try {
    const parsed = CadencePlanSchema.safeParse(JSON.parse(matches[matches.length - 1][1]));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
